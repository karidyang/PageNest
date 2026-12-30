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

// 构造接近主进程环境的最小可执行切片，直接测试 main.js 中的 indexStatus / clearAndRebuild / autoFoundNewLibrary 逻辑。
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
  let mode = opts.initialMode ?? "untracked"; // "untracked" | "found" | "cleared" | "managed" | "ordinary"
  let stopStateVal = opts.stopState ?? (mode === "cleared" ? "paused" : mode === "managed" ? "found-v1" : null);
  let canFoundFlag = opts.canFound ?? (mode === "found");
  let clearSucceeds = opts.clearSucceeds ?? true;
  let clearError = opts.clearError ?? null;
  let confirmAnswer = opts.confirmAnswer ?? true;
  let rebuildRecordCalls = 0;
  let syncCalls = 0;
  let clearRecordCalls = 0;
  let gen = 1;

  const owner = opts.owner || {
    root: "/private/tmp/fake-lib",
    secret: "sec-1",
    instance: opts.instance ?? null,
    priorRoots: opts.priorRoots ?? [],
    db: {
      version: 2,
      id: "lib-a",
      rev: opts.rev ?? 1,
      items: opts.items ?? [{ id: 1, files: [] }],
      migration: opts.migration ?? undefined,
    },
  };
  const row = {
    root: owner.root,
    secret: owner.secret,
    identity: "10:20:30",
    checksum: hash(owner.db),
    rev: owner.db.rev,
  };

  const index = {
    profile: "/private/tmp/fake-profile",
    lib: owner,
    publishing: true,
    stopping: false,
    closing: false,
    starting: null,
    live: null,
    worker: null,
    rev: mode === "managed" ? owner.db.rev : null,
    publication: null,
    maintained: true,
    temporaryJobs: new Set(),
    failures: new Set(opts.failures || []),
    isolated: new Set(opts.isolated || []),
    unavailable: new Set(),
    awaitingRetry: new Set(),
    disputes: new Map(),
    get generation() { return gen; },
    publicationSession: (o) => o === owner,
    paths: () => ({ id: "part1", dir: "/private/tmp/fake-profile/index-part1", stop: "/private/tmp/fake-profile/paused-part1", cache: "/private/tmp/fake-profile/index-part1/content.sqlite" }),
    localScope: (o) => ({ profile: index.profile, library: o.db.id, root: o.root, partition: "part1", digest: hash(o.db), session: index.publicationSession }),
    localMode: () => (mode === "managed" || mode === "ordinary" ? mode : undefined),
    stopState: () => stopStateVal,
    blocked: () => mode !== "managed" && mode !== "ordinary",
    priorIntact: () => opts.priorIntact ?? true,
    foundingRoute: () => (mode === "found" && !stopStateVal ? "found" : undefined),
    rebuildRoute: () => (mode === "cleared" ? "cleared" : mode === "managed" ? "managed" : mode === "ordinary" ? "ordinary" : undefined),
    queryScope: () => ({ lib: owner, db: owner.db, partition: "part1", rev: owner.db.rev, worker: index.worker, generation: gen }),
    sameQuery: (s) => s.lib === owner && s.generation === gen,
    canPublish: () => mode === "managed" || mode === "ordinary",
    allowPublication: () => true,
    ready: () => true,
    suspend() { gen++; index.rev = null; },
    async drain() {},
    async close() {},
    prepareClear() {
      if (clearError === "prepare") throw Error("EIO prepareClear");
      return { created: true, identity: "dir/q1", folder: "dir", stopped: !!stopStateVal };
    },
    checkQuestion() {},
    cancelClear() {},
    cancelToken() { return { identity: "dir/q1", folder: "dir", stopped: false }; },
    async stop(_lib, clear) {
      calls.push({ op: "stop", clear });
      if (clearError === "stop") throw Error("EIO unlink cache");
      if (!clearSucceeds) throw Error("clear failed");
      stopStateVal = "paused";
      mode = "cleared";
    },
    takeClearOrigin() { return "marker-after-clear"; },
    sync(_lib, action) {
      syncCalls++;
      calls.push({ op: "sync", action });
      gen++;
      const ticket = { start: new Int32Array(1) };
      ticket.start[0] = 1;
      index.publication = ticket;
      const scope = index.queryScope();
      const round = { promise: Promise.resolve(true), ticket, scope, delivery: "d1", until: process.hrtime.bigint() + 15000000000n };
      index.starting = round;
      return round.promise;
    },
    queryStatus: () => ({
      awaiting: stopStateVal === "question",
      paused: mode !== "managed" && mode !== "ordinary",
      failed: mode !== "managed" && mode !== "ordinary",
      done: mode === "managed" ? 1 : 0,
      total: 1,
      errors: [],
      hits: [],
      cache: "/private/tmp/fake-profile/index-part1/content.sqlite",
      size: mode === "managed" ? 4096 : 0,
      residual: opts.residual,
    }),
    async query() { return index.queryStatus(); },
    consumeQuery(d) { return d; },
  };

  const actions = require("../rebuild-action.cjs");
  const ownerMod = {};
  const ctx = {
    module: ownerMod,
    join,
    __dirname: "/app",
    process: { hrtime: process.hrtime },
    Buffer,
    structuredClone,
    randomUUID,
    require(id) {
      if (id === "./order-install.cjs") return { bindMain() {} };
      if (id === "./cleanup-inventory.cjs") return Object.freeze({});
      if (id === "./rebuild-action.cjs") return actions;
      if (id === "node:url") return require(id);
      throw Error("unexpected require: " + id);
    },
    lib: owner,
    content: index,
    config: index.profile,
    busy: false,
    dirty: false,
    cancelled: false,
    accessToken: "tok-1",
    tickets: new Map(),
    hash,
    win: { webContents: sender, isDestroyed: () => false },
    ensure: (ok, m) => { if (!ok) throw Error(m); },
    message: (e) => e.message,
    protection: {
      load: async () => ({ roots: { [owner.db.id]: row } }),
      rootId: async () => "10:20:30",
      firstClear: () => null,
      update: () => () => {},
      takeRelocation: () => false,
      takeUpgrade: () => false,
    },
    guard: {
      orderTurn: async () => {},
      requireOrder() {},
      bindMain() {},
      manifest: () => true,
      prepareStop: () => () => {},
      registration: () => ({ rev: row.rev, digest: row.checksum }),
      local: {
        canFound: () => canFoundFlag,
        untracked: () => mode === "untracked" || mode === "found",
        route: () => (mode === "untracked" || mode === "found" ? undefined : mode),
        prepareAction(scope) {
          if (mode === "found") {
            const p = actions.basis(
              scope,
              Symbol(),
              Symbol(),
              {
                profile: scope.profile, library: scope.library, root: scope.root, entity: "10:20:30",
                partition: scope.partition, lineage: "lin", registration: "reg", access: "acc",
                cache: "cache", manifest: scope.digest, session: "s1", currentId: scope.library,
                rev: 0, stop: null, localReaders: [scope.profile],
                blocks: { question: null, clear: null, cancel: null, quarantine: null, handoff: null, conflict: null, oldRoots: null },
              },
              null,
              0,
              "a".repeat(64),
            );
            return { mode: "found", proof: p };
          }
          if (mode === "cleared") {
            const p = actions.basis(
              scope,
              Symbol(),
              Symbol(),
              {
                profile: scope.profile, library: scope.library, root: scope.root, entity: "10:20:30",
                partition: scope.partition, lineage: "lin", registration: "reg", access: "acc",
                cache: "cache", manifest: scope.digest, session: "s1", currentId: scope.library,
                rev: owner.db.rev, stop: { value: "paused", entity: "marker-after-clear" }, localReaders: [scope.profile],
                blocks: { question: null, clear: null, cancel: null, quarantine: null, handoff: null, conflict: null, oldRoots: null },
              },
              "marker-after-clear",
              1,
            );
            return { mode: "cleared", proof: p };
          }
          if (mode === "managed" || mode === "ordinary") return { mode };
          throw Error("untracked cannot prepare plain rebuild");
        },
        record(scope, intent) {
          if (intent.kind === "rebuild") {
            rebuildRecordCalls++;
            const prov = actions.provider(scope);
            const tok = prov.claim(intent);
            const taken = prov.take(tok);
            calls.push({ op: "recordDecision", mode: intent.action.mode, notice: taken.notice });
            mode = "managed";
            stopStateVal = intent.action.mode === "found" ? "found-v1" : "paused";
            return;
          }
          clearRecordCalls++;
          calls.push({ op: "recordClear", kind: intent.kind });
        },
      },
    },
    confirm: async (msg, detail, okLabel) => {
      confirms.push({ msg, detail, okLabel });
      return confirmAnswer;
    },
    models: { cancel() {}, run: async () => true },
    ModelError: Error,
    ipcMain: {
      handle: (k, f) => (handlers[k] = f),
      on: (k, f) => (listeners[k] = f),
    },
  };

  vm.runInNewContext(
    sliceBetween(mainSrc, "function activeFile(", "app.commandLine.appendSwitch"),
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
    getState: () => ({ mode, stopStateVal, rebuildRecordCalls, syncCalls, clearRecordCalls }),
    setMode: (m, st) => { mode = m; if (st !== undefined) stopStateVal = st; },
    setConfirmAnswer: (v) => { confirmAnswer = v; },
    setClearError: (v) => { clearError = v; },
    call: (cmd, arg) => handlers.library(event, cmd, arg, "tok-1"),
    prepare: (entry, intent) => handlers["local-rebuild-prepare"](event, entry, "tok-1", intent),
    activate: (entry, req, intent) => handlers["local-rebuild-activate"](event, entry, "tok-1", req, "338/e5175", intent),
  };
}

