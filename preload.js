const { contextBridge, ipcRenderer, webUtils } = require("electron");
// 预加载在隔离世界内直接观察浏览器分发，不接收页面构造的事件、坐标或“已阅读”标志。
const version = "338/e5175";
const wording = "仅在本机离线建立搜索索引，重开自动续建；向 AI 发送内容仍需单独勾选。";
const settingsLabels = new Map([
  ["开启并建立索引", "clearAndRebuild"],
  ["清空并重建", "clearAndRebuild"],
  ["开启搜索索引", "rebuild"],
  ["重新建立索引", "rebuild"],
  ["更新索引", "refresh"],
  ["重建索引", "rebuild"],
]);
const searchLabels = new Map([
  ["开启并建立索引", "clearAndRebuild"],
  ["开启搜索索引", "rebuild"],
  ["重新建立索引", "rebuild"],
  ["更新索引", "refresh"],
  ["重建索引", "rebuild"],
]);
const bindings = new Map();
let pressed;

function controls(entry) {
  const settings = entry === "settingsRebuild";
  if (!settings && entry !== "searchRebuild") return;
  const labels = settings ? settingsLabels : searchLabels;
  const matches = settings
    ? document.querySelectorAll("#body > .settings > .setcard.privacy-card > small.privacy-auth#" + entry)
    : document.querySelectorAll("#overlay > .cover > .dialog.form-search[aria-modal=true] > #indexState > .row.rebuild-control > small.grow#" + entry);
  if (matches.length !== 1 || document.querySelectorAll("#" + entry).length !== 1) return;
  const text = matches[0];
  if (text.textContent !== wording || text.childNodes.length !== 1 ||
      text.firstChild.nodeType !== Node.TEXT_NODE) return;
  let buttons;
  if (settings) {
    const bar = text.previousElementSibling;
    if (!bar?.matches(".row.privacy-actions")) return;
    buttons = Array.from(bar.querySelectorAll(':scope > button[data-a="rebuildIndex"]'));
    if (buttons.length < 1 || buttons.length > 2) return;
  } else {
    const button = text.nextElementSibling;
    if (text.parentElement.children.length !== 2 || !button?.matches('button.indexAction[data-a="rebuildIndex"]')) return;
    buttons = [button];
  }
  const items = [];
  const seen = new Set();
  for (const button of buttons) {
    const intent = labels.get(button.textContent);
    if (!intent || seen.has(intent) ||
        button.getAttribute("aria-describedby") !== entry ||
        button.childElementCount || button.form) return;
    if (settings && !button.matches('button.primary[data-a="rebuildIndex"], button.outline[data-a="rebuildIndex"]')) return;
    seen.add(intent);
    items.push({ button, intent });
  }
  return { text, items };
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

function matchesView(v, target, event) {
  const pair = controls(v.entry);
  const current = pair?.items.find(item => item.button === target.button && item.intent === target.intent);
  return bindings.get(v.entry) === v && document.visibilityState === "visible" &&
    !!current && pair.text === v.text && event.isTrusted &&
    event.target === target.button && event.composedPath()[0] === target.button &&
    !event.defaultPrevented && !target.button.matches(":disabled") &&
    visible(target.button) && visible(v.text);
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
  if (!pair) {
    bindings.delete(entry);
    return;
  }
  const items = pair.items.map(item => ({ ...item, request: undefined, failed: false }));
  const view = { text: pair.text, items, entry, session, receive };
  bindings.set(entry, view);
  // 准备答复只归原节点。未就绪的点击不排队，失答不补发。
  for (const item of items) {
    ipcRenderer.invoke("local-rebuild-prepare", entry, session, item.intent).then(request => {
      if (bindings.get(entry) !== view || !item.button.isConnected) return;
      if (typeof request === "string" && request) item.request = request;
      else item.failed = true;
    }).catch(() => { item.failed = true; });
  }
}
function down(e) {
  pressed = undefined;
  if (!e.isTrusted || e.defaultPrevented ||
      (e.type === "pointerdown" ? e.button !== 0 || !e.isPrimary :
        (e.key !== "Enter" && e.key !== " ") || e.repeat || e.isComposing ||
        e.altKey || e.metaKey || e.ctrlKey || document.activeElement !== e.target)) return;
  for (const view of bindings.values()) {
    const item = view.items.find(x => x.button === e.target);
    if (item)
      pressed = { view, item, start: e, ready: !!item.request && matchesView(view, item, e) };
  }
}
window.addEventListener("pointerdown", down, true);
window.addEventListener("keydown", down, true);
window.addEventListener("keyup", e => {
  // 空格的原生点击在抬键后，回车在按下时。两者都只以随后的真实 click 发出一次。
  if (pressed?.start.type !== "keydown") return;
  if (e.isTrusted && e.key === " " && pressed.start.key === " " && e.target === pressed.item.button)
    pressed.release = e;
  else pressed = undefined;
}, true);
for (const type of ["blur","pointercancel","pagehide","visibilitychange"])
  window.addEventListener(type, e => {
    if (type !== "blur" || e.target === window || e.target === pressed?.item.button) pressed = undefined;
    if (type === "pagehide") bindings.clear();
  }, true);
window.addEventListener("click", e => {
  const p = pressed;
  pressed = undefined;
  if (!p || !e.isTrusted || e.button !== 0 || p.start.defaultPrevented) return;
  const v = p.view, item = p.item;
  if (p.start.type === "pointerdown") {
    if (e.detail < 1 || e.pointerId !== p.start.pointerId) return;
  } else if (e.detail !== 0 || document.activeElement !== item.button ||
      (p.start.key === " " && (!p.release || p.release.defaultPrevented))) return;
  const valid = () => e.currentTarget === window && e.eventPhase === Event.CAPTURING_PHASE && matchesView(v, item, e);
  if (bindings.get(v.entry) !== v || e.target !== item.button) return;
  if (!p.ready || !valid()) {
    // 已结算的准备失败才可请求重新准备。在途不排队，本次点击仍不给提交函数。
    v.receive(null, item.failed === true && valid());
    return;
  }
  dispatch(v, valid, () => bindings.delete(v.entry),
    () => ipcRenderer.invoke("local-rebuild-activate", v.entry, v.session, item.request, version, item.intent));
}, true);

// 入口来源和系统动作均由隔离世界观察，页面不能通过普通参数声明“已点击”。
// 搜索只能沿同步预览逐件核准，收藏只交接核对依据，不交接任何操作票。
const fileCommands = new Set(["openFile", "reveal", "export"]);
const previewReasons = new Set(["preview-indexing", "preview-encoding", "preview-index-stale"]);
const fileReasons = new Set([
  "library-not-initialized", "gesture-required", "index-syncing", "index-quarantined",
  "index-pending-clear", "file-missing", "file-modified", "file-unreadable",
  "manifest-changed", "lock-busy", "view-changed", ...previewReasons,
]);
const filePanels = new WeakMap(), details = new WeakMap();
const currentPanel = () => window.document?.querySelector("#overlay > .cover > .form-detail > .full");
const deniedFile = (reason) => ({
  error: "请从当前详情的附件按钮操作",
  ...(fileReasons.has(reason) ? { reason } : {}),
});
const isolated = () => process.isMainFrame && process.contextIsolated && process.sandboxed;
let filePress, fileClick;
function searchSelection() {
  const list = document.querySelector("#overlay .form-search #matches");
  const row = list?.querySelector('[data-a^="detail:"]');
  if (!row) return;
  return list.querySelector('[data-a^="hit:' + row.dataset.a.split(":")[1] + ':"]') || row;
}
function fileDown(e) {
  filePress = fileClick = undefined;
  if (!e.isTrusted || e.defaultPrevented || (e.type === "pointerdown" ? e.button || !e.isPrimary :
      (e.key !== "Enter" && e.key !== " ") || e.repeat || e.isComposing ||
      e.altKey || e.metaKey || e.ctrlKey || document.activeElement !== e.target)) return;
  const enter = e.key === "Enter" && e.target.matches?.("#overlay .form-search #q");
  const button = enter ? searchSelection() : e.target.closest?.("button[data-a]");
  if (!button || button.matches(":disabled") || button.closest("[hidden],[inert],[aria-hidden=true]")) return;
  const action = button.dataset.a, row = button.parentElement, panel = currentPanel();
  if (/^(detail|hit):[0-9]+(:[0-9]+){0,2}$/.test(action) && button.closest("#overlay .form-search #matches")) {
    const search = { button, action, start: e, id: Number(action.split(":")[1]), search: true };
    if (enter) fileClick = { ...search, event: e };
    else filePress = search;
  } else if (action === "detail:" + row.dataset.id && row.matches("#body .entry, #body .tile") &&
      !document.querySelector("#overlay .dialog")) {
    filePress = { button, action, start: e, id: Number(row.dataset.id) };
  } else if (/^detail:[0-9]+$/.test(action) &&
      button.matches("#overlay > .cover > .dialog.form-done button[data-a^='detail:']")) {
    filePress = { button, action, start: e, id: Number(action.split(":")[1]), done: true };
  } else if (panel?.contains(button) && (action === "fav:" + panel.dataset.record ||
      action === "checkOriginal:" + panel.dataset.record)) {
    filePress = { button, action, start: e, panel, id: Number(panel.dataset.record) };
  } else if (fileCommands.has(action.split(":")[0]) &&
      button.matches(".attdetail[open] > .file-actions > button")) {
    const permit = filePanels.get(button);
    if (permit?.action === action && permit.view.panel === panel && panel.contains(button))
      filePress = { button, action, start: e, permit };
  }
}
window.addEventListener("pointerdown", fileDown, true);
window.addEventListener("keydown", fileDown, true);
for (const type of ["blur", "pointercancel", "pagehide"])
  window.addEventListener(type, () => { filePress = fileClick = undefined; });
window.addEventListener("click", e => {
  const p = filePress;
  filePress = fileClick = undefined;
  if (!p || !e.isTrusted || e.button || e.defaultPrevented || p.start.defaultPrevented ||
      p.button !== e.target.closest?.("button[data-a]") || p.button.dataset.a !== p.action ||
      p.button.closest("[hidden],[inert],[aria-hidden=true]") || !p.button.isConnected ||
      (p.start.type === "pointerdown" ? e.detail < 1 || e.pointerId !== p.start.pointerId :
        e.detail !== 0 || document.activeElement !== p.button)) return;
  fileClick = { ...p, event: e };
}, true);
function takeClick() {
  const p = fileClick;
  fileClick = undefined;
  if (isolated() && p?.event.eventPhase && !p.event.defaultPrevented &&
      p.button.isConnected && p.button.dataset.a === p.action && !p.button.matches(":disabled")) return p;
}
function dismiss(view) {
  view.closed = true;
  if (view.ticket)
    ipcRenderer.invoke("library", "fileDismiss", view.ticket, view.session).catch(() => {});
}
function attachPanel(panel, id, rev, session, files, prior) {
  const view = { panel, session, id, rev, search: panel.hasAttribute("data-search"),
    nonce: crypto.randomUUID(), stamps: new Map(),
    files: files.map(({ key, hash }) => ({ key, hash, prior: prior?.get(key) })) };
  details.set(panel, view);
  const watch = new MutationObserver(() => {
    if (panel.isConnected) return;
    watch.disconnect();
    dismiss(view);
  });
  watch.observe(document.getElementById("overlay"), { childList: true, subtree: true });
  return view;
}
function current(view) {
  return !!view && !view.closed && view.panel === currentPanel() && details.get(view.panel) === view &&
    view.search === view.panel.hasAttribute("data-search") && view.panel.dataset.record === String(view.id) &&
    view.panel.dataset.rev === String(view.rev);
}
// 搜索命中回查可能跨异步。只准一次绑定到同一记录紧接着生成的新面板，
// 原对话框一旦被其他操作关闭，回执和页面保存的回调都不能重新使用。
function prepareDetail(id, rev, session, files) {
  if (!isolated() || !Number.isSafeInteger(id) || !Number.isSafeInteger(rev) ||
      typeof session !== "string" || !session || !Array.isArray(files) || !files.length) return;
  const old = currentPanel(), view = details.get(old), origin = document.querySelector("#overlay .dialog");
  const p = fileClick;
  let search, prior;
  if (p?.search && p.id === id && takeClick()) {
    search = true;
  } else if (p?.done && p.id === id && takeClick()) {
    search = false;
  } else if (p?.panel === old && old && p.action === "checkOriginal:" + id && takeClick()) {
    if (view && (!current(view) || view.id !== id || view.rev !== rev || view.session !== session)) return;
    search = old.hasAttribute("data-search");
  } else if (current(view) && view.session === session && view.id === id && view.stamps.size &&
      ((view.search && rev === view.rev) || (view.next === rev && rev === view.rev + 1))) {
    view.next = undefined;
    search = view.search;
    prior = view.stamps;
  } else return;
  let live = true;
  const watch = new MutationObserver(() => {
    if (!origin.isConnected) { live = false; watch.disconnect(); }
  });
  watch.observe(document.getElementById("overlay"), { childList: true });
  return () => {
    watch.disconnect();
    const panel = currentPanel();
    if (!live || origin.isConnected || !panel || panel === old || details.has(panel) ||
        panel.hasAttribute("data-search") !== search || panel.dataset.record !== String(id) ||
        panel.dataset.rev !== String(rev)) return false;
    live = false;
    attachPanel(panel, id, rev, session, files, prior);
    return true;
  };
}
async function favorite(arg, session) {
  const p = takeClick(), view = details.get(p?.panel);
  const allowed = current(view) && view.session === session && p.action === "fav:" + arg?.id &&
    view.id === arg.id && view.stamps.size;
  const reply = await ipcRenderer.invoke("library", "fav", arg, session);
  if (allowed && current(view) && !reply.error && reply.data?.rev === view.rev + 1)
    view.next = reply.data.rev;
  return reply;
}
function bindFile(view, key, ticket, stamp) {
  if (!ticket || !stamp || (view.ticket && view.ticket !== ticket)) return false;
  view.ticket = ticket;
  if (!current(view)) { dismiss(view); return false; }
  const body = document.getElementById("file-" + key);
  if (!body || !view.panel.contains(body)) return false;
  view.stamps.set(key, stamp);
  for (const button of body.closest(".attdetail").querySelectorAll(".file-actions > button")) {
    const action = button.dataset.a;
    if (action.split(":")[1] === key) filePanels.set(button, { action, view, body });
  }
  return true;
}
async function previewRequest(arg, session) {
  const { key, token, rev } = arg;
  const view = isolated() && details.get(currentPanel());
  const query = { key, token, rev };
  if (current(view) && view.search && view.session === session && view.rev === rev &&
      view.files.some(f => f.key === key)) {
    view.stamps.delete(key);
    query.search = { panel: view.nonce, id: view.id, rev, files: view.files };
  }
  // 单件撤回会以同名提示节点替换正文，原读回执不能绑定到替换节点。
  const body = query.search && document.getElementById("file-" + key);
  const reply = await ipcRenderer.invoke("library", "preview", query, session);
  if (reply.error) {
    // 保持精确单键停用应答不变，同时对其他错误只转发白名单原因码，绝不外泄路径或原始异常。
    if (reply.error === "索引已停用，不能读取附件预览" && Object.keys(reply).length === 1)
      return reply;
    const reason = fileReasons.has(reply.reason) ? reply.reason : undefined;
    if (!query.search && current(view) && view.session === session && view.rev === rev &&
        (!reason || !previewReasons.has(reason)))
      view.stamps.delete(key);
    if (reply.error === "资料库会话已变化") return { error: reply.error };
    return reason ? { error: "附件已变化", reason } : { error: "附件已变化" };
  }
  if (!query.search) return reply;
  if (body !== document.getElementById("file-" + key)) {
    if (!current(view) && reply.ticket)
      ipcRenderer.invoke("library", "fileDismiss", reply.ticket, session).catch(() => {});
    return deniedFile();
  }
  if (!bindFile(view, key, reply.ticket, reply.stamp)) return deniedFile();
  return { data: reply.data };
}
async function fileRequest(cmd, arg, session) {
  if (!isolated() || typeof session !== "string" || !session) return deniedFile();
  const panel = currentPanel(), p = takeClick();
  if (!panel) return deniedFile();
  if (cmd !== "fileAccess") {
    const permit = p?.permit, view = permit?.view;
    if (!current(view) || view.session !== session || !view.panel.contains(p.button) ||
        permit.body !== document.getElementById("file-" + arg) || !view.stamps.has(arg) ||
        p.action !== cmd + ":" + arg || typeof arg !== "string") return deniedFile();
    return ipcRenderer.invoke("library", cmd, { key: arg, ticket: view.ticket }, session);
  }
  if (panel.hasAttribute("data-search") || !Array.isArray(arg?.files)) return deniedFile();
  let view = details.get(panel);
  if (!view && p && !p.panel && !p.search && Number.isSafeInteger(p.id) && p.id === arg.id)
    view = attachPanel(panel, p.id, arg.rev, session, arg.files);
  if (!current(view) || view.search || view.asked || view.session !== session ||
      view.id !== arg.id || view.rev !== arg.rev) return deniedFile("gesture-required");
  view.asked = true;
  const reply = await ipcRenderer.invoke("library", cmd,
    { id: view.id, rev: view.rev, files: view.files }, session);
  const { ticket, files, reason } = reply?.data || {};
  if (!ticket || !Array.isArray(files)) return deniedFile(reason);
  view.ticket = ticket;
  if (!current(view)) { dismiss(view); return deniedFile("view-changed"); }
  for (const f of files)
    if (f.mode !== "deny" && !bindFile(view, f.key, ticket, f.stamp)) return deniedFile("view-changed");
  return { data: files.map(({ key, mode, reason }) => fileReasons.has(reason) ? { key, mode, reason } : { key, mode }) };
}

contextBridge.exposeInMainWorld("desktop", {
  bindRebuild,
  prepareDetail,
  searchReady(key, session) {
    const view = details.get(currentPanel());
    return current(view) && view.search && view.session === session && view.stamps.has(key);
  },
  models: (cmd, arg, session) =>
    ipcRenderer.invoke("models", cmd, arg, session),
  win: process.platform === "win32",
  request: (cmd, arg, session) =>
    typeof cmd !== "string" || cmd === "fileDismiss" ? Promise.reject(Error("无此用户操作")) :
    cmd === "preview" ? previewRequest(arg, session) :
    cmd === "fav" ? favorite(arg, session) :
    cmd === "fileAccess" || fileCommands.has(cmd) ? fileRequest(cmd, arg, session) :
    cmd === "revokeIndex" ? Promise.reject(Error("无此用户操作")) :
    cmd === "rebuildIndex" || cmd === "clearAndRebuild" ? Promise.reject(Error("请从当前重建入口操作")) :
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
