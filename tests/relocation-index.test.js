const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm");
const { join } = require("node:path"),
  { createHash } = require("node:crypto");
const hash = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const profile = "/profile",
  reg = profile + "/location-v2.json";
function load(name, mocks) {
  const source = require("node:fs").readFileSync(
    join(__dirname, "..", name + ".js"),
    "utf8",
  );
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    require: (k) => {
      if (k in mocks) return mocks[k];
      if (["node:path", "node:crypto"].includes(k)) return require(k);
      throw Error(k);
    },
    process: { getuid: () => 501 },
    __dirname: "/app",
    Buffer,
    AbortController,
  });
  return module.exports;
}
// 只替换系统边界；登记校验、确认、分区计算、续清和消息分派均用实际代码。
async function setup(state, disk) {
  const files = new Map(),
    db = { id: "one", version: 2, rev: 1, items: [] };
  const flushed = new Map(),
    committed = [];
  let serial = disk?.serial ?? 0,
    starts = 0,
    fail,
    active = disk?.active ?? "/A";
  const roots = new Set([active]);
  const target = disk?.target
    ? structuredClone(disk.target)
    : { dev: 3, ino: 9, birthtimeNs: 42 };
  // 每个分支只复制当时可见的持久对象，不共享进程里的登记锁、模块、对象和授权。
  const snapshot = () => structuredClone({ files, serial, active, target });
  const hooks = {};
  let checks = 0,
    writes = 0;
  function conflict(root = "/B", identity = "3:17:43") {
    const data = JSON.parse(files.get(reg).s).data;
    data.roots.two = { root, identity };
    write(reg, JSON.stringify({ data, checksum: hash(data) }));
  }
  function fault(step) {
    if (fail === step) {
      fail = null;
      throw Error("cut:" + step);
    }
  }
  const write = (p, s) => files.set(p, { ino: ++serial, s });
  const fs = {
    constants: { O_RDWR: 2, R_OK: 4, X_OK: 1 },
    realpathSync: (p) => p,
    lstatSync(p, o) {
      if (!files.has(p)) {
        if (o?.throwIfNoEntry === false) return;
        throw Object.assign(Error(), { code: "ENOENT" });
      }
      const { s, ino } = files.get(p);
      return {
        isDirectory: () => s === null,
        isFile: () => s !== null,
        nlink: 1,
        uid: 501,
        mode: s === null ? 448 : 384,
        dev: 3,
        ino,
        size: s?.length,
      };
    },
    writeFileSync(p, s, o) {
      if (fail === "deny-all") throw Error("EIO");
      if (fail === "deny-stop" && p.startsWith(profile + "/paused-"))
        throw Error("EIO");
      if (o.flag === "wx") assert(!files.has(p));
      assert.equal(o.flush, true);
      hooks.write?.(p);
      fault("before-marker");
      write(p, s);
      fault("after-marker");
    },
    mkdirSync(p) {
      write(p, null);
    },
    readFileSync: (p) => files.get(p).s,
    renameSync(p, q) {
      files.set(q, files.get(p));
      files.delete(p);
    },
    unlinkSync(p) {
      files.delete(p);
    },
    openSync: (p) => p,
    fsyncSync() {},
    closeSync() {},
  };
  const metadata = {
    async lstat(p) {
      if (p === reg) return fs.lstatSync(p);
      assert(roots.has(p) || p === active + "/files");
      return {
        isDirectory: () => true,
        ...target,
        ino: p.endsWith("/files") ? 11 : target.ino,
      };
    },
    realpath: async (p) => p,
    stat: async () => ({ dev: fail === "offline" ? 7 : 3 }),
    readdir: async (p) => {
      return p === active ? ["library.json", "files"] : [];
    },
  };
  class Library {
    constructor(root, db, secret) {
      this.root = root;
      this.db = db;
      this.secret = secret || require("node:crypto").randomUUID();
    }
    static async open(root, secret) {
      return new Library(root, db, secret);
    }
  }
  class Worker {
    constructor() {
      starts++;
    }
    on() {}
    postMessage() {}
    terminate() {
      return Promise.resolve();
    }
  }
  const mocks = {
    "node:fs": fs,
    "node:worker_threads": { Worker },
    "./guard": {
      clean() {},
      owned: (p) => files.get(p).ino,
      publishRequest(dir, tmp, kind = "clear") {
        const to = join(dir, kind + ".pending");
        assert(!files.has(to));
        fs.renameSync(tmp, to);
      },
      flush(dir) {
        hooks.flushing?.(dir);
        fault("flush");
        if (dir === profile)
          for (const [key, entry] of files) flushed.set(key, entry.ino);
        hooks.flushed?.(dir);
      },
    },
    "./chunks": { hash },
    "./read-session": { metadata, observe: (fn) => fn() },
    "node:fs/promises": {
      access: async () => {
        fault("parent-denied");
        if (++checks === 1) hooks.beforeOffer?.();
      },
    },
    "./library": {
      Library,
      allFiles: () => [],
      ensure: (ok, why) => {
        if (!ok) throw Error(why);
      },
      read: async (p, n, proof) => {
        if (proof) proof.hash = hash(db);
        return db;
      },
      fixedBytes: async (p) =>
        Buffer.from(p === reg ? files.get(p).s : JSON.stringify(db)),
      exists: async (p) => {
        if (p === "/A") fault("denied");
        return roots.has(p) || files.has(p);
      },
      identity: async (p) =>
        p === reg ? String(files.get(p).ino) : "manifest",
    },
  };
  // 使用真实 atomic 排序；只把已刷盘的临时件和 rename 接到私有内存。
  const io = mocks["node:fs/promises"];
  let staged = 0,
    recording = false;
  io.writeFile = async (p, s, options) => {
    assert(p.startsWith(reg + ".") && options.flush && options.flag === "wx");
    write(p, s);
    if (recording) {
      staged++;
      hooks.staged?.();
    }
  };
  io.rename = async (tmp, p) => {
    assert.equal(p, reg);
    if (recording) {
      const key = paths(active).stop,
        entry = files.get(key);
      committed.push({
        state: entry?.s,
        durable: !!entry && flushed.get(key) === entry.ino,
      });
    }
    hooks.rename?.("before");
    fault("before-registry");
    if (recording) writes++;
    fs.renameSync(tmp, p);
    hooks.rename?.("after");
    fault("after-registry");
  };
  io.open = async () => ({ sync: async () => {}, close: async () => {} });
  io.unlink = async (p) => files.delete(p);
  mocks["node:util"] = {
    promisify: () => () => assert.fail("不允许执行外部程序"),
  };
  mocks["node:child_process"] = {};
  mocks["./library"].atomic = load("library", mocks).atomic;
  const { ContentIndex } = (mocks["./content"] = load("content", mocks));
  const { bind, registered } = load("protection", mocks);
  const index = () => new ContentIndex(profile);
  const paths = (root) => index().paths({ root, db });
  const origin = index();
  if (disk) {
    for (const [k, v] of structuredClone(disk.files)) files.set(k, v);
    recording = true;
  }
  const original = disk ? null : new Library(active, db);
  if (!disk) {
    await bind(profile, original);
    recording = true;

    write(paths(active).dir, null);
    write(paths(active).cache, "old");
    // 让原版本自己生成标记；以关库异常保留已刷盘但尚未删主件的现场。
    if (state === "volatile") {
      origin.sync(original);
      fail = "deny-all";
      await assert.rejects(origin.stop(original, true), /未完成/);
      fail = null;
      assert(!files.has(paths(active).request));
    }
    if (state === "pending") {
      fail = "deny-stop";
      await assert.rejects(origin.stop(original, true), /未完成/);
      fail = null;
    }
    if (state === "paused") await origin.stop(original, true);
    if (state === "clearing") {
      origin.close = async () => {
        throw Error("cut:close");
      };
      await assert.rejects(origin.stop(original, true), /cut:close/);
    }
    assert.equal(
      files.get(paths(active).stop)?.s,
      ["volatile", "pending"].includes(state)
        ? undefined
        : (state ?? undefined),
    );
    assert.equal(files.has(paths(active).cache), state !== "paused");
  }
  const move = (target) => {
    roots.delete(active);
    roots.add(target);
    active = target;
  };
  if (!disk) move("/B");
  return {
    snapshot,
    files,
    committed,
    hooks,
    target,
    conflict,
    writes: () => writes,
    direct: () => bind(profile, new Library(active, db)),
    temporary: () => [...files.keys()].filter((p) => p.startsWith(reg + ".")),
    staged: () => staged,
    roots,
    paths,
    move,
    original,
    origin,
    index,
    db,
    starts: () => starts,
    fail: (k) => (fail = k),
    raw: () => files.get(reg).s,
    read: (p) => files.get(p)?.s,
    relocate: (confirm = async () => true) =>
      registered(profile, active, confirm),
    async boot(instance) {
      // 重新装载模块，避免“冷启”沿用前次撤权内存而掩盖登记交接遗漏。
      const lib = await registered(profile),
        i = instance ?? new (load("content", mocks).ContentIndex)(profile);
      if (!lib.bound) await bind(profile, lib);
      await i.resume(lib);
      i.sync(lib);
      return { lib, i };
    },
  };
}
for (const state of ["paused", "clearing", null])
  test("迁址继承当前状态 " + state, async () => {
    const t = await setup(state),
      b = t.paths("/B");
    const moved = await t.relocate();
    assert.notEqual(moved.secret, t.original.secret);
    const entry = t.read(b.stop);
    const observations = [];
    for (let n = 0; n < 3; n++) {
      const { lib, i } = await t.boot();
      observations.push([lib.root, t.read(b.stop), !!i.worker]);
      await i.close();
    }
    console.log({
      state,
      entry,
      observations,
      starts: t.starts(),
      committed: t.committed,
    });
    if (state) assert(t.committed[0].durable);
    assert.equal(t.starts(), state ? 0 : 3);
    assert(!t.files.has(t.paths("/A").cache));
    assert(!t.files.has(b.cache));
    if (state) {
      assert.equal(entry, state);
      assert(!t.files.has(b.dir));
      const { lib, i } = await t.boot();
      i.sync(lib, "rebuild");
      assert(i.worker);
      await i.close();
    }
    // A 的退役标记不能让已恢复建库的 B 在迁到 C 时重新停建。
    t.move("/C");
    await t.relocate();
    const c = await t.boot();
    assert(c.i.worker);
    await c.i.close();
  });
