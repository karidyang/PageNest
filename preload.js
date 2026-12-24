const { contextBridge, ipcRenderer, webUtils } = require("electron");
contextBridge.exposeInMainWorld("desktop", {
  win: process.platform === "win32",
  request: (cmd, arg) =>
    cmd === "describe"
      ? Promise.reject(Error("请通过文件选择器添加文件"))
      : ipcRenderer.invoke("library", cmd, arg),
  inspect: (file) =>
    ipcRenderer.invoke("library", "describe", webUtils.getPathForFile(file)),
  progress: (fn) => ipcRenderer.on("progress", (_, s) => fn(s)),
  cancel: () => ipcRenderer.send("cancel"),
  dirty: (v) => ipcRenderer.send("dirty", v),
});
