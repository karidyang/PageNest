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
async function setup(state) {
  const files = new Map(),
    db = { id: "one", version: 2, rev: 1, items: [] };
  const flushed = new Map(),
    committed = [];
  let serial = 0,
    starts = 0,
    token = 0,
    fail,
    active = "/A";
  const roots = new Set([active]);
  function fault(step) {
    if (fail === step) {
      fail = null;
      throw Error("cut:" + step);
    }
  }
  const write = (p, s) => files.set(p, { ino: ++serial, s });
  const fs = {
    constants: { O_RDWR: 2, R_OK: 4, X_OK: 1 },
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
        mode: 384,
        dev: 3,
        ino,
        size: s?.length,
      };
    },
    writeFileSync(p, s, o) {
      if (o.flag === "wx") assert(!files.has(p));
      assert.equal(o.flush, true);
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
        dev: 3,
        ino: p.endsWith("/files") ? 11 : 9,
        birthtimeNs: 42,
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
      this.secret = secret || ++token;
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
      flush(dir) {
        fault("flush");
        if (dir === profile)
          for (const [key, entry] of files) flushed.set(key, entry.ino);
      },
    },
    "./chunks": { hash },
    "./read-session": { metadata, observe: (fn) => fn() },
    "node:fs/promises": { access: async () => fault("parent-denied") },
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
      atomic: async (p, v) => {
        if (active !== "/A") {
          const target = paths(active).stop,
            entry = files.get(target);
          committed.push({
            state: entry?.s,
            durable: !!entry && flushed.get(target) === entry.ino,
          });
        }
        fault("before-registry");
        write(p, JSON.stringify(v));
        fault("after-registry");
      },
    },
  };
  const { ContentIndex } = (mocks["./content"] = load("content", mocks));
  const { bind, registered } = load("protection", mocks);
  const index = () => new ContentIndex(profile);
  const paths = (root) => index().paths({ root, db });
  const original = new Library(active, db);
  await bind(profile, original);

  write(paths(active).dir, null);
  write(paths(active).cache, "old");
  // 让原版本自己生成标记；以关库异常保留已刷盘但尚未删主件的现场。
  const origin = index();
  if (state === "paused") await origin.stop(original, true);
  if (state === "clearing") {
    origin.close = async () => {
      throw Error("cut:close");
    };
    await assert.rejects(origin.stop(original, true), /cut:close/);
  }
  assert.equal(files.get(paths(active).stop)?.s, state ?? undefined);
  assert.equal(files.has(paths(active).cache), state !== "paused");
  const move = (target) => {
    roots.delete(active);
    roots.add(target);
    active = target;
  };
  move("/B");
  return {
    files,
    committed,
    roots,
    paths,
    move,
    original,
    db,
    starts: () => starts,
    fail: (k) => (fail = k),
    raw: () => files.get(reg).s,
    read: (p) => files.get(p)?.s,
    relocate: (confirm = async () => true) =>
      registered(profile, active, confirm),
    async boot() {
      const lib = await registered(profile),
        i = index();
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
