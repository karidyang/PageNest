"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");

const rootDir = join(__dirname, "..");
const readSrc = (name) => fs.readFileSync(join(rootDir, name), "utf8");
const sliceBetween = (src, a, b) => {
  const s = src.indexOf(a);
  const e = src.indexOf(b, s);
  assert(s >= 0 && e > s, `slice failed: ${a} .. ${b}`);
  return src.slice(s, e);
};

// 构造接近主进程环境的最小可执行切片，直接测试轻量版 main.js 中的 indexStatus / clearIndex / clearAndRebuild 逻辑。
function makeMainHarness(opts = {}) {
  const mainSrc = readSrc("main.js");
  const { hash } = require("../chunks");
  const sender = {
    mainFrame: {
      processId: 77,
      frameToken: "frame-privacy-1",
      url: "file:///app/index.html",
      isDestroyed: () => false,
      detached: false,
    },
    send(ch, payload) {
      events.push({ ch, payload });
    },
    isCrashed: () => false,
    isDestroyed: () => false,
  };
  const event = { sender, senderFrame: sender.mainFrame, processId: 77, type: "frame" };
  const handlers = {};
  const listeners = {};
  const events = [];
  const confirms = [];
  const calls = [];
  let paused = opts.initialPaused ?? false;
  let confirmAnswer = opts.confirmAnswer ?? true;
  let clearError = opts.clearError ?? null;
  let syncCalls = 0;
  let gen = 1;

  const owner = opts.owner || {
    root: "/private/tmp/fake-lib",
    secret: "sec-1",
    db: {
      version: 2,
      id: "lib-a",
      rev: opts.rev ?? 1,
      items: opts.items ?? [{ id: 1, files: [] }],
    },
  };

  const index = {
    profile: "/private/tmp/fake-profile",
    lib: owner,
    worker: paused ? null : { alive: true },
    get generation() { return gen; },
    isPaused: () => paused,
    blocked: () => paused,
    stopState: () => (paused ? "paused" : null),
    async clearIndex() {
      calls.push({ op: "clearIndex" });
      if (clearError) throw Error(clearError);
      paused = true;
      index.worker = null;
      gen++;
    },
    async sync(_lib, action) {
      syncCalls++;
      calls.push({ op: "sync", action });
      if (action === "rebuild" || action === "clearAndRebuild") paused = false;
      if (paused) return false;
      index.worker = { alive: true };
      gen++;
      return true;
    },
    async query() {
      return {
        awaiting: false,
        paused,
        failed: paused,
        working: false,
        done: paused ? 0 : 1,
        total: 1,
        errors: [],
        hits: [],
        current: null,
        cache: "/private/tmp/fake-profile/index-lib-a/content.sqlite",
        size: paused ? 0 : 4096,
      };
    },
  };

  const ctx = {
    __dirname: "/app",
    path: require("node:path"),
    join,
    dirname: require("node:path").dirname,
    sep: require("node:path").sep,
    fsSync: fs,
    fs: fs.promises,
    randomUUID,
    createHash: require("node:crypto").createHash,
    hash,
    ...require("../library"),
    organizeTemplates: require("../organize-templates"),
    organizeEngine: require("../organize-engine"),
    organizeAi: require("../organize-ai"),
    organizeAiTokens: new (require("../organize-ai").OrganizeAiTokenStore)(),
    abortOrganizePlan() {},
    prepareAttachments: require("../ai-content").prepareAttachments,
    detect: async () => ({}),
    validate: () => ({}),
    ModelError: require("../providers").ModelError,
    require(id) {
      if (id === "node:url") return require(id);
      return require(id.startsWith("./") ? join("..", id) : id);
    },
    app: { getPath: () => "/private/tmp" },
    dialog: {
      showOpenDialog: async () => ({ filePaths: [] }),
      showSaveDialog: async () => ({}),
      showMessageBox: async (w, o) => {
        const optsObj = o || w;
        confirms.push({ msg: optsObj.message, detail: optsObj.detail, okLabel: optsObj.buttons?.[1] });
        return { response: confirmAnswer ? 1 : 0 };
      },
    },
    shell: { showItemInFolder() {}, openPath: async () => "" },
    win: { webContents: sender, isDestroyed: () => false },
    lib: owner,
    content: index,
    config: index.profile,
    models: { config: { mode: "off", cli: {} }, view: () => ({}), cancel() {}, run: async () => true },
    selectedCLI: null,
    accessToken: "tok-1",
    dirty: false,
    busy: false,
    organizePlanBusy: false,
    cancelled: false,
    closing: false,
    allowClose: false,
    switchingLibrary: false,
    chosen: null,
    defaultPath: "/private/tmp/default-lib",
    tickets: new Map(),
    rebuildTokens: new Map(),
    ipcMain: {
      handle: (k, f) => (handlers[k] = f),
      on: (k, f) => (listeners[k] = f),
    },
    Buffer,
    process,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Error,
    Map,
    Set,
    Symbol,
    URL,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    BigInt,
    Date,
    Math,
    RegExp,
    Uint8Array,
    AbortController,
  };

  vm.runInNewContext(
    sliceBetween(mainSrc, 'const sessionError =', "app.commandLine.appendSwitch"),
    ctx,
  );

  return {
    ctx,
    event,
    handlers,
    events,
    confirms,
    calls,
    index,
    owner,
    getState: () => ({ paused, syncCalls }),
    setConfirmAnswer: (v) => { confirmAnswer = v; },
    setClearError: (v) => { clearError = v; },
    call: (cmd, arg) => handlers.library(event, cmd, arg, "tok-1"),
    prepare: (entry, intent) => handlers["local-rebuild-prepare"](event, entry, "tok-1", intent),
    activate: (entry, req, intent) => handlers["local-rebuild-activate"](event, entry, "tok-1", req, "338/e5175", intent),
  };
}

