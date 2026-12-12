const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("webglowDesktop", Object.freeze({
  requestMicrophoneAccess: () => ipcRenderer.invoke("webglow:request-microphone"),
  getMicrophoneAccessStatus: () => ipcRenderer.invoke("webglow:microphone-status"),
  writeClipboardText: (text) => ipcRenderer.invoke("webglow:write-clipboard", String(text)),
}));