for (const fault of [
  "cancel",
  "present",
  "offline",
  "denied",
  "parent-denied",
  "reappeared",
  "changed-registration",
  "before-marker",
  "after-marker",
  "flush",
  "before-registry",
  "after-registry",
])
  test("迁址故障 " + fault, async () => {
    const t = await setup("clearing"),
      before = t.raw(),
      b = t.paths("/B");
    if (fault === "present") t.roots.add("/A");
    t.fail(fault);
    let didAsk = false;
    await assert.rejects(
      t.relocate(async () => {
        didAsk = true;
        if (fault === "reappeared") t.roots.add("/A");
        if (fault === "changed-registration") t.files.get(reg).ino++;
        return fault !== "cancel";
      }),
    );
    assert.equal(
      didAsk,
      !["present", "offline", "denied", "parent-denied"].includes(fault),
    );
    console.log({
      fault,
      didAsk,
      unchanged: t.raw() === before,
      marker: t.read(b.stop),
    });
    if (fault.endsWith("-registry") && fault !== "changed-registration")
      assert(t.committed[0].durable);
    if (fault === "after-registry") {
      assert.notEqual(t.raw(), before);
      assert.equal(t.read(b.stop), "clearing");
    } else {
      assert.equal(t.raw(), before);
      if (["after-marker", "flush", "before-registry"].includes(fault))
        assert.equal(t.read(b.stop), "clearing");
      else assert(!t.files.has(b.stop));
      t.fail(null);
      t.roots.delete("/A");
      let asked = 0;
      await t.relocate(async () => {
        asked++;
        return true;
      });
      assert.equal(asked, 1);
    }
    const { i } = await t.boot();
    assert(!i.worker);
    assert.equal(t.read(b.stop), "paused");
  });