test("3Z-21-1：新建空库引导文案明示自动索引，清空后保持停建且不自动恢复", async () => {
  const actionsSrc = readSrc("actions.js");
  assert.match(actionsSrc, /创建后将在本机离线自动建立搜索索引，可随时在设置中清空并停建。/);

  const fresh = makeMainHarness({ initialPaused: false, rev: 0, items: [] });
  const cleared = await fresh.call("clearIndex");
  assert.equal(cleared.data, true);
  assert.equal(fresh.getState().paused, true);
  assert.match(fresh.confirms[0].msg, /清空/);
  assert.match(fresh.confirms[0].detail, /重开不会自动恢复/);

  const st = await fresh.call("indexStatus");
  assert.equal(st.data.paused, true);
});

test("3Z-21-3：一键「清空并重建」(clearAndRebuild) 取消零改动，确认后重建索引", async () => {
  const h1 = makeMainHarness({ initialPaused: false, rev: 2, confirmAnswer: false });
  const req1 = await h1.prepare("settingsRebuild", "clearAndRebuild");
  assert(typeof req1 === "string" && req1.length > 0);
  const res1 = await h1.activate("settingsRebuild", req1, "clearAndRebuild");
  assert.equal(res1.data, false);
  assert.equal(h1.confirms.length, 1);
  assert.equal(h1.getState().syncCalls, 0);

  h1.setConfirmAnswer(true);
  const req2 = await h1.prepare("settingsRebuild", "clearAndRebuild");
  assert(typeof req2 === "string" && req2.length > 0);
  const res2 = await h1.activate("settingsRebuild", req2, "clearAndRebuild");
  assert.equal(res2.data, true);
  assert.equal(h1.getState().paused, false);
  assert.equal(h1.getState().syncCalls, 1);
});

