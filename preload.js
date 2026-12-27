const { contextBridge, ipcRenderer, webUtils } = require("electron");
// 预加载在隔离世界内直接观察浏览器分发，不接收页面构造的事件、坐标或“已阅读”标志。
const version = "338/e5175";
const wording = "选择重建仅授权建立本库的本地索引。授权保存后，即使退出，重开本库并通过复核也会自动续建。向模型发送内容仍须逐次授权。";
const bindings = new Map();
let pressed;

function controls(entry) {
  const settings = entry === "settingsRebuild";
  if (!settings && entry !== "searchRebuild") return;
  const parent = settings ? "#body > .settings > .setcard" :
    "#overlay > .cover > .dialog.form-search[aria-modal=true] > #indexState";
  const name = settings ? "primary" : "indexAction";
  const matches = document.querySelectorAll(parent + " > .row.rebuild-control > small.grow#" + entry);
  if (matches.length !== 1 || document.querySelectorAll("#" + entry).length !== 1) return;
  const text = matches[0], button = text.nextElementSibling;
  if (text.parentElement.children.length !== 2 || text.textContent !== wording ||
      text.childNodes.length !== 1 || text.firstChild.nodeType !== Node.TEXT_NODE ||
      !button?.matches('button.' + name + '[data-a="rebuildIndex"]') ||
      button.getAttribute("aria-describedby") !== entry || button.childElementCount ||
      button.textContent !== "重建索引" || button.form) return;
  return { text, button };
}

function visible(node) {
  if (!node.isConnected || node.closest('[hidden],[inert],[aria-hidden=true],[aria-disabled=true]') ||
      !node.checkVisibility({ opacityProperty:true, visibilityProperty:true, contentVisibilityAuto:true }))
    return false;
  for (let a=node; a; a=a.parentElement) {
    const css=getComputedStyle(a);
    if (css.opacity !== "1" || css.visibility !== "visible" || css.filter !== "none") return false;
  }
  const style = getComputedStyle(node);
  if (!(parseFloat(style.fontSize) > 0) || style.color === "rgba(0, 0, 0, 0)" ||
      style.webkitTextFillColor === "rgba(0, 0, 0, 0)") return false;
  // 用每一行实际文字的落点核对裁剪和遮挡；仅有外框或当前焦点不足为证。
  const range = document.createRange();
  range.selectNodeContents(node);
  const rects = Array.from(range.getClientRects());
  return rects.length > 0 && rects.every(r => {
    if (!(r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
          r.right <= innerWidth && r.bottom <= innerHeight)) return false;
    const y = r.top + r.height / 2;
    for (let x = r.left + 1; x < r.right; x += 4)
      if (document.elementFromPoint(x,y) !== node) return false;
    return document.elementFromPoint(r.right - 1,y) === node;
  });
}

function matchesView(v, event) {
  const pair = controls(v.entry);
  return bindings.get(v.entry) === v && document.visibilityState === "visible" &&
    pair?.button === v.button && pair.text === v.text && event.isTrusted &&
    event.target === v.button && event.composedPath()[0] === v.button &&
    !event.defaultPrevented && !v.button.matches(":disabled") &&
    visible(v.button) && visible(v.text);
}

// 只有浏览器仍在分发原事件且原页面处理函数尚未返回时才能发送。桥接函数被保存也会失效。
function dispatch(view, valid, consume, send) {
  let live = true;
  try {
    view.receive(session => {
      if (!live) throw Error("重建动作已过期");
      live = false;
      if (session !== view.session || !valid() || !consume()) throw Error("重建入口已变化");
      return send();
    });
  } finally { live = false; }
}

function bindRebuild(entry, session, receive) {
  if (!process.isMainFrame || !process.contextIsolated || !process.sandboxed ||
      !session || typeof session !== "string" || typeof receive !== "function") return;
  const pair = controls(entry);
  if (!pair) return;
  const view = { ...pair, entry, session, receive };
  bindings.set(entry, view);
  // 准备答复只归原节点。未就绪的点击不排队，失答不补发。
  ipcRenderer.invoke("local-rebuild-prepare", entry, session).then(request => {
    if (bindings.get(entry) !== view || !view.button.isConnected) return;
    if (typeof request === "string" && request) view.request = request;
    else view.failed = true;
  }).catch(() => { view.failed = true; });
}
function down(e) {
  pressed = undefined;
  if (!e.isTrusted || e.defaultPrevented ||
      (e.type === "pointerdown" ? e.button !== 0 || !e.isPrimary :
        (e.key !== "Enter" && e.key !== " ") || e.repeat || e.isComposing ||
        e.altKey || e.metaKey || e.ctrlKey || document.activeElement !== e.target)) return;
  for (const view of bindings.values()) {
    if (e.target === view.button)
      pressed = { view, start:e, ready:!!view.request && matchesView(view,e) };
  }
}
window.addEventListener("pointerdown", down, true);
window.addEventListener("keydown", down, true);
window.addEventListener("keyup", e => {
  // 空格的原生点击在抬键后，回车在按下时。两者都只以随后的真实 click 发出一次。
  if (pressed?.start.type !== "keydown") return;
  if (e.isTrusted && e.key === " " && pressed.start.key === " " && e.target === pressed.view.button)
    pressed.release = e;
  else pressed = undefined;
}, true);
for (const type of ["blur","pointercancel","pagehide","visibilitychange"])
  window.addEventListener(type, e => {
    if (type !== "blur" || e.target === window || e.target === pressed?.view.button) pressed = undefined;
    if (type === "pagehide") bindings.clear();
  }, true);
window.addEventListener("click", e => {
  const p = pressed;
  pressed = undefined;
  if (!p || !e.isTrusted || e.button !== 0 || p.start.defaultPrevented) return;
  const v = p.view;
  if (p.start.type === "pointerdown") {
    if (e.detail < 1 || e.pointerId !== p.start.pointerId) return;
  } else if (e.detail !== 0 || document.activeElement !== v.button ||
      (p.start.key === " " && (!p.release || p.release.defaultPrevented))) return;
  const valid = () => e.currentTarget === window && e.eventPhase === Event.CAPTURING_PHASE && matchesView(v,e);
  if (bindings.get(v.entry) !== v || e.target !== v.button) return;
  if (!p.ready || !valid()) {
    // 已结算的准备失败才可请求重新准备。在途不排队，本次点击仍不给提交函数。
    v.receive(null, v.failed === true && valid());
    return;
  }
  dispatch(v, valid, () => bindings.delete(v.entry),
    () => ipcRenderer.invoke("local-rebuild-activate", v.entry, v.session, v.request, version));
}, true);

contextBridge.exposeInMainWorld("desktop", {
  bindRebuild,
  models: (cmd, arg, session) =>
    ipcRenderer.invoke("models", cmd, arg, session),
  win: process.platform === "win32",
  request: (cmd, arg, session) =>
    cmd === "revokeIndex" ? Promise.reject(Error("无此用户操作")) :
    cmd === "rebuildIndex" ? Promise.reject(Error("请从当前重建入口操作")) :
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
