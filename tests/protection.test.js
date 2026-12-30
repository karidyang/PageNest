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

test("回归 3Z13-1：macOS 三层普通单链 .DS_Store 只读通过 inspect 且零删除", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-ds-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const libDir = join(base, "lib"), src = join(base, "a.txt");
  const lib = await Library.create(libDir);
  await fs.writeFile(src, "hello 3z13\n");
  const info = await lib.describe(src);
  await lib.save({ title: "样本", text: "", note: "", src: "", p: -1, dir: 0, files: [info] });
  const key = lib.db.items[0].files[0].key;
  const dsPaths = [
    join(libDir, ".DS_Store"),
    join(libDir, "files", ".DS_Store"),
    join(libDir, "files", key, ".DS_Store"),
  ];
  for (const p of dsPaths) await fs.writeFile(p, "dsstore");
  const { inspect } = require("../protection");
  const res = await inspect(libDir, "library.json", true);
  assert.equal(res.db.id, lib.db.id);
  for (const p of dsPaths) assert.equal(await fs.readFile(p, "utf8"), "dsstore");
});

test("回归 3Z13-2：同名软链、目录与硬链 .DS_Store 在三层均严格拒绝", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-adv-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { inspect } = require("../protection");
  const outside = join(base, "outside.txt");
  await fs.writeFile(outside, "hardlink-target");
  for (const layer of ["root", "files", "item"]) {
    for (const kind of ["symlink", "dir", "hardlink"]) {
      const libDir = join(base, `lib-${layer}-${kind}`), src = join(base, `s-${layer}-${kind}.txt`);
      const lib = await Library.create(libDir);
      await fs.writeFile(src, "payload\n");
      const info = await lib.describe(src);
      await lib.save({ title: "反例", text: "", note: "", src: "", p: -1, dir: 0, files: [info] });
      const key = lib.db.items[0].files[0].key;
      const target = layer === "root"
        ? join(libDir, ".DS_Store")
        : layer === "files"
          ? join(libDir, "files", ".DS_Store")
          : join(libDir, "files", key, ".DS_Store");
      if (kind === "symlink") await fs.symlink(outside, target);
      else if (kind === "dir") await fs.mkdir(target);
      else await fs.link(outside, target);
      await assert.rejects(
        inspect(libDir, "library.json", true),
        (err) => /符号链接、硬链接或异常项/.test(err.message) && !err.message.includes(base),
        `${layer}/${kind}`,
      );
    }
  }
});

test("回归 3Z13-3：四类脱敏分类文案、S5e 键集合对账与零路径泄露", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-3z13-cat-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { inspect } = require("../protection");
  async function mkLib(tag) {
    const d = join(base, tag), src = join(base, tag + ".txt");
    const lib = await Library.create(d);
    await fs.writeFile(src, "content-" + tag);
    const info = await lib.describe(src);
    await lib.save({ title: tag, text: "", note: "", src: "", p: -1, dir: 0, files: [info] });
    return { d, lib, key: lib.db.items[0].files[0].key };
  }
  // Cat 1: pending (.tmp + 待核对-)
  {
    const { d } = await mkLib("cat1");
    await fs.writeFile(join(d, "library.json.11111111-1111-4111-8111-111111111111.tmp"), "{}");
    await fs.mkdir(join(d, "待核对-abc"));
    await assert.rejects(inspect(d, "library.json", true), (e) => /未完成写入或待核对残留/.test(e.message) && !e.message.includes(base));
  }
  // Cat 2: system hidden (._*, Icon\r) and orphan empty/only-.DS_Store dir in files/
  {
    const { d } = await mkLib("cat2-sys");
    await fs.writeFile(join(d, "._library.json"), "ad");
    await fs.writeFile(join(d, "Icon\r"), "");
    await assert.rejects(inspect(d, "library.json", true), (e) => /系统隐藏文件/.test(e.message) && e.message.includes("Icon\\r") && !e.message.includes(base));
  }
  {
    const { d } = await mkLib("cat2-orphan");
    const orphan = join(d, "files", "22222222-2222-4222-8222-222222222222");
    await fs.mkdir(orphan);
    if (process.platform === "darwin") await fs.writeFile(join(orphan, ".DS_Store"), "ds");
    await assert.rejects(inspect(d, "library.json", true), (e) => /残留附件子目录/.test(e.message) && !e.message.includes(base));
    assert.ok((await fs.lstat(orphan)).isDirectory(), "只读 inspect 不得静默删除孤儿目录");
  }
  // Cat 3: extra files (>3 truncated with 等共 N 项) & non-empty orphan
  {
    const { d } = await mkLib("cat3-extra");
    for (const n of ["a.txt", "b.txt", "c.txt", "d.txt"]) await fs.writeFile(join(d, n), "x");
    await assert.rejects(inspect(d, "library.json", true), (e) => /非拾页管理额外文件/.test(e.message) && /等共 4 项/.test(e.message) && !e.message.includes(base));
  }
  // Cat 4 + S5e: exact key-set check (bogus dir + missing real key) & extra file in item subdir
  {
    const { d, key } = await mkLib("cat4-s5e");
    await fs.rm(join(d, "files", key), { recursive: true, force: true });
    await fs.mkdir(join(d, "files", "bogus-non-empty"));
    await fs.writeFile(join(d, "files", "bogus-non-empty", "x.txt"), "x");
    await assert.rejects(inspect(d, "library.json", true), (e) => /同时缺少 1 个已登记附件子目录/.test(e.message) && !e.message.includes(base));
  }
  {
    const { d, key } = await mkLib("cat4-sub");
    await fs.writeFile(join(d, "files", key, "copy.txt"), "extra");
    await assert.rejects(inspect(d, "library.json", true), (e) => /存在额外文件/.test(e.message) && /copy\.txt/.test(e.message) && !e.message.includes(base));
  }
});