test("3Z-21-5：裸 IPC 与伪造非信任点击严格拒绝", async () => {
  const h = makeMainHarness({ initialPaused: false });
  assert.match((await h.call("rebuildIndex")).error, /请从当前重建入口操作/);
  assert.match((await h.call("clearAndRebuild")).error, /请从当前重建入口操作/);

  let exposed;
  const listeners = new Map();
  const invokes = [];
  const preloadSrc = readSrc("preload.js");
  const authText = "仅在本机离线建立搜索索引，重开自动续建；向 AI 发送内容仍需单独勾选。";
  const btnNode = {
    isConnected: true,
    textContent: "开启并建立索引",
    childElementCount: 0,
    form: null,
    dataset: { a: "rebuildIndex" },
    getAttribute: (k) => (k === "aria-describedby" ? "settingsRebuild" : null),
    matches: (sel) => sel.includes("rebuildIndex") && !sel.includes(":disabled"),
    closest: () => null,
    checkVisibility: () => true,
  };
  const textNode = {
    isConnected: true,
    textContent: authText,
    childNodes: [{ nodeType: 3 }],
    firstChild: { nodeType: 3 },
    previousElementSibling: {
      matches: (s) => s === ".row.privacy-actions",
      querySelectorAll: () => [btnNode],
    },
    closest: () => null,
    checkVisibility: () => true,
  };
  const winObj = {
    addEventListener: (t, fn) => listeners.set(t, fn),
    document: {
      visibilityState: "visible",
      activeElement: btnNode,
      querySelectorAll: (sel) => (sel.includes("settingsRebuild") ? [textNode] : []),
      createRange: () => ({ selectNodeContents() {}, getClientRects: () => [{ width: 20, height: 12, left: 10, top: 10, right: 30, bottom: 22 }] }),
      elementFromPoint: () => btnNode,
    },
  };
  vm.runInNewContext(preloadSrc, {
    process: { isMainFrame: true, contextIsolated: true, sandboxed: true, platform: "darwin" },
    Node: { TEXT_NODE: 3 },
    Event: { CAPTURING_PHASE: 1 },
    innerWidth: 1200,
    innerHeight: 820,
    getComputedStyle: () => ({ opacity: "1", visibility: "visible", filter: "none", fontSize: "12px", color: "rgb(0,0,0)", webkitTextFillColor: "rgb(0,0,0)" }),
    window: winObj,
    document: winObj.document,
    MutationObserver: class { observe() {} disconnect() {} },
    crypto: { randomUUID },
    require(id) {
      assert.equal(id, "electron");
      return {
        contextBridge: { exposeInMainWorld: (_, api) => (exposed = api) },
        ipcRenderer: { invoke: async (...a) => { invokes.push(a); return "req-uuid-1"; }, on() {}, send() {} },
        webUtils: { getPathForFile: () => "" },
      };
    },
  });
  await assert.rejects(exposed.request("rebuildIndex", undefined, "s1"), /请从当前重建入口操作/);
  await assert.rejects(exposed.request("clearAndRebuild", undefined, "s1"), /请从当前重建入口操作/);

  let received = 0;
  exposed.bindRebuild("settingsRebuild", "s1", () => { received++; });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(invokes[0], ["local-rebuild-prepare", "settingsRebuild", "s1", "clearAndRebuild"]);
  // Untrusted synthetic pointerdown + click must be completely ignored
  listeners.get("pointerdown")({ isTrusted: false, defaultPrevented: false, type: "pointerdown", button: 0, isPrimary: true, target: btnNode, composedPath: () => [btnNode] });
  listeners.get("click")({ isTrusted: false, defaultPrevented: false, button: 0, detail: 1, target: btnNode, currentTarget: winObj, eventPhase: 1, composedPath: () => [btnNode] });
  assert.equal(received, 0);
  assert.equal(invokes.length, 1);
});

