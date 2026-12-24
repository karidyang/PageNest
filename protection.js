function decision(disk, stage) {
  // 回滚意图优先于先前提交，重启后只能核验已落盘的旧代。
  if (stage === "rollback") return disk === "O" ? "verifyOld" : "stop";
  if (disk === "N" && ["intent", "complete"].includes(stage)) return "verify";
  if (disk === "O" && ["prepared", "intent"].includes(stage)) return "restart";
  return "stop";
}
module.exports = { decision };
const fs = require("node:fs/promises"),
  { constants, existsSync } = require("node:fs"),
  { join, dirname, sep } = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const {
  Library,
  read,
  ensure,
  atomic,
  exists,
  local,
  syncDir,
  allFiles,
  identity,
  mapping,
  envelope,
  outsideLibraries,
  stream,
} = require("./library");
const exec = require("node:util").promisify(
  require("node:child_process").execFile,
);
const tool = join(
  __dirname,
  existsSync(join(__dirname, "publish")) ? "publish" : "dist/publish",
);
const digest = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const registry = (p) => join(p, "location-v2.json");
async function rootId(root) {
  const s = await fs.lstat(root, { bigint: true });
  ensure(
    s.isDirectory() && (await fs.realpath(root)) === root,
    "目录身份不可信",
  );
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}
async function load(p) {
  const file = registry(p);
  if (!(await exists(file))) return { roots: {} };
  const stat = await fs.lstat(file);
  ensure(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077),
    "登记权限异常",
  );
  const { data, checksum } = JSON.parse(await fs.readFile(file));
  ensure(data?.roots && digest(data) === checksum, "登记损坏，请独立恢复");
  return data;
}
async function bind(p, lib, receipt, relocate = false) {
  const data = await load(p),
    { db, root, secret } = lib,
    old = data.roots[db.id],
    identity = await rootId(root);
  ensure(
    !old || relocate || (old.root === root && old.identity === identity),
    "同 ID 库冲突，请独立恢复",
  );
  const retired = receipt || old?.retired;
  ensure(!db.migration || retired?.id === db.migration.id, "缺少迁移退役凭据");
  data.roots[db.id] = {
    root,
    identity,
    secret,
    rev: db.rev,
    checksum: digest(db),
    retired,
  };
  data.id = db.id;
  await atomic(registry(p), { data, checksum: digest(data) });
}
async function verified(file, f) {
  const before = await identity(file),
    h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const id = async () => {
      const s = await h.stat({ bigint: true });
      return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
    };
    ensure(
      (await id()) === before && Number((await h.stat()).size) === f.size,
      "附件身份或长度变化",
    );
    const hash = createHash("sha256");
    for await (const bytes of h.createReadStream({ autoClose: false }))
      hash.update(bytes);
    ensure(
      hash.digest("hex") === f.hash &&
        (await id()) === before &&
        (await identity(file)) === before,
      "附件内容或身份变化",
    );
    return before;
  } finally {
    await h.close();
  }
}
function histories(db) {
  const rows = new Map(db.items.map((r) => [r.id, r]));
  const keys = (rs) =>
    allFiles({ items: rs })
      .map((f) => JSON.stringify(f))
      .sort();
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
      members.forEach((r) => rows.delete(r.id));
      original.forEach((r) => rows.set(r.id, r));
      groups.splice(groups.indexOf(g), 1);
      changed = true;
    }
  }
  for (const g of groups)
    ensure(
      (g.ids || [g.id]).every(
        (id) =>
          rows.has(id) ||
          db.items.some((r) => r.id === id) ||
          (db.mergeHistory || []).some((m) =>
            m.originals.some((r) => r.id === id),
          ),
      ),
      "无法核实历史成员",
    );
}
async function inspect(root, name = "backup.json", clean = true) {
  const rid = await rootId(root),
    manifest = join(root, name),
    mid = await identity(manifest),
    db = await read(root, name);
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
      (await fs.readdir(root)).every((x) =>
        [name, "files", ".DS_Store"].includes(x),
      ) && (await fs.readdir(base)).length === files.length,
      "目录存在未知或未决文件",
    );
  for (const f of files) {
    const dir = join(base, f.key),
      id = await rootId(dir);
    if (clean)
      ensure((await fs.readdir(dir)).length === 1, "附件目录有额外文件");
    entries.push([f.key, id, await verified(join(dir, f.name), f)]);
  }
  ensure(
    (await identity(manifest)) === mid &&
      (await rootId(root)) === rid &&
      (await rootId(base)) === folder,
    "核验期间目录已变化",
  );
  return { db, evidence: digest([rid, mid, folder, entries, db]) };
}
async function registered(p, root, confirm) {
  const data = await load(p);
  root ||= data.roots[data.id]?.root;
  if (!root) return null;
  const rid = await rootId(root),
    db = await read(root),
    old = data.roots[db.id];
  ensure(db.version === 2, "旧版库禁止原地升级，请选择旧版备份恢复到新目录");
  if (!old && db.migration) return resume(p, root, db);
  if (old?.retired && (await exists(join(p, old.retired.id + ".intent")))) {
    const { data: r, checksum } = JSON.parse(
      await fs.readFile(join(p, old.retired.id + ".intent")),
    );
    ensure(
      checksum === digest(r) &&
        r.stage === "complete" &&
        r.N === old.retired.N &&
        r.id === old.retired.id &&
        r.target === old.root,
      "退役与活动日志冲突，请独立核对",
    );
  }
  const moving = old && old.root !== root;
  if (!old || moving) {
    ensure(confirm, "未登记资料库，请手动核对");
    await inspect(root, "library.json");
    if (moving) {
      ensure(
        !(await exists(old.root)) &&
          String((await fs.stat(dirname(old.root))).dev) ===
            old.identity.split(":")[0] &&
          old.checksum === digest(db),
        "旧根仍在、离线或清单有冲突，请独立恢复",
      );
    }
    ensure(
      await confirm(
        moving ? "重新定位资料库？" : "确认此资料库来源可信？",
        root,
      ),
      "已取消",
    );
    await bind(p, new Library(root, db), null, moving);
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
  await inspect(root, "library.json", false);
  return Library.open(root, old.secret, db.id);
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
async function capacity(dir, db, copied = 0) {
  const { bsize, bavail } = await fs.statfs(dir),
    plan = budget(db, bsize);
  ensure(
    Number.isSafeInteger(plan.required) &&
      bavail * bsize >= plan.required - copied,
    "快照、目标和保留余量空间不足",
  );
  return plan;
}
async function log(p, record, stage) {
  const data = { ...record, stage, seq: ++record.seq };
  await atomic(join(p, record.id + ".intent"), {
    data,
    checksum: digest(data),
  });
}
async function resume(p, root, db) {
  const id = db.migration.id;
  ensure(/^[a-f0-9-]{36}$/.test(id), "迁移标识异常");
  const path = join(p, id + ".intent");
  await identity(path);
  const { data: r, checksum } = JSON.parse(await fs.readFile(path));
  ensure(
    (await rootId(dirname(root))) === r.parentId &&
      r.targetId === db.id &&
      r.sourceId === db.migration.sourceId,
    "目标绑定已变化",
  );
  ensure(
    checksum === digest(r) &&
      r.id === id &&
      r.target === root &&
      decision(digest(db) === r.N ? "N" : "other", r.stage) === "verify",
    "提交意图不可信，禁止续写",
  );
  const snap = await inspect(r.snapshot),
    final = await inspect(root, "library.json");
  ensure(snap.evidence === r.S && final.evidence === r.T, "快照或新库被替换");
  await log(p, r, "complete");
  const next = new Library(root, db);
  await bind(p, next, {
    id,
    N: r.N,
    rev: db.rev,
    snapshot: r.snapshot,
    time: r.time,
    bytes: r.operations
      .slice(0, allFiles(db).length)
      .reduce((n, f) => n + 512 * f.blocks, 0),
  });
  // 退役后不能让旧意图在登记丢失时再次充当授权。
  await fs.rename(path, join(p, id + ".retired"));
  await syncDir(p);
  return next;
}
async function upgrade(source, parent, p, authorize = async () => false) {
  await load(p);
  await local(parent);
  await local(source);
  await outsideLibraries(parent);
  const parentId = await rootId(parent);
  const { db, evidence } = await inspect(source);
  ensure(
    db.version === 1 && !parent.startsWith(source + sep) && source !== parent,
    "仅允许独立旧版备份",
  );
  const id = randomUUID(),
    snapshot = join(parent, "旧版快照-" + id),
    stage = join(parent, ".stage-" + id),
    target = join(parent, "拾页-" + id);
  const plan = await capacity(parent, db);
  const r = {
    id,
    source,
    sourceId: db.id,
    O: digest(db),
    evidence,
    snapshot,
    target,
    parentId,
    seq: 0,
    time: (await fs.stat(join(source, "backup.json"))).mtime.toISOString(),
    plan,
  };
  let allow = false,
    copied = 0;
  const block = (await fs.statfs(parent)).bsize;
  r.operations = [];
  const checkSpace = () => capacity(parent, db, copied);
  async function copy(dir, name, value) {
    await fs.mkdir(dir, { mode: 0o700 });
    const base = join(dir, "files");
    await fs.mkdir(base, { mode: 0o700 });
    for (const f of allFiles(db)) {
      await checkSpace();
      const from = join(source, "files", f.key, f.name),
        to = join(base, f.key, f.name);
      await fs.mkdir(dirname(to), { mode: 0o700 });
      let method = "clonefile";
      try {
        await exec(tool, ["clone", from, to]);
      } catch (e) {
        ensure([18, 45, 102].includes(e.code), "克隆失败，已停止");
        method = "copy-" + e.code;
        allow ||= await authorize(
          "此位置不支持强制克隆，改用完整复制？",
          "每份至少 " + plan.F + " 字节",
        );
        ensure(allow, "未授权复制");
        await checkSpace();
        ensure((await stream(from, to)) === f.hash, "复制校验失败");
      }
      await fs.chmod(to, 0o600);
      const h = await fs.open(to, "r");
      try {
        await h.sync();
      } finally {
        await h.close();
      }
      await syncDir(dirname(to));
      const stat = await fs.stat(to);
      if (method !== "clonefile") copied += Math.ceil(f.size / block) * block;
      r.operations.push({
        key: f.key,
        method,
        ino: stat.ino,
        blocks: stat.blocks,
      });
    }
    await checkSpace();
    await syncDir(base);
    await atomic(join(dir, name), envelope(value));
    await syncDir(parent);
    return (await inspect(dir, name)).evidence;
  }
  r.S = await copy(snapshot, "backup.json", db);
  await fs.writeFile(
    join(p, id + ".source"),
    await fs.readFile(join(source, "backup.json")),
    { flag: "wx", mode: 0o600, flush: true },
  );
  const next = {
    ...db,
    id: randomUUID(),
    version: 2,
    mapping: mapping(db),
    rev: db.rev + 1,
    migration: { id, sourceId: db.id, rev: db.rev, checksum: r.O, rule: 1 },
  };
  r.N = digest(next);
  r.targetId = next.id;
  await log(p, r, "prepared");
  r.T = await copy(stage, "library.json", next);
  await log(p, r, "intent");
  ensure(
    (await inspect(source)).evidence === evidence &&
      (await inspect(snapshot)).evidence === r.S &&
      (await inspect(stage, "library.json")).evidence === r.T &&
      (await rootId(parent)) === parentId,
    "发布前身份或内容变化",
  );
  await checkSpace();
  await exec(tool, ["publish", stage, target]);
  await syncDir(parent);
  return resume(p, target, next);
}
Object.assign(module.exports, {
  registered,
  bind,
  upgrade,
  inspect,
  budget,
  load,
});
