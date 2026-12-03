import { rememberedBrowser } from './remembered.mjs';
import { createBrowserClipboard } from './clipboard.mjs';
import { createKeyboardShortcuts, shortcutLabel } from './shortcuts.mjs';
import { createDesktopView } from './view.mjs';
import { createTypingView } from './typing-view.mjs';
import { createRelativeTrackpad } from './trackpad.mjs';
import { receiverIsAway } from './lifecycle.mjs';
import { BROWSER_RESUME_MS, MEDIA_FALLBACK_PROTOCOL, focusGeometry, createTouchScroll, avcCodec, avcParameters, touchPacket, scrollPacket, secondaryClickPacket, takeDecodedTimestamps, fitDisplay, createMediaAcknowledger, needsControlsRow, parseJoinFragment } from './protocol.mjs';
import { createRtcReceiver, preferredBrowserMediaMode } from './rtc.mjs';
import { createVideoReceiver } from './video.mjs';
import { createVideoFeedback } from './video-feedback.mjs';
import { createWindowChooser } from './window-chooser.mjs';
import { createVideoPreference } from './video-preference.mjs';
import { createBrowserKeyboard, keyboardUsage, keyboardModifiers, keyPacket } from './keyboard.mjs';
import { createPresentationUI } from './presentation.mjs';

