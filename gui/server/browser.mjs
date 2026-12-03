import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes, timingSafeEqual, createHash, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { createBrowserSession } from './browser-session.mjs';
import { BROWSER_RESUME_MS } from '../receiver/protocol.mjs';
import { deviceDigest, deviceName, TRUST_LIFETIME_MS } from './trusted-devices.mjs';
import { createWindowTargets } from './window-targets.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/join', ['index.html', 'text/html; charset=utf-8']],
  ['/receiver.mjs', ['receiver.mjs', 'text/javascript; charset=utf-8']],
  ['/rtc.mjs', ['rtc.mjs', 'text/javascript; charset=utf-8']],
  ['/video.mjs', ['video.mjs', 'text/javascript; charset=utf-8']],
  ['/shortcuts.mjs', ['shortcuts.mjs', 'text/javascript; charset=utf-8']],
  ['/view.mjs', ['view.mjs', 'text/javascript; charset=utf-8']],
  ['/typing-view.mjs', ['typing-view.mjs', 'text/javascript; charset=utf-8']],
  ['/trackpad.mjs', ['trackpad.mjs', 'text/javascript; charset=utf-8']],
  ['/keyboard.mjs', ['keyboard.mjs', 'text/javascript; charset=utf-8']],
  ['/clipboard.mjs', ['clipboard.mjs', 'text/javascript; charset=utf-8']],
  ['/video-feedback.mjs', ['video-feedback.mjs', 'text/javascript; charset=utf-8']],
  ['/window-chooser.mjs', ['window-chooser.mjs', 'text/javascript; charset=utf-8']],
  ['/video-preference.mjs', ['video-preference.mjs', 'text/javascript; charset=utf-8']],
  ['/protocol.mjs', ['protocol.mjs', 'text/javascript; charset=utf-8']],
  ['/remembered.mjs', ['remembered.mjs', 'text/javascript; charset=utf-8']],
  ['/computer-link.mjs', ['computer-link.mjs', 'text/javascript; charset=utf-8']],
  ['/computers-common.mjs', ['computers-common.mjs', 'text/javascript; charset=utf-8']],
  ['/computers/', ['computers.html', 'text/html; charset=utf-8']],
  ['/computers/computers.mjs', ['computers.mjs', 'text/javascript; charset=utf-8']],
  ['/computers/computers-common.mjs', ['computers-common.mjs', 'text/javascript; charset=utf-8']],
  ['/computers/computers-sw.mjs', ['computers-sw.mjs', 'text/javascript; charset=utf-8']],
  ['/computers/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/computers/icon-192.png', ['pwa-icon-192.png', 'image/png']],
  ['/computers/icon-512.png', ['pwa-icon-512.png', 'image/png']],
  ['/lifecycle.mjs', ['lifecycle.mjs', 'text/javascript; charset=utf-8']],
  ['/receiver.css', ['receiver.css', 'text/css; charset=utf-8']],
  ['/controller', ['controller.html', 'text/html; charset=utf-8']],
  ['/controller.mjs', ['controller.mjs', 'text/javascript; charset=utf-8']],
  ['/controller.css', ['controller.css', 'text/css; charset=utf-8']],
  ['/presentation.mjs', ['presentation.mjs', 'text/javascript; charset=utf-8']],
]);

const directoryShellPaths = ['/computers/', '/computers/computers.mjs', '/computers/computers-common.mjs',
  '/computers/manifest.webmanifest', '/computers/icon-192.png', '/computers/icon-512.png', '/receiver.css'];
const readReceiverAsset = file => readFile(new URL(`../receiver/${file}`, import.meta.url));

async function directoryWorker(file) {
  const [worker, entries] = await Promise.all([
    readReceiverAsset(file),
    Promise.all(directoryShellPaths.map(async path => {
      const data = await readReceiverAsset(assets.get(path)[0]);
      return [path, `sha256-${createHash('sha256').update(data).digest('base64')}`];
    })),
  ]);
  const version = createHash('sha256').update(worker).update(JSON.stringify(entries)).digest('hex');
  return Buffer.concat([Buffer.from(`const directoryShell = ${JSON.stringify({ version, entries })};\n`), worker]);
}

export function receiverOrigin(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DSKCPY_VIEWER_ORIGIN must be a trusted HTTPS origin with no path or credentials.');
  }
  return url.origin;
}

export const isNetworkReceiverMode = mode => ['wifi', 'ip', 'internet'].includes(mode);

const tlsConfigurationError = message => Object.assign(new Error(message), { code: 'receiver-tls-configuration' });

