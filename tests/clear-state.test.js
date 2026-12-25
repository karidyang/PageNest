const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

// 将 I/O 全部留在内存里，确保故障只发生在目标调用，不改变真实库和宿主权限。
function load(name, mocks, tail = "") {
  const source = readFileSync(join(__dirname, "..", name), "utf8");
  const module = { exports: {} };
  vm.runInNewContext(source + tail, {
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
    console,
  });
  return module.exports;
}
function fixture(failure) {
  const lib = { root: "/A", db: { rev: 1, id: "A", items: [] } };
  const files = new Map(),
    calls = [];
  let closed = 0,
    fail = failure;
  const fault = (k) => {
    if (fail === k) {
      fail = null;
      throw Object.assign(Error("EIO"), { code: "EIO" });
    }
  };
  const fs = {
    lstatSync(p, options) {
      if (!files.has(p) && !options)
        throw Object.assign(Error(), { code: "ENOENT" });
      return files.has(p)
        ? {
            isFile: () => files.get(p) !== null,
            isDirectory: () => files.get(p) === null,
            uid: 501,
            mode: 384,
            nlink: 1,
            size: 1,
          }
        : undefined;
    },
    readFileSync: (p) => files.get(p),
    writeFileSync(p, x) {
      files.set(p, x);
      fault("file");
    },
    renameSync(p, q) {
      fault("rename");
      files.set(q, files.get(p));
      files.delete(p);
      fault("after");
    },
    openSync: () => 3,
    fsyncSync: () => fault("dir"),
    closeSync() {},
    unlinkSync(p) {
      if (!files.has(p)) throw Object.assign(Error(), { code: "ENOENT" });
      calls.push(p);
      files.delete(p);
    },
    mkdirSync(p) {
      files.set(p, null);
    },
  };
  class Worker {
    on(k, f) {
      this[k] = f;
    }
    postMessage({ id }) {
      if (id)
        queueMicrotask(() =>
          this.message({ id, result: { hits: [1], valid: true, text: "old" } }),
        );
    }
    terminate() {
      closed++;
      return Promise.resolve();
    }
  }
  const { ContentIndex } = load("content.js", {
    "node:fs": fs,
    "node:worker_threads": { Worker },
    "./chunks": { hash: () => "A" },
    "./guard": { clean() {}, flush: () => fault("dir") },
  });
  const i = new ContentIndex("/private"),
    p = i.paths(lib);
  files.set(p.dir, null);
  files.set(p.cache, "old");
  files.set(p.cache + "-journal", "old");
  files.set(p.cache + "-unknown", "keep");
  return {
    i,
    p,
    files,
    calls,
    lib,
    closed: () => closed,
    again: () => new ContentIndex("/private"),
  };
}
for (const stage of ["file", "rename", "after", "dir"])
  test("清空持久化失败禁读 " + stage, async () => {
    const { i, p, lib, files, calls, closed, again } = fixture(stage);
    i.sync(lib);
    assert.equal((await i.query("old")).hits.length, 1);
    const queued = i.query("old"),
      late = i.excerpt("k", 20, new AbortController().signal);
    await assert.rejects(i.stop(lib, true));
    i.sync(lib);
    const first = await queued;
    const status = await i.query("old");
    console.log({
      stage,
      late: first.hits.length,
      current: status.hits.length,
      worker: !!i.worker,
      stop: files.get(p.stop),
      closed: closed(),
    });
    assert.equal(first.hits.length, 0);
    assert(!(await late).text);
    assert.equal(closed(), 1);
    assert.equal((await i.query("old")).hits.length, 0);
    assert.equal(await i.validate("k"), false);
    assert(!(await i.excerpt("k", 20, new AbortController().signal)).text);
    assert(!calls.includes(p.cache) && files.has(p.cache));
    assert((await i.query("")).residual);
    assert.throws(() => i.sync(lib, "rebuild"), /清理/);
    const cold = again();
    assert.equal(files.get(p.stop), "clearing");
    await cold.resume(lib);
    cold.sync(lib);
    assert(!cold.worker);
    assert(!files.has(p.cache));
    await i.stop(lib, true);
    assert.equal(files.get(p.stop), "paused");
  });