const $ = (id) => document.getElementById(id);
function takeJoinFragment() {
  const fragment = location.hash || '';
  const key = parseJoinFragment(fragment);
  if (fragment.startsWith('#connect=')) {
    window.history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
  return key;
}
let scannedKey = takeJoinFragment();
const pairedAppLaunch = location.protocol === 'https:' && location.hash === '#paired-app';
function setRailLabel(id, label) {
  $(id).setAttribute('aria-label', label); $(id).setAttribute('title', label);
  $(`${id}-label`).textContent = label;
}
const canvas = $('display');
const rtcDisplay = $('rtc-display');
let presentationUI = null, presentationRole = false, presentationCapable = false;
const away = () => receiverIsAway({ hidden: document.hidden, pictureInPictureElement: document.pictureInPictureElement, video: rtcDisplay, presentationMode: rtcDisplay.webkitPresentationMode,
  presentationPlayback: presentationRole && presentationUI?.backgroundPlayback === true });
function releaseDirectoryJoinGuard() {
  if (location.hash === '#paired-app' || (window.opener && location.hash === '#directory-access'))
    window.history.replaceState(null, '', `${location.pathname}${location.search}`);
}
const remembered = rememberedBrowser({ canRequest: () => !ws && supported, canClaim: () => !away(), connectApproved(key) {
  if (away() || ws || !supported) return false;
  // The host has approved this request. Retire the new-tab guard before the
  // handshake so a lost authentication reply cannot strand the already
  // approved capture on reload. The cookie still grants only session resume.
  releaseDirectoryJoinGuard();
  resumeAllowed = true; sessionExpected = false; resumeDeadline = 0;
  $('error').textContent = ''; connect(key); return true;
} });
if (location.protocol === 'https:') {
  const computers = $('computers-link');
  if (computers) computers.hidden = false;
  if (window.opener) void import('./computer-link.mjs').then(({ linkComputerDirectory }) => linkComputerDirectory(remembered)).catch(() => {});
  else if (window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true)
    void import('./computer-link.mjs').then(({ saveComputerInPairedApp }) => saveComputerInPairedApp(remembered)).catch(() => {});
}
let rtcReceiver, mediaMode = 'webcodecs';
let pointerButtonsSupported = false;
let keyboardSupported = false, keyboardOpen = false, viewOnly = false, windowAudioAllowed = false, windowAudioUnavailable = false;
const audioLabel = (state) => windowAudioAllowed ? `App audio ${state}` : `Audio ${state}`;
const streamingStatus = () => windowAudioAllowed ? `Viewing window · app audio ${windowAudioUnavailable ? 'unavailable' : muted ? 'off' : 'on'}` : 'Streaming';
let focusSupported = false, autoKeyboard = false, keyboardStatusSupported = false, keyboardBlocked = false;
let focusGeometrySupported = false;
const keyboardStatusMessage = $('keyboard-status');
const autoSetting = $('auto-keyboard-setting'), autoToggle = $('auto-keyboard'), autoFeedback = $('auto-keyboard-feedback');
function clearFocusCapability(clearPreference = true) {
  focusSupported = false; focusGeometrySupported = false; keyboardStatusSupported = false; keyboardBlocked = false;
  if (keyboardStatusMessage) keyboardStatusMessage.hidden = true;
  if (clearPreference) autoKeyboard = false;
  if (autoSetting) autoSetting.hidden = true;
  if (autoToggle) autoToggle.checked = autoKeyboard;
  if (autoFeedback) autoFeedback.hidden = true;
}
function autoFocusKeyboard(focused) {
  if (openControlTray === 'shortcuts' || viewNavigationActive() || focused !== true || !focusSupported || !autoKeyboard || !canSendKeys() || away()) return;
  if (clipboardTools?.isActive()) return;
  const field = $('keyboard-input');
  if (keyboardOpen && document.activeElement === field) return;
  if (!keyboardOpen) showKeyboard(); else keyboardInput.setEnabled(true);
  const vk = typeof navigator === 'undefined' ? null : navigator.virtualKeyboard;
  // Do not change viewport/overlay policy. Chromium can use sticky activation
  // from the opt-in gesture; other browsers keep a direct-tap fallback.
  if (typeof vk?.show === 'function') {
    const policy = field.virtualKeyboardPolicy;
    try { field.virtualKeyboardPolicy = 'manual'; field.focus(); vk.show(); }
    catch { /* Platform policy can still refuse the software keyboard. */ }
    finally { field.virtualKeyboardPolicy = policy || 'auto'; }
  }
  if (autoFeedback) {
    autoFeedback.textContent = 'If your phone keyboard stays closed, tap the typing field.';
    autoFeedback.hidden = !!vk?.boundingRect?.height; fitCanvas();
  }
}
if (autoToggle) autoToggle.addEventListener('change', () => { autoKeyboard = focusSupported && autoToggle.checked; });
if (typeof navigator !== 'undefined') navigator.virtualKeyboard?.addEventListener?.('geometrychange', () => {
  if (autoFeedback && navigator.virtualKeyboard.boundingRect.height > 0) autoFeedback.hidden = true;
});
const preferredMode = preferredBrowserMediaMode(window);
const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
let ws, video, audio, audioContext, videoConfig, configBytes, audioConfig;
let authenticated = false, header = false, closing = false, paused = false, muted = true, touchEnabled = true;
let mediaSwitching = false;
let qualityFeedback, qualitySupported = false, qualityAvailable = false, qualityAutomatic = true;
let manualQualitySupported = false, manualQualityLevel = '0';
let qualityResumeReady = false, qualityPreferencePending = null;
const videoPreference = createVideoPreference({ storage: () => window.localStorage });
const qualitySetting = $('video-quality-setting'), qualityToggle = $('video-automatic'), qualityStatus = $('video-quality-status');
const manualQualitySetting = $('video-manual-setting'), manualQualitySelect = $('video-manual-level');
function canSetVideoQuality() {
  return qualityResumeReady && qualitySupported && qualityAvailable && !viewOnly && authenticated && header
    && !mediaSwitching && !paused && !away() && ws?.readyState === WebSocket.OPEN;
}
function requestVideoAutomatic(automatic) {
  if (!canSetVideoQuality()) return false;
  try {
    ws.send(JSON.stringify({ type: 'video-automatic', enabled: automatic }));
    qualityPreferencePending = automatic;
    return true;
  } catch { return false; }
}
function restoreVideoPreference() {
  const preferred = videoPreference.automatic;
  if (preferred !== null && preferred !== qualityAutomatic && preferred !== qualityPreferencePending)
    requestVideoAutomatic(preferred);
}
qualityToggle?.addEventListener('change', () => {
  if (!requestVideoAutomatic(qualityToggle.checked)) { qualityToggle.checked = qualityAutomatic; return; }
  const saved = videoPreference.choose(qualityToggle.checked);
  const status = $('video-preference-status');
  if (status) status.textContent = saved ? 'Saved in this browser for this address.'
    : 'Applies for this visit. Choose it again next time; browser storage is unavailable.';
});
manualQualitySelect?.addEventListener('change', () => {
  const level = Number(manualQualitySelect.value);
  if (manualQualitySupported && canSetVideoQuality() && !qualityAutomatic && [0,1,2].includes(level)) {
    try { ws.send(JSON.stringify({ type: 'video-manual-level', level })); return; } catch { /* Preserve the acknowledged selection. */ }
  }
  manualQualitySelect.value = manualQualityLevel;
});
let resumePendingMedia;
let sameCaptureRecovery = false;
let frames = 0, statsAt = 0, nextAudio = 0, repeatTimer, repeatInterval;
// Allow one preserved 100ms capture chunk plus bounded network/decoder jitter.
// A larger discontinuity still resynchronizes instead of accumulating audio.
const audioStartLead = .02, audioMaximumLead = .16, audioMaximumSources = 24;
const sources = new Map(); // BufferSource -> scheduled end on the audio clock.
const pointers = new Map();
const pendingAudioAcks = [];
let generation = 0;
let sessionExpected = false, retryTimer, connectionTimer, resumeDeadline = 0, probing = false;
let resumeAllowed = !pairedAppLaunch && !(window.opener && location.hash === '#directory-access');
let audioGeneration = 0, fullscreenAttempt = 0, playbackAttempt = 0;
const mediaAcks = createMediaAcknowledger(send);
const controlTrays = [
  { trigger: 'more', panel: 'more-controls', first: 'close-options' },
];
// Tolerate an older document during a static-assets-only rolling update.
const arrowPadPresent = ['arrows', 'arrow-controls', 'close-arrows', 'arrow-up', 'arrow-left', 'arrow-down', 'arrow-right'].every(id => $(id));
if (arrowPadPresent) controlTrays.push({ trigger: 'arrows', panel: 'arrow-controls', first: 'arrow-up' });
const shortcutsPresent = ['shortcuts', 'shortcut-controls', 'close-shortcuts', 'shortcut-form', 'shortcut-slot', 'shortcut-key', 'shortcut-reset', 'shortcut-status', 'shortcut-customize', ...Array.from({ length: 6 }, (_, i) => `shortcut-${i}`), ...Array.from({ length: 4 }, (_, i) => `shortcut-mod-${i}`)].every(id => $(id));
if (shortcutsPresent) controlTrays.push({ trigger: 'shortcuts', panel: 'shortcut-controls', first: 'shortcut-0' });
const viewPresent = ['view', 'view-controls', 'close-view', 'view-scale', 'view-in', 'view-out', 'view-fit', 'view-up', 'view-down', 'view-left', 'view-right'].every(id => $(id));
if (viewPresent) controlTrays.push({ trigger: 'view', panel: 'view-controls', first: 'close-view' });
const windowChooserPresent = ['choose-window','window-choices','window-choice-list','window-choice-status','close-window-choices'].every(id => $(id));
if (windowChooserPresent) controlTrays.push({trigger:'choose-window',panel:'window-choices',first:'close-window-choices'});
let windowFrames = 0, windowSwitchExpected = false;
const windowChooser = windowChooserPresent ? createWindowChooser({document,trigger:$('choose-window'),list:$('window-choice-list'),status:$('window-choice-status'),audioScope:()=>windowAudioAllowed,
  canSelect: () => authenticated && header && !mediaSwitching && !paused && !away() && ws?.readyState === WebSocket.OPEN,
  send: message => { if (ws?.readyState !== WebSocket.OPEN) return false; ws.send(JSON.stringify(message)); return true; },
  snapshot: () => {
    const source = mediaMode === 'webrtc' ? rtcDisplay : canvas;
    if (mediaMode === 'webrtc' ? rtcDisplay.readyState < 2 || !rtcDisplay.videoWidth : !windowFrames) return null;
    const preview = document.createElement('canvas'); preview.width=160;preview.height=100;
    const ctx=preview.getContext('2d',{alpha:false}), w=source.videoWidth||source.width,h=source.videoHeight||source.height;
    const scale=Math.min(160/w,100/h);
    try {ctx.fillStyle='#080f13';ctx.fillRect(0,0,160,100);ctx.drawImage(source,(160-w*scale)/2,(100-h*scale)/2,w*scale,h*scale);return preview;}catch{return null;}
  },
}) : null;
let openControlTray = null;
const viewNavigationActive = () => viewPresent && openControlTray === 'view';
let selectDrag = false, touchGesture = null, trackpadMode = false;
const scrollSpeedControl = $('touch-scroll-speed'), scrollSpeedReadout = $('touch-scroll-speed-value');
const scrollSpeedKey = 'dskcpy.touch-scroll-speed.v1';
const validScrollSpeed = value => Number.isFinite(value) && value >= .5 && value <= 8 && Number.isInteger(value * 4);
let touchScrollGain = scrollSpeedControl ? 2 : 1;
try {
  const saved = Number(window.localStorage?.getItem(scrollSpeedKey));
  if (scrollSpeedControl && validScrollSpeed(saved)) touchScrollGain = saved;
} catch { /* Storage may be unavailable; finger scrolling still works. */ }
const wheelScroll = createTouchScroll();
const directFingerScroll = createTouchScroll({ gain: () => touchScrollGain });
function paintScrollSpeed() {
  if (!scrollSpeedControl) return;
  scrollSpeedControl.value = String(touchScrollGain);
  scrollSpeedControl.setAttribute('aria-valuetext', `${touchScrollGain} times`);
  if (scrollSpeedReadout) scrollSpeedReadout.textContent = `${touchScrollGain}×`;
}
paintScrollSpeed();
scrollSpeedControl?.addEventListener('input', () => {
  const value = Number(scrollSpeedControl.value);
  if (validScrollSpeed(value)) {
    touchScrollGain = value; directFingerScroll.reset(); trackpad.resetScroll();
    try { window.localStorage?.setItem(scrollSpeedKey, String(value)); } catch { /* Session choice remains usable. */ }
  }
  paintScrollSpeed();
});
const trackpadPresent = ['trackpad-mode', 'trackpad-cursor', 'trackpad-help'].every(id => $(id));
let pointerMoveTimer, pendingPointerMove;
function canSendPointer() {
  return !presentationRole && !mediaSwitching && !viewNavigationActive() && authenticated && header && !paused && !document.hidden && !away() && touchEnabled && !viewOnly && ws?.readyState === WebSocket.OPEN;
}
function sendPendingPointerMove() {
  const pending = pendingPointerMove; pendingPointerMove = null;
  return Boolean(pending && canSendPointer() && (!pending.hover || ws.bufferedAmount === 0) && send(pending.packet));
}
function flushPointerMove() {
  clearTimeout(pointerMoveTimer); pointerMoveTimer = null;
  // An explicit click or drag boundary must not wait for an unsent hover.
  sendPendingPointerMove();
}
function queuePointerMove(packet) {
  pendingPointerMove = { packet, hover: false };
  pointerMoveTimer ||= setTimeout(flushPointerMove, 16);
}
function advanceHover() {
  if (pendingPointerMove?.hover && canSendPointer() && ws.bufferedAmount > 0) {
    pointerMoveTimer = setTimeout(advanceHover, 16);
    return;
  }
  pointerMoveTimer = sendPendingPointerMove() ? setTimeout(advanceHover, 16) : null;
}
function queueHover(packet) {
  if (pointerMoveTimer || ws.bufferedAmount > 0) {
    pendingPointerMove = { packet, hover: true };
    pointerMoveTimer ||= setTimeout(advanceHover, 16);
    return;
  }
  // Deliver the first idle hover immediately and replace queued coordinates
  // while the browser still has bytes waiting on its ordered socket.
  if (send(packet)) pointerMoveTimer = setTimeout(advanceHover, 16);
}
function trackpadPacket(p) {
  if (p.type !== 'cancel' && !canSendPointer()) return false;
  const packet = p.type === 'hover' || p.type === 'scroll'
    ? scrollPacket(p.x, p.y, p.width, p.height, p.dx || 0, p.dy || 0)
    : touchPacket(({ down: 0, up: 1, move: 2, cancel: 3 })[p.type], 0, p.x, p.y, p.width, p.height);
  if (p.type === 'hover') {
    queueHover(packet);
    return true;
  }
  if (p.type === 'move') {
    queuePointerMove(packet);
    return true;
  }
  if (p.type === 'cancel') { clearTimeout(pointerMoveTimer); pointerMoveTimer = null; pendingPointerMove = null; }
  else flushPointerMove();
  const accepted = send(packet);
  if (accepted && p.type === 'up') rememberTypingPoint(p);
  return accepted;
}
const trackpad = createRelativeTrackpad({ geometry: () => {
  const rect = canvas.getBoundingClientRect();
  return { width: canvas.width, height: canvas.height, cssWidth: rect.width, cssHeight: rect.height };
}, emit: trackpadPacket, changed: paintTrackpad, scrollGain: () => touchScrollGain });
function paintTrackpad() {
  if (!trackpadPresent) return;
  $('trackpad-mode').disabled = !canSendPointer(); $('trackpad-mode').hidden = viewOnly;
  $('trackpad-mode').setAttribute('aria-pressed', String(trackpadMode));
  $('secondary-click').hidden = !pointerButtonsSupported || !trackpadMode || presentationRole;
  $('secondary-click').disabled = !canSendPointer();
  $('trackpad-help').hidden = !trackpadMode || keyboardOpen || !!openControlTray;
  document.body.classList.toggle('trackpad-help-only', trackpadMode && !keyboardOpen && !openControlTray);
  canvas.tabIndex = trackpadMode || canSendKeys() ? 0 : -1;
  canvas.setAttribute('aria-label', trackpadMode ? 'Remote trackpad. Arrow keys move the pointer. Enter or Space clicks. Page Up and Page Down scroll.' : 'Streamed desktop. Focus the picture to type or use the mouse when control is enabled.');
  if (trackpadMode) canvas.setAttribute('aria-describedby', 'trackpad-help'); else canvas.removeAttribute('aria-describedby');
  const label = trackpadMode ? trackpad.dragging ? 'Release drag' : 'Start drag' : selectDrag ? 'Select and drag' : 'Scroll gestures';
  setRailLabel('drag-mode', label); $('drag-mode').setAttribute('aria-pressed', String(trackpadMode ? trackpad.dragging : selectDrag));
  const cursor = $('trackpad-cursor'), p = trackpad.position();
  cursor.hidden = !trackpadMode || !canSendPointer() || !p;
  if (!cursor.hidden) {
    const video = canvas.getBoundingClientRect(), surface = $('stage'), stage = surface.getBoundingClientRect();
    const sx = stage.width > 0 ? surface.clientWidth / stage.width : 1;
    const sy = stage.height > 0 ? surface.clientHeight / stage.height : 1;
    cursor.style.left = `${(video.left - stage.left + p.x / p.width * video.width) * sx}px`;
    cursor.style.top = `${(video.top - stage.top + p.y / p.height * video.height) * sy}px`;
  }
}
const desktopView = createDesktopView({ changed: paintView });
const typingView = createTypingView(desktopView);
const typingViewPresent = ['typing-zoom', 'typing-layout', 'floating-keyboard-slot', 'typing-view-help', 'typing-layout-help'].every(id => $(id));
let typingBeside = false, keyboardStartHeight = 0;
function rememberTypingPoint(point) {
  typingView.remember(point);
  if (!typingViewPresent) return;
  $('typing-zoom').disabled = !typingView.hasTarget();
  if (keyboardOpen) requestAnimationFrame(() => { if (keyboardOpen) fitCanvas(); });
}
let viewImageSize = '';
function paintView() {
  const v = desktopView.state();
  for (const media of [canvas, rtcDisplay]) {
    media.style.transformOrigin = 'center';
    media.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;
  }
  if (viewPresent) {
    $('view-scale').textContent = `Zoom: ${Math.round(v.scale * 100)}%`;
    $('view').disabled = !authenticated || !header || away();
    for (const id of ['view-in', 'view-out', 'view-fit', 'view-up', 'view-down', 'view-left', 'view-right']) $(id).disabled = !canMoveView();
    $('view-in').disabled ||= v.scale >= 4;
    $('view-out').disabled ||= v.scale <= 1;
  }
  paintTrackpad();
}
function viewPoint(event) {
  const stage = $('stage'), rect = stage.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * stage.clientWidth / rect.width,
    y: (event.clientY - rect.top) * stage.clientHeight / rect.height };
}
function canMoveView() { return viewNavigationActive() && authenticated && header && !document.hidden && !away(); }
function announceView() { if ($('view-announcement')) $('view-announcement').textContent = $('view-scale').textContent; }
if (viewPresent) {
  const stage = $('stage');
  stage.addEventListener('pointerdown', event => {
    if (!viewNavigationActive()) return;
    event.preventDefault(); event.stopPropagation();
    if (!canMoveView() || event.button !== 0) return;
    const p = viewPoint(event); stage.setPointerCapture(event.pointerId); desktopView.down(event.pointerId, p.x, p.y);
  }, true);
  stage.addEventListener('pointermove', event => {
    if (!viewNavigationActive()) return;
    event.preventDefault(); event.stopPropagation();
    if (canMoveView()) { const p = viewPoint(event); desktopView.move(event.pointerId, p.x, p.y); }
  }, true);
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(name, event => {
    if (!viewNavigationActive()) return;
    event.preventDefault(); event.stopPropagation();
    if (name === 'pointerup') { desktopView.up(event.pointerId); announceView(); }
    else if (desktopView.hasPointer(event.pointerId)) desktopView.cancel();
  }, true);
  stage.addEventListener('wheel', event => {
    if (!viewNavigationActive()) return;
    event.preventDefault(); event.stopPropagation();
    if (!canMoveView()) return;
    const p = viewPoint(event), unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
    if (event.ctrlKey) desktopView.zoomBy(Math.exp(-Math.max(-100, Math.min(100, event.deltaY * unit)) / 200), p.x, p.y);
    else desktopView.panBy(-event.deltaX * unit, -event.deltaY * unit);
  }, { capture: true, passive: false });
  const viewAction = fn => { if (!canMoveView()) return; releaseTouches(false); fn(); announceView(); };
  for (const [id, factor] of [['view-in', 1.5], ['view-out', 1 / 1.5]]) $(id).addEventListener('click', () => viewAction(() => desktopView.zoomBy(factor)));
  $('view-fit').addEventListener('click', () => viewAction(() => desktopView.reset()));
  for (const [id, dx, dy] of [['view-left', 80, 0], ['view-right', -80, 0], ['view-up', 0, 80], ['view-down', 0, -80]])
    $(id).addEventListener('click', () => viewAction(() => desktopView.panBy(dx, dy)));
  $('close-view').addEventListener('click', () => setControlTray(null, true));
  stage.addEventListener('keydown', event => {
    if (!canMoveView() || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const directions = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] };
    if (directions[event.key]) { event.preventDefault(); event.stopPropagation(); viewAction(() => desktopView.panBy(...directions[event.key])); }
    else if (['+', '=', '-', '0'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation(); viewAction(() => event.key === '0' ? desktopView.reset() : desktopView.zoomBy(event.key === '-' ? 1 / 1.5 : 1.5));
    }
  });
}
const keyboardInput = createBrowserKeyboard({ field: $('keyboard-input'), send,
  contextControls: ['typing-zoom', 'typing-layout'].map($),
  canSend: () => !presentationRole && !mediaSwitching && !viewNavigationActive() && !keyboardBlocked && keyboardSupported && authenticated && header && !paused && !document.hidden && touchEnabled && !viewOnly,
  onError: (message) => { $('error').textContent = message; } });