test("3Z-21-1：新建空库引导文案明示自动索引，autoFoundNewLibrary 仅对 rev=0 空库自动启用，外部/非空库严格拒绝，清空后保持停建", async () => {
  const actionsSrc = readSrc("actions.js");
  assert.match(actionsSrc, /创建后将在本机离线自动建立搜索索引，可随时在设置中清空并停建。/);

  // 1. Brand-new empty library (rev=0, items=[], genesis available) -> auto-found enters managed
  const fresh = makeMainHarness({ initialMode: "found", canFound: true, rev: 0, items: [] });
  assert.equal(typeof fresh.ctx.autoFoundNewLibrary, "function");
  assert.equal(fresh.ctx.autoFoundNewLibrary(fresh.event, fresh.owner), true);
  assert.equal(fresh.getState().mode, "managed");
  assert.equal(fresh.getState().stopStateVal, "found-v1");
  assert.equal(fresh.getState().rebuildRecordCalls, 1);

  // After independent clearIndex -> stays paused/cleared (C04)
  const cleared = await fresh.call("clearIndex");
  assert.equal(cleared.data, true);
  assert.equal(fresh.getState().mode, "cleared");
  assert.equal(fresh.getState().stopStateVal, "paused");
  assert.equal(fresh.confirms[0].msg, "清空本库缓存并停止建索引？");
  assert.match(fresh.confirms[0].detail, /重启不会自动恢复/);

  // 2. Non-empty / adopted / migrated / relocated libraries MUST NOT auto-found
  for (const cfg of [
    { initialMode: "untracked", canFound: false, rev: 1, items: [{ id: 1, files: [] }] },
    { initialMode: "found", canFound: true, rev: 0, items: [], migration: { rule: 3, id: randomUUID() } },
    { initialMode: "found", canFound: true, rev: 0, items: [], instance: randomUUID() },
    { initialMode: "found", canFound: true, rev: 0, items: [], priorRoots: ["/old"] },
  ]) {
    const h = makeMainHarness(cfg);
    assert.equal(h.ctx.autoFoundNewLibrary(h.event, h.owner), false);
    assert.notEqual(h.getState().mode, "managed");
    assert.equal(h.getState().rebuildRecordCalls, 0);
  }
});