for (const fault of [
  "source-change",
  "target-cache",
  "malformed",
  "target-sidecar",
  "other-binding",
])
  test("迁址不接管不可信状态 " + fault, async () => {
    const t = await setup("paused"),
      b = t.paths("/B");
    if (fault === "target-cache") t.files.set(b.dir, { s: null, ino: 90 });
    if (fault === "malformed") t.files.set(b.stop, { s: "", ino: 92 });
    if (fault === "target-sidecar")
      t.files.set(b.legacy + "-wal", { s: "unknown", ino: 93 });
    if (fault === "other-binding") {
      const data = JSON.parse(t.raw()).data;
      data.roots.two = { root: "/B", identity: "3:9:42" };
      t.files.get(reg).s = JSON.stringify({ data, checksum: hash(data) });
    }
    const before = t.raw();
    await assert.rejects(
      t.relocate(async () => {
        if (fault === "source-change") t.files.delete(t.paths("/A").stop);
        return true;
      }),
    );
    assert.equal(t.raw(), before);
    assert.equal(t.starts(), 0);
    if (fault === "target-sidecar")
      assert.equal(t.read(b.legacy + "-wal"), "unknown");
  });
test("rowid 有空洞时不同词不得交换全文行或倒排命中", () => {
  const verify = require("./cache-rows");
  const words = new Map([
    ["a", "Dawn817"],
    ["c", "Dusk459"],
  ]);
  const chunks = [
    { rowid: 1, key: "a", body: "Dawn817" },
    { rowid: 7, key: "c", body: "Dusk459" },
  ];
  const fts = [
    { rowid: 1, body: "dawn817" },
    { rowid: 7, body: "dusk459" },
  ];
  const match = (q) => [q === "Dawn817" ? 1 : 7];
  verify(words, chunks, fts, match);
  assert.throws(() =>
    verify(
      words,
      chunks,
      [
        { ...fts[0], body: fts[1].body },
        { ...fts[1], body: fts[0].body },
      ],
      match,
    ),
  );
  assert.throws(() => verify(words, chunks, fts, (q) => [8 - match(q)[0]]));
});

