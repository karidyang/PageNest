const test = require("node:test"),
  assert = require("node:assert/strict"),
  { readFileSync } = require("node:fs"),
  { join } = require("node:path"),
  { runInNewContext } = require("node:vm"),
  { createHash } = require("node:crypto");
const block = 4096,
  reserve = 1024 ** 3;
const sha = (x) => createHash("sha256").update(x).digest("hex");
const file = { key: "a".repeat(36), name: "x", size: 1, hash: sha("x") };
const db = {
  id: "old",
  version: 1,
  rev: 1,
  items: [{ files: [file], removed: [] }],
};
const { checkPools } = require("../protection");
// 只把系统边界换成内存对象，实际迁移顺序、指令编码、分池检查和净额计算均取本地源码。
function load(name, mocks, tail = "", extra = {}) {
  const module = { exports: {} };
  runInNewContext(
    readFileSync(join(__dirname, "..", name + ".js"), "utf8") + tail,
    {
      module,
      Buffer,
      structuredClone,
      __dirname: "/app",
      process: { platform: "darwin", getuid: () => 501 },
      ...extra,
      require: (k) => {
        if (k in mocks) return mocks[k];
        if (["node:path", "node:crypto", "node:util"].includes(k))
          return require(k);
        throw Error(k);
      },
    },
  );
  return module.exports;
}
function fixture({
  cut,
  topology = "same",
  offset = 0,
  consent = true,
  clone = false,
  limited,
} = {}) {
  const ids = new Map(),
    allocations = new Map(),
    commands = [],
    logs = new Map();
  const key = (p) => p.replace(/^\/disk\/Shiye-/, "/disk/.stage-");
  const stat = (p, big) => {
    p = key(p);
    if (!ids.has(p)) ids.set(p, ids.size + 1);
    const n = (x) => (big?.bigint ? BigInt(x) : x);
    return {
      dev: n(p === "/log" && topology !== "same" ? 2 : 1),
      ino: n(ids.get(p)),
      mode: n(448),
      size: n(1),
      uid: n(501),
      birthtimeNs: n(5),
      blocks: n(8 * (allocations.get(p) || 0)),
      nlink: n(1),
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    };
  };
  const identity = (p) => "1:" + stat(p).ino + ":5";
  const controller = new AbortController();
  const metadata = { stat, lstat: stat, readdir: () => [] };
  const mocks = {
    "./read-session": {
      metadata,
      observe: (f) => f(),
      session: { getStore: () => controller },
    },
    "node:fs/promises": {},
    "node:fs": {},
    "node:child_process": {
      execFile: (tool, args, opts, cb) => cb(null, { stdout: "1 1" }),
      spawn: () => ({
        exitCode: null,
        signalCode: null,
        stdin: { writable: true },
        stdout: { readable: true },
      }),
    },
  };
  const lib = load("library", mocks);
  let next,
    drop = false,
    initial,
    receipts = 0;
  const measure = (p) => {
    if (drop && cut === "unavailable") throw Error("无法核实");
    if (drop && cut === "lost-query") controller.abort(Error("失锁"));
    const log = p === "/log",
      same = topology === "same",
      shared = topology !== "independent";
    const used =
      [...allocations].reduce(
        (n, [k, v]) => n + (same || log === k.startsWith("/log/") ? v : 0),
        0,
      ) * block;
    const total = [...allocations.values()].reduce((n, v) => n + v * block, 0);
    const limit =
      (same ? initial.total : log ? initial.logs : initial.target) - used;
    const delta = (offset - Number(drop && cut !== "lost-query")) * block;
    const free =
      limit + ((shared && !same) || (limited && limited !== p) ? 0 : delta);
    return {
      id: same ? "disk" : p,
      pool: shared ? "pool" : p,
      quota: free,
      free,
      available: shared ? initial.total - total + delta : free,
      apfs: true,
      block,
    };
  };
  const api = load(
    "capacity",
    { ...mocks, "./library": lib, "./protection": { checkPools } },
    "\nvolume=measure;",
    { measure },
  );
  const { M, F } = api.plan(db, block);
  initial = {
    target: reserve + M + 2 * F,
    logs: reserve + M,
    total: reserve + 2 * M + 2 * F,
  };
  const hit = (where) => {
    if (cut === where) drop = true;
  };
  const exchange = async (line, limit, body) => {
    const [op, name] = line.split(" ");
    const arg = op === "save" || !body ? {} : JSON.parse(body);
    const p = "/disk/" + arg.path;
    if (op === "flush" && p.endsWith(file.key) && cut === "resume")
      allocations.set(p, 1);
    commands.push({ op, p, drop, line });
    if (op === "clone") return clone ? "done" : "unsupported 45";
    if (op === "save") {
      if (name.endsWith(".intent")) hit("intent");
      if (name.endsWith(".prepared")) hit("prepared");
      logs.set("/log/" + name, body);
      allocations.set("/log/" + name, 1);
      return "saved";
    }
    if (op === "publish") {
      receipts++;
      return "published";
    }
    if (op === "copy" || (!cut && ["manifest", "mkdir"].includes(op)))
      allocations.set(p, 1);
    if (op === "manifest" && p.endsWith("/library.json"))
      next = JSON.parse(arg.data).db;
    if (op === "flush")
      hit(
        p.endsWith("/x")
          ? "file"
          : p.endsWith("/files")
            ? "files"
            : p.endsWith(file.key)
              ? "key"
              : "root",
      );
    if (op === "manifest") hit("manifest");
    if (op === "seal") hit("seal");
    return "done";
  };
  const source = Buffer.from("source");
  const migration = load("migration", {
    ...mocks,
    "./holder-session": {
      held: (_, nonce, fn) =>
        fn(controller.signal, exchange, () => controller.abort()),
    },
    "./capacity": api,
    "./library": {
      ...lib,
      local: () => {},
      outsideLibraries: () => {},
      mapping: () => [],
      envelope: (db) => ({ db }),
      exists: (p) => logs.has(p) || p.endsWith("witness.json"),
      identity,
      fixedBytes: (p) => logs.get(p) || source,
    },
    "./protection": {
      rootId: identity,
      verified: () => {},
      load: () => ({ roots: {} }),
      inspect: (p, n) => ({
        db: n === "library.json" ? next : db,
        evidence: "proof",
        stable: "stable",
      }),
      bind: () => {
        throw Error("已到登记");
      },
    },
  });
  const authorize = async (title) => {
    if (title.includes("强制克隆")) {
      hit("confirm");
      hit("unavailable");
      hit("lost-query");
      if (cut === "lost") controller.abort(Error("失锁"));
    }
    return consent;
  };
  return {
    api,
    allocations,
    commands,
    initial,
    run: () =>
      migration.migrate("/src", "/disk", "/log", authorize, "/witness", {
        db,
        evidence: "proof",
        manifestHash: sha(source),
      }),
    published: () => receipts,
  };
}
for (const cut of [
  "confirm",
  "file",
  "key",
  "files",
  "manifest",
  "root",
  "seal",
  "prepared",
  "intent",
]) {
  test("前一关通过后少一块即停 " + cut, async () => {
    const f = fixture({ cut });
    await assert.rejects(f.run(), /空间|配额/);
    assert.equal(f.published(), 0);
    assert.deepEqual(
      f.commands.filter((x) => x.drop).map((x) => x.op),
      [],
    );
  });
}
for (const topology of ["same", "shared", "independent"]) {
  for (const offset of [-1, 0, 1])
    test("非零目录和两份复制重计 " + topology + " " + offset, async () => {
      const f = fixture({ topology, offset });
      await assert.rejects(f.run(), offset < 0 ? /空间|配额/ : /已到登记/);
      assert.equal(f.published(), Number(offset >= 0));
      if (offset < 0) assert.equal(f.commands.length, 0);
      else {
        const floors = f.commands
          .find((x) => x.op === "publish")
          .line.split(" ")
          .slice(-4)
          .map(Number);
        const t = f.initial.target - 11 * block,
          l = f.initial.logs - 3 * block,
          total = t + l - reserve;
        assert.deepEqual(floors, [
          ...(topology === "same" ? [total, total] : [t, l]),
          ...(topology === "independent" ? [t, l] : [total, total]),
        ]);
      }
    });
}
for (const cut of ["lost", "refused", "unavailable", "lost-query"])
  test("确认失效后禁止复制 " + cut, async () => {
    const f = fixture({ cut, consent: cut !== "refused" });
    await assert.rejects(f.run(), /未授权|失锁|无法核实/);
    assert.equal(f.commands.at(-1).op, "clone");
  });
