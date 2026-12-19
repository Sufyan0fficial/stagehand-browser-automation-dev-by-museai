const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getState: () => ipcRenderer.invoke("get-state"),
  saveCredentials: (data) => ipcRenderer.invoke("save-credentials", data),
  saveLocation: (data) => ipcRenderer.invoke("save-location", data),
  saveLlm: (data) => ipcRenderer.invoke("save-llm", data),
  setupProfile: (dir) => ipcRenderer.invoke("setup-profile", dir),
  startProfile: (dir) => ipcRenderer.invoke("start-profile", dir),
  onLog: (cb) => ipcRenderer.on("log", (_e, payload) => cb(payload)),
});
