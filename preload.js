const { contextBridge, ipcRenderer, webUtils } = require("electron");
contextBridge.exposeInMainWorld("desktop", {
  models: (cmd, arg) => ipcRenderer.invoke("models", cmd, arg),
  win: process.platform === "win32",
  request: (cmd, arg) =>
    cmd === "describe"
      ? Promise.reject(Error("请通过文件选择器添加文件"))
      : ipcRenderer.invoke("library", cmd, arg),
  inspect: (file) =>
    ipcRenderer.invoke("library", "describe", webUtils.getPathForFile(file)),
  indexDisabled: (fn) =>
    ipcRenderer.on("indexDisabled", (_, stamp) => fn(stamp)),
  progress: (fn) => ipcRenderer.on("progress", (_, s) => fn(s)),
  migration: (fn) =>
    ipcRenderer.on("migration", (_, token, state) => fn(token, state)),
  cancelMigration: (token) => ipcRenderer.send("cancelMigration", token),
  cancel: () => ipcRenderer.send("cancel"),
  dirty: (v) => ipcRenderer.send("dirty", v),
});