function canSendKeys() {
  return !presentationRole && !mediaSwitching && !viewNavigationActive() && !keyboardBlocked && keyboardSupported && authenticated && header && !paused && !document.hidden && touchEnabled && !viewOnly && ws?.readyState === WebSocket.OPEN;
}
const surfaceKeys = new Map();
function releaseSurfaceKeys() {
  if (surfaceKeys.size) send(keyPacket(2));
  surfaceKeys.clear();
}
canvas.addEventListener('blur', releaseSurfaceKeys);
canvas.addEventListener('keydown', event => {
  if (trackpadMode || keyboardOpen || !canSendKeys() || event.isComposing
      || ['Tab', 'Escape', 'Process'].includes(event.key) || event.getModifierState?.('AltGraph')) return;
  const usage = keyboardUsage(event.code);
  if (!usage) return;
  event.preventDefault();
  if (send(keyPacket(0, usage, keyboardModifiers(event)))) surfaceKeys.set(event.code, usage);
});
canvas.addEventListener('keyup', event => {
  const usage = surfaceKeys.get(event.code);
  if (!usage) return;
  event.preventDefault();
  surfaceKeys.delete(event.code);
  send(keyPacket(1, usage, keyboardModifiers(event)));
});
const clipboardTools = $('clipboard-tools') ? createBrowserClipboard({ section: $('clipboard-tools'), field: $('clipboard-text'), toggle: $('clipboard-enable'), status: $('clipboard-status'),
  buttons: { read: $('clipboard-read-host'), copyLocal: $('clipboard-copy-local'), readLocal: $('clipboard-read-local'), copyHost: $('clipboard-copy-host'), pasteHost: $('clipboard-paste-host') },
  canUse: canSendKeys, send, control: value => { if (!authenticated || ws?.readyState !== WebSocket.OPEN) return false; ws.send(value); return true; }, localClipboard: navigator.clipboard,
}) : null;
function updateArrowAvailability() {
  windowChooser?.refresh();
  if (qualityToggle) qualityToggle.disabled = !canSetVideoQuality();
  if (manualQualitySetting) manualQualitySetting.hidden = !manualQualitySupported || qualityAutomatic;
  if (manualQualitySelect) manualQualitySelect.disabled = !manualQualitySupported || qualityAutomatic || !canSetVideoQuality();
  $('keyboard').disabled = mediaSwitching || !authenticated || !header;
  paintTrackpad();
  paintShortcuts();
  clipboardTools?.refresh();
  if (!arrowPadPresent) return;
  $('arrows').hidden = !keyboardSupported || viewOnly;
  const available = canSendKeys();
  for (const id of ['arrows', 'arrow-up', 'arrow-left', 'arrow-down', 'arrow-right']) $(id).disabled = !available;
}
const shortcutKeys = createKeyboardShortcuts({ send, canSend: () => canSendKeys() && openControlTray === 'shortcuts', storage: () => window.localStorage });
function paintShortcuts() {
  if (!shortcutsPresent) return;
  $('shortcuts').hidden = !keyboardSupported || viewOnly;
  $('shortcuts').disabled = !canSendKeys();
  shortcutKeys.bindings().forEach((binding, i) => {
    const label = shortcutLabel(binding), button = $(`shortcut-${i}`);
    button.textContent = label; button.setAttribute('aria-label', `Send ${label}`); button.setAttribute('title', `Send ${label}`);
    button.disabled = !canSendKeys() || openControlTray !== 'shortcuts';
  });
}
function loadShortcutEditor() {
  if (!shortcutsPresent) return;
  const binding = shortcutKeys.bindings()[Number($('shortcut-slot').value)] || shortcutKeys.bindings()[0];
  $('shortcut-key').value = binding.code;
  for (let i = 0; i < 4; i++) $(`shortcut-mod-${i}`).checked = !!(binding.modifiers & (1 << i));
}
if (shortcutsPresent) {
  for (let i = 0; i < 6; i++) $(`shortcut-${i}`).addEventListener('click', () => {
    if (!canSendKeys() || openControlTray !== 'shortcuts') return;
    releaseTouches();
    const ok = shortcutKeys.tap(i);
    $('shortcut-status').textContent = ok ? `Sent ${shortcutLabel(shortcutKeys.bindings()[i])}.` : 'Shortcut not sent. Check the connection and keyboard permission.';
    fitCanvas();
  });
  $('shortcut-slot').addEventListener('change', loadShortcutEditor);
  $('shortcut-form').addEventListener('submit', event => {
    event.preventDefault();
    const index = Number($('shortcut-slot').value), mask = [0, 1, 2, 3].reduce((n, i) => n | ($(`shortcut-mod-${i}`).checked ? 1 << i : 0), 0);
    const result = shortcutKeys.configure(index, $('shortcut-key').value, mask);
    $('shortcut-key').setAttribute('aria-invalid', String(!result.ok));
    if (!result.ok) { $('shortcut-status').textContent = 'Choose an available key and button.'; $('shortcut-key').focus(); return; }
    paintShortcuts();
    $('shortcut-status').textContent = `Button ${index + 1} is now ${shortcutLabel(shortcutKeys.bindings()[index])}. ${result.saved ? 'Saved in this browser.' : 'Browser storage is unavailable; this change lasts until the page closes.'}`;
    fitCanvas();
  });
  $('shortcut-reset').addEventListener('click', () => {
    const result = shortcutKeys.reset(); paintShortcuts(); loadShortcutEditor();
    $('shortcut-key').setAttribute('aria-invalid', 'false');
    $('shortcut-status').textContent = result.saved ? 'Default shortcuts restored in this browser.' : 'Default shortcuts restored for this page; browser storage is unavailable.';
    fitCanvas();
  });
  $('close-shortcuts').addEventListener('click', () => setControlTray(null, true));
}
function tapArrow(code, modifiers = 0) {
  if (!canSendKeys() || openControlTray !== 'arrows' || !/^Arrow(?:Up|Left|Down|Right)$/.test(code)) return;
  const usage = keyboardUsage(code);
  // A tap is always a complete pair; there is no held key to strand on blur.
  if (send(keyPacket(0, usage, modifiers))) send(keyPacket(1, usage, 0));
}
if (arrowPadPresent) {
  for (const [id, code] of [['arrow-up', 'ArrowUp'], ['arrow-left', 'ArrowLeft'], ['arrow-down', 'ArrowDown'], ['arrow-right', 'ArrowRight']]) {
    $(id).addEventListener('click', () => tapArrow(code));
  }
  $('close-arrows').addEventListener('click', () => setControlTray(null, true));
  $('arrow-controls').addEventListener('keydown', event => {
    const code = event.code || event.key;
    if (!/^Arrow(?:Up|Left|Down|Right)$/.test(code) || !canSendKeys() || openControlTray !== 'arrows') return;
    event.preventDefault();
    tapArrow(code, (event.ctrlKey ? 1 : 0) | (event.shiftKey ? 2 : 0) | (event.altKey ? 4 : 0) | (event.metaKey ? 8 : 0));
  });
}
function hideKeyboard() {
  if (typingViewPresent) typingView.end();
  if (focusGeometrySupported && authenticated && ws?.readyState === WebSocket.OPEN) ws.send('text-focus-geometry-unsubscribe');
  typingView.setFocusGeometry(null, canvas.width);
  keyboardOpen = false; keyboardInput.setEnabled(false);
  if (autoFeedback) autoFeedback.hidden = true;
  document.body.classList.remove('keyboard-open');
  $('keyboard-controls').hidden = true; $('keyboard').setAttribute('aria-expanded', 'false');
}
function showKeyboard(retry = false) {
  if (!keyboardSupported || viewOnly || paused || away() || !touchEnabled || keyboardOpen || (keyboardBlocked && !retry)) return;
  keyboardBlocked = false; updateArrowAvailability();
  setControlTray();
  if (typingViewPresent) typingView.begin();
  keyboardStartHeight = window.visualViewport?.height || window.innerHeight;
  keyboardOpen = true; $('keyboard-controls').hidden = false;
  if (focusGeometrySupported && authenticated && ws?.readyState === WebSocket.OPEN) ws.send('text-focus-geometry-subscribe');
  document.body.classList.add('keyboard-open'); $('keyboard').setAttribute('aria-expanded', 'true');
  fitCanvas(); send(keyPacket(2)); keyboardInput.setEnabled(true);
}
$('keyboard').addEventListener('click', () => {
  if (keyboardOpen) { hideKeyboard(); fitCanvas(); return; }
  if (autoFeedback) autoFeedback.hidden = true;
  showKeyboard(true);
});
$('close-keyboard').addEventListener('click', () => { hideKeyboard(); fitCanvas(); $('keyboard').focus(); });
if (typingViewPresent) {
  for (const id of ['typing-zoom', 'typing-layout']) $(id).addEventListener('pointerdown', event => event.preventDefault());
  $('typing-zoom').addEventListener('click', () => { typingView.setZoom(!typingView.zoomEnabled()); fitCanvas(); });
  $('typing-layout').addEventListener('click', () => { typingBeside = !typingBeside; fitCanvas(); });
  $('keyboard-input').addEventListener('input', () => { if (autoFeedback && !autoFeedback.hidden) { autoFeedback.hidden = true; fitCanvas(); } });
}
$('close-options').addEventListener('click', () => setControlTray(null, true));
for (const id of ['volume', 'window']) $(id).addEventListener('toggle', () => releaseTouches());