test("回归 3Z13-4：sweep()/clearStage() 清理仅含普通单链 .DS_Store 的附件目录，拒删软链或额外文件", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-sweep-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { inspect } = require("../protection");
  const { allFiles } = require("../library");
  const d = join(base, "lib"), s1 = join(base, "s1.txt"), s2 = join(base, "s2.txt"), s3 = join(base, "s3.txt");
  const lib = await Library.create(d);
  for (const [f, c] of [[s1, "one"], [s2, "two"], [s3, "three"]]) {
    await fs.writeFile(f, c);
    const info = await lib.describe(f);
    await lib.save({ title: c, text: "", note: "", src: "", p: -1, dir: 0, files: [info] });
  }
  // Victim 1: ordinary .DS_Store -> sweep removes .DS_Store & dir cleanly -> inspect passes!
  const victim1 = lib.db.items[0];
  const k1 = victim1.files[0].key;
  await fs.writeFile(join(d, "files", k1, ".DS_Store"), "ds");
  await lib.commit((db) => {
    db.garbage = allFiles({ items: [db.items[0]] });
    db.items = db.items.slice(1);
  });
  await lib.sweep();
  await assert.rejects(fs.lstat(join(d, "files", k1)), { code: "ENOENT" });
  const res = await inspect(d, "library.json", true);
  assert.equal(res.db.items.length, 2);

  // Victim 2: symlink .DS_Store -> sweep must NOT delete symlink or target!
  const outside = join(base, "keep-me.txt");
  await fs.writeFile(outside, "untouched");
  const victim2 = lib.db.items[0];
  const k2 = victim2.files[0].key;
  await fs.symlink(outside, join(d, "files", k2, ".DS_Store"));
  await lib.commit((db) => {
    db.garbage = allFiles({ items: [db.items[0]] });
    db.items = db.items.slice(1);
  });
  await lib.sweep();
  assert.equal((await fs.lstat(join(d, "files", k2, ".DS_Store"))).isSymbolicLink(), true);
  assert.equal(await fs.readFile(outside, "utf8"), "untouched");
});

test("回归 3Z13-5：方案 C empty() 兼容普通单链 .DS_Store，严拒软链/目录/硬链 .DS_Store 与额外文件", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-empty-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const okDir = join(base, "ok-ds");
  await fs.mkdir(okDir, { mode: 0o700 });
  await fs.writeFile(join(okDir, ".DS_Store"), "ds");
  const created = await Library.create(okDir);
  assert.equal(created.db.version, 2);
  // Backup into directory with ordinary .DS_Store succeeds
  const bakOk = join(base, "bak-ok");
  await fs.mkdir(bakOk, { mode: 0o700 });
  await fs.writeFile(join(bakOk, ".DS_Store"), "ds");
  await created.backup(bakOk);

  // Adversarial .DS_Store and extra file rejected
  const out = join(base, "out.txt");
  await fs.writeFile(out, "x");
  for (const kind of ["symlink", "dir", "hardlink", "extra"]) {
    const bad = join(base, "bad-" + kind);
    await fs.mkdir(bad, { mode: 0o700 });
    if (kind === "symlink") await fs.symlink(out, join(bad, ".DS_Store"));
    else if (kind === "dir") await fs.mkdir(join(bad, ".DS_Store"));
    else if (kind === "hardlink") await fs.link(out, join(bad, ".DS_Store"));
    else await fs.writeFile(join(bad, "note.txt"), "hi");
    await assert.rejects(Library.create(bad), /请选择空目录/, kind);
  }
});

