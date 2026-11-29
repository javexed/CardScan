const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('cardscanDesktop', {
  hardware: (ollamaUrl) => ipcRenderer.invoke('hardware', ollamaUrl),
})
contextBridge.exposeInMainWorld('cardscanSetup', {
  check: () => ipcRenderer.invoke('setup:check'),
  pull: (model) => ipcRenderer.invoke('setup:pull', model),
  launch: (model) => ipcRenderer.invoke('setup:launch', model),
  installOllama: () => ipcRenderer.invoke('setup:install-ollama'),
  onInstallProgress: (cb) => ipcRenderer.on('setup:install-progress', (_e, p) => cb(p)),
  openOllama: () => ipcRenderer.invoke('setup:open-ollama'),
  onProgress: (cb) => ipcRenderer.on('setup:progress', (_e, p) => cb(p)),
})
