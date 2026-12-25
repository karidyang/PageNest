const { contextBridge, ipcRenderer, webUtils } = require("electron");
contextBridge.exposeInMainWorld("desktop", {
  models: (cmd, arg, session) =>
    ipcRenderer.invoke("models", cmd, arg, session),
  win: process.platform === "win32",
  request: (cmd, arg, session) =>
    cmd === "describe"
      ? Promise.reject(Error("请通过文件选择器添加文件"))
      : ipcRenderer.invoke("library", cmd, arg, session),
  inspect: (file, session) =>
    ipcRenderer.invoke(
      "library",
      "describe",
      webUtils.getPathForFile(file),
      session,
    ),
  indexDisabled: (fn) =>
    ipcRenderer.on("indexDisabled", (_, stamp) => fn(stamp)),
  progress: (fn) => ipcRenderer.on("progress", (_, s) => fn(s)),
  migration: (fn) =>
    ipcRenderer.on("migration", (_, token, state) => fn(token, state)),
  cancelMigration: (token) => ipcRenderer.send("cancelMigration", token),
  cancel: (session) => ipcRenderer.send("cancel", session),
  dirty: (v, session) => ipcRenderer.send("dirty", v, session),
});