test("回归 3Z13-6：switchLibrary 开库失败在 setupDialog 与设置页持久展示，不落入 2.6 秒 toast", async () => {
  const vm = require("node:vm");
  const actionsSrc = await fs.readFile(resolve("actions.js"), "utf8");
  const rendererSrc = await fs.readFile(resolve("renderer.js"), "utf8");
  const slice = (src, a, b) => {
    const i = src.indexOf(a), j = src.indexOf(b, i);
    assert(i >= 0 && j > i, `missing slice ${a}..${b}`);
    return src.slice(i, j);
  };
  let rendered = [], msgs = [], dialogs = [];
  const ctx = {
    desktop: {
      win: 0,
      migration() {},
      request: async () => ({ error: "资料库根目录存在系统隐藏文件（「._library.json」）。请先移出再试。" }),
    },
    window: { addEventListener() {} },
    esc: (s) => String(s ?? ""),
    $: () => ({ innerHTML: "", prepend() {}, scrollIntoView() {} }),
    timer: null,
    settingsView: null,
    lookupToken: 0,
    lookupTimer: null,
    clearTimeout() {},
    clearNotice() {},
    closeDialog() {},
    detailNotice() {},
    bindUpload() {},
    indexGeneration: 0,
    modal: null,
    page: "home",
    here: 0,
    filter: "全部",
    rev: false,
    picks: null,
    innerWidth: 1200,
    msg: (t) => msgs.push(t),
    render: () => rendered.push(ctx.getLibErr()),
    openDialog: (kind, title, html) => { ctx.modal = kind; dialogs.push({ kind, title, html }); },
    previewStopped: Symbol(),
  };
  vm.runInNewContext(
    [
      slice(actionsSrc, "const pc =", "let modelCache;"),
      slice(rendererSrc, "function go(", "let dialogRound = 0;"),
      "this.getLibErr = () => libraryActionError;",
    ].join("\n"),
    ctx,
  );
  ctx.ready({ error: "", path: "/x", free: 1024 ** 3 });
  assert.equal(ctx.modal, "setup");
  await ctx.switchLibrary("open");
  assert.equal(msgs.length, 0, "不得落入 2.6 秒 msg() toast");
  assert.equal(dialogs.at(-1).kind, "setup");
  assert.match(dialogs.at(-1).html, /id="setupActionError"/);
  assert.match(dialogs.at(-1).html, /\._library\.json/);

  // Settings page error persists and clears on go("home")
  ctx.modal = null;
  ctx.page = "settings";
  await ctx.switchLibrary("open");
  assert.equal(msgs.length, 0);
  assert.match(ctx.getLibErr(), /\._library\.json/);
  ctx.go("home");
  assert.equal(ctx.getLibErr(), "");
});