// QA 反例只取消。另走允许确认的分支，独立判断是否真的写入、返回和绑定了错误对象。
for (const mode of [
  "copy-cancel",
  "copy-accept",
  "volume",
  "birth",
  "unknown",
  "bound",
  "bound-identity",
  "pre-target",
  "pre-other",
  "confirm-target",
  "confirm-other",
  "staged-target",
  "staged-other",
  "staged-stop",
  "staged-old",
  "staged-same-bytes",
]) {
  test("定位预检 " + mode, async () => {
    const t = await setup("paused");
    const swap = () => {
      t.target.ino++;
    };
    if (mode.startsWith("copy")) swap();
    if (mode === "volume") t.target.dev++;
    if (mode === "birth") t.target.birthtimeNs++;
    if (mode === "unknown") t.target.ino = 0;
    if (mode === "bound") t.conflict();
    if (mode === "bound-identity") t.conflict("/other", "3:9:42");
    if (mode === "pre-target") t.hooks.beforeOffer = swap;
    if (mode === "pre-other") t.hooks.beforeOffer = () => t.conflict();
    if (mode === "staged-target") t.hooks.staged = swap;
    if (mode === "staged-other") t.hooks.staged = () => t.conflict();
    if (mode === "staged-stop")
      t.hooks.staged = () => t.files.delete(t.paths("/A").stop);
    if (mode === "staged-same-bytes")
      t.hooks.staged = () => t.files.get(reg).ino++;
    if (mode === "staged-old") t.hooks.staged = () => t.roots.add("/A");
    let calls = 0,
      returned = false,
      reason;
    try {
      returned = !!(await t.relocate(async () => {
        calls++;
        if (mode === "confirm-target") swap();
        if (mode === "confirm-other") t.conflict();
        return mode !== "copy-cancel";
      }));
    } catch (e) {
      reason = e.message;
    }
    const { roots } = JSON.parse(t.raw()).data;
    const observation = {
      mode,
      calls,
      staged: t.staged(),
      writes: t.writes(),
      returned,
      root: roots.one.root,
      other: !!roots.two,
      marker: t.read(t.paths("/B").stop),
      reason,
    };
    console.log(JSON.stringify(observation));
    assert.deepEqual(t.temporary(), []);
    assert.equal(calls, /^(confirm|staged)-/.test(mode) ? 1 : 0);
    assert(reason && !returned);
    assert.equal(t.writes(), 0);
    assert.equal(roots.one.root, "/A");
    if (mode.endsWith("-other") || mode.startsWith("bound")) assert(roots.two);
    if (mode.startsWith("staged-")) assert.equal(t.staged(), 1);
    assert(!t.files.has(t.paths("/B").stop));
  });
}

