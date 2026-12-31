const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getState: () => ipcRenderer.invoke("get-state"),
  openProfile: (data) => ipcRenderer.invoke("open-profile", data),
  closeProfile: (data) => ipcRenderer.invoke("close-profile", data),
  batchOpen: (data) => ipcRenderer.invoke("batch-open", data),
  batchClose: (data) => ipcRenderer.invoke("batch-close", data),
  batchStop: () => ipcRenderer.invoke("batch-stop"),
  removeProfile: (data) => ipcRenderer.invoke("remove-profile", data),
  restoreProfile: (data) => ipcRenderer.invoke("restore-profile", data),
  restoreProfiles: () => ipcRenderer.invoke("restore-profiles"),
  saveProfileFields: (data) => ipcRenderer.invoke("save-profile-fields", data),
  savePiaCredentials: (data) => ipcRenderer.invoke("save-pia-credentials", data),
  clearPiaCredentials: () => ipcRenderer.invoke("clear-pia-credentials"),
  saveVpnLocation: (data) => ipcRenderer.invoke("save-vpn-location", data),
  connectProfile: (data) => ipcRenderer.invoke("connect-profile", data),
  stopConnect: () => ipcRenderer.invoke("stop-connect"),
  resumeConnect: () => ipcRenderer.invoke("resume-connect"),
  onLog: (cb) => ipcRenderer.on("app-log", (_e, p) => cb(p)),
  onBatchProgress: (cb) => ipcRenderer.on("batch-progress", (_e, p) => cb(p)),
  onConnectProgress: (cb) => ipcRenderer.on("connect-progress", (_e, p) => cb(p)),
});