test("回归 3Z13-7：已登记 .DS_Store 附件支持首登、迁址、备份复核及与旁生 .DS_Store 共存，清删不破额外项", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-regds-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { inspect } = require("../protection");
  const { allFiles } = require("../library");
  const { registeredHost } = require("./phase2.cjs");
  const libDir = join(base, "lib"), profDir = join(base, "prof"), dsSrc = join(base, ".DS_Store"), noteSrc = join(base, "note.txt");
  await fs.mkdir(profDir, { mode: 0o700 });
  const lib = await Library.create(libDir);
  await fs.writeFile(dsSrc, "registered-ds-payload\n");
  await fs.writeFile(noteSrc, "ordinary-note-payload\n");
  await lib.save({ title: "已登记DS", text: "", note: "", src: "", p: -1, dir: 0, files: [await lib.describe(dsSrc)] });
  await lib.save({ title: "普通文本", text: "", note: "", src: "", p: -1, dir: 0, files: [await lib.describe(noteSrc)] });
  const dsFile = lib.db.items.find((r) => r.title === "已登记DS").files[0];
  const noteFile = lib.db.items.find((r) => r.title === "普通文本").files[0];
  assert.equal(dsFile.name, ".DS_Store");
  await lib.verify(dsFile);
  // Coexist with benign root/.DS_Store, files/.DS_Store, and files/<noteKey>/.DS_Store
  await fs.writeFile(join(libDir, ".DS_Store"), "root-ds");
  await fs.writeFile(join(libDir, "files", ".DS_Store"), "files-ds");
  await fs.writeFile(join(libDir, "files", noteFile.key, ".DS_Store"), "note-ds");

  // 1. inspect + first adoption via registered()
  const proof = await inspect(libDir, "library.json", true);
  assert.equal(proof.db.id, lib.db.id);
  const host = registeredHost(profDir);
  const adopted = await host.registered(profDir, libDir, async () => true);
  assert.equal(adopted.db.id, lib.db.id);
  assert.equal(host.takeAdoption(adopted), true);

  // 2. backup + inspect(backup, "backup.json", true)
  const bakDir = join(base, "bak");
  await adopted.backup(bakDir);
  const bakProof = await inspect(bakDir, "backup.json", true);
  assert.equal(bakProof.db.items.length, 2);

  // 3. relocation (moving) of library containing registered .DS_Store
  const movedDir = join(base, "lib-moved");
  await fs.rename(libDir, movedDir);
  const relocated = await host.registered(profDir, movedDir, async () => true);
  assert.equal(relocated.root, movedDir);
  assert.equal(host.takeRelocation(relocated), true);

  // 4. Extra file next to registered .DS_Store is rejected without telling user to delete .DS_Store
  const extraPath = join(movedDir, "files", dsFile.key, "extra.txt");
  await fs.writeFile(extraPath, "extra");
  await assert.rejects(
    inspect(movedDir, "library.json", true),
    (e) => /存在额外文件/.test(e.message) && /extra\.txt/.test(e.message) && !e.message.includes(base),
  );
  await fs.unlink(extraPath);

  // 5. Sweeping registered .DS_Store with no extra item removes dir cleanly; with extra item keeps extra item
  const lib2Dir = join(base, "lib-sweep-ds");
  const lib2 = await Library.create(lib2Dir);
  await lib2.save({ title: "删DS1", text: "", note: "", src: "", p: -1, dir: 0, files: [await lib2.describe(dsSrc)] });
  await lib2.save({ title: "删DS2", text: "", note: "", src: "", p: -1, dir: 0, files: [await lib2.describe(dsSrc)] });
  const kClean = lib2.db.items[0].files[0].key;
  const kKeep = lib2.db.items[1].files[0].key;
  await fs.writeFile(join(lib2Dir, "files", kKeep, "keep.txt"), "do-not-delete");
  await lib2.commit((db) => {
    db.garbage = allFiles({ items: [db.items[0], db.items[1]] });
    db.items = [];
  });
  await lib2.sweep();
  await assert.rejects(fs.lstat(join(lib2Dir, "files", kClean)), { code: "ENOENT" });
  assert.equal(await fs.readFile(join(lib2Dir, "files", kKeep, "keep.txt"), "utf8"), "do-not-delete");
});

test("回归 3Z13-8：直接调用 clearStage() 清理含普通 .DS_Store 暂存目录，同时保留额外文件与软链", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-clearstage-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { inspect } = require("../protection");
  const d = join(base, "lib");
  const lib = await Library.create(d);
  const kClean = "44444444-4444-4444-8444-444444444444";
  const kExtra = "55555555-5555-4555-8555-555555555555";
  await fs.mkdir(join(d, "files", kClean));
  await fs.writeFile(join(d, "files", kClean, "part.txt"), "staged");
  await fs.writeFile(join(d, "files", kClean, ".DS_Store"), "finder-ds");
  await lib.commit((db) => {
    db.stage = [{ key: kClean, name: "part.txt" }];
  });
  await lib.clearStage(false);
  await assert.rejects(fs.lstat(join(d, "files", kClean)), { code: "ENOENT" });
  await inspect(d, "library.json", true);

  // Case 2: staged dir also has extra file -> clearStage removes staged file, preserves extra file, inspect rejects leftover
  await fs.mkdir(join(d, "files", kExtra));
  await fs.writeFile(join(d, "files", kExtra, "part2.txt"), "staged2");
  await fs.writeFile(join(d, "files", kExtra, "keep.txt"), "extra-must-stay");
  await lib.commit((db) => {
    db.stage = [{ key: kExtra, name: "part2.txt" }];
  });
  await lib.clearStage(false);
  assert.equal(await fs.readFile(join(d, "files", kExtra, "keep.txt"), "utf8"), "extra-must-stay");
  await assert.rejects(inspect(d, "library.json", true), /非拾页管理额外文件/);
});