test("发布后按两棵树已付键目录重建预算", async () => {
  const f = fixture({ cut: "resume" });
  await assert.rejects(f.run(), /已到登记/);
  assert.equal(f.published(), 1);
});
// 让每次降额只发生在一个确定边界，记录后续实际写入或刷盘，避免只看最终拒绝。
for (const cut of [
  "written",
  "synced",
  "key",
  "files",
  "checked",
  "temp",
  "renamed",
  "diff",
]) {
  test("增量在下一次写或刷盘前重核 " + cut, async () => {
    let low = false,
      checks = 0;
    const late = [];
    function event(label) {
      if (low) late.push(label);
      if (label === "diff-write" && low) throw Error("差一块");
      if (label === cut) low = true;
    }
    const fs = {
      readdir: () => [],
      access: () => {},
      realpath: (p) => p,
      statfs: () => ({ type: 0 }),
      lstat: async (p) => {
        if (p.endsWith(".tmp"))
          return {
            dev: 1n,
            ino: 2n,
            birthtimeNs: 3n,
            nlink: 1n,
            isFile: () => true,
          };
        if (/\.json$|\.intent$|\/x$/.test(p))
          throw Object.assign(Error(), { code: "ENOENT" });
        return {
          dev: 1n,
          ino: 2n,
          birthtimeNs: 3n,
          isDirectory: () => true,
          uid: 501,
          mode: 448,
        };
      },
      mkdir: () => event("mkdir"),
      unlink: async () => {},
      rmdir: async () => {},
      writeFile: async (p) =>
        event(p.endsWith("changes.json") ? "diff-write" : "temp"),
      rename: () => event("renamed"),
      open: async (p) => ({
        stat: async () => ({
          dev: 1n,
          ino: 2n,
          birthtimeNs: 3n,
          nlink: 1n,
          isFile: () => true,
        }),
        writeFile: async () =>
          event(
            p.endsWith("/x")
              ? "written"
              : p.endsWith(".tmp")
                ? "temp"
                : "diff-write",
          ),
        sync: async () =>
          event(
            p.endsWith("/x")
              ? "synced"
              : p.endsWith(file.key)
                ? "key"
                : p.endsWith("/files")
                  ? "files"
                  : "flush",
          ),
        close: async () => {},
      }),
    };
    const saved = {
      record: { target: { block }, F: block },
      account: async () => {},
      verify: async (n) => {
        if (low) {
          assert.equal(n, block);
          throw Error("差一块");
        }
      },
    };
    const mocks = {
      "./read-session": {
        metadata: fs,
        observe: (f) => f(),
        session: { getStore: () => null },
      },
      "node:child_process": {
        execFile: (tool, args, opts, cb) =>
          cb(null, { stdout: "dev\n/dev/disk1" }),
      },
      "node:fs/promises": fs,
      "node:fs": { constants: {}, createReadStream: () => [Buffer.from("x")] },
    };
    const library = load(
      "library",
      mocks,
      "\nenvelope=x=>({db:x}); read=()=>fixtureDb;",
      { fixtureDb: db },
    );
    const l = new library.Library("/source", db);
    l.check = async () => {
      if (++checks === 2) event("checked");
    };
    library.Library.prototype.verify = async () => {};
    if (cut !== "diff")
      await assert.rejects(l.backup("/backup", false, saved), /差一块/);
    else {
      const current = { ...db, migration: { rule: 3, id: "b".repeat(36) } };
      l.db = current;
      l.backup = async () => {};
      const m = load(
        "migration",
        {
          ...mocks,
          "./library": library,
          "./holder-session": {},
          "./capacity": { capacity: async () => saved },
          "./protection": {
            rootId: (p) => p,
            inspect: (p) => {
              if (p.endsWith("v2-backup")) event("diff");
              return { db: current };
            },
          },
        },
        "\nreadRecord=()=>({id:current.migration.id,stage:'complete',seq:3,targetId:current.id});verifySnapshot=()=>current;",
        { current },
      );
      await assert.rejects(
        m.rollbackCopy(
          "/log",
          l,
          "/delta",
          "/dest",
          () => true,
          () => {},
        ),
        /差一块/,
      );
    }
    assert(low);
    assert.deepEqual(late, []);
  });
}