test("只续清可信登记分区并保留未知件", async () => {
  const { i, p, lib, files, again } = fixture();
  files.set(p.stop, "clearing");
  if (i.resume) await i.resume(lib);
  else i.sync(lib);
  assert.equal(files.get(p.stop), "paused");
  assert(!files.has(p.cache) && !files.has(p.cache + "-journal"));
  assert.equal(files.get(p.cache + "-unknown"), "keep");
  for (let n = 0; n < 2; n++) {
    const c = again();
    await c.resume(lib);
    c.sync(lib);
    assert(!c.worker);
  }
});
test("未知意图不得覆盖、删除或重建", async () => {
  const { i, p, lib, files } = fixture();
  files.set(p.stop, "foreign");
  await assert.rejects(i.resume(lib));
  await assert.rejects(i.stop(lib, true));
  assert.equal(files.get(p.stop), "foreign");
  assert(files.has(p.cache));
  assert.throws(() => i.sync(lib, "rebuild"), /清理/);
});
test("删改事务提交后优化、回收，失败不清偿，重启先补做", () => {
  const calls = [];
  let debt = 0,
    full = true;
  class DB {
    exec(sql) {
      calls.push(sql);
      if (sql.startsWith("PRAGMA application_id="))
        debt = Number(sql.split("=")[1]);
      if (sql === "VACUUM" && full) throw Error("FULL");
    }
    prepare(sql) {
      return {
        get: () => ({ application_id: debt }),
        all: () => [],
        run: () => {
          calls.push(sql);
        },
      };
    }
  }
  const mocks = {
    "node:fs": { existsSync: () => true, statSync: () => ({ size: 0 }) },
    "node:worker_threads": {
      parentPort: { on() {} },
      workerData: { cache: "/x/cache" },
    },
    "node:sqlite": { DatabaseSync: DB },
    "./read-text": {},
    "./guard": { clean() {} },
    "./ai-content": {},
    "./chunks": {},
  };
  const open = () =>
    load("index-worker.js", mocks, "\nmodule.exports={records,reconcile}");
  const x = open();
  x.records.set("old", { stamp: "1" });
  assert.throws(() => x.reconcile([], false, false, 1), /FULL/);
  assert(debt);
  full = false;
  open();
  assert.equal(debt, 0);
  assert.equal(calls.filter((x) => x === "VACUUM").length, 2);
  assert(
    calls.indexOf("COMMIT") <
      calls.indexOf("INSERT INTO search(search) VALUES('optimize')"),
  );
});
test("停建再重建不得恢复旧载荷的发送权", async () => {
  const { prepareAttachments } = load("ai-content.js", {
    "node:fs/promises": {},
    "node:os": {},
    "./read-text": {},
    "./model-cli": {
      check(ok, message) {
        if (!ok) throw Error(message);
      },
      ModelError: Error,
    },
  });
  const index = {
    generation: 1,
    excerpt: async () => ({ text: "旧摘录", body: true }),
    validate: async () => true,
  };
  const lib = {
    db: { id: "A", rev: 1, items: [{ id: 1, files: [{ key: "K" }] }] },
  };
  const prep = () =>
    prepareAttachments(
      lib,
      index,
      new Map(),
      { library: "A", rev: 1, itemId: 1, files: [{ key: "K" }] },
      new AbortController().signal,
    );
  const old = await prep();
  index.generation++;
  await assert.rejects(old.revalidate(), /失效/);
  await (await prep()).revalidate();
});
test("关库未返回不能重建或删除", async () => {
  const { i, p, lib, files } = fixture();
  i.sync(lib);
  let finish;
  i.worker.terminate = () =>
    new Promise((ok) => {
      finish = ok;
    });
  const stopping = i.stop(lib, true);
  assert.equal(files.get(p.stop), "clearing");
  assert(files.has(p.cache));
  await assert.rejects(i.stop(lib, true), /正在清理/);
  assert.throws(() => i.sync(lib, "rebuild"), /清理/);
  assert(!(await i.query("old")).hits.length);
  finish();
  await stopping;
  assert(!files.has(p.cache));
});
