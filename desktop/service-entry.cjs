// Electron utilityProcess provides Node. No system Node or Terminal is used.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const parent = process.parentPort;
let service, origin, usbDevices, browserSummary, browserVideoSettings;
const startup = (async () => {
  const { createControlService } = await import(pathToFileURL(path.join(__dirname, '../gui/server/service.mjs')).href);
  const { UsbDevices } = await import(pathToFileURL(path.join(__dirname, 'usb-devices.mjs')).href);
  ({ browserVideoSettings } = await import(pathToFileURL(path.join(__dirname, 'video-settings.mjs')).href));
  ({ browserSummary } = await import(pathToFileURL(path.join(__dirname, 'presentation-state.mjs')).href));
  usbDevices = new UsbDevices();
  service = createControlService({ configuredPort: 0, browserPort: 27180, trustedDevicesPath: process.env.DSKCPY_TRUST_STORE || null });
  origin = `http://127.0.0.1:${await service.listen()}`;
})();
async function api(endpoint, body) {
  const response = await fetch(origin + endpoint, { method: body ? 'POST' : 'GET',
    headers: body ? { Origin: origin, 'Content-Type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    let code;
    if (['/api/browser/prepare','/api/browser/invite'].includes(endpoint)) {
      try { if ((await response.json()).code === 'receiver-port-in-use') code = 'receiver-port-in-use'; }
      catch { /* Unknown or non-JSON failures keep fixed generic guidance. */ }
    }
    throw Object.assign(new Error('Service request failed'), code ? { code } : {});
  }
  return response.json();
}
// Register immediately so messages arriving during module loading are retained.
parent.on('message', async ({ data }) => {
  if (!data || !Number.isSafeInteger(data.id)) return;
  try {
    await startup;
    let value;
    switch (data.action) {
      case 'ready': value = true; break;
      case 'status': {
        const status = service.publicState();
        value = { running: status.running, browser: browserSummary(status.browser),
          nativeInputPermission: ['ready', 'blocked', 'unreported'].includes(status.nativeInputPermission) ? status.nativeInputPermission : null }; break;
      }
      case 'readiness': {
        const readiness = await service.browserReadiness(data.args?.checkAdb !== false);
        value = { ready: Boolean(readiness?.transports?.browser?.ready), keyboard: readiness?.features?.browserKeyboard === true,
          clipboard: readiness?.features?.browserClipboard === true,
          adb: readiness?.checks?.some(check => check.id === 'adb' && check.ready) === true }; break;
      }
      case 'usb-devices': {
        const result = await api('/api/devices');
        value = { devices: usbDevices.update(result.error ? [] : result.devices), error: Boolean(result.error) }; break;
      }
      case 'trusted-list': value = await api('/api/browser/trusted'); break;
      case 'trusted-action': {
        if (!data.args || !['approve','reject','revoke','pause','resume','allow-stream','deny-stream'].includes(data.args.action)) throw new Error('Invalid device action');
        value = await api('/api/browser/trusted', data.args); break;
      }
      case 'prepare-receiver': value = await api('/api/browser/prepare', { mode: 'internet' }); break;
      case 'invite': {
        const mode = data.args?.mode || 'internet';
        if (!['internet', 'usb'].includes(mode)) throw Error('Invalid connection mode');
        const settings = browserVideoSettings(data.args?.videoProfile);
        let browserSerial;
        if (mode === 'usb') {
          const result = await api('/api/devices');
          if (result.error) throw Error('USB enumeration failed');
          browserSerial = usbDevices.resolve(data.args?.device, result.devices);
        }
        value = await api('/api/browser/invite', { browserTransport: mode, ...(browserSerial ? { browserSerial } : {}),
          browserClipboard: data.args?.clipboard === true, browserAdaptiveVideo: true, ...settings }); break;
      }
      case 'stop': value = await api('/api/stream/stop', {}); break;
      case 'shutdown-if-idle': value = await service.shutdownIfIdle(); break;
      case 'shutdown': {
        await service.shutdown();
        // Allow native stdin q / bounded force-stop to release held input before
        // the parent retires this utility process.
        const deadline = Date.now() + 4500;
        while (service.publicState().running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        value = true; break;
      }
      default: throw new Error('Unknown host action');
    }
    // Never send native logs, paths, device IDs or arbitrary service state.
    if (data.action === 'invite') value = { mode: value.mode, url: value.url, key: value.key,
      openedOnPhone: value.openedOnPhone === true,
      expiresAt: value.expiresAt, status: { running: value.status.running,
        browser: browserSummary(value.status.browser) } };
    if (data.action === 'stop') value = true;
    parent.postMessage({ id: data.id, ok: true, value });
  } catch (error) { parent.postMessage({ id: data.id, ok: false,
    ...(['prepare-receiver','invite'].includes(data.action) && error.code === 'receiver-port-in-use' ? {code:'receiver-port-in-use'} : {}) }); }
});