function send(bytes) {
  if (mediaSwitching || !authenticated || !header || ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(bytes); return true;
}
function action(value) { send(new Uint8Array([5, value])); }
function stopAudio() {
  for (const source of sources.keys()) { try { source.stop(); } catch { /* Already ended. */ } }
  sources.clear(); nextAudio = 0;
}
function drainAudioAcks(all = false) {
  for (const pts of takeDecodedTimestamps(pendingAudioAcks, all ? 0 : audio?.decodeQueueSize ?? 0)) mediaAcks.acknowledge(6, pts);
}
function audioUnavailable() {
  muted = true; stopAudio(); drainAudioAcks(true); action(11);
  if (audio && audio.state !== 'closed') audio.close(); audio = null;
  setRailLabel('audio', 'Audio unsupported'); $('audio').disabled = true;
  $('audio').setAttribute('aria-label', 'Audio unsupported');
  $('audio').setAttribute('aria-pressed', 'false');
  $('error').textContent = 'Opus audio is unavailable in this browser. Video can continue.';
}
function releaseTouches(includeKeyboard = true) {
  releaseSurfaceKeys();
  wheelScroll.reset();
  directFingerScroll.reset();
  desktopView.cancel();
  trackpad.release();
  clearTimeout(pointerMoveTimer); pointerMoveTimer = null; pendingPointerMove = null;
  if (includeKeyboard) clipboardTools?.reset();
  if (includeKeyboard) keyboardInput.release();
  cancelSentTouches();
  pointers.clear();
  touchGesture = null;
  clearTimeout(repeatTimer); clearInterval(repeatInterval);
}
function fail(message) { $('error').textContent = message; disconnect(); }
function clearMedia() {
  typingView.reset();
  windowFrames = 0; windowChooser?.supported(false);
  qualityFeedback?.close(); qualityFeedback = null; qualitySupported = qualityAvailable = false;
  manualQualitySupported = false; manualQualityLevel = '0';
  qualityResumeReady = false; qualityPreferencePending = null;
  if (qualitySetting) qualitySetting.hidden = true;
  playbackAttempt++;
  rtcReceiver?.close(); rtcReceiver = null;
  rtcDisplay.hidden = true; document.body.classList.remove('rtc-stream');
  stopAudio(); pendingAudioAcks.length = 0;
  audioGeneration++;
  video?.close(); video = null;
  if (audio && audio.state !== 'closed') audio.close(); audio = null;
  clipboardTools?.setSupported(false);
  header = false; videoConfig = null; configBytes = null; audioConfig = null;
  paintTrackpad(); paintShortcuts();
}
function disconnect({ stopSession = false, keepSession = false } = {}) {
  if (closing) return;
  closing = true;
  const cancelRetainedCapture = mediaSwitching || sameCaptureRecovery;
  windowChooser?.clear(); windowSwitchExpected=false;
  if ($('window-audio-scope')) $('window-audio-scope').hidden=true;
  resumeAllowed = false;
  generation++;
  resumePendingMedia = null;
  sameCaptureRecovery = false;
  if (!keepSession && sessionExpected && (stopSession || cancelRetainedCapture || ws?.readyState !== WebSocket.OPEN)) void fetch('/stream/session', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  sessionExpected = false; resumeDeadline = 0; clearFocusCapability();
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  $('fullscreen-help').hidden = true;
  clearTimeout(retryTimer); clearTimeout(connectionTimer);
  releaseTouches(); stopAudio(); drainAudioAcks(true);
  ws?.close(keepSession ? 4001 : 4000, 'Disconnected by viewer'); ws = null;
  clearMedia();
  trackpadMode = false; trackpad.reset(); desktopView.reset();
  hideKeyboard(); keyboardSupported = false; pointerButtonsSupported = false; viewOnly = false; windowAudioAllowed = false; windowAudioUnavailable = false; $('keyboard').hidden = true;
  if (audioContext) void audioContext.close().catch(() => {}); audioContext = null;
  authenticated = false; header = false; muted = true; paused = false; mediaSwitching = false; updateArrowAvailability();
  videoConfig = null; configBytes = null; audioConfig = null; frames = 0;
  context.clearRect(0, 0, canvas.width, canvas.height);
  $('join-panel').hidden = false; $('stream-panel').hidden = true;
  document.body.classList.remove('is-streaming', 'controls-hidden');
  $('join').disabled = false; $('join').textContent = 'Connect';
  $('status').textContent = 'Disconnected · reconnect with a remembered browser or use a new code';
  setRailLabel('audio', audioLabel('off')); $('audio').setAttribute('aria-pressed', 'false');
  $('audio').disabled = false;
  $('pause').setAttribute('aria-pressed', 'false');
  setRailLabel('pause', 'Pause video'); $('pause').setAttribute('aria-label', 'Pause video');
  $('audio').setAttribute('aria-label', audioLabel('off'));
  setControlTray(); $('show-controls').hidden = true;
  presentationCapable = false; presentationUI?.reset();
  if (!document.hidden) $('session-key').focus();
  closing = false;
}

function endPresentationLocal() {
  disconnect({ keepSession: true });
  $('status').textContent = 'Presentation ended · the phone controller can stop the session';
}
presentationUI = createPresentationUI({ document, window, navigator, location,
  canCreate: () => authenticated && header && !paused && !away() && !viewOnly && ws?.readyState === WebSocket.OPEN,
  releaseInput: releaseTouches, onPlaybackChange: updatePause, onEnd: endPresentationLocal,
  onRole: role => {
    presentationRole = role; document.body.classList.toggle('presentation-role', role);
    document.title = role ? 'Presentation · dskcpy' : 'Receiver · dskcpy';
    if (role) {
      releaseTouches(); hideKeyboard(); setControlTray(); touchEnabled = false; keyboardSupported = false;
      clipboardTools?.setSupported(false); clearFocusCapability(); $('keyboard').hidden = true;
      $('touch').disabled = true; $('drag-mode').disabled = true; updateArrowAvailability();
      sameCaptureRecovery = true; remembered.authenticated(true);
    }
    setRailLabel('disconnect', role ? 'Stop sharing' : 'Disconnect');
  },
});

function reconnectTimedOut() {
  // Give up locally. The host still owns the retained session and its expiry.
  $('error').textContent = 'Automatic reconnect timed out. Request a new stream or connect with a new invitation.';
  disconnect({ keepSession: true });
}
async function resumeSession() {
  if (away() || ws || probing || !supported || !resumeAllowed) return;
  const remaining = resumeDeadline ? resumeDeadline - performance.now() : BROWSER_RESUME_MS;
  if (remaining <= 0) { reconnectTimedOut(); return; }
  probing = true;
  const mine = generation;
  try {
    const timeout = Math.min(5000, Math.ceil(remaining));
    const response = await fetch('/stream/session', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(timeout) });
    if (sessionExpected && response.status >= 500) throw Error('Could not reach the computer.');
    const sessionInfo = response.ok ? await response.json() : {};
    const available = sessionInfo.resumable;
    if (mine !== generation || ws || away()) return;
    if (resumeDeadline && performance.now() >= resumeDeadline) { reconnectTimedOut(); return; }
    if (available) {
      sessionExpected = true; resumeDeadline ||= performance.now() + BROWSER_RESUME_MS;
      $('error').textContent = ''; connect(null, sessionInfo.mediaMode || preferredMode);
    } else {
      if (sameCaptureRecovery) {
        sessionExpected = false;
        fail('Sharing ended while restoring video. Reconnect with saved access or ask for a new invitation.');
        return;
      }
      if (sessionExpected) { sessionExpected = false; fail('This session ended. Request a new stream or connect with a new invitation.'); }
    }
  } catch (error) {
    if (mine === generation) $('error').textContent = error.message || 'Could not reconnect. Check the private connection.';
    if (mine === generation && [400, 403].includes(error.status)) { sessionExpected = false; fail(error.message); return; }
    if (mine === generation && (sessionExpected || error.status === 409)) {
      const now = performance.now();
      resumeDeadline ||= now + BROWSER_RESUME_MS;
      const retryRemaining = resumeDeadline - now;
      if (retryRemaining <= 0) { reconnectTimedOut(); return; }
      $('status').textContent = 'Reconnecting…';
      retryTimer = setTimeout(resumeSession, Math.min(1500, retryRemaining));
    }
  } finally { probing = false; }
}

const supported = window.isSecureContext && preferredMode !== null;
$('capability').textContent = supported ? 'Browser video is available. Connect using the computer’s private link.'
  : window.isSecureContext ? 'This browser does not offer an H.264 video decoder.'
    : 'Use a current browser and the trusted HTTPS link from the computer.';
if (!supported) $('join').disabled = true;

$('join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!supported || ws) return;
  const key = $('session-key').value.trim();
  if (!/^[A-Za-z0-9_-]{32}$/.test(key)) {
    $('error').textContent = 'Paste the full connection code from Browser receiver on the computer.';
    $('session-key').setAttribute('aria-invalid', 'true'); $('session-key').focus(); return;
  }
  $('session-key').removeAttribute('aria-invalid'); $('error').textContent = '';
  $('session-key').value = '';
  releaseDirectoryJoinGuard();
  resumeAllowed = true;
  connect(key);
});