// A separate, loopback-only surface: never serves controller APIs or logs.
// Remote access is opt-in via a user-managed Tailscale Serve HTTPS proxy.
export function createBrowserReceiver({ configuredPort = 27180, origin,
  tls, rtcBind = '127.0.0.1', onConnect, onChange = () => {}, invitationMs = 300000, authMs = 5000,
  resumeMs = BROWSER_RESUME_MS, lifetimeMs = 12 * 60 * 60 * 1000, nativeEndGraceMs = 15000, rtcMediaFactory, trustedDevices, onTrustedConnect, onRetireWindow,
  presentationControl = false, controllerInvitationMs = 300000, connectionRequestMs = 60000 } = {}) {
  if (!Number.isSafeInteger(connectionRequestMs) || connectionRequestMs < 1 || connectionRequestMs > 120000)
    throw Error('Invalid connection approval lifetime.');
  if (presentationControl === true && (!Number.isInteger(controllerInvitationMs) || controllerInvitationMs < 1 || controllerInvitationMs > 300000))
    throw Error('Controller invitation lifetime must be between one millisecond and five minutes.');
  const remoteOrigin = receiverOrigin(origin);
  const healthInstance = randomBytes(16).toString('hex'); // launch marker, never an access credential
  let port, closed = false;
  let listening;
  let secureServer, secureListening;
  let mode = 'local';
  let invitation = null;
  let session = null;
  let controllerGrant = null, controllerExpiry;
  let expiresAt = null;
  let trustedTicket = null, enrollment = null, connectionRequest = null, trustedConnecting = false;
  const revoking = new Set();
  let rememberProfile = null;
  const deviceCookie = 'dskcpy_device_v1';
  let inputPolicy = { keyboard: false, viewOnly: false };
  let expiryTimer;
  let failures = 0;
  let pendingCleanup = Promise.resolve();
  const sockets = new Set();
  const viewerUrl = () => `${['local', 'usb'].includes(mode) ? `http://127.0.0.1:${port}` : remoteOrigin}/`;
  const localOrigins = () => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const allowedHost = (host) => localOrigins().some((v) => new URL(v).host === host)
    || Boolean(remoteOrigin && new URL(remoteOrigin).host === host);
  const allowedOrigin = (value) => localOrigins().includes(value) || Boolean(remoteOrigin && value === remoteOrigin);
  const cookieName = () => `dskcpy_resume_${port}`;
  const controllerCookieName = () => `dskcpy_controller_${port}`;
  const digest = value => createHash('sha256').update(value).digest();
  function clearControllerGrant() {
    clearTimeout(controllerExpiry);
    controllerGrant?.keyDigest?.fill(0); controllerGrant?.tokenDigest?.fill(0);
    controllerGrant = null;
  }
  function controllerContext(req) {
    return presentationControl === true && session && controllerGrant?.session === session
      && req.headers.host === new URL(session.origin).host
      && (!req.headers.origin || req.headers.origin === session.origin)
      && req.headers['sec-fetch-site'] !== 'cross-site'
      && (!session.deviceId || trustedDevices?.enabled(session.deviceId));
  }
  function mayResumeController(req) {
    if (!controllerContext(req) || !controllerGrant.tokenDigest) return false;
    const value = (req.headers.cookie || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(`${controllerCookieName()}=`))?.slice(controllerCookieName().length + 1);
    if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
    const candidate = digest(value), accepted = timingSafeEqual(candidate, controllerGrant.tokenDigest);
    candidate.fill(0); return accepted;
  }
  function mayResume(req) {
    if (session?.deviceId && !trustedDevices?.enabled(session.deviceId)) return false;
    if (!session?.token || req.headers.host !== new URL(session.origin).host) return false;
    if (req.headers.origin && req.headers.origin !== session.origin) return false;
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    const value = (req.headers.cookie || '').split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName()}=`))?.slice(cookieName().length + 1);
    if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
    const candidate = Buffer.from(value, 'base64url');
    const accepted = candidate.length === session.token.length && timingSafeEqual(candidate, session.token);
    candidate.fill(0); return accepted;
  }

  const cookieValue = req => (req.headers.cookie || '').split(';').map(p => p.trim())
    .find(p => p.startsWith(`${deviceCookie}=`))?.slice(deviceCookie.length + 1);
  const matchesTicketDevice = (req, ticket) => trustedDevices?.find(cookieValue(req), ticket.origin)?.id === ticket.id;
  const sameOrigin = req => req.headers.origin === remoteOrigin
    && req.headers.host === new URL(remoteOrigin).host && req.headers['sec-fetch-site'] !== 'cross-site';
  const enrollmentActive = () => enrollment && enrollment.expiresAt > Date.now() && enrollment.source === session;
  const requestOpen = (request = connectionRequest) => request && request.expiresAt > Date.now()
    && ['pending', 'allowed', 'claiming', 'issued'].includes(request.status)
    && !revoking.has(request.device.id)
    && trustedDevices?.allowed(request.device.id, request.device.digest);
  const remainingRequestTime = request => Math.max(0, Math.min(connectionRequestMs, request.expiresAt - Date.now()));
  function trustedStatus() {
    const request = connectionRequest;
    return { ...(trustedDevices?.snapshot() || { available: false, paused: true, devices: [] }),
      pending: enrollmentActive() ? [{ id: enrollment.id, name: enrollment.name, expiresAt: enrollment.expiresAt }] : [],
      streamRequest: requestOpen(request) && request.status === 'pending'
        ? { id: request.id, name: request.device.name, expiresAt: request.expiresAt, permissions: ['view', 'audio', 'control'] }
        : null };
  }
  async function trustAction(action, id) {
    await trustedDevices?.ready;
    if (!trustedDevices) throw new Error('Remembered access is unavailable.');
    if (action === 'approve') {
      if (!enrollmentActive() || enrollment.id !== id || !session?.rememberProfile) throw new Error('This device request expired. Ask the device to try again.');
      const pending = enrollment;
      await trustedDevices.approve({ id: pending.id, digest: pending.digest, name: pending.name,
        origin: pending.origin, profile: session.rememberProfile });
      if (session === pending.source) session.deviceId = pending.id;
      if (enrollment === pending) enrollment = null;
    } else if (action === 'reject') {
      if (enrollment?.id === id) enrollment = null;
    } else if (action === 'allow-stream' || action === 'deny-stream') {
      const request = connectionRequest;
      if (!requestOpen(request) || request.id !== id || request.status !== 'pending') throw Error('This connection request expired. Ask the device to try again.');
      if (action === 'allow-stream' && (invitation || session)) throw Error('The host already has an invitation or session.');
      request.status = action === 'allow-stream' ? 'allowed' : 'denied';
    } else if (action === 'revoke') {
      if (revoking.has(id)) return trustedStatus();
      revoking.add(id);
      if (connectionRequest?.device.id === id) connectionRequest = null;
      if (trustedTicket?.id === id || session?.deviceId === id) cancel();
      try { await trustedDevices.revoke(id); }
      finally { revoking.delete(id); }
    } else if (action === 'pause') {
      trustedDevices.block(); cancel(); await trustedDevices.pause(true);
    } else if (action === 'resume') {
      await trustedDevices.pause(false); await ensureListening('internet');
    } else throw new Error('Unknown device action.');
    onChange(); return trustedStatus();
  }
  async function readTrustBody(req) {
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new Error('Expected JSON.');
    let body = '';
    for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 1024) throw new Error('Request too large.'); }
    const value = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request.');
    return value;
  }
  async function trustedRequest(req, res) {
    const json = (code, value) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (!remoteOrigin || !sameOrigin(req) || !trustedDevices || req.method !== 'POST') { json(403, { error: 'Use the private HTTPS receiver.' }); return; }
    try {
      await trustedDevices.ready;
      const body = await readTrustBody(req);
      if (req.url === '/stream/remember') {
        if (!mayResume(req) || !session?.rememberProfile || !trustedDevices.snapshot().available) throw new Error('Pair through a full-desktop private invitation first.');
        if (enrollmentActive()) throw new Error('A device approval is already waiting on the host.');
        const token = randomBytes(32).toString('base64url');
        enrollment = { id: randomBytes(16).toString('hex'), digest: deviceDigest(token),
          name: deviceName(body.name), origin: remoteOrigin, source: session, expiresAt: Date.now() + 300000 };
        res.setHeader('Set-Cookie', `${deviceCookie}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/stream; Max-Age=${TRUST_LIFETIME_MS / 1000}`);
        onChange(); json(202, { status: 'pending' }); return;
      }
      if (req.url === '/stream/remember/status') {
        const token = cookieValue(req), digest = token && deviceDigest(token);
        const pending = enrollmentActive() && enrollment.digest === digest;
        const device = trustedDevices.find(token, remoteOrigin, true);
        const hostIdentity = device && await trustedDevices.ensureIdentity();
        const busy = device && Boolean(trustedConnecting || invitation || session || (requestOpen() && connectionRequest.device.id !== device.id));
        // Only the owning browser may recover the existing request and its remaining time.
        const ownRequest = device && requestOpen() && connectionRequest.device.id === device.id
          && connectionRequest.device.digest === device.digest;
        json(200, { status: pending ? 'pending' : device ? 'approved' : 'unavailable', paused: trustedDevices.snapshot().paused,
          streamApproval: true, requestId: ownRequest ? connectionRequest.id : null,
          ...(ownRequest && { requestExpiresInMs: remainingRequestTime(connectionRequest) }),
          ...(device && { hostIdentity, pairingId: device.id, busy }) }); return;
      }
      if (req.url === '/stream/trusted/forget') {
        const device = trustedDevices.find(cookieValue(req), remoteOrigin, true);
        if (device) await trustAction('revoke', device.id);
        res.setHeader('Set-Cookie', `${deviceCookie}=; HttpOnly; Secure; SameSite=Strict; Path=/stream; Max-Age=0`);
        json(200, { status: 'forgotten' }); return;
      }
      const device = trustedDevices.find(cookieValue(req), remoteOrigin);
      if (!device || revoking.has(device.id)) { json(403, { error: trustedDevices.snapshot().paused ? 'Remembered access is paused on the host.' : 'Pair this browser again using a new invitation.' }); return; }
      if (req.url === '/stream/trusted/connect') {
        if (body.action !== 'request' || Object.keys(body).length !== 1) { json(400, { error: 'Request a new stream from an updated receiver.' }); return; }
        if (trustedConnecting || invitation || session || (requestOpen() && connectionRequest.device.id !== device.id)) {
          json(409, { error: 'The host is busy with another request, invitation or session.' }); return;
        }
        if (!requestOpen()) {
          connectionRequest = { id: randomBytes(16).toString('hex'), device, expiresAt: Math.min(Date.now() + connectionRequestMs, device.expiresAt), status: 'pending' };
          onChange();
        }
        const { id, status, expiresAt } = connectionRequest;
        const expiresInMs = remainingRequestTime(connectionRequest);
        json(202, { id, status, expiresAt, expiresInMs }); return;
      }
      const request = connectionRequest;
      if (!request || body.id !== request.id || request.device.id !== device.id || request.device.digest !== device.digest || request.expiresAt <= Date.now()) {
        json(200, { status: 'expired' }); return;
      }
      if (req.url === '/stream/trusted/cancel') {
        if (trustedTicket?.requestId === request.id) cancel();
        else { request.status = 'cancelled'; onChange(); }
        json(200, { status: 'cancelled' }); return;
      }
      if (request.status !== 'allowed') { json(200, { status: request.status }); return; }
      if (trustedConnecting || invitation || session) { json(409, { error: 'The host already has an active connection or invitation. Try again when it is free.' }); return; }
      trustedConnecting = true;
      request.status = 'claiming';
      const grant = { ...device, requestId: request.id, requestExpiresAt: request.expiresAt,
        isCurrent: () => !closed && connectionRequest === request && requestOpen(request) };
      request.grant = grant;
      try {
        let result;
        try { result = await onTrustedConnect(grant); }
        catch (error) {
          if (!grant.isCurrent()) { json(200, { status: 'cancelled' }); return; }
          if (error.code === 'HOST_BUSY') { request.status = 'allowed'; json(409, { error: 'The previous session is still closing.' }); return; }
          request.status = 'failed';
          throw new Error('The host could not start sharing. Check its capture permissions and connection.');
        }
        if (!grant.isCurrent()) {
          if (trustedTicket?.requestId === request.id) cancel();
          json(200, { status: 'cancelled' }); return;
        }
        request.status = 'issued';
        json(201, { key: result.key });
      } finally { trustedConnecting = false; }
    } catch (error) { json(400, { error: error.message }); }
  }
  async function controllerRequest(req, res) {
    const json = (code, value) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (presentationControl !== true) { json(404, {}); return; }
    if (req.url === '/stream/controller/session' && req.method === 'GET') {
      const resumable = mayResumeController(req);
      json(200, { resumable, connected: resumable && session.controllerConnected }); return;
    }
    if (req.method !== 'POST' || !session || req.headers.origin !== session.origin
        || req.headers['sec-fetch-site'] === 'cross-site') { json(403, { error: 'Controller authorization required.' }); return; }
    if (req.url === '/stream/controller/invite') {
      const active = session;
      if (!mayResume(req) || !inputPolicy.presentationControl || inputPolicy.viewOnly || !presentationControl) { json(403, { error: 'Use a full-desktop receiver with phone-controller support to authorize a controller.' }); return; }
      let body; try { body = await readTrustBody(req); } catch { json(400, { error: 'Expected a controller invitation request.' }); return; }
      if (Object.keys(body).length !== 1 || body.action !== 'create') { json(400, { error: 'Explicit controller invitation action required.' }); return; }
      // Authentication and session identity must still hold after reading I/O.
      if (session !== active || !mayResume(req)) { json(403, { error: 'The desktop session ended.' }); return; }
      if (active.controllerConnected || controllerGrant?.tokenDigest) { json(409, { error: 'A controller already owns this session. Leave it before pairing another.' }); return; }
      if (!active.beginPresentation()) { json(409, { error: 'Resume the desktop picture before pairing a controller.' }); return; }
      if (session !== active || !mayResume(req)) { json(403, { error: 'The desktop session ended.' }); return; }
      clearControllerGrant();
      const key = randomBytes(32).toString('base64url');
      const duration = Math.min(invitationMs, controllerInvitationMs, 300000);
      controllerGrant = { session: active, keyDigest: digest(key), tokenDigest: null, failures: 0,
        expiresAt: Date.now() + duration };
      controllerExpiry = setTimeout(clearControllerGrant, duration);
      json(201, { key, expiresAt: new Date(controllerGrant.expiresAt).toISOString(), expiresInMs: duration, role: 'controller' }); return;
    }
    if (!mayResumeController(req)) { json(403, { error: 'Controller authorization required.' }); return; }
    if (req.url === '/stream/controller/end-presentation') {
      session.token?.fill(0); session.token = null;
      session.endPresentation(); json(200, { ended: true }); return;
    }
    if (req.url === '/stream/controller/stop') cancel();
    else if (req.url === '/stream/controller/leave') { clearControllerGrant(); session.detachController(true); }
    else { json(404, {}); return; }
    res.setHeader('Set-Cookie', `${controllerCookieName()}=; HttpOnly; SameSite=Strict; Path=/stream/controller; Max-Age=0${req.headers.origin.startsWith('https:') ? '; Secure' : ''}`);
    res.writeHead(204).end();
  }
  function upgradeController(req, socket, head) {
    const mine = controllerGrant, resume = mayResumeController(req);
    if (closed || !controllerContext(req) || req.headers.origin !== session.origin || !allowedOrigin(req.headers.origin)
        || session.controllerConnected || sockets.size >= 4
        || (!resume && (!mine.keyDigest || mine.expiresAt <= Date.now() || mine.failures >= 10))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    if (!resume) req.controllerToken = randomBytes(32);
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws); ws.on('error', () => {});
      const timer = setTimeout(() => ws.terminate(), authMs);
      ws.on('close', () => { sockets.delete(ws); clearTimeout(timer); req.controllerToken?.fill(0); });
      if (resume) { clearTimeout(timer); session.attachController(ws); return; }
      ws.once('message', (message, binary) => {
        clearTimeout(timer);
        const value = !binary && /^[A-Za-z0-9_-]{43}$/.test(message.toString()) ? message.toString() : '';
        const candidate = digest(value);
        const accepted = controllerGrant === mine && mine.session === session && mine.expiresAt > Date.now()
          && mine.keyDigest && value && timingSafeEqual(candidate, mine.keyDigest);
        candidate.fill(0);
        if (!accepted || session.controllerConnected) {
          if (controllerGrant === mine && ++mine.failures >= 10) clearControllerGrant();
          ws.close(1008, 'Controller key rejected or expired.'); return;
        }
        mine.keyDigest.fill(0); mine.keyDigest = null; clearTimeout(controllerExpiry);
        mine.tokenDigest = digest(req.controllerToken.toString('base64url')); req.controllerToken.fill(0);
        session.attachController(ws);
      });
    });
  }
  function status() {
    const role = session?.presentationState;
    return { waiting: Boolean(invitation), connected: Boolean(session), clipboardAllowed: Boolean((invitation || session) && inputPolicy.clipboard),
      url: port ? viewerUrl() : null, remote: !['local', 'usb'].includes(mode),
      remoteAvailable: Boolean(remoteOrigin), mode, expiresAt, mediaMode: session?.mediaMode ?? null, recovering: Boolean(session?.recovering),
      ...(presentationControl === true ? { presentation: role?.presentation === true,
        presentationEnded: role?.presentationEnded === true, presentationAvailable: role?.presentationAvailable === true,
        controllerConnected: role?.controllerConnected === true, controllerActive: role?.controllerActive === true,
        controllerAuthorized: role?.controllerAuthorized === true } : {}) };
  }
  function cancel() {
    clearControllerGrant();
    clearTimeout(expiryTimer);
    invitation?.fill(0);
    invitation = null;
    trustedTicket = null; enrollment = null; connectionRequest = null;
    expiresAt = null;
    session?.close();
    for (const socket of sockets) socket.terminate();
    onChange();
  }

  const serve = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    const directory = req.url === '/computers/';
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'${directory ? " https:; worker-src 'self'; manifest-src 'self'; img-src 'self'" : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    // Public per-launch document paths prevent fragment-only reuse of stale
    // receiver scripts. They grant no access; authentication stays in /stream.
    const asset = assets.get(req.url)
      || (presentationControl === true && /^\/controller\/[a-f0-9]{32}$/.test(req.url) ? assets.get('/controller') : undefined)
      || (/^\/join\/[a-f0-9]{32}$/.test(req.url) ? assets.get('/join') : undefined);
    if (!allowedHost(req.headers.host)) { res.writeHead(403).end(); return; }
    if (req.url.startsWith('/controller') && presentationControl !== true) { res.writeHead(404).end(); return; }
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ service: 'dskcpy-browser-receiver', instance: healthInstance }));
      return;
    }
    const challenge = /^\/pairing-identity\?challenge=([a-f0-9]{64})$/.exec(req.url)?.[1];
    if (challenge && req.method === 'GET' && remoteOrigin && req.headers.host === new URL(remoteOrigin).host) {
      // Public proof of installation identity only. This route reads no
      // cookies, exposes no browser enrollment or session state, and grants no access.
      await trustedDevices?.ready;
      const proof = trustedDevices?.proveIdentity?.(remoteOrigin, challenge);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.writeHead(proof ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(proof || {}));
      return;
    }
    if (['/stream/remember', '/stream/remember/status', '/stream/trusted/connect', '/stream/trusted/status', '/stream/trusted/cancel', '/stream/trusted/forget'].includes(req.url)) { await trustedRequest(req, res); return; }
    if (['/stream/controller/invite', '/stream/controller/session', '/stream/controller/leave', '/stream/controller/stop', '/stream/controller/end-presentation'].includes(req.url)) {
      await controllerRequest(req, res); return;
    }
    if (req.url === '/stream/presentation/end' && req.method === 'POST') {
      if (presentationControl !== true || !mayResume(req) || req.headers.origin !== session.origin || !session.presentation) { res.writeHead(403).end(); return; }
      session.token.fill(0); session.token = null; session.endPresentation();
      res.setHeader('Set-Cookie', `${cookieName()}=; HttpOnly; SameSite=Strict; Path=/stream; Max-Age=0${req.headers.origin.startsWith('https:') ? '; Secure' : ''}`);
      res.writeHead(204).end(); return;
    }
    if (req.url === '/stream/session' && req.method === 'GET') {
      const resumable = mayResume(req);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ resumable,
        mediaMode: resumable ? session.mediaMode : undefined }));
      return;
    }
    if (req.url === '/stream/session' && req.method === 'POST') {
      if (!mayResume(req) || req.headers.origin !== session.origin) { res.writeHead(403).end(); return; }
      cancel();
      res.setHeader('Set-Cookie', `${cookieName()}=; HttpOnly; SameSite=Strict; Path=/stream; Max-Age=0${req.headers.origin.startsWith('https:') ? '; Secure' : ''}`);
      res.writeHead(204).end(); return;
    }
    if (!asset || req.method !== 'GET') { res.writeHead(404).end(); return; }
    try {
      const data = req.url === '/computers/computers-sw.mjs'
        ? await directoryWorker(asset[0]) : await readReceiverAsset(asset[0]);
      res.writeHead(200, { 'Content-Type': asset[1] }).end(data);
    } catch { res.writeHead(503).end('Receiver assets unavailable.'); }
  };
  const server = http.createServer(serve);
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.maxConnections = 32;
  // SDP answers are bounded separately; native input remains fixed-size.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32768, perMessageDeflate: false });
  wss.on('headers', (headers, req) => {
    if (req.controllerToken) {
      headers.push(`Set-Cookie: ${controllerCookieName()}=${req.controllerToken.toString('base64url')}; HttpOnly; SameSite=Strict; Path=/stream/controller; Max-Age=${Math.floor(lifetimeMs / 1000)}${req.headers.origin.startsWith('https:') ? '; Secure' : ''}`);
      return;
    }
    if (!req.resumeToken) return;
    // Provisional until the one-use code is accepted. Never exposed to JS,
    // query strings, localStorage, sessionStorage, status or diagnostics.
    headers.push(`Set-Cookie: ${cookieName()}=${req.resumeToken.toString('base64url')}; HttpOnly; SameSite=Strict; Path=/stream; Max-Age=${Math.floor(lifetimeMs / 1000)}${req.headers.origin.startsWith('https:') ? '; Secure' : ''}`);
  });
  const upgrade = (req, socket, head) => {
    if (req.url === '/stream/controller') { upgradeController(req, socket, head); return; }
    const resume = mayResume(req);
    const mediaMode = req.url === '/stream/webrtc' && mode !== 'usb' ? 'webrtc' : 'webcodecs';
    if (closed || !['/stream', '/stream/webrtc'].includes(req.url)
        || (resume && mediaMode !== session.mediaMode)
        || !allowedHost(req.headers.host) || !allowedOrigin(req.headers.origin)
        || (!resume && trustedTicket && (!matchesTicketDevice(req, trustedTicket) || req.headers.origin !== trustedTicket.origin
          || req.headers.host !== new URL(trustedTicket.origin).host))
        || (!resume && (!invitation || session || failures >= 10)) || sockets.size >= 4) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!resume) req.resumeToken = randomBytes(32);
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on('error', () => {});
      const timer = setTimeout(() => ws.terminate(), authMs);
      ws.on('close', () => { sockets.delete(ws); clearTimeout(timer); req.resumeToken?.fill(0); });
      if (resume) { clearTimeout(timer); session.attach(ws); return; }
      ws.once('message', async (data, binary) => {
        clearTimeout(timer);
        const candidate = !binary && /^[A-Za-z0-9_-]{32}$/.test(data.toString())
          ? Buffer.from(data.toString(), 'base64url') : Buffer.alloc(0);
        const accepted = invitation && candidate.length === invitation.length
          && timingSafeEqual(candidate, invitation);
        candidate.fill(0);
        // Approval is a deadline, not just permission to start another full
        // session. Its remaining time also bounds active media/controller life.
        const grantLifetimeMs = trustedTicket ? trustedTicket.expiresAt - Date.now() : lifetimeMs;
        if (!accepted || session || (trustedTicket && (!trustedTicket.isCurrent() || !matchesTicketDevice(req, trustedTicket)
          || !Number.isSafeInteger(grantLifetimeMs) || grantLifetimeMs <= 0
          || req.headers.origin !== trustedTicket.origin || req.headers.host !== new URL(trustedTicket.origin).host))) {
          if (++failures >= 10) cancel();
          ws.close(1008, 'Session key rejected or expired.');
          return;
        }
        invitation.fill(0); invitation = null;
        clearTimeout(expiryTimer); expiresAt = null;
        for (const other of sockets) if (other !== ws) other.terminate();
        const deviceId = trustedTicket?.id;
        if (trustedTicket) connectionRequest = null;
        trustedTicket = null;
        const token = Buffer.from(req.resumeToken);
        const active = createBrowserSession({ socket: ws, onConnect, resumeMs, lifetimeMs: Math.min(lifetimeMs, grantLifetimeMs), nativeEndGraceMs, rtcMediaFactory,
          presentationControl: presentationControl === true,
          onControllerLeave: () => { if (controllerGrant?.session === active) clearControllerGrant(); },
          mediaMode, rtcBind, ...inputPolicy, onRetireWindow, onChange, onClose: () => {
          token.fill(0);
          pendingCleanup = Promise.all([pendingCleanup, active.cleanup]).then(() => {});
          if (session === active) session = null;
          if (controllerGrant?.session === active) clearControllerGrant();
          onChange();
        } });
        session = Object.assign(active, { token, origin: req.headers.origin, deviceId,
          rememberProfile: isNetworkReceiverMode(mode) && !inputPolicy.viewOnly && req.headers.origin === remoteOrigin ? rememberProfile : null });
        onChange();
        await active.start();
      });
    });
  };
  server.on('upgrade', upgrade);

  async function startSecureListener() {
    if (!isPrivateBind(tls.bind) || !Number.isInteger(tls.port) || tls.port < 1 || tls.port > 65535) {
      throw tlsConfigurationError('TLS receiver must bind an explicit private IPv4 address and valid port, never all interfaces.');
    }
    const [cert, key] = await Promise.all([readFile(tls.cert), readFile(tls.key)]).catch(() => {
      throw tlsConfigurationError('The host could not read the configured certificate or key. Check the HTTPS files and their permissions.');
    });
    if (closed) throw new Error('The host has closed.');
    let certificate, secure;
    try {
      certificate = new X509Certificate(cert);
      secure = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, serve);
    } catch {
      throw tlsConfigurationError('The HTTPS certificate or key is invalid. Use a matching certificate and private key in PEM format.');
    }
    const now = Date.now();
    if (now < certificate.validFromDate.getTime() || now >= certificate.validToDate.getTime()) {
      throw tlsConfigurationError('The HTTPS certificate is outside its validity dates. Check the host clock or renew the certificate.');
    }
    const hostname = new URL(remoteOrigin).hostname.replace(/^\[|\]$/g, '');
    const match = net.isIP(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname, { subject: 'never' });
    if (!match) throw tlsConfigurationError('The HTTPS certificate does not match the configured HTTPS address. Use the address named in the certificate or replace the certificate.');
    secure.on('upgrade', upgrade);
    secure.requestTimeout = 10000; secure.headersTimeout = 10000; secure.maxConnections = 32;
    await new Promise((resolve, reject) => {
      secure.once('error', reject); secure.listen(tls.port, tls.bind, resolve);
    });
    secureServer = secure;
  }

  async function ensureListening(connection) {
    if (closed) throw new Error('The host has closed.');
    if (!['local', 'usb', 'wifi', 'ip', 'internet'].includes(connection)) throw new Error('Choose a browser connection method.');
    if (isNetworkReceiverMode(connection) && !remoteOrigin) {
      throw new Error('Configure a trusted HTTPS receiver address before using Wi-Fi, IP or Internet. USB and local tests work without certificates.');
    }
    if (!listening) {
      listening = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(configuredPort, '127.0.0.1', () => { port = server.address().port; resolve(); });
      }).catch((error) => { listening = null; throw error; });
    }
    await listening;
    if (closed) throw new Error('The host has closed.');
    if (isNetworkReceiverMode(connection) && tls) {
      secureListening ??= startSecureListener().catch(error => { secureListening = null; throw error; });
      await secureListening;
      if (closed) throw new Error('The host has closed.');
    }
  }
  async function invite(connection = 'local', policy = {}, grant = null) {
    if (invitation || session) throw new Error('A browser session is already open. Stop it first.');
    if (policy.windowAudio === true && (policy.viewOnly !== true || grant)) throw new Error('Application audio requires a temporary window invitation.');
    const windowGroup = createWindowTargets(policy.windowTargets, policy.initialWindow);
    if (windowGroup && (policy.viewOnly !== true || typeof onRetireWindow !== 'function' || grant))
      throw Error('Window switching requires an explicitly selected view-only window session.');
    await ensureListening(connection);
    if (invitation || session) throw new Error('A browser session is already open. Stop it first.');
    if (closed || (grant && (connectionRequest?.grant !== grant || !grant.isCurrent()))) throw new Error('Connection approval is no longer available.');
    trustedTicket = grant;
    rememberProfile = policy.rememberProfile || null;
    mode = connection;
    inputPolicy = { keyboard: policy.keyboard === true && policy.viewOnly !== true, viewOnly: policy.viewOnly === true,
      clipboard: !grant && policy.clipboard === true && policy.keyboard === true && policy.viewOnly !== true,
      textFocus: policy.textFocus === true && policy.keyboard === true && policy.viewOnly !== true,
      textFocusGeometry: policy.textFocusGeometry === true && policy.textFocus === true && policy.keyboard === true && policy.viewOnly !== true,
      captureRecovery: policy.captureRecovery === true && policy.viewOnly !== true };
    inputPolicy.adaptiveVideo = policy.adaptiveVideo === true && policy.viewOnly !== true;
    inputPolicy.pointerButtons = policy.pointerButtons === true && policy.keyboard === true && policy.viewOnly !== true;
    inputPolicy.presentationControl = presentationControl === true && policy.presentationControl !== false && policy.viewOnly !== true;
    inputPolicy.windowAudio = policy.viewOnly === true && policy.windowAudio === true && !grant;
    if (windowGroup) inputPolicy.windowGroup = windowGroup;
    invitation = randomBytes(24);
    failures = 0;
    const duration = grant ? Math.min(15000, grant.requestExpiresAt - Date.now()) : invitationMs;
    expiresAt = new Date(Date.now() + duration).toISOString();
    expiryTimer = setTimeout(cancel, duration);
    onChange();
    return { key: invitation.toString('base64url'), ...status() };
  }
  async function shutdown() {
    if (closed) return; closed = true;
    cancel();
    await pendingCleanup;
    await Promise.allSettled([listening, secureListening]);
    wss.close();
    if (listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    if (secureServer) await new Promise((resolve) => { secureServer.close(resolve); secureServer.closeAllConnections(); });
  }
  return { invite, status, cancel, shutdown, trustedStatus, trustAction,
    async prepare() {
      if (invitation || session) throw Error('An invitation or receiver is already open.');
      await ensureListening('internet');
      if (invitation || session) throw Error('An invitation or receiver is already open.');
      return { url: `${remoteOrigin}/`, instance: healthInstance };
    },
    async standby() { await trustedDevices?.ready; if (remoteOrigin && trustedDevices?.snapshot().devices.length) { await ensureListening('internet'); mode = 'internet'; } },
    get port() { return port; } };
}

export function isPrivateBind(value) {
  if (net.isIP(value) !== 4) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 100 && b >= 64 && b <= 127);
}