test("回归 3Z13-9：方案 C empty() 支持含普通单链 .DS_Store 的 restore 恢复闭环并拒绝反例", async (t) => {
  if (process.platform !== "darwin") return t.skip("仅 macOS");
  const base = await fs.mkdtemp(resolve(".test-3z13-restore-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const { inspect } = require("../protection");
  const srcLibDir = join(base, "src-lib"), bakDir = join(base, "bak"), sample = join(base, "doc.txt");
  const lib = await Library.create(srcLibDir);
  await fs.writeFile(sample, "restore-check-bytes\n");
  await lib.save({ title: "恢复样本", text: "", note: "", src: "", p: -1, dir: 0, files: [await lib.describe(sample)] });
  await lib.backup(bakDir);

  const restoreOk = join(base, "restore-ok");
  await fs.mkdir(restoreOk, { mode: 0o700 });
  await fs.writeFile(join(restoreOk, ".DS_Store"), "finder-empty-ds");
  const restored = await Library.restore(bakDir, restoreOk);
  assert.equal(restored.db.items.length, 1);
  assert.equal(await fs.readFile(join(restoreOk, ".DS_Store"), "utf8"), "finder-empty-ds");
  await inspect(restoreOk, "library.json", true);

  const outside = join(base, "out.txt");
  await fs.writeFile(outside, "target");
  for (const kind of ["symlink", "dir", "hardlink", "extra"]) {
    const restoreBad = join(base, "restore-bad-" + kind);
    await fs.mkdir(restoreBad, { mode: 0o700 });
    if (kind === "symlink") await fs.symlink(outside, join(restoreBad, ".DS_Store"));
    else if (kind === "dir") await fs.mkdir(join(restoreBad, ".DS_Store"));
    else if (kind === "hardlink") await fs.link(outside, join(restoreBad, ".DS_Store"));
    else await fs.writeFile(join(restoreBad, "extra.txt"), "x");
    await assert.rejects(Library.restore(bakDir, restoreBad), /请选择空目录/, kind);
  }
});

test("回归 3Z13-10：设置页错误在异步状态布局增长后仍自动滚入视口底边可见", async () => {
  const vm = require("node:vm");
  const actionsSrc = await fs.readFile(resolve("actions.js"), "utf8");
  const rendererSrc = await fs.readFile(resolve("renderer.js"), "utf8");
  const slice = (src, a, b) => {
    const i = src.indexOf(a), j = src.indexOf(b, i);
    assert(i >= 0 && j > i, `missing slice ${a}..${b}`);
    return src.slice(i, j);
  };
  let errBottom = 808.19;
  const bodyBottom = 788;
  const bodyNode = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: bodyBottom }),
  };
  let scrollCalls = 0;
  const errNode = {
    scrollIntoView(opts) {
      scrollCalls++;
      assert.equal(opts.block, "end");
    },
    getBoundingClientRect: () => ({ top: errBottom - 40, bottom: errBottom - bodyNode.scrollTop }),
  };
  const statusNode = { textContent: "", isConnected: true, hasAttribute: () => false };
  const dummyEl = { hidden: true, innerHTML: "", textContent: "", className: "", previousElementSibling: { querySelectorAll: () => [] }, nextElementSibling: { disabled: false }, parentElement: { querySelector: () => null, querySelectorAll: () => [] } };
  const rafs = [];
  let resolveStatus;
  const ctx = {
    desktop: {
      win: 0,
      migration() {},
      request: async (cmd) => {
        if (cmd === "open") return { error: "资料库根目录存在系统隐藏文件（「._library.json」）。请先移出再试。" };
        if (cmd === "indexStatus") {
          return new Promise((r) => { resolveStatus = r; });
        }
        return { data: null };
      },
    },
    window: { addEventListener() {} },
    document: { activeElement: null },
    requestAnimationFrame: (fn) => rafs.push(fn),
    esc: (s) => String(s ?? ""),
    $: (id) => ({ settingsLibError: errNode, body: bodyNode, privacyStatus: statusNode, privacyBadge: dummyEl, privacyActions: dummyEl, privacyDetailsBody: dummyEl, settingsRebuild: dummyEl, rollbackButton: dummyEl, snapshotTime: dummyEl }[id] || dummyEl),
    timer: null,
    settingsView: null,
    lookupToken: 0,
    lookupTimer: null,
    clearTimeout() {},
    clearNotice() {},
    closeDialog() {},
    detailNotice() {},
    bindUpload() {},
    bindRebuildControl() {},
    updatingIndex: () => false,
    validProgress: () => true,
    indexProgress: () => "已计入 0/0",
    indexIssues: () => ({ summary: "0 项异常" }),
    revealRebuild() {},
    settingsForeground: () => true,
    focusSettingsStatus() {},
    indexGeneration: 0,
    modal: "",
    page: "settings",
    here: 0,
    filter: "全部",
    rev: false,
    picks: null,
    innerWidth: 1200,
    msg() {},
    render() { ctx.refreshSettingsStatus(); },
    openDialog() {},
    previewStopped: Symbol(),
    checkingRollback: "核对中",
  };
  vm.runInNewContext(
    [
      slice(actionsSrc, "const pc =", "let modelCache;"),
      slice(rendererSrc, "function fmtCacheSize(", "function settingsPage("),
      slice(rendererSrc, "function buildPrivacyState(", "function go("),
      slice(rendererSrc, "function go(", "let dialogRound = 0;"),
      "device.lib = { path: '/lib' }; settings = { id: 'lib-1', rev: 1 }; accessToken = 'tok-1';",
      "this.getPendingScroll = () => pendingLibErrorScroll;",
    ].join("\n"),
    ctx,
  );
  await ctx.switchLibrary("open");
  assert(scrollCalls >= 1);
  assert(errNode.getBoundingClientRect().bottom <= bodyBottom, "初始渲染即应滚入视口底边");
  assert.equal(ctx.getPendingScroll(), true, "等待异步 indexStatus 结算");
  // Simulate async indexStatus growing privacy card layout, pushing #settingsLibError down by 77px!
  errBottom += 77;
  assert(errNode.getBoundingClientRect().bottom > bodyBottom);
  resolveStatus({ data: { paused: true, untracked: true, done: 0, total: 0, errors: [], cache: "/c", size: 0 } });
  await new Promise((r) => setImmediate(r));
  for (const fn of rafs.splice(0)) fn();
  assert.equal(ctx.getPendingScroll(), false);
  assert(errNode.getBoundingClientRect().bottom <= bodyBottom - 12, "异步布局稳定后底边必须留足余量完全落入视口内");
});

