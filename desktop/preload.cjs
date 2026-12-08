const { contextBridge, ipcRenderer } = require('electron');
// No general IPC, filesystem, shell or URL-opening primitive enters the page.
contextBridge.exposeInMainWorld('dskcpyHost', Object.freeze({
  trustedList: () => ipcRenderer.invoke('host:trusted-list'),
  trustedAction: (action, id) => ipcRenderer.invoke('host:trusted-action', action, id),
  snapshot: () => ipcRenderer.invoke('host:snapshot'),
  start: videoProfile => ipcRenderer.invoke('host:start', videoProfile),
  setConnection: connection => ipcRenderer.invoke('host:connection', connection),
  selectUsbDevice: id => ipcRenderer.invoke('host:usb-device', id),
  setClipboardAllowed: allowed => ipcRenderer.invoke('host:clipboard-allowed', allowed),
  stop: () => ipcRenderer.invoke('host:stop'),
  refresh: () => ipcRenderer.invoke('host:refresh'),
  screenPermission: () => ipcRenderer.invoke('host:screen-permission'),
  controlPermission: () => ipcRenderer.invoke('host:control-permission'),
  revealMacApp: () => ipcRenderer.invoke('host:reveal-mac-app'),
  privateSetup: () => ipcRenderer.invoke('host:private-setup'),
  tailscale: () => ipcRenderer.invoke('host:tailscale'),
  copyInvitation: () => ipcRenderer.invoke('host:copy-invitation'),
  setOpenAtLogin: enabled => ipcRenderer.invoke('host:set-open-at-login', enabled),
  onChange: callback => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('host:changed', listener);
    return () => ipcRenderer.removeListener('host:changed', listener);
  },
}));