test("3Z-21-2：F-A07 修复——adopt/restore/upgrade/relocate 首次接入均准确返回 untracked=true 且不自动建索引", async () => {
  const cases = [
    { name: "adopt", rev: 3 },
    { name: "restore-empty", rev: 0, canFound: false },
    { name: "upgrade", rev: 2, migration: { rule: 2, id: randomUUID() } },
    { name: "relocate", rev: 2, instance: randomUUID(), priorRoots: ["/old-root"] },
  ];
  for (const c of cases) {
    const h = makeMainHarness({ initialMode: "untracked", ...c });
    const reply = await h.call("indexStatus");
    assert.equal(reply.error, undefined, c.name);
    assert.equal(reply.data.paused, true, c.name);
    assert.equal(reply.data.untracked, true, c.name);
    assert.equal(reply.data.firstIndex, undefined, c.name);
  }
});

test("3Z-21-3：一键「开启并建立索引 / 清空并重建」(clearAndRebuild) 取消零改动，确认后严格顺序完成阶段 1 清零 -> 阶段 2 重建", async () => {
  // 1. Cancel on untracked -> zero disk writes, stays untracked
  const h1 = makeMainHarness({ initialMode: "untracked", rev: 2, confirmAnswer: false });
  const req1 = await h1.prepare("settingsRebuild", "clearAndRebuild");
  assert(typeof req1 === "string" && req1.length > 0);
  const res1 = await h1.activate("settingsRebuild", req1, "clearAndRebuild");
  assert.equal(res1.data, false);
  assert.equal(h1.confirms.length, 1);
  assert.equal(h1.confirms[0].msg, "开启并建立本库搜索索引？");
  assert.equal(h1.confirms[0].okLabel, "开启并建立");
  assert.equal(h1.getState().mode, "untracked");
  assert.equal(h1.getState().rebuildRecordCalls, 0);
  assert.equal(h1.getState().clearRecordCalls, 0);

  // 2. Confirm on untracked -> Stage 1 stop+cleared -> Stage 2 recordDecision+sync -> managed
  h1.setConfirmAnswer(true);
  const req2 = await h1.prepare("settingsRebuild", "clearAndRebuild");
  assert(typeof req2 === "string" && req2.length > 0);
  const res2 = await h1.activate("settingsRebuild", req2, "clearAndRebuild");
  assert.equal(res2.data, true);
  assert.equal(res2.disabled, undefined);
  assert.equal(h1.getState().mode, "managed");
  assert.equal(h1.getState().rebuildRecordCalls, 1);
  assert.equal(h1.getState().syncCalls, 1);
  const ops = h1.calls.map((x) => x.op);
  assert(ops.indexOf("stop") < ops.indexOf("recordDecision"), "阶段 1 清零必须严格先于阶段 2 重建授权");
  assert(ops.indexOf("recordDecision") < ops.indexOf("sync"), "重建授权必须先于启动同步");

  // 3. Confirm on managed -> uses 清空并重建 copy and completes full 2-stage cycle
  const h2 = makeMainHarness({ initialMode: "managed", rev: 4, confirmAnswer: true });
  const req3 = await h2.prepare("settingsRebuild", "clearAndRebuild");
  assert(typeof req3 === "string" && req3.length > 0);
  const res3 = await h2.activate("settingsRebuild", req3, "clearAndRebuild");
  assert.equal(res3.data, true);
  assert.equal(h2.confirms[0].msg, "清空缓存并重新建立索引？");
  assert.equal(h2.confirms[0].okLabel, "清空并重建");
  assert.equal(h2.getState().mode, "managed");
  assert.equal(h2.getState().rebuildRecordCalls, 1);
});