test("回归 3Z13-11：在用已登记 .DS_Store 与无扩展名附件重建索引零隔离，缺失与篡改仍严格拒绝", async (t) => {
  const base = await fs.mkdtemp(resolve(".test-3z13-extless-"));
  const hosts = [];
  const finishHost = async (host) => {
    await Promise.race([
      host.index.close().catch(() => {}),
      new Promise((res) => setTimeout(res, 300)),
    ]);
    await host.index.worker?.terminate().catch(() => {});
  };
  t.after(async () => {
    for (const h of hosts) await finishHost(h);
    await fs.rm(base, { recursive: true, force: true });
  });
  // Enforce cleanup-inventory.cjs:308 temporary extension regex (/^[a-zA-Z0-9]{1,12}$/) inside sessionIndex
  const vm = require("node:vm");
  const sessPath = require.resolve("./session.cjs");
  const sessSrc = (await fs.readFile(sessPath, "utf8")).replace(
    'assert(live===state.live && x.args[0]==="parse" && !block[0]);',
    'assert(live===state.live && x.args[0]==="parse" && typeof x.args[1]==="string" && /^[a-zA-Z0-9]{1,12}$/.test(x.args[1]) && !block[0], "临时件参数");',
  );
  assert.ok(sessSrc.includes("临时件参数"), "session.cjs temporary hook must match");
  const sessMod = { exports: {} };
  const sessReq = require("node:module").createRequire(sessPath);
  vm.compileFunction(sessSrc, ["module", "require", "__dirname"], { filename: sessPath })(
    sessMod,
    sessReq,
    require("node:path").dirname(sessPath),
  );
  const { sessionIndex } = sessMod.exports;
  const waitDone = async (index, q) => {
    let r;
    for (let i = 0; i < 80; i++) {
      r = await index.query(q);
      if (r.failed || r.working === false) return r;
      await new Promise((res) => setTimeout(res, 40));
    }
    return r;
  };

  // 1. Positive: active registered .DS_Store + extensionless README + note.txt -> zero quarantine
  {
    const dir = join(base, "ok"), libDir = join(dir, "lib");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const lib = await Library.create(libDir, "k1");
    for (const [name, content] of [[".DS_Store", "registered-ds\n"], ["README", "plain-readme\n"], ["note.txt", "云桥苍鹭五二三\n"]]) {
      const src = join(dir, name);
      await fs.writeFile(src, content);
      await lib.save({ title: name, text: "", note: "", src: "", p: -1, dir: 0, files: [await lib.describe(src)] });
    }
    const host = sessionIndex(dir, lib);
    hosts.push(host);
    await host.clear();
    host.approve();
    assert.equal(await host.index.sync(lib), true);
    const r = await waitDone(host.index, "云桥苍鹭五二三");
    assert.ok(!r.failed && !r.residual, `must not quarantine: ${JSON.stringify(r)}`);
    assert.equal(r.hits.length, 1);
    assert.equal(r.total, 3);
    assert.equal(r.done, 1);
    const byName = new Map(lib.db.items.map((it) => [it.files[0].key, it.files[0].name]));
    const errs = new Map(r.errors.map((e) => [byName.get(e.key), e.error]));
    assert.equal(errs.get(".DS_Store"), "暂不支持该格式");
    assert.equal(errs.get("README"), "暂不支持该格式");
    await finishHost(host);
  }

  // 2. Negative (missing ENOENT): active .DS_Store deleted -> must fail existence/identity check, NOT "暂不支持该格式"
  {
    const dir = join(base, "miss"), libDir = join(dir, "lib");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const lib = await Library.create(libDir, "k2");
    for (const [name, content] of [[".DS_Store", "gone-soon\n"], ["note.txt", "云桥苍鹭五二三\n"]]) {
      const src = join(dir, name);
      await fs.writeFile(src, content);
      await lib.save({ title: name, text: "", note: "", src: "", p: -1, dir: 0, files: [await lib.describe(src)] });
    }
    const dsFile = lib.db.items.find((it) => it.files[0].name === ".DS_Store").files[0];
    await fs.rm(join(libDir, "files", dsFile.key, dsFile.name));
    const host = sessionIndex(dir, lib);
    hosts.push(host);
    await host.clear();
    host.approve();
    const synced = await host.index.sync(lib);
    const r = await waitDone(host.index, "云桥苍鹭五二三");
    assert.ok(!synced || r.failed || r.errors.some((e) => e.key === dsFile.key && e.error !== "暂不支持该格式"),
      `missing .DS_Store must fail integrity/existence check: synced=${synced} r=${JSON.stringify(r)}`);
    assert.ok(!(r.errors || []).some((e) => e.key === dsFile.key && e.error === "暂不支持该格式"));
    await finishHost(host);
  }

  // 3. Negative (1-byte same-size tamper): README modified in place -> SHA-256 verification inside source(f) must reject BEFORE extension check
  {
    const dir = join(base, "tamp"), libDir = join(dir, "lib");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const lib = await Library.create(libDir, "k3");
    const src = join(dir, "README");
    await fs.writeFile(src, "ABCD1234");
    await lib.save({ title: "README", text: "", note: "", src: "", p: -1, dir: 0, files: [await lib.describe(src)] });
    const readmeFile = lib.db.items[0].files[0];
    await fs.writeFile(join(libDir, "files", readmeFile.key, readmeFile.name), "XBCD1234");
    const host = sessionIndex(dir, lib);
    hosts.push(host);
    await host.clear();
    host.approve();
    assert.equal(await host.index.sync(lib), true);
    const r = await waitDone(host.index, "ABCD");
    assert.equal(r.failed, true, "1-byte tampered extensionless file must fail guard.bytes SHA-256 check, not silently pass as unsupported format");
    assert.ok(!(r.errors || []).some((e) => e.key === readmeFile.key && e.error === "暂不支持该格式"));
    await finishHost(host);
  }
});
