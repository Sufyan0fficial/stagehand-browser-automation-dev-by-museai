const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getState: () => ipcRenderer.invoke("get-state"),
  openProfile: (data) => ipcRenderer.invoke("open-profile", data),
  removeProfile: (data) => ipcRenderer.invoke("remove-profile", data),
  restoreProfiles: () => ipcRenderer.invoke("restore-profiles"),
});