test("3Z-21-6：极简卡片全状态渲染矩阵（含 F-A08 awaiting 禁用、I5 residual 无重建钮、无工程黑话与路径平铺）", () => {
  const rendererSrc = readSrc("renderer.js");
  const ctx = {
    esc: (s) => String(s ?? ""),
    validProgress: (r) => Number.isSafeInteger(r.done) && Number.isSafeInteger(r.total) && Array.isArray(r.errors),
    indexIssues: (errs) => ({ summary: errs.length ? errs.length + " 个附件需核对" : "" }),
  };
  vm.runInNewContext(
    sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function refreshSettingsStatus(") +
      "\nthis.buildPrivacyState = buildPrivacyState;",
    ctx,
  );
  const longPath = "/Users/demo/Library/Application Support/拾页/index-" + "a".repeat(64) + "/content.sqlite";

  // 1. untracked
  const sUntracked = ctx.buildPrivacyState({ paused: true, untracked: true, cache: longPath, size: 0, errors: [] }, null);
  assert.equal(sUntracked.badge, "未开启");
  assert.doesNotMatch(sUntracked.summary, /上次查看时的状态|不能直接首次建档|content\.sqlite/);
  assert.match(sUntracked.actionsHtml, /开启并建立索引/);
  assert.doesNotMatch(sUntracked.actionsHtml, /pauseIndex|clearIndex|暂停并清理|清空本库缓存/);

  // 2. cleared
  const sCleared = ctx.buildPrivacyState({ paused: true, cleared: true, cache: longPath, size: 0, errors: [] }, null);
  assert.equal(sCleared.badge, "已停建");
  assert.match(sCleared.actionsHtml, /重新建立索引/);
  assert.doesNotMatch(sCleared.actionsHtml, /pauseIndex|clearIndex/);

  // 3. managed ready
  const sReady = ctx.buildPrivacyState({ paused: false, failed: false, working: false, done: 12, total: 12, cache: longPath, size: 1536000, errors: [] }, null);
  assert.equal(sReady.badge, "已开启");
  assert.match(sReady.summary, /自动更新.*12\/12.*1\.5 MB/);
  assert.match(sReady.actionsHtml, /清空并重建/);
  assert.match(sReady.actionsHtml, /清空缓存并停建/);
  assert.doesNotMatch(sReady.actionsHtml, /pauseIndex|暂停并清理/);

  // 4. working
  const sWork = ctx.buildPrivacyState({ paused: false, failed: false, working: true, done: 3, total: 10, cache: longPath, size: 20480, errors: [] }, null);
  assert.equal(sWork.badge, "建立中");
  assert.match(sWork.actionsHtml, /刷新进度/);
  assert.match(sWork.actionsHtml, /停止并清空缓存/);
  assert.doesNotMatch(sWork.actionsHtml, /data-a="rebuildIndex"/);

  // 5. managed partial/errors
  const sPartial = ctx.buildPrivacyState({ paused: false, failed: false, working: false, done: 8, total: 10, cache: longPath, size: 4096, errors: [{ key: "k1", error: "x" }] }, null);
  assert.equal(sPartial.badge, "部分异常");
  assert.match(sPartial.actionsHtml, /更新索引/);
  assert.match(sPartial.actionsHtml, /清空并重建/);
  assert.match(sPartial.actionsHtml, /清空缓存并停建/);

  // 6. awaiting (F-A08 fix)
  const sAwait = ctx.buildPrivacyState({ awaiting: true, paused: true, cache: longPath, size: 4096, errors: [] }, null);
  assert.equal(sAwait.badge, "待处理");
  assert.match(sAwait.actionsHtml, /取消未完成的清理/);
  assert.doesNotMatch(sAwait.actionsHtml, /rebuildIndex|clearIndex|pauseIndex/);

  // 7. residual isolated (I5) & retryable cleanup residual
  const sIso = ctx.buildPrivacyState({ paused: true, residual: "在用索引身份无法核实，已隔离，请保留现场核对", cache: longPath, size: 4096, errors: [] }, null);
  assert.equal(sIso.badge, "异常已保护");
  assert.equal(sIso.actionsHtml, "");
  assert.match(sIso.detailLines, /在用索引身份无法核实，已隔离/);

  const sRetry = ctx.buildPrivacyState({ paused: true, residual: "缓存清理未完成，请核对残留后重试", cache: longPath, size: 4096, errors: [] }, null);
  assert.equal(sRetry.badge, "异常已保护");
  assert.match(sRetry.actionsHtml, /重试清空缓存/);
  assert.doesNotMatch(sRetry.actionsHtml, /rebuildIndex/);

  // 8. unavailable
  const sUnavail = ctx.buildPrivacyState(null, null);
  assert.equal(sUnavail.badge, "暂不可用");
  assert.match(sUnavail.actionsHtml, /重新核对/);
  assert.doesNotMatch(sUnavail.actionsHtml, /rebuildIndex|clearIndex/);
});

test("3Z-21-7：<details> 折叠区默认收起并保留全部必备披露、搜索提示同步、及 1200x820 与 620x600 #settingsLibError 底边余量", () => {
  const rendererSrc = readSrc("renderer.js");
  const actionsSrc = readSrc("actions.js");
  const styleSrc = readSrc("style.css");

  // 1. <details> collapsed by default (no open attribute) with exact summary
  assert.match(rendererSrc, /<details class="privacy-details" id="privacyDetails"><summary>查看索引位置与格式说明<\/summary>/);
  assert.doesNotMatch(rendererSrc, /<details[^>]*id="privacyDetails"[^>]*\bopen\b/);

  // 2. All required v1.1.2 disclosures present in detailLines (including upgrade snapshot)
  const ctx = { esc: (s) => String(s ?? ""), validProgress: () => true, indexIssues: () => ({ summary: "" }) };
  vm.runInNewContext(
    sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function refreshSettingsStatus(") +
      "\nthis.buildPrivacyState = buildPrivacyState;",
    ctx,
  );
  const migId = "11111111-1111-4111-8111-111111111111";
  const ui = ctx.buildPrivacyState(
    {
      paused: false, failed: false, working: false, done: 2, total: 2, errors: [],
      cache: "/private/tmp/demo/index-abc/content.sqlite", size: 2048,
      snapshot: "/private/tmp/demo/snapshot-" + migId,
      time: "2026-12-30T00:00:00.000Z",
      snapshotBytes: 4096,
      snapshotUsage: { logical: 1024, total: 8192 },
    },
    { rule: 3, id: migId },
  );
  for (const required of [
    "/private/tmp/demo/index-abc/content.sqlite",
    "清空成功后保持停建，重启也不会自行恢复",
    "不擦除系统快照",
    "旧 DOC、XLS 仅按文件名搜索",
    "DOCX、XLSX",
    "PNG、JPEG",
    "升级快照",
    "附件分配 4096 字节",
    "附件逻辑 1024 字节",
    "快照总分配 8192 字节",
    "克隆块可能共享",
  ]) {
    assert(ui.detailLines.includes(required), "折叠区缺少必备披露: " + required);
  }
  assert.doesNotMatch(ui.summary, /content\.sqlite|升级快照/);

  // 3. Search dialog & preview-index-stale copy synced
  assert.match(actionsSrc, /点击“清空并重建”/);
  assert.match(actionsSrc, /rebuildControl\("searchRebuild","indexAction","开启并建立索引"\)/);
  assert.match(styleSrc, /#settingsLibError[\s\S]*scroll-margin-bottom/);

  // 4. revealSettingsLibError guarantees >= 12px bottom margin on both 1200x820 and 620x600
  for (const bodyBottom of [760, 540]) {
    let scrollTop = 0;
    const errBottom = bodyBottom + 38;
    const bodyNode = {
      get scrollTop() { return scrollTop; },
      set scrollTop(v) { scrollTop = v; },
      getBoundingClientRect: () => ({ top: 46, bottom: bodyBottom }),
    };
    const errNode = {
      scrollIntoView() { scrollTop = errBottom - bodyBottom; },
      getBoundingClientRect: () => ({ top: errBottom - 40 - scrollTop, bottom: errBottom - scrollTop }),
    };
    const rCtx = {
      modal: "",
      $: (id) => (id === "settingsLibError" ? errNode : id === "body" ? bodyNode : null),
    };
    vm.runInNewContext(
      sliceBetween(actionsSrc, "function revealSettingsLibError()", "function showLibraryError(") +
        "\nthis.revealSettingsLibError = revealSettingsLibError;",
      rCtx,
    );
    rCtx.revealSettingsLibError();
    assert(
      errNode.getBoundingClientRect().bottom <= bodyBottom - 12,
      `bodyBottom=${bodyBottom} 余量不足: bottom=${errNode.getBoundingClientRect().bottom}`,
    );
  }
});
