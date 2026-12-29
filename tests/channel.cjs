const vm=require("node:vm"), assert=require("node:assert/strict");
const {join}=require("node:path"), {readFileSync}=require("node:fs");
module.exports=function channel(t, answer = async () => true, seed = true) {
  const { i, lib } = t;
  if(seed)lib.secret = "synthetic";
  if(seed)lib.db.items = [{ id: 1, files: [{ key: "k", name: "doc.txt" }] }];
  const code = readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const sender = {
      mainFrame: { processId: 51, frameToken: "frame-a", url: "file:///app/index.html",
        isDestroyed: () => false, detached: false },
      send() {},
      isCrashed: () => false,
      isDestroyed: () => false,
    },
    event = { sender, senderFrame: sender.mainFrame, processId: 51, type: "frame" },
    handlers = {},
    listeners = {};
  const row = {
    root: lib.root,
    secret: lib.secret,
    identity: "3:4:5",
    checksum: require("../chunks").hash(lib.db),
    rev: lib.db.rev,
  };
  // 主侧切片启动时会绑定本模块，不能让另一窗口借用本案的持有。
  const owner = {}, bound = new Set();
  function binder(kind) {
    return (m, functions) => {
      assert(m === owner && !bound.has(kind) && Object.isFrozen(functions));
      bound.add(kind);
    };
  }
  const ctx = {
    module: owner, join, __dirname: "/app", process: { hrtime: process.hrtime },
    Buffer, structuredClone, randomUUID: require("node:crypto").randomUUID,
    require(id) {
      if (id === "./order-install.cjs") return { bindMain: binder("order") };
      if (id === "./cleanup-inventory.cjs") return Object.freeze({});
      if (id === "./rebuild-action.cjs") return require("../rebuild-action.cjs");
      if (id === "node:url") return require(id);
      throw Error(id);
    },
    lib,
    content: i,
    config: i.profile,
    busy: false,
    dirty: false,
    cancelled: false,
    accessToken: "t",
    tickets: new Map(),
    hash: require("../chunks").hash,
    win: { webContents: sender, isDestroyed: () => false },
    ensure: (ok, m) => {
      if (!ok) throw Error(m);
    },
    message: (e) => e.message,
    protection: {
      load: async () => ({ roots: { A: row } }),
      rootId: async () => "3:4:5",
      update(index, owner, current) {
        const before = owner.db, secret = owner.secret, root = owner.root;
        assert(current() && index.lib === owner);
        let used = false;
        return () => {
          assert(!used && current() && owner.db !== before && owner.db.id === before.id &&
            owner.db.rev === before.rev + 1 && owner.root === root && owner.secret === secret);
          used = true;
          row.rev = owner.db.rev;
          row.checksum = ctx.hash(owner.db);
        };
      }, firstClear() {}, takeRelocation: () => false, takeUpgrade: () => false,
    },
    guard: {
      orderTurn: require("../guard").orderTurn,
      requireOrder(p) { assert.equal(p, i.profile); }, bindMain: binder("guard"), manifest: () => true, bytes: () => Buffer.from("old"),
      prepareStop(scope, intent) {
        assert(intent.early && intent.current());
        return () => t.guard.block(scope, intent);
      },
      registration(p, owner) {
        assert(p === i.profile && owner === ctx.lib && owner.root === row.root && owner.db.rev === row.rev && owner.secret === row.secret && ctx.hash(owner.db)===row.checksum);
        return { rev: row.rev, digest:ctx.hash(owner.db) };
      },
      local: t.guard.local,
    },
    confirm: answer,
    models: { cancel() {}, run: async () => true },
    ModelError: Error,
    ipcMain: {
      handle: (k, f) => (handlers[k] = f),
      on: (k, f) => (listeners[k] = f),
    },
  };
  // 当前预览由 ContentIndex 在最后一次持有中读取，故两侧应看到同一读取故障。
  const priorBytes = t.guard.bytes;
  if (priorBytes) {
    ctx.guard.bytes = priorBytes;
    t.guard.bytes = (...args) => ctx.guard.bytes(...args);
  }
  vm.runInNewContext(
    code.slice(
      code.indexOf("function activeFile("),
      code.indexOf("app.commandLine.appendSwitch"),
    ),
    ctx,
  );
  return {
    ctx,
    async rebuild(session = ctx.accessToken) {
      const entry = "settingsRebuild";
      const request = await handlers["local-rebuild-prepare"](event,entry,session);
      if (!request) return {error:"重建准备失败"};
      return handlers["local-rebuild-activate"](event,entry,session,request,"338/e5175");
    },
    row,
    raw: (name, cmd, arg, session) => handlers[name](event, cmd, arg, session),
    signal: (name, ...args) => listeners[name](event, ...args),
    call: (cmd, arg) => handlers.library(event, cmd, arg, ctx.accessToken),
    model: (cmd, arg) => handlers.models(event, cmd, arg, ctx.accessToken),
    suggest: () =>
      handlers.models(event, "suggest", { includeText: true }, ctx.accessToken),
  };
}
