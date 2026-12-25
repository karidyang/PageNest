const { metadata } = require("./read-session");
function decision(disk, stage) {
  // 回滚意图优先于先前提交，重启后只能核验已落盘的旧代。
  if (stage === "rollback") return disk === "O" ? "verifyOld" : "stop";
  if (disk === "N" && ["intent", "complete"].includes(stage)) return "verify";
  if (disk === "O" && ["prepared", "intent"].includes(stage)) return "restart";
  return "stop";
}
module.exports = { decision };
const { join, dirname, sep } = require("node:path");
const { createHash } = require("node:crypto");
const {
  Library,
  fixedBytes,
  classify,
  read,
  ensure,
  atomic,
  exists,
  local,
  allFiles,
  identity,
  outsideLibraries,
  stream,
} = require("./library");

const digest = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const registry = (p) => join(p, "location-v2.json");
async function rootId(root) {
  const s = await metadata.lstat(root, { bigint: true });
  ensure(
    s.isDirectory() && (await metadata.realpath(root)) === root,
    "目录身份不可信",
  );
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}
async function load(p, proof) {
  const file = registry(p);
  if (!(await exists(file))) return { roots: {} };
  const before = await identity(file);
  const stat = await metadata.lstat(file);
  ensure(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077),
    "登记权限异常",
  );
  const { data, checksum } = JSON.parse(await fixedBytes(file, before));
  ensure((await identity(file)) === before, "登记读取期间变化");
  if (proof) proof.identity = before;
  ensure(data?.roots && digest(data) === checksum, "登记损坏，请独立恢复");
  return data;
}
function exclusive(data, id, root, rid) {
  ensure(
    !Object.entries(data.roots).some(
      ([key, row]) => key !== id && (row.root === root || row.identity === rid),
    ),
    "目标已有其他绑定",
  );
}
function trustedTarget(data, db, root, rid) {
  exclusive(data, db.id, root, rid);
  // 字节相同的副本不能继承旧绑定。卷、目录号和出生时间必须来自同一个可信目录。
  const old = data.roots[db.id];
  ensure(
    /^[1-9]\d*:[1-9]\d*:[1-9]\d*$/.test(rid) && (!old || old.identity === rid),
    "目标目录身份与可信登记冲突或无法确认，请独立恢复",
  );
}
async function unchanged(p, expected, root, db) {
  const proof = {};
  const data = await load(p, proof);
  ensure(
    proof.identity === expected.registry &&
      digest(data) === expected.digest &&
      (await rootId(root)) === expected.target,
    "登记或目标身份已变化，请重新核对",
  );
  trustedTarget(data, db, root, expected.target);
}
// 主窗口已有忙状态；同进程其他调用也不能同时提交同一份登记。
const writing = new Set();
async function bind(p, lib, receipt, approval = false, save = atomic) {
  const path = registry(p);
  ensure(!writing.has(path), "登记正在更新，请重试");
  writing.add(path);
  try {
    await commitBinding(p, lib, receipt, approval, save);
  } finally {
    writing.delete(path);
  }
}
async function commitBinding(p, lib, receipt, approval, save) {
  const proof = {};
  const data = await load(p, proof),
    { db, root, secret } = lib,
    old = data.roots[db.id],
    identity = await rootId(root);
  const relocate = approval && !!old;
  const baseline = approval || {
    registry: proof.identity,
    digest: digest(data),
    target: identity,
  };
  exclusive(data, db.id, root, identity);
  ensure(
    !old || (old.identity === identity && (relocate || old.root === root)),
    "同 ID 库冲突，请独立恢复",
  );
  if (approval) {
    ensure(
      proof.identity === approval.registry &&
        digest(data) === approval.digest &&
        identity === approval.target,
      "确认期间登记或目标身份已变化",
    );
    trustedTarget(data, db, root, identity);
  }
  const retired = receipt || old?.retired;
  ensure(!db.migration || retired?.id === db.migration.id, "缺少迁移退役凭据");
  data.roots[db.id] = {
    root,
    identity,
    priorRoots: relocate
      ? [...new Set([...(old.priorRoots || []), old.root])].filter(
          (x) => x !== root,
        )
      : old?.priorRoots || [],
    secret,
    rev: db.rev,
    checksum: digest(db),
    retired,
  };
  data.id = db.id;
  const record = { data, checksum: digest(data) };
  // 迁移使用持锁助手核验原登记和目标；普通登记由 atomic 在临时件刷盘后核验。
  if (save !== atomic) return save(registry(p), record);
  const recheck = async () => {
    if (relocate) {
      await checkMissing(old, db);
      for (const previous of old.priorRoots || [])
        ensure(!(await exists(previous)), "原登记根已重新出现，请核对副本冲突");
    }
    if (approval)
      ensure(digest(await read(root)) === digest(db), "提交前清单已变化");
    await unchanged(p, baseline, root, db);
  };
  await save(registry(p), record, async () => {
    await recheck();
    // 拒绝之前不动新分区；一旦登记改名成功，禁读标记必须已刷盘。
    if (relocate)
      await approval.index.inheritStop(
        { root: old.root, db },
        lib,
        approval.state,
        recheck,
      );
  });
}
async function verified(file, f) {
  const before = await identity(file);
  return require("./read-session").withFile(file, async (h, consume, step) => {
    const id = async () => {
      const s = await step(() => h.stat({ bigint: true }));
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
    };
    ensure(
      (await id()) === before &&
        Number((await step(() => h.stat())).size) === f.size,
      "附件身份或长度变化",
    );
    const hash = createHash("sha256");
    await consume((bytes) => hash.update(bytes));
    ensure(
      hash.digest("hex") === f.hash &&
        (await id()) === before &&
        (await identity(file)) === before,
      "附件内容或身份变化",
    );
    return before;
  });
}
function histories(db) {
  for (const group of db.splitHistory || [])
    if (group.reason)
      ensure(
        ["组内有资料已永久删除", "组内有资料已再次拆分"].includes(group.reason),
        "历史失效原因不可信",
      );
  const rows = new Map(db.items.map((r) => [r.id, r]));
  for (const g of [
    ...(db.mergeHistory || []),
    ...(db.splitHistory || []).filter((g) => !g.reason),
  ]) {
    ensure(
      (g.digests || [g.digest]).every(
        (d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d),
      ),
      "历史摘要无效",
    );
    const hidden = g.originals || [g.original];
    const keys = allFiles({ items: hidden }).map((f) => f.key);
    ensure(
      keys.every((k) => typeof k === "string" && /^[a-f0-9-]{36}$/.test(k)) &&
        new Set(keys).size === keys.length,
      "历史附件键冲突",
    );
  }
  const keys = (rs) =>
    allFiles({ items: rs })
      .map((f) => JSON.stringify(f))
      .sort();
  // 无论成员是否被编辑，旧版本拆分生成的行都要按同一算法还原。
  function splitMember(g, i, updated) {
    const old = g.original,
      f = old.files[i];
    return {
      ...old,
      id: g.ids[i],
      title: i ? f.name : old.title,
      kind: classify([f], old.text, old.kind),
      files: [f],
      removed: i ? [] : old.removed,
      updated,
      moveRev: i ? 0 : (old.moveRev || 0) + 1,
    };
  }
  // 先展开被后续组合遮蔽的记录，否则会把仍可撤销的历史误判成编辑冲突。
  const groups = [
    ...(db.mergeHistory || []),
    ...(db.splitHistory || []).filter((g) => !g.reason),
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const g of [...groups].reverse()) {
      const members = (g.ids || [g.id]).map((id) => rows.get(id));
      if (
        members.some((r, i) => !r || digest(r) !== (g.digests || [g.digest])[i])
      )
        continue;
      const original = g.originals || [g.original];
      ensure(
        digest(keys(members)) === digest(keys(original)),
        "可恢复历史与附件不符",
      );
      // 集合相同仍可能错位，须与旧版撤销实际检查的逐行归属一致。
      if (g.ids)
        members.forEach((row, i) => {
          ensure(
            !row.deleted &&
              digest(splitMember(g, i, members[0].updated)) === g.digests[i],
            "拆分历史顺序或成员归属不符",
          );
        });
      members.forEach((r) => rows.delete(r.id));
      original.forEach((r) => rows.set(r.id, r));
      groups.splice(groups.indexOf(g), 1);
      changed = true;
    }
  }
  for (const g of groups) {
    const members = (g.ids || [g.id]).map((id) => rows.get(id));
    ensure(members.every(Boolean), "无法核实历史成员");
    if (db.version !== 1) continue;
    ensure(g.ids, "历史合并摘要不符，无法证明冲突来源");
    // 未编辑的同组成员保留拆分时点，按旧版算法逐行重算，避免改名掩盖相邻成员的损坏。
    const unchanged = members.find((r, i) => digest(r) === g.digests[i]);
    ensure(unchanged, "拆分历史缺少可核实的拆分时点");
    members.forEach((row, i) => {
      const old = g.original,
        f = old.files[i],
        expected = splitMember(g, i, unchanged.updated);
      ensure(digest(expected) === g.digests[i], "拆分历史成员摘要与原件不符");
      if (digest(row) === g.digests[i]) return;
      const current = allFiles({ items: [row] });
      for (const original of allFiles({ items: [expected] })) {
        const match = current.find((x) => x.key === original.key);
        ensure(
          match
            ? digest(match) === digest(original)
            : original === f &&
                row.files.length === 1 &&
                row.files[0].name !== f.name &&
                row.files[0].original === f.original &&
                row.files[0].hash === f.hash &&
                row.files[0].size === f.size,
          "拆分历史缺件或冲突无法证明",
        );
      }
    });
  }
}
async function inspect(root, name = "backup.json", clean = true) {
  const rid = await rootId(root),
    manifest = join(root, name),
    mid = await identity(manifest),
    proof = { identity: mid },
    db = await read(root, name, proof);
  const files = allFiles(db);
  if (clean)
    ensure(
      !db.stage &&
        !db.garbage &&
        !db.pending &&
        !db.tasks?.length &&
        !files.some((f) => f.pending || f.signature),
      "有未决操作，请回原版本核对",
    );
  if (clean) histories(db);
  const base = join(root, "files"),
    folder = await rootId(base),
    entries = [];
  if (clean)
    ensure(
      (await metadata.readdir(root)).every((x) =>
        [name, "files", ".DS_Store"].includes(x),
      ) && (await metadata.readdir(base)).length === files.length,
      "目录存在未知或未决文件",
    );
  for (const f of files) {
    const dir = join(base, f.key),
      id = await rootId(dir);
    if (clean)
      ensure((await metadata.readdir(dir)).length === 1, "附件目录有额外文件");
    entries.push([f.key, id, await verified(join(dir, f.name), f)]);
  }
  ensure(
    createHash("sha256")
      .update(await fixedBytes(manifest, mid))
      .digest("hex") === proof.hash &&
      (await rootId(root)) === rid &&
      (await rootId(base)) === folder,
    "核验期间目录已变化",
  );
  return {
    db,
    manifestHash: proof.hash,
    evidence: digest([rid, mid, folder, entries, db]),
    stable: digest([
      rid,
      folder,
      entries.map(([k, id, x]) => [k, id, x.split(":").slice(0, 4)]),
      mid.split(":").slice(0, 4),
      proof.hash,
      db,
    ]),
  };
}
async function checkMissing(old, db) {
  const parent = dirname(old.root);
  ensure(
    !(await exists(old.root)) &&
      (await metadata.realpath(parent)) === parent &&
      String((await metadata.stat(parent)).dev) ===
        old.identity.split(":")[0] &&
      old.checksum === digest(db),
    "旧根仍在、离线或清单有冲突，请独立恢复",
  );
  // 能查到父目录元数据不代表能读它；不能把权限拒绝当作已搬走。
  const { constants } = require("node:fs");
  await require("./read-session").observe(() =>
    require("node:fs/promises").access(parent, constants.R_OK | constants.X_OK),
  );
  ensure(!(await exists(old.root)), "原登记根已重新出现，请核对副本冲突");
}
async function registered(p, root, confirm, protect = (run) => run()) {
  const proofBefore = {};
  const data = await load(p, proofBefore);
  root ||= data.roots[data.id]?.root;
  if (!root) return null;
  const rid = await rootId(root),
    db = await read(root),
    old = data.roots[db.id];
  ensure(db.version === 2, "旧版库禁止原地升级，请选择旧版备份恢复到新目录");
  for (const previous of old?.priorRoots || [])
    ensure(!(await exists(previous)), "原登记根已重新出现，请核对副本冲突");
  if (db.migration) {
    const id = db.migration.id;
    if (
      db.migration.rule === 3 &&
      /^[a-f0-9-]{36}$/.test(id) &&
      (await exists(join(p, id + ".intent")))
    )
      return protect(() => require("./migration").resume(p, root, db));
    ensure(
      typeof id === "string" &&
        /^[a-f0-9-]{36}$/.test(id) &&
        old?.retired?.id === id,
      "缺少可信退役登记，当前无法重获持续独占，停止打开",
    );
    ensure(
      !(await exists(join(p, id + ".intent"))),
      "存在活动迁移或退役中断，无法重获独占",
    );
    const file = join(p, id + ".retired");
    await identity(file);
    const stat = await metadata.lstat(file);
    ensure(
      !(stat.mode & 0o077) && stat.uid === process.getuid(),
      "退役凭据归属异常",
    );
    const { data: r, checksum } = JSON.parse(await fixedBytes(file));
    ensure(
      checksum === digest(r) &&
        r.stage === "complete" &&
        r.seq === 3 &&
        r.id === id &&
        r.N === old.retired.N &&
        r.snapshot === old.retired.snapshot &&
        r.targetId === db.id &&
        r.sourceId === db.migration.sourceId &&
        r.O === db.migration.checksum &&
        old.retired.rev === db.migration.rev + 1 &&
        db.rev >= old.retired.rev,
      "退役凭据与迁移代次不符",
    );
    if (db.migration.protocol === 4 || old.retired.protocol === 4) {
      const { readRecord } = require("./migration");
      const active = await readRecord(join(p, id + ".activated")),
        phase = await readRecord(join(p, id + ".unseal"));
      ensure(
        old.retired.protocol === 4 &&
          db.migration.protocol === 4 &&
          active.stage === "intent" &&
          active.seq === 2 &&
          digest({ ...active, stage: "complete", seq: 3 }) === digest(r) &&
          phase.stage === "unsealing" &&
          phase.id === id &&
          phase.seq === 4 &&
          phase.previous === digest(r),
        "激活凭据或解封阶段冲突",
      );
    }
    if (db.rev === old.retired.rev) ensure(digest(db) === r.N, "发布摘要不符");
  } else ensure(!old?.retired, "迁移证据缺失");
  const moving = old && old.root !== root;
  if (old && !moving) exclusive(data, db.id, root, rid);
  if (!old || moving) {
    ensure(confirm, "未登记资料库，请手动核对");
    const proof = await inspect(root, "library.json");
    const approval = {
      registry: proofBefore.identity,
      digest: digest(data),
      target: rid,
    };
    trustedTarget(data, db, root, rid);
    if (moving) {
      await checkMissing(old, db);
      const { ContentIndex } = require("./content");
      approval.index = new ContentIndex(p);
      approval.state = approval.index.stopState({ root: old.root, db });
      ensure(
        approval.state !== "question",
        "清理待确认，请将资料库放回原位置后重新确认或取消",
      );
    }
    ensure(digest(proof.db) === digest(db), "预检期间清单已变化");
    await unchanged(p, approval, root, db);
    ensure(
      await confirm(
        moving ? "重新定位资料库？" : "确认此资料库来源可信？",
        root,
      ),
      "已取消",
    );
    ensure(
      (await inspect(root, "library.json")).evidence === proof.evidence &&
        digest(proof.db) === digest(db) &&
        (!moving || !(await exists(old.root))),
      "确认期间位置或清单已变化",
    );
    await bind(p, new Library(root, db), null, approval);
    return registered(p, root);
  }
  ensure(
    rid === old.identity &&
      old.secret &&
      (!db.migration || db.migration.id === old.retired?.id) &&
      db.rev >= old.rev &&
      (db.rev !== old.rev || digest(db) === old.checksum),
    "登记与磁盘冲突，停止打开",
  );
  const actual = await inspect(root, "library.json", false);
  ensure(
    digest(actual.db) === digest(db) && (await rootId(root)) === rid,
    "核验期间清单或目录变化",
  );
  const lib = await Library.open(root, old.secret, db.id);
  // 自动重开 A 不能用等值改写破坏 B 的恢复基线。恢复动作若真正更新了清单，仍须登记。
  const proofAfter = {};
  ensure(
    digest(await load(p, proofAfter)) === digest(data) &&
      proofAfter.identity === proofBefore.identity &&
      (await rootId(root)) === rid,
    "核验期间登记或目录变化",
  );
  if (
    data.id === db.id &&
    lib.root === old.root &&
    lib.secret === old.secret &&
    lib.db.rev === old.rev &&
    digest(lib.db) === old.checksum
  )
    lib.bound = true;
  lib.priorRoots = old.priorRoots || [];
  return lib;
}
function budget(db, block) {
  const round = (n) => Math.ceil(n / block) * block,
    files = allFiles(db);
  const F = files.reduce((sum, f) => sum + round(f.size), 0);
  const M = round(
    16 * 1024 ** 2 +
      Buffer.byteLength(JSON.stringify(db)) * 12 +
      (files.length + 1) * block * 12,
  );
  const peak = 2 * F + M;
  return { F, M, required: peak + Math.max(1024 ** 3, round(peak * 0.05)) };
}
// 共用容器的各卷在同一阶段竞争空间，不能把各卷可用量相加。
function checkPools(stages, volumes, pools) {
  const safe = (n) => Number.isSafeInteger(n) && n >= 0;
  for (const stage of stages) {
    const totals = new Map();
    for (const [key, need] of Object.entries(stage)) {
      const v = volumes[key];
      ensure(
        v &&
          safe(v.free) &&
          safe(v.quota) &&
          safe(need) &&
          need <= Math.min(v.free, v.quota),
        "卷配额不足或未知",
      );
      totals.set(v.pool, (totals.get(v.pool) || 0) + need);
    }
    for (const [pool, n] of totals) {
      const reserve = Math.max(1024 ** 3, Math.ceil(n * 0.05));
      ensure(
        safe(n + reserve) && safe(pools[pool]) && pools[pool] >= n + reserve,
        "共享空间池不足或未知",
      );
    }
  }
}
async function upgrade(source, parent, p, authorize, witness) {
  await load(p);
  await local(source);
  await local(parent);
  await outsideLibraries(parent);
  ensure(!(await metadata.readdir(parent)).length, "请选择独立空目标");
  const proof = await inspect(source),
    { db } = proof;
  ensure(
    db.version === 1 && !parent.startsWith(source + sep) && source !== parent,
    "仅允许独立旧版备份",
  );
  return require("./migration").migrate(
    source,
    parent,
    p,
    authorize,
    witness,
    proof,
  );
}
async function exportFile(source, target, expected) {
  const parent = await metadata.realpath(dirname(target));
  await outsideLibraries(parent);
  const out = join(parent, require("node:path").basename(target));
  ensure(!(await exists(out)), "另存位置已存在，拒绝覆盖");
  ensure(
    (await stream(source, out)) === expected,
    "导出时原件有变化，请核对副本",
  );
}
Object.assign(module.exports, {
  registered,
  rootId,
  checkPools,
  exportFile,
  verified,
  bind,
  upgrade,
  inspect,
  budget,
  load,
});
