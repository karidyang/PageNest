const test = require("node:test"),
  assert = require("node:assert/strict");
test("M03 新代缺意图、回滚意图、失锁不得补提交或回滚", () => {
  const { decision } = require("../protection");
  for (const stage of ["prepared", "rollback", undefined])
    assert.equal(decision("N", stage), "stop");
  assert.equal(decision("N", "intent"), "verify");
  assert.equal(decision("O", "rollback"), "verifyOld");
  assert.equal(decision("other", "intent"), "stop");
});
const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  { Library } = require("../library");
test("M01 M05 旧清单不可直接激活，排他不可证时拒绝旧版写入", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-up-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const src = join(base, "old"),
    backup = join(base, "backup"),
    profile = join(base, "profile");
  const lib = await Library.create(src);
  await lib.backup(backup);
  const db = { ...lib.db, version: 1 };
  delete db.mapping;
  const bytes = JSON.stringify({
    db,
    checksum: require("node:crypto")
      .createHash("sha256")
      .update(JSON.stringify(db))
      .digest("hex"),
  });
  await fs.writeFile(join(src, "library.json"), bytes);
  await fs.writeFile(join(backup, "backup.json"), bytes);
  await assert.rejects(Library.open(src), /旧版/);
  await fs.mkdir(profile, { mode: 0o700 });
  const { upgrade, registered } = require("../protection");
  const target = join(base, "target");
  await fs.mkdir(target);
  await assert.rejects(upgrade(backup, target, profile), /独占/);
  assert.equal(await registered(profile), null);
  assert.equal(await fs.readFile(join(src, "library.json"), "utf8"), bytes);
  await assert.rejects(upgrade(src, base, profile));
});
test("C01 C02 码点区间、归一化与跨栏去重", () => {
  const { matches, merge } = require("../chunks");
  const text = "甲😀  乙甲";
  assert.deepEqual(
    matches(text, "甲").map((m) => m.range),
    [
      [0, 1],
      [5, 6],
    ],
  );
  assert.deepEqual(matches(text, "😀 乙")[0].range, [1, 5]);
  assert.deepEqual(matches("e\u0301", "É")[0].range, [0, 2]);
  const a = { source: "text", page: 1, text: "甲", box: [0, 0, 0.4, 1] };
  for (const x of [0.79, 0.8, 0.81])
    assert.equal(
      merge([a, { ...a, source: "ocr", box: [0, 0, 0.4 * x, 1] }]).length,
      x < 0.8 ? 2 : 1,
    );
  assert.equal(
    merge([a, { ...a, source: "ocr", box: [0.6, 0, 1, 1] }]).length,
    2,
  );
});
test("C03 旧格式仅提示转换，伪装拒绝", async () => {
  const { readText } = require("../read-text");
  const root = await fs.mkdtemp(resolve(".test-format-"));
  try {
    const p = join(root, "old.doc");
    await fs.writeFile(p, Buffer.from("d0cf11e0a1b11ae1", "hex"));
    const read = (name) => readText({ name, size: 8 }, () => p, ...require("./phase2.cjs").permission(p));
    assert.match((await read("a.doc")).error, /DOCX/);
    assert.match((await read("a.docx")).error, /不符/);
    await fs.writeFile(p, "other");
    assert.match((await read("a.xls")).error, /不符/);
  } finally {
    await fs.rm(root, { recursive: true });
  }
});
test("C04 清理后重启停建，显式重建恢复笔记多命中", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-clear-"));
  const lib = await Library.create(join(base, "lib"));
  await lib.save({
    title: "测试",
    text: "甲😀  乙甲",
    src: "",
    p: -1,
    dir: 0,
    files: [],
    note: "",
    transfer: "copy",
  });
  const { ContentIndex } = require("../content");
  let host = require("./phase2.cjs").sessionIndex(base,lib), {index}=host;
  await host.clear();
  host.approve();
  t.after(async () => {
    await index.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  index.sync(lib);
  const marks = async () => {
    for (let n = 0; n < 100; n++) {
      const q = await index.query("甲");
      if (q.done === q.total) return q.hits;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const first = await marks();
  assert.deepEqual(
    first.map((h) => h.range),
    [
      [0, 1],
      [5, 6],
    ],
  );
  await host.clear();
  for (let i = 0; i < 2; i++) {
    host=require("./phase2.cjs").sessionIndex(base,lib);
    index=host.index;
    index.sync(lib);
    assert.deepEqual(await marks(), []);
    await index.close();
  }
  assert.equal(index.sync(lib,"rebuild"),false);
  host.approve();
  assert(await index.sync(lib));
  assert.deepEqual(await marks(), first);
});
test("M04 同 ID 冲突、迁址及旧登记重写隔离", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-location-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { bind, registered } = require("./phase2.cjs").registeredHost(base),
    a = join(base, "a"),
    b = join(base, "b");
  const lib = await Library.create(a);
  await bind(base, lib);
  await fs.cp(a, b, { recursive: true });
  await fs.writeFile(join(base, "location.json"), "{}");
  await assert.rejects(registered(base, b, async () => true));
  assert.equal((await registered(base)).root, a);
  await fs.rename(a, join(base, "hidden"));
  // 完整副本只证明内容相同；确认框只能用于原目录的真实搬迁。
  const registry = join(base, "location-v2.json"),
    before = await fs.readFile(registry);
  let calls = 0;
  await assert.rejects(
    registered(base, b, async () => {
      calls++;
      return true;
    }),
    /身份/,
  );
  assert.equal(calls, 0);
  assert.deepEqual(await fs.readFile(registry), before);
  await fs.rename(b, join(base, "copy"));
  await fs.rename(join(base, "hidden"), b);
  await assert.rejects(
    registered(base, b, async () => false),
    /取消/,
  );
  assert.deepEqual(await fs.readFile(registry), before);
  const moved = await registered(base, b, async () => true);
  assert.notEqual(moved.secret, lib.secret);
  await fs.rename(join(base, "copy"), a);
  await assert.rejects(registered(base, a, async () => true));
  await assert.rejects(registered(base, b), /重新出现/);
});
test("C04 清理只删除可信派生件，遗留链接阻止恢复建索引", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-residue-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const lib = await Library.create(join(base, "lib"));
  let host=require("./phase2.cjs").sessionIndex(base,lib), {index}=host;
  t.after(() => index.close());
  const { cache, dir } = index.paths(lib);
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.writeFile(cache + "-unknown", "keep");
  await fs.symlink(join(lib.root, "library.json"), cache + "-wal");
  await assert.rejects(host.clear(),/缓存清理未完成/);
  assert.equal(index.sync(lib,"rebuild"),false);
  assert(!index.worker && index.blocked(lib));
  assert((await fs.lstat(cache+"-wal")).isSymbolicLink());
  assert.equal((await index.query("")).paused, true);
  await fs.unlink(cache + "-wal");
  await assert.rejects(index.stop(lib,true),/无本代清理授权/);
  assert(!index.worker && index.blocked(lib));
  assert.equal(await fs.readFile(cache + "-unknown", "utf8"), "keep");
  await Library.open(lib.root);
});
test("M03 退役凭据遗失不能凭旧日志重新绑定", async (t) => {
  const root = await fs.mkdtemp(resolve(".test-retire-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { upgrade, registered } = require("../protection");
  const old = await Library.create(join(root, "seed"));
  const snapshot = join(root, "snapshot");
  await old.backup(snapshot);
  const db = { ...old.db, version: 1 };
  delete db.mapping;
  await fs.writeFile(
    join(snapshot, "backup.json"),
    JSON.stringify(require("../library").envelope(db)),
  );
  const id = require("node:crypto").randomUUID();
  await old.commit((db) => (db.migration = { id }));
  await fs.writeFile(join(root, id + ".intent"), "{}");
  await assert.rejects(registered(root, old.root), /退役/);
});
test("C04 单件回收后重开核对派生库、旁文件及原件", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-single-"));
  const lib = await Library.create(join(base, "lib"));
  const marker = "DawnCoral874311";
  const input = join(base, "a.txt");
  await fs.writeFile(input, marker);
  await lib.save({
    title: "示例",
    text: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(input)],
    note: "",
    transfer: "copy",
  });
  await lib.backup(join(base, "backup"));
  const { ContentIndex } = require(
    process.env.SHIYE_MODULES
      ? join(process.env.SHIYE_MODULES, "content")
      : "../content",
  );
  let host=require("./phase2.cjs").sessionIndex(base,lib), {index}=host;
  t.after(async () => {
    await index.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  const { dir, cache } = index.paths(lib);
  await host.clear();
  host.approve();
  assert(await index.sync(lib));
  let result;
  for (let i = 0; i < 100; i++) {
    result = await index.query(marker);
    if (result.done === 1) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(result.hits.length, 1);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(cache)).mode & 0o777, 0o600);
  assert((await fs.readFile(cache)).includes(marker));
  await lib.commit((db) => (db.items[0].deleted = Date.now()));
  await index.close();
  host.register();
  assert(await index.sync(lib));
  assert.equal((await index.query(marker)).hits.length, 0);
  await index.close();
  for (const n of await fs.readdir(dir))
    assert(!(await fs.readFile(join(dir, n))).includes(marker));
  const f = lib.db.items[0].files[0];
  await lib.verify(f);
  await host.clear();
  assert.deepEqual(await fs.readdir(dir), []);
  await lib.verify(f);
  assert.equal(
    await fs.readFile(join(base, "backup", "files", f.key, f.name), "utf8"),
    marker,
  );
});
test("M05 未决项、未知版本、额外隔离件均在写入前拦截", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-preflight-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const lib = await Library.create(join(base, "old"));
  const file = join(base, "a.txt");
  await fs.writeFile(file, "测试");
  await lib.save({
    title: "示例",
    text: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(file)],
    note: "",
    transfer: "copy",
  });
  const backup = join(base, "backup"),
    target = join(base, "target");
  await lib.backup(backup);
  await fs.mkdir(target);
  const { upgrade } = require("../protection");
  for (const scenario of [
    "stage",
    "garbage",
    "pending",
    "removed",
    "unknown",
    "foreign",
    "both",
  ]) {
    const db = structuredClone(lib.db);
    delete db.mapping;
    db.version = scenario === "unknown" ? 99 : 1;
    if (["stage", "garbage"].includes(scenario)) db[scenario] = [];
    if (["pending", "both"].includes(scenario))
      db.items[0].files[0].pending = {};
    if (scenario === "removed") {
      const row = db.items[0];
      row.removed.push({ ...row.files.pop(), pending: {} });
    }
    if (scenario === "both") db.stage = [];
    if (scenario === "foreign")
      await fs.writeFile(join(backup, "hold"), "keep");
    const bytes = JSON.stringify({
      db,
      checksum: require("node:crypto")
        .createHash("sha256")
        .update(JSON.stringify(db))
        .digest("hex"),
    });
    await fs.writeFile(join(backup, "backup.json"), bytes);
    for (let i = 0; i < 2; i++)
      await assert.rejects(upgrade(backup, target, target), /未决|版本|冲突/);
    assert.deepEqual(await fs.readdir(target), []);
    assert.equal(await fs.readFile(join(backup, "backup.json"), "utf8"), bytes);
    if (scenario === "foreign") await fs.unlink(join(backup, "hold"));
  }
});
test("C01 原包 180° 低交并比保留冲突，双源只按同栏相同文字配对", () => {
  const { merge } = require("../chunks");
  const a = {
    text: "山河风景记录",
    page: 3,
    source: "text",
    box: [0.32, 0.8562, 0.68, 0.9012],
  };
  const b = {
    ...a,
    source: "ocr",
    box: [
      0.3109478711532867, 0.8452416561973785, 0.6834965721217112,
      0.904758343590567,
    ],
  };
  const pair = merge([a, b]);
  assert.equal(pair.length, 2);
  assert(pair.every((r) => r.conflict));
  assert.equal(
    merge([{ ...a, text: "异文" }, a, { ...b, box: a.box }]).length,
    2,
  );
  assert(merge([{ ...a, box: null }])[0].partial);
});
test("M05 可写旧版备份即使确认也不得发布", async (t) => {
  const root = await fs.mkdtemp(resolve(".test-static-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const backup = join(root, "backup"),
    profile = join(root, "profile"),
    target = join(root, "target");
  const lib = await Library.create(join(root, "old"));
  await lib.backup(backup);
  const db = { ...lib.db, version: 1 };
  delete db.mapping;
  await fs.writeFile(
    join(backup, "backup.json"),
    JSON.stringify(require("../library").envelope(db)),
  );
  await fs.mkdir(profile);
  await fs.mkdir(target);
  await assert.rejects(
    require("../protection").upgrade(backup, target, profile, async () => true),
    /静态|独占/,
  );
  assert.deepEqual(await fs.readdir(profile), []);
  assert.deepEqual(await fs.readdir(target), []);
});
test("C04 外部提交后旧笔记命中不可读，暂停不得遗留派生件", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-stale-"));
  const lib = await Library.create(join(base, "lib"));
  await lib.save({
    title: "测试",
    text: "内部标记",
    src: "",
    p: -1,
    dir: 0,
    files: [],
    note: "",
    transfer: "copy",
  });
  let host=require("./phase2.cjs").sessionIndex(base,lib), {index}=host;
  t.after(async () => {
    await index.close();
    await fs.rm(base, { recursive: true, force: true });
  });
  await host.clear();
  host.approve();
  assert(await index.sync(lib));
  assert.equal((await index.query("内部标记")).hits.length, 1);
  const other = await Library.open(lib.root);
  await other.commit((db) => (db.items[0].deleted = Date.now()));
  assert.equal((await index.query("内部标记")).hits.length, 0);
  await assert.rejects(host.clear(false));
  await index.close();
  const latest=await Library.open(lib.root,lib.secret,lib.db.id);
  host=require("./phase2.cjs").sessionIndex(base,latest);
  index=host.index;
  await host.clear(false);
  assert.deepEqual(await fs.readdir(index.paths(lib).dir), []);
});
test("M02 同一阶段池合计、峰值与配额缺失均须校验", () => {
  const { checkPools } = require("../protection");
  const v = { pool: "a", free: 16384, quota: 12288 },
    volumes = { target: v, logs: v };
  const stages = [
    { target: 8192, logs: 4096 },
    { target: 4096, logs: 8192 },
  ];
  for (const delta of [-4096, 0, 4096]) {
    const run = () =>
      checkPools(stages, volumes, { a: 1024 ** 3 + 12288 + delta });
    if (delta < 0) assert.throws(run, /池/);
    else run();
  }
  assert.throws(
    () =>
      checkPools(
        stages,
        { ...volumes, logs: { ...v, quota: null } },
        { a: 2 ** 34 },
      ),
    /配额/,
  );
});
test("M05 导出拒绝其他库或备份内目录及已有对象", async (t) => {
  const dir = await fs.mkdtemp(resolve(".test-export-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const lib = await Library.create(join(dir, "lib"));
  await lib.backup(join(dir, "backup"));
  const input = join(dir, "input");
  await fs.writeFile(input, "内容");
  const { exportFile } = require("../protection");
  for (const p of [
    join(dir, "lib", "files", "f"),
    join(dir, "backup", "f"),
    input,
  ])
    await assert.rejects(exportFile(input, p, ""));
  assert.equal(await fs.readFile(input, "utf8"), "内容");
});
test("C02 原生 JSON 同一位置字段乱序不影响块 ID", () => {
  const { chunks } = require("../chunks");
  const f = { key: "a", hash: "h", docId: 1, library: "b" };
  const part = {
    text: "同一原文",
    loc: "第 1 页",
    box: [0, 0, 1, 1],
    page: 1,
    source: "text",
  };
  assert.deepEqual(
    chunks(f, [part], "p"),
    chunks(f, [Object.fromEntries(Object.entries(part).reverse())], "p"),
  );
});
test("回归 R1：首次接入旧 v2 库标记 takeAdoption，历史残留拒建且零删改", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-adopt-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { part } = require("../records.cjs");
  const { registeredHost } = require("./phase2.cjs");
  const a = join(base, "lib-a"), p = join(base, "prof-a");
  await fs.mkdir(p, { mode: 0o700 });
  const libA = await Library.create(a);
  const hostA = registeredHost(p);
  assert.equal(typeof hostA.takeAdoption, "function");
  const opened = await hostA.registered(p, a, async () => true);
  assert.equal(hostA.takeAdoption(opened), true);
  assert.equal(hostA.takeAdoption(opened), false);
  const reopened = await hostA.registered(p);
  assert.equal(hostA.takeAdoption(reopened), false);
  assert.equal(opened.db.id, libA.db.id);
  for (const kind of ["paused", "index", "legacy"]) {
    const b = join(base, "lib-" + kind), pk = join(base, "prof-" + kind);
    await fs.mkdir(pk, { mode: 0o700 });
    const libB = await Library.create(b);
    const id = part(libB.root, libB.db.id, null);
    let markerPath;
    if (kind === "paused") {
      markerPath = join(pk, "paused-" + id);
      await fs.writeFile(markerPath, "paused", { mode: 0o600 });
    } else if (kind === "index") {
      const dir = join(pk, "index-" + id);
      await fs.mkdir(dir, { mode: 0o700 });
      markerPath = join(dir, "leftover.txt");
      await fs.writeFile(markerPath, "keep", { mode: 0o600 });
    } else {
      markerPath = join(pk, "content-v1-" + id + ".sqlite");
      await fs.writeFile(markerPath, "legacy", { mode: 0o600 });
    }
    const before = await fs.readFile(markerPath, "utf8");
    const hostB = registeredHost(pk);
    await assert.rejects(hostB.registered(pk, b, async () => true), /历史索引或保护文件残留/);
    await assert.rejects(fs.lstat(join(pk, "location-v2.json")), { code: "ENOENT" });
    assert.equal(await fs.readFile(markerPath, "utf8"), before);
  }
});