function connect(key = null, requestedMode = preferredMode) {
  mediaSwitching = false;
  let fallbackNegotiated = false, fallbackRequested = false, fallbackAcknowledged = false, fallbackNeeded = false;
  const canFallback = requestedMode === 'webrtc' && 'VideoDecoder' in window && 'EncodedVideoChunk' in window;
  mediaAcks.reset();
  $('join').disabled = true; $('join').textContent = 'Connecting…'; $('status').textContent = 'Authenticating…';
  if (!key) $('status').textContent = 'Reconnecting…';
  const mine = ++generation;
  const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${requestedMode === 'webrtc' ? '/stream/webrtc' : '/stream'}`, canFallback ? [MEDIA_FALLBACK_PROTOCOL] : []);
  ws = socket; socket.binaryType = 'arraybuffer';
  // A resumed capture may still be draining its previous native process. Keep
  // this attempt bounded and inside the original five-minute resume deadline.
  const connectionWait = !key && sessionExpected ? Math.min(30000, Math.max(1, Math.ceil(resumeDeadline - performance.now()))) : 15000;
  const timeout = connectionTimer = setTimeout(() => {
    if (mine !== generation || document.hidden || paused) return;
    if (resumeDeadline && performance.now() >= resumeDeadline) reconnectTimedOut();
    else if (!requestMediaFallback()) fail('Connection timed out. Check the desktop invitation and receiver address.');
  }, connectionWait);
  function requestMediaFallback() {
    if (mine !== generation || !authenticated || !fallbackNegotiated || !canFallback || mediaMode !== 'webrtc'
        || socket !== ws || socket.readyState !== WebSocket.OPEN) return false;
    if (away() || paused) { fallbackNeeded = true; return true; }
    if (fallbackRequested) return true;
    fallbackRequested = true; fallbackNeeded = false; sameCaptureRecovery = true;
    prepareMediaChange();
    try { socket.send('media-fallback'); }
    catch { fail('Could not restore browser video. Check the private connection.'); return true; }
    return true;
  }
  function prepareMediaChange() {
    if (!mediaSwitching) {
      releaseTouches(); hideKeyboard(); clearFocusCapability(false);
      mediaSwitching = true; rtcReceiver?.close(); updateArrowAvailability();
    }
    clearTimeout(timeout); clearTimeout(connectionTimer);
    $('status').textContent = 'Trying another video method…'; $('error').textContent = '';
    connectionTimer = setTimeout(() => {
      if (mine === generation && mediaSwitching) fail('Could not restore browser video. Reconnect using saved access or a new invitation.');
    }, 5000);
  }
  resumePendingMedia = () => fallbackNeeded && requestMediaFallback();
  socket.addEventListener('open', () => { if (key) { socket.send(key); key = null; } }, { once: true });
  // The close event decides whether this is a resumable network interruption.
  socket.addEventListener('error', () => {});
  socket.addEventListener('close', (event) => {
    clearTimeout(timeout);
    if (mine !== generation) return;
    if (presentationRole && event.reason === 'presentation-ended') { endPresentationLocal(); return; }
    generation++; // Retire old async media work before the reconnect delay.
    resumePendingMedia = null;
    clearTimeout(connectionTimer);
    releaseTouches(); clearMedia(); ws = null; authenticated = false; mediaSwitching = false; clearFocusCapability(false); updateArrowAvailability();
    // WebKit may omit close metadata. Only a validated authenticated
    // switching acknowledgment permits its otherwise-terminal 1005 path.
    const windowSwitch = windowSwitchExpected || (event.code === 1012 && event.reason === 'window-switch');
    windowSwitchExpected = false;
    if (windowSwitch) sameCaptureRecovery = true;
    const captureRestart = event.code === 1012 && event.reason === 'capture-restart';
    const mediaFallback = fallbackNegotiated && (fallbackAcknowledged || fallbackRequested || (event.code === 1012 && event.reason === 'media-fallback'));
    if (captureRestart || mediaFallback || windowSwitch) { hideKeyboard(); fitCanvas(); }
    if (mediaFallback) { sameCaptureRecovery = true; muted = true; setRailLabel('audio', audioLabel('off')); $('audio').setAttribute('aria-pressed', 'false'); $('audio').setAttribute('aria-label', audioLabel('off')); }
    if (sessionExpected && ![1000, 1008, 4000, 4002].includes(event.code) && (event.code !== 1005 || mediaFallback || windowSwitch)) {
      resumeDeadline ||= performance.now() + BROWSER_RESUME_MS;
      $('status').textContent = document.hidden ? 'Paused while away' : windowSwitch ? 'Switching window…' : captureRestart ? 'Restoring the computer display…' : mediaFallback ? 'Restoring browser video…' : 'Reconnecting…';
      retryTimer = setTimeout(resumeSession, 250);
    } else {
      sessionExpected = false;
      fail(event.code === 1008 && event.reason === 'capture-permission'
        ? 'On the Mac, allow Screen & System Audio Recording for Terminal/dskcpy, then restart dskcpy and scan a fresh QR.'
        : event.code === 1008 && event.reason === 'capture-recovery' ? 'The computer could not restore sharing after its display changed. Reconnect using saved access or ask for a new invitation.'
        : event.code === 4002 ? 'The stream moved to another browser tab. Continue there.' : 'The session ended. Create a new link and code on the computer.');
    }
  });
  socket.addEventListener('message', (event) => {
    if (mine !== generation) return;
    try {
      if (typeof event.data === 'string') {
        const message = JSON.parse(event.data);
        if (message.type === 'presentation-mode') {
          if (!authenticated || !presentationCapable || !presentationUI || message.role !== 'presentation') throw Error('Unexpected presentation role.');
          presentationUI.role(true); return;
        }
        if (message.type === 'presentation-state') {
          if (!authenticated || !presentationRole || !presentationUI) throw Error('Unexpected presentation state.');
          presentationUI.state(message); return;
        }
        if (message.type === 'presentation-ended') {
          if (!authenticated || !presentationRole) throw Error('Unexpected presentation end.');
          endPresentationLocal(); return;
        }
        if (message.type === 'media-fallback') {
          if (!authenticated || !fallbackNegotiated || !canFallback || fallbackAcknowledged || mediaMode !== 'webrtc' || message.mediaMode !== 'webcodecs') throw Error('Unexpected media recovery response.');
          fallbackAcknowledged = true; sameCaptureRecovery = true; prepareMediaChange(); return;
        }
        if (mediaSwitching) return; // Only the negotiated acknowledgment belongs to this retiring socket.
        if (message.type === 'video-quality') {
          if (!authenticated || !qualitySupported || typeof message.available !== 'boolean' || typeof message.automatic !== 'boolean') throw Error('Unexpected video quality response.');
          qualityAvailable = message.available; qualityAutomatic = message.automatic;
          if (qualityToggle) qualityToggle.checked = qualityAutomatic;
          if (manualQualitySupported && manualQualitySelect && [0,1,2].includes(message.manualLevel)) {
            manualQualityLevel = String(message.manualLevel);
            manualQualitySelect.value = manualQualityLevel;
          }
          updateArrowAvailability();
          const described = [0,1,2].includes(message.level) && Number.isInteger(message.fps) && message.fps >= 1 && message.fps <= 240
            && Number.isInteger(message.bitRate) && message.bitRate >= 500000 && message.bitRate <= 64000000;
          if (qualityStatus) qualityStatus.textContent = !qualityAvailable ? 'Video adjustment unavailable. Keeping the last working video settings.'
            : described ? `${qualityAutomatic ? 'Automatic' : 'Manual'} video · ${message.fps} FPS cap · ${(message.bitRate/1000000).toFixed(1)} Mbps target` : 'Waiting for video settings…';
          restoreVideoPreference();
          return;
        }
        if (message.type === 'clipboard-result') { if (!authenticated) throw Error('Unexpected clipboard response.'); clipboardTools?.result(message); return; }
        if (message.type === 'rtc-offer' && authenticated && mediaMode === 'webrtc') {
          if (rtcReceiver) throw new Error('Unexpected repeated media offer.');
          rtcDisplay.hidden = false; rtcDisplay.muted = muted;
          document.body.classList.add('rtc-stream');
          rtcReceiver = createRtcReceiver({ element: rtcDisplay,
            signal: (value) => { if (mine === generation && !mediaSwitching && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); },
            onPlaying: () => {
              if (mine !== generation || mediaSwitching || paused || away()) return;
              clearTimeout(timeout); $('status').textContent = streamingStatus(); $('error').textContent = '';
              $('stats').textContent = `${canvas.width} × ${canvas.height} · WebRTC · native browser video and audio`;
            }, onError: (message) => { if (mine === generation && !mediaSwitching) $('error').textContent = message; },
            onFailure: (message) => { if (mine === generation && !mediaSwitching && !requestMediaFallback()) $('error').textContent = message; } });
          void rtcReceiver.offer(message.description).catch((error) => { if (mine === generation && !mediaSwitching && !requestMediaFallback()) fail(error.message); });
          return;
        }
        if (message.type === 'keyboard-status') {
          if (!authenticated || !keyboardStatusSupported || !['ready','blocked','unsupported'].includes(message.status)) throw new Error('Unexpected keyboard status.');
          if (message.status === 'blocked') {
            // Cleanup may send release-all for a held key. That is not the
            // user's retry: gate both arrows and typing until Keyboard is tapped.
            keyboardBlocked = true; hideKeyboard(); updateArrowAvailability(); fitCanvas();
            $('error').textContent = 'The computer could not accept all keyboard input. Check its text, then tap Keyboard to try again.';
          }
          if (keyboardStatusMessage) {
            keyboardStatusMessage.hidden = message.status === 'ready';
            keyboardStatusMessage.textContent = message.status === 'unsupported' ? 'That key is unavailable on this host. Use the typing field for text.' : '';
          }
          if (message.status === 'ready' && $('error').textContent.startsWith('The computer could not accept all keyboard input.')) $('error').textContent = '';
          return;
        }
        if (message.type === 'window-state') {
          if (!authenticated || !viewOnly || !windowChooser) throw Error('Unexpected window selection response.');
          windowChooser.receive(message);
          if (message.switching) windowSwitchExpected=true;
          return;
        }
        if (message.type === 'text-focus') {
          if (!authenticated || ![true, false, null].includes(message.focused)) throw new Error('Unexpected focus hint.');
          autoFocusKeyboard(message.focused); return;
        }
        if (message.type === 'text-focus-geometry') {
          if (!authenticated || !focusGeometrySupported || (message.target !== null && !focusGeometry(message.target)))
            throw new Error('Unexpected focus geometry.');
          // A held desktop contact keeps its mapping until release. The host
          // refreshes advisory geometry; a later hint can frame the typing view.
          if (keyboardOpen && canSendKeys() && !pointers.size && typingView.setFocusGeometry(message.target, canvas.width)) fitCanvas();
          return;
        }
        if (message.type !== 'authenticated') throw new Error('Unexpected receiver response.');
        mediaMode = message.mediaMode || 'webcodecs';
        fallbackNegotiated = canFallback && mediaMode === 'webrtc' && message.mediaFallback === true;
        if (mediaMode === 'webcodecs' && !('VideoDecoder' in window)) throw new Error('This connection needs WebCodecs. Use the private VPN link for browser-native video.');
        const restoring = sessionExpected;
        authenticated = true; sessionExpected = true;
        if (window.opener && location.hash === '#directory-access')
          window.history.replaceState(null, '', `${location.pathname}${location.search}`);
        qualitySupported = message.adaptiveVideo === true && message.viewOnly !== true;
        manualQualitySupported = qualitySupported && message.manualVideoQuality === true;
        qualityAvailable = false;
        if (qualitySetting) qualitySetting.hidden = !qualitySupported;
        if (qualitySupported) {
          if (qualityStatus) qualityStatus.textContent = 'Waiting for video settings…';
          socket.send('video-quality-subscribe');
          qualityFeedback?.close();
          qualityFeedback = createVideoFeedback({
            active: () => mine === generation && canSetVideoQuality() && qualityAutomatic && qualityPreferencePending !== false && socket === ws,
            read: () => mediaMode === 'webrtc' ? rtcReceiver?.metrics?.() : video?.metrics?.(),
            send: sample => { if (mine === generation && socket === ws && socket.readyState === WebSocket.OPEN && !mediaSwitching) socket.send(JSON.stringify(sample)); },
          });
        }
        windowSwitchExpected=false;
        viewOnly = message.viewOnly === true;
        presentationCapable = message.presentationControl === true && !viewOnly;
        if (message.role !== undefined && (!presentationCapable || !['combined', 'presentation'].includes(message.role))) throw Error('Invalid presentation role.');
        presentationUI?.available(presentationCapable);
        presentationUI?.role(message.role === 'presentation');
        windowAudioAllowed = viewOnly && message.windowAudio === true; windowAudioUnavailable = false;
        if ($('window-audio-scope')) $('window-audio-scope').hidden = !windowAudioAllowed;
        setRailLabel('audio',audioLabel(muted?'off':'on'));
        // Never silently replace a window grant with remembered full-desktop access.
        sameCaptureRecovery = viewOnly || presentationRole;
        windowChooser?.supported(viewOnly && message.windowSwitch === true);
        if (windowChooser && viewOnly && message.windowSwitch === true) socket.send('window-select-subscribe');
        else windowChooser?.clear();
        remembered.authenticated(viewOnly || presentationRole);
        keyboardSupported = message.keyboard === true && !viewOnly && !presentationRole;
        pointerButtonsSupported = keyboardSupported && message.pointerButtons === true;
        clipboardTools?.setSupported(keyboardSupported && message.clipboard === true);
        keyboardStatusSupported = keyboardSupported && message.keyboardStatus === true;
        if (keyboardStatusSupported) socket.send('keyboard-status-subscribe');
        focusSupported = keyboardSupported && message.textFocus === true;
        focusGeometrySupported = focusSupported && typingViewPresent && message.textFocusGeometry === true;
        if (focusSupported) ws.send('text-focus-subscribe');
        if (!focusSupported) autoKeyboard = false;
        if (autoToggle) autoToggle.checked = autoKeyboard;
        if (autoSetting) autoSetting.hidden = !focusSupported;
        updateArrowAvailability();
        $('keyboard').hidden = !keyboardSupported;
        touchEnabled = !viewOnly && !presentationRole && (!restoring || touchEnabled); $('touch').disabled = viewOnly || presentationRole; $('drag-mode').disabled = viewOnly || presentationRole;
        setRailLabel('touch', viewOnly ? 'Window · view only' : touchEnabled ? 'Touch on' : 'Touch off');
        $('touch').setAttribute('aria-pressed', String(touchEnabled));
        for (const id of ['volume', 'window']) $(id).hidden = viewOnly;
        $('audio').disabled = viewOnly && !windowAudioAllowed;
        $('status').textContent = 'Connected · waiting for video';
        $('join-panel').hidden = true; $('stream-panel').hidden = false;
        document.body.classList.add('is-streaming');
        return;
      }
      if (mediaSwitching) return;
      if (!authenticated) throw new Error('Unauthenticated media.');
      const data = new DataView(event.data);
      if (!header) {
        if (data.byteLength !== 16 || data.getUint32(0) !== 0x53524431 || data.getUint32(4) !== 1) throw new Error('Unsupported stream protocol.');
        canvas.width = data.getUint32(8); canvas.height = data.getUint32(12);
        header = true; action(11); // Start muted. Enable only from a user gesture.
        presentationUI?.available(presentationCapable);
        fitCanvas(); updatePause();
        if (!muted && audioContext?.state === 'running' && !away()) action(10);
        return;
      }
      if (data.byteLength < 16 || data.getUint32(0) !== data.byteLength - 16) throw new Error('Incomplete media packet.');
      const timestamp = Number(data.getBigUint64(4));
      if (!Number.isSafeInteger(timestamp)) throw new Error('Invalid media timestamp.');
      const flags = data.getUint32(12), payload = new Uint8Array(event.data, 16);
      if (flags === 16) {
        windowAudioUnavailable = windowAudioAllowed;
        stopAudio(); drainAudioAcks(true); audioGeneration++;
        if (audio && audio.state !== 'closed') audio.close(); audio = null;
        setRailLabel('audio', audioLabel('unavailable')); $('audio').setAttribute('aria-label', audioLabel('unavailable'));
        $('audio').disabled = true; return;
      }
      if (viewOnly && !windowAudioAllowed && [4,8].includes(flags)) throw Error('Audio is not allowed for this window invitation.');
      if (flags === 4) {
        windowAudioUnavailable = false;
        stopAudio(); // A fresh codec configuration also discards the old route's scheduled audio.
        audioConfig = payload.slice(); $('audio').disabled = false;
        setRailLabel('audio', audioLabel(muted ? 'off' : 'on'));

        if (mediaMode !== 'webrtc') configureAudio(); return;
      }
      if (flags === 8) {
        if (!muted && !paused && !away() && audio?.state === 'configured' && audio.decodeQueueSize < 4) {
          try {
            pendingAudioAcks.push(timestamp);
            audio.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: payload }));
          } catch { audioUnavailable(); }
        } else mediaAcks.acknowledge(6, timestamp);
        return;
      }
      if (mediaMode === 'webrtc') return;
      if ((flags & 1) || (!videoConfig && (flags & 2))) {
        configBytes = avcParameters(payload);
        videoConfig = { codec: avcCodec(configBytes), codedWidth: canvas.width,
          codedHeight: canvas.height, optimizeForLatency: true };
        createVideoDecoder();
        if (flags & 1) return;
      }
      if (paused || away()) { mediaAcks.acknowledge(4, timestamp); return; }
      if (!video || !configBytes) throw new Error('Missing H.264 configuration.');
      const keyFrame = Boolean(flags & 2);
      let encoded = payload;
      if (keyFrame) {
        encoded = new Uint8Array(configBytes.length + payload.length); encoded.set(configBytes); encoded.set(payload, configBytes.length);
      }
      video.decode(new EncodedVideoChunk({ type: keyFrame ? 'key' : 'delta', timestamp, data: encoded }));
    } catch (error) { fail(error.message || 'The receiver could not decode this stream.'); }
  });

  function createVideoDecoder() {
    video ||= createVideoReceiver({ suspended: paused || away(),
      onRecovery: (message) => { if (mine === generation) $('status').textContent = message; },
      onError: (message) => { if (mine === generation) fail(message); },
      onKeyframe: () => { if (mine === generation) action(8); },
      onAck: (timestamp) => { if (mine === generation) mediaAcks.acknowledge(4, timestamp); },
      onFrame: (frame) => {
        if (mine !== generation || paused || away()) return;
        context.drawImage(frame, 0, 0, canvas.width, canvas.height); frames++; windowFrames++;
        clearTimeout(timeout);
        $('status').textContent = streamingStatus();
        if (performance.now() - statsAt > 1000) {
          $('stats').textContent = `${canvas.width} × ${canvas.height} · ${frames} decoded frames · H.264 · decode ACK, not motion-to-photon latency`;
          statsAt = performance.now();
        }
      } });
    video.configure(videoConfig);
  }
}

function suspendDecoder() {
  video?.suspend();
  drainAudioAcks(true);
  audioGeneration++;
  if (audio && audio.state !== 'closed') audio.close(); audio = null;
}

function configureAudio() {
  if (!audioConfig || !audioContext || muted) return;
  drainAudioAcks(true);
  const mine = generation, epoch = ++audioGeneration;
  if (audio && audio.state !== 'closed') audio.close();
  audio = new AudioDecoder({ error: () => { if (mine === generation && epoch === audioGeneration) audioUnavailable(); },
    output: (data) => {
      try {
        if (mine !== generation || epoch !== audioGeneration) return;
        if (!muted && !paused && !away() && audioContext?.state === 'running') {
          const now = audioContext.currentTime;
          // onended is dispatched on the main thread and may arrive late;
          // completed sound must not consume the bounded future-source budget.
          for (const [source, end] of sources) if (end <= now) sources.delete(source);
          const duration = data.numberOfFrames / data.sampleRate;
          if (!Number.isFinite(duration) || duration <= 0 || duration > audioMaximumLead - audioStartLead) return;
          if (nextAudio + duration > now + audioMaximumLead || sources.size >= audioMaximumSources) stopAudio();
          const buffer = audioContext.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
          for (let channel = 0; channel < data.numberOfChannels; channel++) {
            data.copyTo(buffer.getChannelData(channel), { planeIndex: channel, format: 'f32-planar' });
          }
          const source = audioContext.createBufferSource(); source.buffer = buffer; source.connect(audioContext.destination);
          source.onended = () => sources.delete(source);
          // Append continuously while prior sound is queued. Reapplying a
          // minimum lead to every packet inserts gaps on small late arrivals.
          const start = sources.size && nextAudio >= now ? nextAudio : now + audioStartLead;
          source.start(start); nextAudio = start + buffer.duration;
          sources.set(source, nextAudio);
        }
      } finally { data.close(); }
    } });
  // Opus pre-skip can shift output timestamps. Return the exact native packet
  // timestamp as its input leaves the bounded decoder queue, not AudioData's
  // adjusted timestamp (which is not a valid native ACK).
  audio.addEventListener('dequeue', () => { if (mine === generation && epoch === audioGeneration) drainAudioAcks(); });
  try { audio.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2, description: audioConfig }); }
  catch { audioUnavailable(); }
}
$('audio').addEventListener('click', async () => {
  if (viewOnly && !windowAudioAllowed || mediaSwitching || !authenticated || !header) return;
  if (mediaMode === 'webrtc') {
    const mine = generation, attempt = ++playbackAttempt;
    const updateButton = () => {
      setRailLabel('audio', audioLabel(muted ? 'off' : 'on'));

      $('audio').setAttribute('aria-pressed', String(!muted));
      if(windowAudioAllowed) $('status').textContent=streamingStatus();
    };
    muted = !muted; rtcDisplay.muted = muted; action(muted ? 11 : 10);
    updateButton();
    if (!muted) try { await rtcDisplay.play(); } catch {
      if (mine !== generation || attempt !== playbackAttempt || !authenticated) return;
      muted = true; rtcDisplay.muted = true; action(11);
      $('error').textContent = 'Audio could not start. Tap Audio off to try again.';
    }
    if (mine !== generation || attempt !== playbackAttempt || !authenticated) return;
    updateButton(); return;
  }
  if (!('AudioDecoder' in window)) { $('error').textContent = 'WebCodecs Opus audio is unavailable in this browser. Video still works.'; return; }
  if (!muted) { muted = true; stopAudio(); drainAudioAcks(true); action(11); }
  else {
    const mine = generation;
    try {
      audioContext ||= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      await audioContext.resume();
      if (mine !== generation || !authenticated) return;
      muted = false; configureAudio(); if (!muted) action(10);
    } catch { $('error').textContent = 'Audio could not start. Check browser playback permissions.'; return; }
  }
  if (!$('audio').disabled) setRailLabel('audio', audioLabel(muted ? 'off' : 'on')); $('audio').setAttribute('aria-pressed', String(!muted));
  if(windowAudioAllowed) $('status').textContent=streamingStatus();

});
function updatePause() {
  qualityResumeReady = false;
  qualityFeedback?.reset();
  updateArrowAvailability();
  if (mediaSwitching || !authenticated || !header || ws?.readyState !== WebSocket.OPEN) return;
  if (!away() && !paused && resumePendingMedia?.()) return;
  releaseTouches(); stopAudio();
  if (paused || away()) hideKeyboard();
  suspendDecoder();
  if (!away() && !paused) video?.resume();
  ws.send(away() ? 'suspend' : 'resume');
  action(paused || away() ? 7 : 8);
  if (away()) resumeDeadline ||= performance.now() + BROWSER_RESUME_MS;
  else resumeDeadline = 0;
  // A resumed socket can receive its cached header while the host session is
  // still suspended. Its initial mute command is then deliberately ignored.
  // Reapply audio intent after resume for both transports; a WebCodecs page
  // may enable capture only with prior consent and a running audio context.
  if (!away()) action(muted || paused || (mediaMode !== 'webrtc' && audioContext?.state !== 'running') ? 11 : 10);
  if (mediaMode === 'webrtc') {
    const mine = generation, attempt = ++playbackAttempt;
    if (away() || paused) { rtcDisplay.muted = true; rtcDisplay.pause?.(); }
    else { rtcDisplay.muted = muted; void rtcDisplay.play?.().catch(() => {
      if (mine === generation && attempt === playbackAttempt && authenticated) {
        $('error').textContent = 'Tap Resume to restart browser playback.';
      }
    }); }
  }
  if (mediaMode !== 'webrtc' && !away() && !muted && audioContext?.state !== 'running') {
    // Mobile browsers may suspend audio independently of the video connection.
    // Ask for a fresh tap instead of showing an inaccurate "Audio on" state.
    muted = true; action(11); setRailLabel('audio', audioLabel('off'));
    $('audio').setAttribute('aria-label', audioLabel('off')); $('audio').setAttribute('aria-pressed', 'false');
  }
  if (!away() && !paused) configureAudio();
  // Resume must reach the host before a saved setting: suspended sessions
  // deliberately ignore quality changes. Never replay a saved input action.
  qualityResumeReady = !away() && !paused;
  restoreVideoPreference(); updateArrowAvailability();
  $('status').textContent = away() ? 'Paused while away' : paused ? 'Video paused' : 'Resuming…';
}
$('pause').addEventListener('click', () => {
  paused = !paused; updatePause();
  setRailLabel('pause', paused ? 'Resume video' : 'Pause video'); $('pause').setAttribute('aria-pressed', String(paused));
  $('pause').setAttribute('aria-label', paused ? 'Resume video' : 'Pause video');
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(connectionTimer);
  updatePause();
  if (!away()) void resumeSession();
});
for (const name of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged']) rtcDisplay.addEventListener(name, () => { updatePause(); if (!away()) void resumeSession(); });
window.addEventListener('blur', releaseTouches);
window.addEventListener('pagehide', () => {
  releaseTouches(); stopAudio(); clearTimeout(connectionTimer);
  suspendDecoder();
  if (authenticated && ws?.readyState === WebSocket.OPEN) ws.send('suspend');
  ws?.close(4001, 'Page suspended');
});
window.addEventListener('pageshow', () => { updatePause(); void resumeSession(); });
void resumeSession();
if (pairedAppLaunch) {
  void import('./computer-link.mjs').then(({ requestFromPairedApp }) => requestFromPairedApp(remembered))
    .catch(() => remembered.status());
} else void remembered.status();
$('touch').addEventListener('click', () => {
  if (viewOnly) return;
  releaseTouches(); touchEnabled = !touchEnabled; updateArrowAvailability();
  if (!touchEnabled) hideKeyboard();
  setRailLabel('touch', touchEnabled ? 'Touch on' : 'Touch off'); $('touch').setAttribute('aria-pressed', String(touchEnabled));
});
function point(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * canvas.width / rect.width, y: (event.clientY - rect.top) * canvas.height / rect.height };
}
canvas.addEventListener('pointerdown', (event) => {
  if (trackpadMode) {
    if (!canSendPointer() || event.button !== 0) return;
    event.preventDefault(); canvas.setPointerCapture(event.pointerId); trackpad.down(event); return;
  }
  if (!canSendPointer() || pointers.size >= 10 || event.button !== 0) return;
  flushPointerMove();
  event.preventDefault();
  if (event.pointerType === 'mouse' && !keyboardOpen && canSendKeys()) canvas.focus({ preventScroll: true });
  const used = new Set([...pointers.values()].map((p) => p.id));
  let id = 0; while (used.has(id)) id++;
  const p = { ...point(event), id, clientX: event.clientX, clientY: event.clientY, touch: event.pointerType === 'touch', sent: false };
  pointers.set(event.pointerId, p); canvas.setPointerCapture(event.pointerId);
  if (p.touch) {
    const center = touchCenter();
    if (center.count === 1) {
      directFingerScroll.reset();
      touchGesture = { start: center, last: center, scrolling: false, multiple: false };
      if (selectDrag) sendContact(p, 0);
    } else {
      directFingerScroll.reset();
      cancelSentTouches();
      touchGesture.multiple = true; touchGesture.scrolling = true; touchGesture.last = center;
    }
  } else sendContact(p, [...pointers.values()].some((item) => item.sent) ? 5 : 0);
});
canvas.addEventListener('pointermove', (event) => {
  if (trackpadMode) { if (canSendPointer()) { event.preventDefault(); trackpad.pointerMove(event); } return; }
  const previous = pointers.get(event.pointerId);
  if (!previous) {
    if (event.pointerType === 'mouse' && event.buttons === 0 && !pointers.size && canSendPointer()) {
      const { x, y } = point(event);
      // The existing trackpad framing uses zero scroll deltas for movement alone.
      queueHover(scrollPacket(x, y, canvas.width, canvas.height, 0, 0));
    }
    return;
  }
  event.preventDefault();
  const p = { ...previous, ...point(event), clientX: event.clientX, clientY: event.clientY }; pointers.set(event.pointerId, p);
  if (!p.touch) { if (p.sent) sendContact(p, 2); return; }
  if (!touchGesture) return;
  const center = touchCenter();
  // After a two-finger scroll, lifting one finger must not start a click/drag.
  if (touchGesture.multiple && center.count < 2) return;
  if (p.sent && !touchGesture.multiple) { sendContact(p, 2); return; }
  if (!touchGesture.scrolling && Math.hypot(center.clientX - touchGesture.start.clientX, center.clientY - touchGesture.start.clientY) < 8) return;
  touchGesture.scrolling = true;
  const delta = directFingerScroll.move(touchGesture.last.clientX - center.clientX, touchGesture.last.clientY - center.clientY);
  if (delta) send(scrollPacket(center.x, center.y, canvas.width, canvas.height, delta.dx, delta.dy));
  touchGesture.last = center;
});
canvas.addEventListener('pointerleave', (event) => {
  if (event.pointerType === 'mouse' && !trackpadMode && pendingPointerMove?.hover) pendingPointerMove = null;
});
for (const [name, actionCode] of [['pointerup', 1], ['pointercancel', 3], ['lostpointercapture', 3]]) {
  canvas.addEventListener(name, (event) => {
    if (trackpadMode) { event.preventDefault(); if (actionCode === 3) { if (trackpad.hasPointer(event.pointerId)) releaseTouches(); } else if (canSendPointer()) trackpad.up(event); return; }
    const p = pointers.get(event.pointerId); if (!p) return;
    if (actionCode === 3) { releaseTouches(); return; }
    event.preventDefault();
    if (p.sent) sendContact(p, [...pointers.values()].filter((item) => item.sent).length > 1 ? 6 : 1);
    else if (p.touch && touchGesture && !touchGesture.scrolling && !touchGesture.multiple) {
      sendContact(p, 0); sendContact(p, 1);
    }
    pointers.delete(event.pointerId);
    if (p.touch) directFingerScroll.reset();
    if (!touchCenter().count) touchGesture = null;
  });
}
function sendContact(point, action) {
  const accepted = send(touchPacket(action, point.id, point.x, point.y, canvas.width, canvas.height));
  if (accepted && action === 1 && !touchGesture?.multiple && !touchGesture?.scrolling)
    rememberTypingPoint({ ...point, width: canvas.width, height: canvas.height });
  point.sent = ![1, 3, 6].includes(action);
}
function cancelSentTouches() {
  const sent = [...pointers.values()].find((point) => point.sent);
  if (sent) send(touchPacket(3, sent.id, sent.x, sent.y, canvas.width, canvas.height));
  for (const point of pointers.values()) point.sent = false;
}
function touchCenter() {
  const points = [...pointers.values()].filter((point) => point.touch);
  const center = { x: 0, y: 0, clientX: 0, clientY: 0, count: points.length };
  for (const point of points) for (const axis of ['x', 'y', 'clientX', 'clientY']) center[axis] += point[axis] / points.length;
  return center;
}
canvas.addEventListener('wheel', (event) => {
  if (!canSendPointer()) return;
  event.preventDefault();
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  const delta = wheelScroll.move(event.deltaX * scale, event.deltaY * scale);
  if (!delta) return;
  if (trackpadMode) { trackpad.scroll(delta.dx, delta.dy); return; }
  flushPointerMove();
  const { x, y } = point(event);
  send(scrollPacket(x, y, canvas.width, canvas.height, delta.dx, delta.dy));
}, { passive: false });
canvas.addEventListener('contextmenu', (event) => { if (touchEnabled && !paused) event.preventDefault(); });
$('drag-mode').addEventListener('click', () => {
  if (viewOnly) return;
  if (trackpadMode) { if (canSendPointer()) trackpad.toggleDrag(); return; }
  releaseTouches(); selectDrag = !selectDrag;
  setRailLabel('drag-mode', selectDrag ? 'Select and drag' : 'Scroll gestures');
  $('drag-mode').setAttribute('aria-pressed', String(selectDrag));
});
if (trackpadPresent) $('trackpad-mode').addEventListener('click', () => {
  if (!canSendPointer()) return;
  releaseTouches(); hideKeyboard(); setControlTray(); trackpadMode = !trackpadMode; fitCanvas();
  if (trackpadMode) canvas.focus();
});
canvas.addEventListener('keydown', event => {
  if (!trackpadMode || !canSendPointer() || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  const step = event.shiftKey ? 48 : 16;
  const directions = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if (directions[event.key]) { event.preventDefault(); trackpad.move(...directions[event.key]); }
  else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!event.repeat) trackpad.click(); }
  else if (event.key === 'PageUp' || event.key === 'PageDown') { event.preventDefault(); trackpad.scroll(0, event.key === 'PageUp' ? -80 : 80); }
});
$('secondary-click').addEventListener('click', () => {
  if (!pointerButtonsSupported || !trackpadMode || !canSendPointer()) return;
  const point = trackpad.position(); if (!point) return;
  releaseTouches(); send(secondaryClickPacket(point.x, point.y, canvas.width, canvas.height));
});
$('disconnect').addEventListener('click', () => {
  releaseTouches();
  if (typeof window.confirm !== 'function') {
    $('error').textContent = 'This browser could not show the stop confirmation. Use Stop sharing on the host instead.'; return;
  }
  if (window.confirm('Stop sharing this desktop?\nThis ends video, audio and remote control for this session. Reconnect from a remembered browser or with a new invitation.'))
    disconnect({ stopSession: true });
});
function showFullscreenHelp(category, message) {
  const help = $('fullscreen-help');
  help.dataset.category = category;
  help.textContent = message;
  help.hidden = false;
  fitCanvas();
}
$('fullscreen').addEventListener('click', async () => {
  const attempt = ++fullscreenAttempt, mine = generation;
  const help = $('fullscreen-help');
  help.hidden = true;
  delete help.dataset.category;
  const panel = $('stream-panel'), exiting = Boolean(document.fullscreenElement);
  // The request can consume activation before the promise settles.
  const activated = navigator.userActivation?.isActive;
  try {
    if (exiting) { await document.exitFullscreen(); return; }
    if (typeof panel.requestFullscreen !== 'function') {
      showFullscreenHelp('unsupported', 'This browser does not support full screen here. You can keep watching in this view.');
      return;
    }
    if (document.fullscreenEnabled === false) {
      showFullscreenHelp('blocked', 'Full screen is blocked for this page. Open the receiver in a regular browser tab and try again.');
      return;
    }
    await panel.requestFullscreen();
    if (mine !== generation || attempt !== fullscreenAttempt || !document.fullscreenElement) return;
  } catch (error) {
    if (mine !== generation || attempt !== fullscreenAttempt) return;
    if (exiting) {
      showFullscreenHelp('exit-failed', 'Could not exit full screen. Use Esc or your browser’s full screen control.');
    } else if (activated === false) {
      showFullscreenHelp('activation', 'Click or tap Full screen directly in the receiver to try again.');
    } else if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
      showFullscreenHelp('blocked', 'Full screen is blocked for this page. Open the receiver in a regular browser tab and try again.');
    } else {
      showFullscreenHelp('request-failed', 'Could not open full screen. Try again, or keep watching in this view.');
    }
    return;
  }
  try {
    if (!screen.orientation?.lock) throw new Error('Orientation lock unavailable');
    // Request landscape even when already sideways, allowing either landscape
    // direction while keeping fullscreen playback out of portrait mode.
    await screen.orientation.lock('landscape');
    if (!document.fullscreenElement) unlockOrientation();
  } catch {
    if (mine === generation && attempt === fullscreenAttempt && document.fullscreenElement && innerHeight > innerWidth) {
      showFullscreenHelp('orientation', 'This browser could not rotate automatically. Turn your phone sideways for landscape.');
    }
  }
});
function unlockOrientation() {
  try { screen.orientation?.unlock?.(); } catch { /* Orientation API is optional. */ }
}
function setControlTray(name = null, focus = false) {
  clipboardTools?.reset();
  releaseTouches();
  if (name) hideKeyboard();
  const previous = openControlTray;
  openControlTray = name;
  if (name === 'shortcuts') loadShortcutEditor();
  for (const tray of controlTrays) {
    const expanded = tray.trigger === name;
    $(tray.panel).hidden = !expanded;
    $(tray.trigger).setAttribute('aria-expanded', String(expanded));
  }
  fitCanvas();
  if (focus) {
    const tray = controlTrays.find((item) => item.trigger === name);
    $(tray?.first || name || previous)?.focus();
  }
}
for (const { trigger } of controlTrays) {
  $(trigger).addEventListener('click', () => {
    if (['arrows', 'shortcuts'].includes(trigger) && !canSendKeys()) return;
    setControlTray(openControlTray === trigger ? null : trigger, true);
  });
}
function setControlsVisible(visible) {
  if (!visible) hideKeyboard();
  setControlTray();
  document.body.classList.toggle('controls-hidden', !visible);
  $('show-controls').hidden = visible;
  fitCanvas();
  (visible ? $('hide-controls') : $('show-controls')).focus();
}
if (windowChooserPresent) $('close-window-choices').addEventListener('click',()=>setControlTray(null,true));
$('hide-controls').addEventListener('click', () => setControlsVisible(false));
$('show-controls').addEventListener('click', () => setControlsVisible(true));
let lastInputMapping;
function fitCanvas() {
  $('control-panels').hidden = !(keyboardOpen || openControlTray || trackpadMode || !$('fullscreen-help').hidden);
  const panel = $('stream-panel'), viewport = $('receiver-viewport'), padding = getComputedStyle(viewport);
  const fullHeight = viewport.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom);
  const fullWidth = viewport.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight);
  const besideChoice = typingViewPresent && keyboardOpen && fullWidth >= 640 && fullWidth > fullHeight * 1.15;
  const besideActive = besideChoice && typingBeside && fullHeight >= 240;
  document.body.classList.toggle('typing-side-available', besideChoice);
  document.body.classList.toggle('typing-beside', besideActive);
  if (typingViewPresent) {
    $('typing-layout').hidden = !besideChoice;
    $('typing-layout').setAttribute('aria-pressed', String(typingBeside));
    $('typing-zoom').setAttribute('aria-pressed', String(typingView.zoomEnabled()));
    $('typing-zoom').disabled = !typingView.hasTarget();
    $('floating-keyboard-slot').hidden = !besideActive;
    $('typing-layout-help').hidden = !(besideChoice && typingBeside && !besideActive);
    if (keyboardOpen && autoFeedback && keyboardStartHeight - (window.visualViewport?.height || window.innerHeight) > 80)
      autoFeedback.hidden = true;
  }
  panel.classList.toggle('controls-reserved', document.body.classList.contains('controls-hidden')
    && needsControlsRow(canvas.width, canvas.height, fullWidth, fullHeight));
  const stage = $('stage');
  document.body.classList.toggle('view-navigation', viewNavigationActive());
  document.body.classList.toggle('shortcuts-open', openControlTray === 'shortcuts');
  document.body.classList.toggle('window-choices-open', openControlTray === 'choose-window');
  document.body.classList.toggle('options-open', openControlTray === 'more');
  stage.tabIndex = viewNavigationActive() ? 0 : -1;
  if (viewNavigationActive()) { stage.setAttribute('role', 'group'); stage.setAttribute('aria-label', 'Move the local view'); stage.setAttribute('aria-describedby', 'view-help'); }
  else { stage.removeAttribute('role'); stage.removeAttribute('aria-label'); stage.removeAttribute('aria-describedby'); }
  const size = fitDisplay(canvas.width, canvas.height, stage.clientWidth, stage.clientHeight);
  canvas.style.width = `${size.width}px`; canvas.style.height = `${size.height}px`;
  rtcDisplay.style.width = `${size.width}px`; rtcDisplay.style.height = `${size.height}px`;
  const imageSize = `${canvas.width}x${canvas.height}`;
  if (viewImageSize !== imageSize) { typingView.reset({ restoreView: false }); desktopView.reset(); viewImageSize = imageSize; }
  const viewGeometry = { width: stage.clientWidth, height: stage.clientHeight, contentWidth: size.width, contentHeight: size.height };
  desktopView.setGeometry(viewGeometry);
  if (typingViewPresent) typingView.layout(viewGeometry);
  // ResizeObserver can repeat a layout that is already fitted. Keep a click
  // paired across that no-op; cancel contacts only when its mapping changes.
  // Paired keyboard keys/composition remain intact during keyboard resizing.
  const bounds = stage.getBoundingClientRect(), view = desktopView.state();
  const inputMapping = [canvas.width, canvas.height, bounds.left, bounds.top,
    viewGeometry.width, viewGeometry.height, size.width, size.height, view.scale, view.x, view.y];
  if (!lastInputMapping || inputMapping.some((value, index) => value !== lastInputMapping[index]))
    releaseTouches(false);
  lastInputMapping = inputMapping;
  updateArrowAvailability();
  if ($('view-scroll-hint')) $('view-scroll-hint').hidden = true;
  if ($('view-scroll-hint')) $('view-scroll-hint').hidden = !viewNavigationActive() || $('control-panels').scrollHeight <= $('control-panels').clientHeight + 1;
  if ($('shortcut-scroll-hint')) {
    const cue = $('shortcut-scroll-hint'), scroller = $('control-panels');
    cue.hidden = true; cue.hidden = openControlTray !== 'shortcuts' || scroller.scrollHeight <= scroller.clientHeight + 1;
    document.documentElement.style.setProperty('--shortcut-heading-clearance', `${($('shortcut-heading')?.offsetHeight || 48) + 12}px`);
  }
  const controls = $('primary-controls'), hint = $('rail-scroll-hint');
  if ($('options-scroll-hint')) {
    const cue = $('options-scroll-hint'), scroller = $('control-panels');
    cue.hidden = true; cue.hidden = openControlTray !== 'more' || scroller.scrollHeight <= scroller.clientHeight + 1;
    document.documentElement.style.setProperty('--options-heading-clearance', `${($('options-heading')?.offsetHeight || 48) + 12}px`);
  }
  if ($('window-choice-scroll-hint')) {
    const cue=$('window-choice-scroll-hint'),scroller=$('control-panels');
    cue.hidden=true;cue.hidden=openControlTray!=='choose-window'||scroller.scrollHeight<=scroller.clientHeight+1;
    document.documentElement.style.setProperty('--window-choice-clearance', `${($('window-choice-heading')?.offsetHeight||48)+12}px`);
  }
  hint.hidden = true;
  hint.hidden = !(controls.scrollHeight > controls.clientHeight + 1);
}
// Fitting writes the observed stage's layout. Schedule it outside observer
// delivery so WebKit can finish the current resize without a delivery loop.
// Coalesce notifications and read the latest geometry in the next frame.
let stageFitQueued = false;
new ResizeObserver(() => {
  if (stageFitQueued) return;
  stageFitQueued = true;
  requestAnimationFrame(() => { stageFitQueued = false; fitVisualViewport(); });
}).observe($('stage'));
// Mobile browsers can resize only the visual viewport when the soft keyboard
// opens. Fit the receiver to the visible area without releasing paired keys.
const visualViewport = window.visualViewport;
function fitVisualViewport() {
  // Do not counteract browser pinch zoom by fitting back to its smaller view.
  if (visualViewport?.height > 0 && (!visualViewport.scale || Math.abs(visualViewport.scale - 1) < .01)) {
    const zoom = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    document.documentElement?.style?.setProperty?.('--receiver-height', `${visualViewport.height / zoom}px`);
    document.documentElement?.style?.setProperty?.('--receiver-top', `${Math.max(0, visualViewport.offsetTop || 0) / zoom}px`);
  }
  fitCanvas();
  // The compact field is already inside the fitted viewport. scrollIntoView
  // here can pan Android's visual viewport and hide the video on each key.
}
visualViewport?.addEventListener('resize', fitVisualViewport);
visualViewport?.addEventListener('scroll', fitVisualViewport);
if (visualViewport) fitVisualViewport();
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) {
    fullscreenAttempt++; unlockOrientation();
    const help = $('fullscreen-help');
    help.hidden = true;
    delete help.dataset.category;
  }
  setRailLabel('fullscreen', document.fullscreenElement ? 'Exit full screen' : 'Full screen');
  fitVisualViewport();
});
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') {
  releaseTouches();
  if (keyboardOpen) { hideKeyboard(); fitCanvas(); $('keyboard').focus(); }
  if (openControlTray) setControlTray(null, true);
  if (document.body.classList.contains('controls-hidden')) setControlsVisible(true);
} });
for (const [id, code] of [['volume-down', 0], ['volume-up', 1], ['minimize', 3], ['maximize', 4]]) {
  const button = $(id);
  button.addEventListener('click', () => action(code));
  if (code > 1) continue;
  button.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    button.setPointerCapture(event.pointerId);
    repeatTimer = setTimeout(() => { action(code); repeatInterval = setInterval(() => action(code), 100); }, 450);
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) button.addEventListener(name, () => { clearTimeout(repeatTimer); clearInterval(repeatInterval); });
}

function joinInvitation(key) {
  if (key && supported && !ws) {
    $('session-key').value = key;
    $('join-form').requestSubmit();
  }
}
// Camera/browser links can reuse this document with a fragment-only navigation.
// Always scrub the invitation, without replacing an already connected viewer.
window.addEventListener('hashchange', () => joinInvitation(takeJoinFragment()));
joinInvitation(scannedKey);
scannedKey = null;