for (const mode of [
  "path",
  "identity",
  "confirm-other",
  "staged-other",
  "staged-target",
  "cancel",
  "valid",
]) {
  test("首次确认 " + mode, async () => {
    const t = await setup(null);
    // 已绑定 A 被移走，新库占用旧路径；或原目录被换成了另一份清单。
    t.db.id = "new";
    if (mode !== "identity") t.target.ino = 19;
    if (mode === "path") t.move("/A");
    if (mode === "staged-other") t.hooks.staged = () => t.conflict();
    if (mode === "staged-target") t.hooks.staged = () => t.target.ino++;
    let calls = 0,
      returned = false,
      reason;
    try {
      returned = !!(await t.relocate(async () => {
        calls++;
        if (mode === "confirm-other") t.conflict();
        return mode !== "cancel";
      }));
    } catch (e) {
      reason = e.message;
    }
    const { roots } = JSON.parse(t.raw()).data;
    console.log(
      JSON.stringify({
        first: mode,
        calls,
        staged: t.staged(),
        writes: t.writes(),
        returned,
        newRoot: roots.new?.root,
        other: !!roots.two,
        reason,
      }),
    );
    assert.equal(calls, ["path", "identity"].includes(mode) ? 0 : 1);
    assert.deepEqual(t.temporary(), []);
    assert.equal(returned, mode === "valid");
    assert.equal(!!roots.new, mode === "valid");
    assert.equal(t.writes(), mode === "valid" ? 1 : 0);
    if (mode !== "valid") assert(reason);
    if (mode.endsWith("other")) assert(roots.two);
    if (mode.startsWith("staged-")) assert.equal(t.staged(), 1);
  });
}

