const fs = require("node:fs/promises"),
  { join, dirname } = require("node:path"),
  { randomUUID, createHash } = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const {
  Library,
  ensure,
  exists,
  allFiles,
  stream,
  syncDir,
  identity,
  outsideLibraries,
  local,
  mapping,
  envelope,
} = require("./library");
const { capacity } = require("./capacity");
const { inspect, rootId, bind, load } = require("./protection");
const hash = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const tool = join(__dirname, "publish"),
  native = (...args) => require("node:util").promisify(execFile)(tool, args);
const ino = async (path) =>
  String((await fs.lstat(path, { bigint: true })).ino);
async function privateDir(path) {
  const s = await fs.lstat(path);
  ensure(
    s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077),
    "请选择当前账户独有的 0700 私有目录",
  );
  return rootId(path);
}
async function hold(parent, p, fn) {
  const pid = await privateDir(parent),
    profile = await rootId(p);
  const child = spawn(tool, [
    "hold",
    parent,
    await ino(parent),
    p,
    await ino(p),
  ]);
  const lines = require("node:readline")
    .createInterface({ input: child.stdout })
    [Symbol.asyncIterator]();
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  const close = new Promise((resolve) => child.once("close", resolve));
  const check = async () =>
    ensure(
      child.exitCode === null &&
        child.signalCode === null &&
        (await privateDir(parent)) === pid &&
        (await rootId(p)) === profile,
      "目标或登记失锁，停止操作",
    );
  try {
    ensure(
      (await lines.next()).value === "locked",
      "不能取得独占保护，请选择启用所有权的本地 APFS 或 HFS+ 私有目录",
    );
    await check();
    return await fn(check, async (r) => {
      await check();
      child.stdin.write(
        [r.id, r.wrapper.split(":")[1], r.root.split(":")[1]].join(" ") + "\n",
      );
      ensure(
        (await lines.next()).value === "published",
        "目标已占用或发布失败，请保留现场",
      );
      await check();
    });
  } finally {
    child.stdin.end();
    await close;
  }
}
async function record(file, data) {
  await fs.writeFile(file, JSON.stringify({ data, checksum: hash(data) }), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  await syncDir(dirname(file));
}
async function readRecord(file) {
  const before = await identity(file),
    stat = await fs.lstat(file);
  ensure(!(stat.mode & 0o077) && stat.uid === process.getuid(), "日志权限异常");
  const { data, checksum } = JSON.parse(await fs.readFile(file));
  ensure(
    hash(data) === checksum && before === (await identity(file)),
    "迁移日志损坏",
  );
  return data;
}
async function guardTree(root, name, db, op, expected) {
  const files = allFiles(db);
  const names = [
    ...files.map((f) => join("files", f.key, f.name)),
    ...files.map((f) => join("files", f.key)),
    "files",
    name,
    ".",
  ];
  const ids = [];
  for (const [i, n] of names.entries()) {
    const path = join(root, n),
      s = await fs.lstat(path, { bigint: true });
    ensure(
      s.uid === BigInt(process.getuid()) &&
        !(s.mode & 0o077n) &&
        !s.isSymbolicLink(),
      "封存对象权限或归属不可信",
    );
    const id = [s.dev, s.ino, s.birthtimeNs].join(":");
    ensure(!expected || id === expected[i], "封存对象被替换");
    ids.push(id);
    await native(op, path, String(s.ino));
  }
  return ids;
}
async function copy(root, name, db, src, space, progress, check) {
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(join(root, "files"), { mode: 0o700 });
  for (const f of allFiles(db)) {
    await check();
    await space.verify(progress.copied);
    const from = join(src, "files", f.key, f.name),
      to = join(root, "files", f.key, f.name);
    await fs.mkdir(dirname(to), { mode: 0o700 });
    const same = (await fs.stat(from)).dev === (await fs.stat(root)).dev;
    let clone = same && space.record.target.apfs;
    if (clone) {
      // 只使用强制克隆，权限、空间或未知错误决不切换为普通复制。
      try {
        await native("clone", from, to);
      } catch (e) {
        ensure([18, 45, 102].includes(e.code), "强制克隆失败，停止迁移");
        await space.verify(progress.copied);
        progress.consent = await progress.authorize(
          "系统不支持强制克隆，允许按完整复制预算继续？",
          "每份 " + space.record.F + " 字节",
        );
        clone = false;
        progress.operations.push({
          key: f.key,
          method: "clonefile",
          errno: e.code,
        });
      }
    }
    if (clone) {
      if (name === "backup.json" && (await fs.stat(to)).mode & 0o077)
        await fs.chmod(to, 0o600);
    } else {
      ensure(progress.consent, "未授权完整复制");
      ensure((await stream(from, to)) === f.hash, "备份附件哈希不符");
      progress.copied +=
        Math.ceil(f.size / space.record.target.block) *
        space.record.target.block;
    }
    const stat = await fs.stat(to, { bigint: true });
    ensure(
      !same || stat.ino !== (await fs.stat(from, { bigint: true })).ino,
      "副本身份重复",
    );
    progress.operations.push({
      key: f.key,
      method: clone ? "clonefile" : "copy",
      blocks: String(stat.blocks),
      ino: String(stat.ino),
    });
    await space.verify(progress.copied);
    const h = await fs.open(to, "r");
    try {
      await h.sync();
    } finally {
      await h.close();
    }
    await syncDir(dirname(to));
  }
  await space.verify(progress.copied);
  await syncDir(join(root, "files"));
  await fs.writeFile(join(root, name), JSON.stringify(envelope(db)), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  await syncDir(root);
  await syncDir(dirname(root));
  return guardTree(root, name, db, "seal");
}
async function verifySnapshot(r) {
  const proof = await inspect(r.snapshot);
  ensure(
    proof.evidence === r.S &&
      hash(proof.db) === r.O &&
      proof.db.id === r.sourceId,
    "快照身份或清册变化",
  );
  await guardTree(r.snapshot, "backup.json", proof.db, "check", r.snapshotIds);
  return proof.db;
}
async function finish(p, r, db, check) {
  const { id, target, parent } = r;
  ensure(
    r.seq === 2 &&
      r.stage === "intent" &&
      id === db.migration.id &&
      r.targetId === db.id &&
      r.N === hash(db) &&
      r.O === db.migration.checksum &&
      db.rev === r.rev &&
      r.sourceId === db.migration.sourceId &&
      target === join(parent, "Shiye-" + id, "library") &&
      r.snapshot === join(parent, "snapshot-" + id),
    "提交意图冲突",
  );
  const prepared = await readRecord(join(p, id + ".prepared"));
  ensure(
    prepared.seq === 1 &&
      prepared.stage === "prepared" &&
      hash(prepared) === r.previous &&
      prepared.S === r.S &&
      prepared.N === r.N &&
      prepared.id === id,
    "日志序列冲突",
  );
  await check();
  const old = await verifySnapshot(r);
  ensure(
    old.rev + 1 === db.rev && hash(mapping(old)) === hash(db.mapping),
    "版本或映射冲突",
  );
  const space = await capacity(parent, p, db, 0);
  const verify = async () => {
    await check();
    ensure(
      (await rootId(parent)) === r.parentId &&
        (await rootId(dirname(target))) === r.wrapper &&
        (await rootId(target)) === r.root &&
        (await inspect(target, "library.json")).evidence === r.T,
      "发布身份变化",
    );
    await guardTree(target, "library.json", db, "check", r.ids);
    ensure(
      hash(await readRecord(join(p, id + ".intent"))) === hash(r),
      "意图变化",
    );
  };
  await verify();
  await space.verify();
  await syncDir(parent);
  const retired = join(p, id + ".retired"),
    done = { ...r, stage: "complete", seq: 3 };
  if (await exists(retired))
    ensure(hash(await readRecord(retired)) === hash(done), "退役冲突");
  else await record(retired, done);
  const reg = await load(p),
    entry = reg.roots[db.id];
  ensure(
    !entry ||
      (entry.retired?.id === id &&
        entry.identity === r.root &&
        entry.checksum === r.N),
    "登记冲突",
  );
  await verify();
  await space.verify();
  const lib = new Library(target, db, entry?.secret);
  if (!entry)
    await bind(p, lib, {
      id,
      N: r.N,
      rev: db.rev,
      snapshot: r.snapshot,
      time: r.time,
    });
  await check();
  // 退役和登记均持久化后才解除私有副本保护，任何中断都不触碰来源。
  await guardTree(target, "library.json", db, "release", r.ids);
  await check();
  ensure(
    hash((await inspect(target, "library.json")).db) === r.N,
    "启用前清单冲突",
  );
  await fs.unlink(join(p, id + ".intent"));
  await syncDir(p);
  return lib;
}
async function resume(p, target, db) {
  const id = db.migration.id,
    r = await readRecord(join(p, id + ".intent"));
  ensure(
    r.target === target && r.id === id && r.stage === "intent" && r.seq === 2,
    "退役中断或回滚意图冲突",
  );
  return hold(dirname(dirname(target)), p, (check) => finish(p, r, db, check));
}
async function migrate(source, parent, p, authorize, witness, proof) {
  ensure(
    process.platform === "darwin" && witness && authorize,
    "无法证明静态来源及目标独占，请核对旧版原库和完整备份",
  );
  await local(witness);
  const { db, evidence } = proof;
  await outsideLibraries(parent);
  ensure(
    source !== witness && source !== p && parent !== p,
    "请使用独立来源、备份和目标",
  );
  const original = await inspect(witness, "library.json");
  ensure(
    hash(original.db) === hash(db) && original.db.version === 1,
    "旧版原库与备份版本不符，请使用旧版重新完整备份",
  );
  ensure(!(await load(p)).roots[db.id], "旧库 ID 已登记，停止迁移");
  return hold(parent, p, async (check, publish) => {
    const id = randomUUID(),
      snapshot = join(parent, "snapshot-" + id),
      stage = join(parent, ".stage-" + id),
      target = join(parent, "Shiye-" + id, "library");
    ensure(!(await fs.readdir(parent)).length, "目标被占用");
    const space = await capacity(parent, p, db);
    const physical =
      !space.record.target.apfs ||
      (await fs.stat(source)).dev !== (await fs.stat(parent)).dev;
    const progress = {
      copied: 0,
      operations: [],
      authorize,
      consent:
        physical &&
        (await authorize(
          "跨卷或不支持克隆，允许完整复制？",
          "每份 " + space.record.F + " 字节，保留原件及快照。",
        )),
    };
    ensure(!physical || progress.consent, "未授权复制");
    const unchanged = async () => {
      await check();
      ensure(
        (await inspect(source)).evidence === evidence &&
          (await inspect(witness, "library.json")).evidence ===
            original.evidence,
        "原库或备份发生变化，已停止",
      );
    };
    await unchanged();
    const snapshotIds = await copy(
      snapshot,
      "backup.json",
      db,
      source,
      space,
      progress,
      check,
    );
    const sealed = await inspect(snapshot);
    ensure(hash(sealed.db) === hash(db), "封存清册不符");
    await unchanged();
    const time = new Date().toISOString();
    const next = {
      ...sealed.db,
      id: randomUUID(),
      version: 2,
      mapping: mapping(sealed.db),
      rev: db.rev + 1,
      migration: {
        id,
        sourceId: db.id,
        rev: db.rev,
        checksum: hash(db),
        rule: 3,
      },
    };
    const r = {
      id,
      parent,
      parentId: await rootId(parent),
      source,
      witness,
      original: original.evidence,
      evidence,
      time,
      sourceId: db.id,
      targetId: next.id,
      O: hash(db),
      N: hash(next),
      rev: next.rev,
      snapshot,
      snapshotIds,
      S: sealed.evidence,
      target,
      plan: space.record,
      stage: "prepared",
      seq: 1,
    };
    await verifySnapshot(r);
    ensure(
      await authorize(
        "从已封存的旧版快照另建资料库？",
        witness +
          "\n封存时间 " +
          time +
          "，版本 " +
          db.rev +
          "。之后的改动不会带入。原库与快照保留。\n" +
          target,
      ),
      "已取消，保留快照",
    );
    await unchanged();
    await space.verify(progress.copied);
    await fs.writeFile(
      join(p, id + ".source"),
      await fs.readFile(join(source, "backup.json")),
      { flag: "wx", mode: 0o600, flush: true },
    );
    await unchanged();
    await record(join(p, id + ".prepared"), r);
    await fs.mkdir(stage, { mode: 0o700 });
    const dest = join(stage, "library"),
      ids = await copy(
        dest,
        "library.json",
        next,
        snapshot,
        space,
        progress,
        check,
      );
    const intent = {
      ...r,
      seq: 2,
      stage: "intent",
      previous: hash(r),
      ids,
      T: (await inspect(dest, "library.json")).evidence,
      root: await rootId(dest),
      wrapper: await rootId(stage),
      operations: progress.operations,
    };
    await space.verify(progress.copied);
    await record(join(p, id + ".intent"), intent);
    await unchanged();
    await verifySnapshot(r);
    await guardTree(dest, "library.json", next, "check", ids);
    ensure(
      (await inspect(dest, "library.json")).evidence === intent.T &&
        hash(await readRecord(join(p, id + ".intent"))) === hash(intent),
      "发布前身份或日志变化",
    );
    await space.verify(progress.copied);
    await unchanged();
    await publish(intent);
    await syncDir(parent);
    return finish(p, intent, next, check);
  });
}
module.exports = { migrate, resume, verifySnapshot, readRecord };
// 旧包不会合并增量。先在私有库外保留新版全量副本和变化清单，再独立核算恢复目标。
async function rollbackCopy(p, lib, delta, dest) {
  const id = lib.db.migration?.id;
  ensure(
    lib.db.migration?.rule === 3 && /^[a-f0-9-]{36}$/.test(id),
    "无可用快照",
  );
  const r = await readRecord(join(p, id + ".retired"));
  ensure(
    r.id === id &&
      r.stage === "complete" &&
      r.seq === 3 &&
      r.targetId === lib.db.id &&
      !(await exists(join(p, id + ".intent"))),
    "退役证据不完整",
  );
  for (const d of [delta, dest]) {
    await local(d);
    await outsideLibraries(d);
    await privateDir(d);
    ensure(!(await fs.readdir(d)).length, "请选择独立的空目录");
  }
  ensure(delta !== dest, "两个目录必须独立");
  const old = await verifySnapshot(r);
  const saved = await capacity(delta, p, lib.db, 1);
  const current = (await inspect(lib.root, "library.json")).db;
  ensure(hash(current) === hash(lib.db), "新版已变化，停止回退");
  const backup = join(delta, "v2-backup");
  await lib.backup(backup, false, saved);
  ensure(hash((await inspect(backup)).db) === hash(current), "新版副本未核验");
  const prior = new Map(old.items.map((i) => [i.id, i]));
  const diff = {
    time: r.time,
    base: r.O,
    current: hash(current),
    added: [],
    changed: [],
    deleted: [],
    relations:
      hash([old.projects, old.folders, old.mergeHistory, old.splitHistory]) !==
      hash([
        current.projects,
        current.folders,
        current.mergeHistory,
        current.splitHistory,
      ]),
  };
  for (const row of current.items) {
    const before = prior.get(row.id);
    if (!before) diff.added.push(row.id);
    else if (row.deleted && !before.deleted) diff.deleted.push(row.id);
    else if (hash(row) !== hash(before)) diff.changed.push(row.id);
    prior.delete(row.id);
  }
  diff.deleted.push(...prior.keys());
  await record(join(delta, "changes.json"), diff);
  await capacity(dest, p, old, 1);
  await lib.check();
  return (
    "快照 " +
    r.time +
    "\n" +
    r.snapshot +
    "\n恢复到 " +
    dest +
    "\n新增 " +
    diff.added.length +
    "，修改 " +
    diff.changed.length +
    "，删除 " +
    diff.deleted.length +
    "。旧版不合并增量。请保留 " +
    delta
  );
}
module.exports.rollbackCopy = rollbackCopy;
