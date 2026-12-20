const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getState: () => ipcRenderer.invoke("get-state"),
  saveCredentials: (data) => ipcRenderer.invoke("save-credentials", data),
  saveLocation: (data) => ipcRenderer.invoke("save-location", data),
  savePageUrl: (data) => ipcRenderer.invoke("save-page-url", data),
  saveLlm: (data) => ipcRenderer.invoke("save-llm", data),
  setupProfile: (data) => ipcRenderer.invoke("setup-profile", data),
  startProfile: (data) => ipcRenderer.invoke("start-profile", data),
  openUrlInProfile: (data) => ipcRenderer.invoke("open-url-in-profile", data),
  setApproval: (data) => ipcRenderer.invoke("set-approval", data),
  onLog: (cb) => ipcRenderer.on("log", (_e, payload) => cb(payload)),
});