test("同进程两个首次登记不能同时提交", async () => {
  const t = await setup(null);
  t.db.id = "new";
  t.target.ino = 19;
  const result = await Promise.allSettled([t.direct(), t.direct()]);
  console.log(
    JSON.stringify({
      concurrent: result.map((x) => x.status),
      writes: t.writes(),
    }),
  );
  assert.equal(t.writes(), 1);
  assert.deepEqual(result.map((x) => x.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.deepEqual(t.temporary(), []);
});
test("直接初绑保留临时刷盘期间出现的其他登记", async () => {
  const t = await setup(null);
  t.db.id = "new";
  t.target.ino = 19;
  t.hooks.staged = () => t.conflict();
  await assert.rejects(t.direct(), /登记/);
  assert.equal(t.staged(), 1);
  assert.equal(t.writes(), 0);
  const { roots } = JSON.parse(t.raw()).data;
  assert(roots.two && !roots.new);
  assert.deepEqual(t.temporary(), []);
});

test("原根只留清理请求时，取消保持原绑定，迁址继承禁读直到明确重建", async () => {
  const t = await setup("pending"),
    old = t.raw();
  await assert.rejects(
    t.relocate(async () => false),
    /取消/,
  );
  assert.equal(t.raw(), old);
  assert(!t.files.has(t.paths("/B").stop));
  await t.relocate();
  assert.equal(t.read(t.paths("/B").stop), "clearing");
  assert(t.committed[0].durable);
  for (let n = 0; n < 2; n++) {
    const { lib, i } = await t.boot();
    assert(!i.worker && i.blocked(lib));
    assert(!t.files.has(t.paths("/A").cache));
    if (n === 1) {
      i.sync(lib, "rebuild");
      assert(i.worker);
      await i.close();
    }
  }
  t.move("/C");
  await t.relocate();
  const { i } = await t.boot();
  assert(i.worker);
  await i.close();
});

// 主进程仍在，但登记预检另建索引对象。既要挡住无痕迁址，又不能把禁读扩大到其他分区。
for (const cut of [
  "none",
  "before-registry",
  "after-registry",
  "before-marker",
]) {
  test("双拒后同进程重定位 " + cut, async () => {
    const t = await setup("volatile"),
      a = t.paths("/A"),
      b = t.paths("/B");
    const other = { root: "/other", db: { ...t.db, id: "two" } };
    await t.origin.resume(other);
    t.origin.sync(other);
    assert(t.origin.worker);
    await t.origin.close();
    const old = t.raw();
    await assert.rejects(
      t.relocate(async () => false),
      /取消/,
    );
    assert.equal(t.raw(), old);
    assert(!t.files.has(b.stop) && t.files.has(a.cache));
    if (cut !== "none") {
      t.fail(cut);
      await assert.rejects(t.relocate());
      assert(t.files.has(a.cache));
      if (cut !== "after-registry") {
        assert.equal(t.raw(), old);
        await t.relocate();
      }
    } else await t.relocate();
    assert.equal(t.read(b.stop), "clearing");
    assert(t.committed.at(-1).durable);
    if (cut === "none") {
      const { i, lib } = await t.boot(t.origin);
      assert(!i.worker && i.blocked(lib));
    }
    for (let n = 0; n < 2; n++) {
      const { i, lib } = await t.boot();
      assert(!i.worker && i.blocked(lib));
      assert.equal((await i.query("old")).hits.length, 0);
      assert(!(await i.validate("k")));
      assert(!(await i.excerpt("k", 20, new AbortController().signal)).text);
      if (n === 1) {
        i.sync(lib, "rebuild");
        assert(i.worker);
        await i.close();
      }
    }
  });
}
test("同进程重建对象仍认识原分区禁读，写入恢复后可重试", async () => {
  const t = await setup("volatile"),
    j = t.index();
  assert(j.blocked(t.original));
  assert(!j.blocked({ root: "/A", db: { ...t.db, id: "two" } }));
  j.sync(t.original);
  assert(!j.worker);
  await j.resume(t.original);
  j.sync(t.original);
  assert(!j.worker);
  assert.equal(t.read(t.paths("/A").stop), "paused");
});

// 在注入栈内先复制盘面。异常触发的 finally 只会改变原模型，不能替重启模型清掉登记临时件。
async function interrupted(cut) {
  const t = await setup("volatile"),
    a = t.paths("/A"),
    b = t.paths("/B");
  let image;
  const freeze = () => {
    image = t.snapshot();
    throw Error("cut:" + cut);
  };
  t.hooks.rename = (step) => {
    if (step === cut) freeze();
  };
  t.hooks.write = (p) => {
    if (cut === "source" && p === b.stop) freeze();
  };
  await assert.rejects(t.relocate(), new RegExp("cut:" + cut));
  assert(image.files.has(a.cache));
  assert.equal(
    image.files.get(b.stop)?.s,
    cut === "source" ? undefined : "clearing",
  );
  assert.equal(
    JSON.parse(image.files.get(reg).s).data.roots.one.root,
    cut === "after" ? "/B" : "/A",
  );
  assert.equal(
    [...image.files.keys()].filter((p) => p.startsWith(reg + ".")).length,
    cut === "after" ? 0 : 1,
  );
  assert.equal(t.temporary().length, 0);
  return image;
}
// 用真实预览入口验证已有本地授权仍不能绕过禁读，避免只检查索引线程。
async function previewBlocked(i, lib) {
  const source = require("node:fs").readFileSync(
    join(__dirname, "..", "main.js"),
    "utf8",
  );
  const old = lib.db.items;
  lib.db.items = [{ files: [{ key: "k", name: "file.txt" }] }];
  const context = {
    lib,
    content: i,
    accessToken: "t",
    hash,
    ensure: (ok, msg) => {
      if (!ok) throw Error(msg);
    },
    guard: { manifest: () => true, bytes: () => assert.fail("不得直接读取") },
  };
  try {
    vm.runInNewContext(
      source.slice(
        source.indexOf("function activeFile("),
        source.indexOf('ipcMain.handle("models"'),
      ),
      context,
    );
    await assert.rejects(
      context.dispatch("preview", { key: "k", token: "t", rev: lib.db.rev }),
      /停用/,
    );
  } finally {
    lib.db.items = old;
  }
}
async function verifyRestarts(image, root) {
  let t = await setup(null, image);
  t.move(root);
  const old = JSON.parse(t.raw()).data.roots.one;
  if (old.root !== root) {
    const relocated = await t.relocate();
    assert(relocated.secret !== old.secret);
  }
  const bound = JSON.parse(t.raw()).data.roots.one;
  assert.equal(bound.identity, old.identity);
  const leftovers = t.temporary();
  for (let n = 0; n < 3; n++) {
    if (n) t = await setup(null, t.snapshot());
    const { lib, i } = await t.boot(t.origin);
    assert.equal(lib.root, root);
    assert(lib.secret === bound.secret);
    assert.deepEqual(t.temporary(), leftovers);
    assert.equal(t.starts(), 0, root + " 不得自动建库");
    assert(i.blocked(lib));
    assert.equal((await i.query("old")).hits.length, 0);
    assert(!(await i.excerpt("k", 20, new AbortController().signal)).text);
    assert(!(await i.validate("k")));
    await previewBlocked(i, lib);
    assert.equal(t.read(t.paths(root).stop), "paused");
    assert(!t.files.has(t.paths("/A").cache));
    if (n === 2) {
      i.sync(lib, "rebuild");
      assert(i.worker);
      await i.close();
      t.move("/D");
      await t.relocate();
      const fresh = await setup(null, t.snapshot());
      const next = await fresh.boot(fresh.origin);
      assert(next.i.worker);
      await next.i.close();
    }
  }
}
const images = new Map();
for (const cut of ["before", "source", "after"]) {
  for (const root of cut === "after" ? ["/B", "/C"] : ["/B", "/C", "/A"]) {
    test("登记交接中断后独立重载 " + cut + " " + root, async () => {
      if (!images.has(cut)) images.set(cut, await interrupted(cut));
      await verifyRestarts(images.get(cut), root);
    });
  }
}
for (const cut of [
  "write",
  "dir",
  "profile",
  "cancel",
  "collision",
  "target-A",
  "registry-A",
  "target-B",
  "registry-B",
]) {
  test("双拒后交接拒绝 " + cut, async () => {
    const t = await setup("volatile"),
      a = t.paths("/A"),
      b = t.paths("/B"),
      before = t.raw();
    if (cut === "collision") t.files.set(b.stop, { s: "paused", ino: 999 });
    t.hooks.write = (p) => {
      if (cut === "write" && p.startsWith(a.dir + "/")) throw Error("ENOSPC");
    };
    t.hooks.flushing = (d) => {
      if (
        (cut === "dir" && d === a.dir) ||
        (cut === "profile" && d === profile && !t.files.has(b.stop))
      )
        throw Error("EIO");
    };
    t.hooks.flushed = (d) => {
      if (d !== profile) return;
      const marker = t.files.has(b.stop) ? "B" : "A";
      if (cut === "target-" + marker) t.target.ino++;
      if (cut === "registry-" + marker) t.conflict();
    };
    await assert.rejects(t.relocate(async () => cut !== "cancel"));
    assert.equal(t.writes(), 0);
    if (cut.startsWith("registry")) assert(JSON.parse(t.raw()).data.roots.two);
    else assert.equal(t.raw(), before);
    assert(t.files.has(a.cache) && !t.roots.has("/A"));
    assert.equal(
      t.read(b.stop),
      cut === "collision"
        ? "paused"
        : cut.endsWith("-B")
          ? "clearing"
          : undefined,
    );
    if (["cancel", "collision", "write"].includes(cut))
      assert(!t.files.has(a.request));
    if (["write", "dir", "profile", "cancel"].includes(cut)) {
      for (const key of Object.keys(t.hooks)) delete t.hooks[key];
      await t.relocate();
      await verifyRestarts(t.snapshot(), "/B");
    }
  });
}

test("只有孤立 B 标记不能代替当前登记的授权", async () => {
  const t = await setup(null),
    b = t.paths("/B");
  t.files.set(b.stop, { ino: 80, s: "clearing" });
  const disk = t.snapshot();
  for (let n = 0; n < 3; n++) {
    const fresh = await setup(null, disk);
    await assert.rejects(fresh.relocate(), /冲突/);
    assert.deepEqual(fresh.snapshot().files, disk.files);
    assert.equal(fresh.starts(), 0);
  }
});
test("原请求已改名但目录刷盘失败，重载后必须重新刷盘才交接", async () => {
  const t = await setup("volatile"),
    a = t.paths("/A"),
    b = t.paths("/B");
  const deny = (d) => {
    if (d === a.dir) throw Error("EIO");
  };
  t.hooks.flushing = deny;
  await assert.rejects(t.relocate(), /EIO/);
  const disk = t.snapshot();
  assert.equal(t.read(a.request), "clearing:" + a.id);
  for (let n = 0; n < 3; n++) {
    const fresh = await setup(null, disk);
    fresh.hooks.flushing = deny;
    await assert.rejects(fresh.relocate(), /EIO/);
    assert(!fresh.files.has(b.stop));
    assert.equal(fresh.raw(), t.raw());
    assert.equal(fresh.starts(), 0);
  }
  await verifyRestarts(disk, "/B");
});

test("只留询问保护时拒绝迁址，原位置取消后可重开", async () => {
  const t = await setup(null);
  t.move("/A");
  t.files.set(profile, { s: null, ino: 900 });
  const token = t.origin.prepareClear(t.original);
  t.move("/B");
  const fresh = await setup(null, t.snapshot());
  await assert.rejects(
    fresh.relocate(async () => assert.fail()),
    /待确认/,
  );
  assert.equal(t.raw(), fresh.raw());
  assert(!fresh.files.has(t.paths("/B").stop));
  fresh.move("/A");
  const { i, lib } = await fresh.boot();
  assert(!i.worker);
  i.cancelClear(lib, token);
  i.sync(lib);
  assert(i.worker);
  await i.close();
});
test("询问保护后明确确认且三写拒绝，迁址先交接已确认意图", async () => {
  const t = await setup(null);
  t.move("/A");
  t.files.set(profile, { s: null, ino: 900 });
  const token = t.origin.prepareClear(t.original);
  t.fail("deny-all");
  await assert.rejects(t.origin.stop(t.original, true, token), /未完成/);
  t.fail(null);
  t.move("/B");
  await t.relocate();
  assert(t.files.has(t.paths("/A").request));
  assert.equal(t.read(t.paths("/B").stop), "clearing");
  await verifyRestarts(t.snapshot(), "/B");
});
