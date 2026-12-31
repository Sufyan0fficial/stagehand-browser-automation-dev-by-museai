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
  saveGlobalInstruction: (data) =>
    ipcRenderer.invoke("save-global-instruction", data),
  saveProfileFields: (data) => ipcRenderer.invoke("save-profile-fields", data),
  saveGeminiSettings: (data) => ipcRenderer.invoke("save-gemini-settings", data),
  addGeminiKey: (data) => ipcRenderer.invoke("add-gemini-key", data),
  removeGeminiKey: (data) => ipcRenderer.invoke("remove-gemini-key", data),
  runAgent: (data) => ipcRenderer.invoke("run-agent", data),
  replayWorkflow: (data) => ipcRenderer.invoke("replay-workflow", data),
  deleteWorkflow: (data) => ipcRenderer.invoke("delete-workflow", data),
  clearLocatorCache: () => ipcRenderer.invoke("clear-locator-cache"),
  stopAgent: () => ipcRenderer.invoke("stop-agent"),
  resumeAgent: () => ipcRenderer.invoke("resume-agent"),
  onAgentLog: (cb) => ipcRenderer.on("agent-log", (_e, p) => cb(p)),
  onAgentState: (cb) => ipcRenderer.on("agent-state", (_e, p) => cb(p)),
  onAgentDone: (cb) => ipcRenderer.on("agent-done", (_e, p) => cb(p)),
  onBatchProgress: (cb) => ipcRenderer.on("batch-progress", (_e, p) => cb(p)),
});