test("3Z-21-4：clearAndRebuild 阶段 1 EIO/清理失败立即中止，绝不进入阶段 2 且下发 disabled 撤权", async () => {
  for (const errStage of ["prepare", "stop"]) {
    const h = makeMainHarness({ initialMode: "untracked", rev: 2, confirmAnswer: true, clearError: errStage });
    const req = await h.prepare("settingsRebuild", "clearAndRebuild");
    assert(typeof req === "string" && req.length > 0);
    const res = await h.activate("settingsRebuild", req, "clearAndRebuild");
    assert.match(res.error, /EIO/);
    assert.equal(h.getState().rebuildRecordCalls, 0, "阶段 1 失败绝不可写入阶段 2 重建授权");
    assert.equal(h.getState().syncCalls, 0, "阶段 1 失败绝不可启动索引同步");
    assert.notEqual(h.getState().mode, "managed");
    if (errStage === "stop") assert(res.disabled, "阶段 1 停发后失败必须返回 disabled 撤销旧视图");
  }
});

test("3Z-21-5：裸 IPC、伪造手势、异常态（awaiting/isolated）与非法 createLibrary 复用严格拒绝", async () => {
  // 1. Main process rejects bare rebuildIndex & clearAndRebuild on library channel
  const h = makeMainHarness({ initialMode: "untracked" });
  assert.match((await h.call("rebuildIndex")).error, /请从当前重建入口操作/);
  assert.match((await h.call("clearAndRebuild")).error, /请从当前重建入口操作/);

  // 2. awaiting (question) or isolated state cannot prepare clearAndRebuild
  const hAwait = makeMainHarness({ initialMode: "untracked", stopState: "question" });
  assert.equal(await hAwait.prepare("settingsRebuild", "clearAndRebuild"), null);
  const hIso = makeMainHarness({ initialMode: "managed", isolated: ["/private/tmp/fake-profile/paused-part1"] });
  assert.equal(await hIso.prepare("settingsRebuild", "clearAndRebuild"), null);

  // 3. rebuild-action.cjs strictly forbids createLibrary for non-found modes
  const ra = require("../rebuild-action.cjs").create();
  const frame = {};
  assert.throws(() => ra.prepare("createLibrary", "s1", frame, () => true, "clearAndRebuild", undefined, undefined, "clearAndRebuild"));
  assert.throws(() => ra.prepare("createLibrary", "s1", frame, () => true, "managed"));

  // 4. preload.js rejects bare rebuildIndex/clearAndRebuild and ignores untrusted clicks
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