for (const limited of ["/log", "/disk"])
  test("独立卷单边不足 " + limited, async () => {
    const f = fixture({ topology: "independent", limited, offset: -1 });
    await assert.rejects(f.run(), /空间|配额/);
    assert.equal(f.commands.length, 0);
  });
test("两次克隆均为分离保留全额，不按复制抵扣", async () => {
  const f = fixture({ clone: true });
  await assert.rejects(f.run(), /已到登记/);
  assert.equal(f.commands.filter((x) => x.op === "clone").length, 2);
  assert(!f.commands.some((x) => x.op === "copy"));
  const floors = f.commands
    .find((x) => x.op === "publish")
    .line.split(" ")
    .slice(-4)
    .map(Number);
  // 两套各四件元数据、外层目录和三份日志已付，两个键的分离余量仍在。
  assert.deepEqual(floors, Array(4).fill(f.initial.total - 12 * block));
});
test("反复盘点目录仅抵扣新增块，身份不符不得抵扣", async () => {
  const f = fixture({ offset: 1 });
  const space = await f.api.capacity("/disk", "/log", db);
  for (const blocks of [1, 2, 2, 3, 1]) {
    f.allocations.set("/disk/d", blocks);
    await space.account("target", "/disk/d", block);
    assert.equal((await space.verify()).paid.target, (blocks - 1) * block);
  }
  await assert.rejects(
    space.account("target", "/disk/d", block, "wrong"),
    /身份/,
  );
});
// 在文件系统调用内部制造竞入，确认失败处理没有把路径当成创建凭据。
for (const cut of [
  "root-low",
  "base-race",
  "key-race",
  "hardlink",
  "tmp-replace",
  "published",
  "before",
  "after",
  "open",
  "race",
  "short",
  "replace",
  "key-swap",
  "base-swap",
  "root-swap",
  "unknown",
  "success",
]) {
  test("增量备份回收 " + cut, async () => {
    const target = "/backup",
      base = target + "/files",
      dir = base + "/" + file.key,
      dest = dir + "/x";
    const tree = new Map();
    let serial = 0;
    const put = (p, folder = false, value = "") => {
      const v = {
        dev: 1n,
        ino: BigInt(++serial),
        birthtimeNs: 5n,
        uid: 501n,
        nlink: 1n,
        value,
        isDirectory: () => folder,
        isFile: () => !folder,
      };
      tree.set(p, v);
      return v;
    };
    for (const d of [
      "/",
      target,
      "/source",
      "/source/files",
      "/source/files/" + file.key,
    ])
      put(d, true);
    if (cut === "root-low") tree.delete(target);
    const original = put("/source/files/" + file.key + "/x", false, "x"),
      other = put("/other", false, "keep");
    const absent = () => Object.assign(Error("missing"), { code: "ENOENT" });
    const get = (p) => {
      if (!tree.has(p)) throw absent();
      return tree.get(p);
    };
    const children = (p) =>
      [...tree.keys()].filter((x) => x.startsWith(p + "/") && x !== p);
    const fs = {
      realpath: async (p) => p,
      lstat: async (p) => get(p),
      statfs: async () => ({ type: 0 }),
      access: async () => {},
      readdir: async (p) => children(p),
      mkdir: async (p) => {
        if (
          (cut === "base-race" && p === base) ||
          (cut === "key-race" && p === dir)
        )
          put(p, true);
        if (tree.has(p))
          throw Object.assign(Error("EEXIST"), { code: "EEXIST" });
        put(p, true);
      },
      unlink: async (p) => {
        get(p);
        tree.delete(p);
      },
      rmdir: async (p) => {
        get(p);
        if (children(p).length) throw Error("ENOTEMPTY");
        tree.delete(p);
      },
      rename: async (p, to) => {
        tree.set(to, get(p));
        tree.delete(p);
      },
      open: async (p, flags) => {
        if (p === dest && cut === "open") throw Error("EIO");
        if (p === dest && cut === "race") put(p, false, "foreign");
        if (flags === "wx" && tree.has(p))
          throw Object.assign(Error("EEXIST"), { code: "EEXIST" });
        const v = flags === "wx" ? put(p) : get(p);
        return {
          stat: async () => v,
          close: async () => {},
          sync: async () => {
            if (cut === "published" && p === target) throw Error("EIO");
          },
          writeFile: async (data) => {
            if (cut === "hardlink" && p === dest) {
              v.nlink = 2n;
              throw Error("EIO");
            }
            if (cut === "tmp-replace" && p.endsWith(".tmp")) {
              put(p, false, "foreign");
              throw Error("EIO");
            }
            if (p !== dest) {
              v.value = String(data);
              return;
            }
            if (cut === "short") throw Error("ENOSPC");
            v.value = String(data);
            if (cut === "replace") {
              put(p, false, "foreign");
              throw Error("EIO");
            }
            if (cut.endsWith("-swap")) {
              put(
                { "key-swap": dir, "base-swap": base, "root-swap": target }[
                  cut
                ],
                true,
              );
              throw Error("EIO");
            }
            if (cut === "unknown") {
              put(dir + "/other", false, "foreign");
              throw Error("EIO");
            }
          },
        };
      },
    };
    const library = load(
      "library",
      {
        "./read-session": {
          metadata: fs,
          observe: (f) => f(),
          session: { getStore: () => null },
        },
        "node:child_process": {
          execFile: (tool, args, opts, cb) =>
            cb(null, { stdout: "dev\n/dev/disk1" }),
        },
        "node:fs/promises": fs,
        "node:fs": {
          constants: {},
          createReadStream: () => [Buffer.from("x")],
        },
      },
      "\nenvelope=x=>({db:x}); read=()=>fixtureDb;",
      { fixtureDb: db },
    );
    const lib = new library.Library("/source", db);
    lib.check = async () => {};
    library.Library.prototype.verify = async () => {};
    const saved = {
      record: { target: { block } },
      account: async () => {
        if (cut === "root-low") throw Error("差一块");
      },
      verify: async () => {
        if (
          (cut === "before" && tree.has(base)) ||
          (cut === "after" && tree.has(dir))
        )
          throw Error("差一块");
      },
    };
    const run = lib.backup(target, false, saved);
    if (cut === "success") {
      assert.equal(await run, 1);
      assert.equal(get(dest).value, "x");
      assert(tree.has(target + "/backup.json"));
    } else {
      const failure = await run.then(
        () => null,
        (e) => e,
      );
      assert(failure);
      if (cut === "base-race") assert(tree.has(base));
      else if (cut === "key-race") assert(tree.has(dir));
      else if (cut === "hardlink") assert.equal(get(dest).nlink, 2n);
      else if (cut === "published")
        assert(tree.has(target + "/backup.json") && tree.has(dest));
      else if (cut === "tmp-replace")
        assert.equal(
          get(children(target).find((p) => p.endsWith(".tmp"))).value,
          "foreign",
        );
      else if (["race", "replace"].includes(cut))
        assert.equal(get(dest).value, "foreign");
      else if (cut.endsWith("-swap")) assert(tree.has(dest));
      else if (cut === "unknown")
        assert.equal(get(dir + "/other").value, "foreign");
      else assert.deepEqual(children(target), []);
      if (children(target).length) assert.match(failure.message, /残留|保留/);
    }
    assert.equal(tree.has(target), cut !== "root-low");
    assert.equal(get("/other"), other);
    assert.equal(get("/source/files/" + file.key + "/x"), original);
  });
}
