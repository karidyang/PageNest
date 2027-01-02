const fs = require("node:fs/promises"),
  { createReadStream, constants } = require("node:fs");
const metadata = {
  lstat: (p, opts) => fs.lstat(p, opts),
  readdir: (p) => fs.readdir(p),
  realpath: (p) => fs.realpath(p),
  statfs: (p) => fs.statfs(p),
};
const observe = (fn) => fn();
const session = { getStore: () => undefined };
async function withFile(p, fn) {
  const h = await fs.open(p, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const step = (op) => op();
    const consume = async (onChunk) => {
      const buf = Buffer.allocUnsafe(256 * 1024);
      let pos = 0;
      for (;;) {
        const { bytesRead } = await h.read(buf, 0, buf.length, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        await onChunk(buf.subarray(0, bytesRead));
      }
    };
    return await fn(h, consume, step);
  } finally {
    await h.close();
  }
}
const execFile = require("node:util").promisify(
  require("node:child_process").execFile,
);
const path = require("node:path"),
  { join, dirname, basename } = path;
const { randomUUID: uuid, createHash, createHmac } = require("node:crypto");
const ensure = (ok, why) => {
  if (!ok) throw Error(why);
};
const statIfPresent = (p) =>
  metadata.lstat(p).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
const exists = async (p) => (await statIfPresent(p)) !== null;
async function isBenignMacMeta(dir, name, useMetadata = false) {
  if (process.platform !== "darwin" || name !== ".DS_Store") return false;
  const target = join(dir, name);
  try {
    const st = useMetadata
      ? await metadata.lstat(target, { bigint: true })
      : await fs.lstat(target, { bigint: true });
    return st.isFile() && !st.isSymbolicLink() && BigInt(st.nlink) === 1n;
  } catch (e) {
    if (e && e.code === "ENOENT") return false;
    throw e;
  }
}
async function filteredEntries(dir, useMetadata = false) {
  const names = useMetadata ? await metadata.readdir(dir) : await fs.readdir(dir);
  const kept = [];
  for (const name of names) {
    if (await isBenignMacMeta(dir, name, useMetadata)) continue;
    kept.push(name);
  }
  return kept;
}
async function removeEmptyAttachmentDir(base, dir) {
  const realBase = await fs.realpath(base);
  const parentDir = await fs.realpath(dirname(dir));
  if (parentDir !== realBase) return;
  try {
    await fs.rmdir(dir);
    return;
  } catch (e) {
    if (e?.code !== "ENOTEMPTY" && e?.code !== "EEXIST") return;
  }
  if (process.platform !== "darwin") return;
  const entries = await fs.readdir(dir).catch(() => null);
  if (!entries || entries.length !== 1 || entries[0] !== ".DS_Store") return;
  if (!(await isBenignMacMeta(dir, ".DS_Store", false))) return;
  const ds = join(dir, ".DS_Store");
  const st = await fs.lstat(ds, { bigint: true });
  if (!st.isFile() || st.isSymbolicLink() || BigInt(st.nlink) !== 1n) return;
  await fs.unlink(ds);
  await fs.rmdir(dir);
}
const hash = (data) => createHash("sha256").update(data).digest("hex");
const safeName = (n) =>
  typeof n === "string" &&
  n.length &&
  !/[\\/:*?"<>|\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(
    n,
  ) &&
  Buffer.byteLength(n) <= 255;
const validId = (id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
const unsafe = (p) =>
  /^(\\\\|\/\/)|[\\/](CloudStorage|Mobile Documents|OneDrive[^\\/]*|Dropbox|iCloud Drive|Google Drive|Nutstore|坚果云|百度网盘)([\\/]|$)/i.test(
    p,
  );
async function local(p) {
  ensure(
    !unsafe(p) && !unsafe(await metadata.realpath(p)),
    "共享或同步位置可能传播删除，请另存到本地普通目录",
  );
  if (process.platform === "darwin") {
    const { stdout } = await observe(() =>
      execFile("/bin/df", ["-P", p], { signal: session.getStore()?.signal }),
    );
    ensure(
      stdout.split("\n")[1]?.startsWith("/dev/"),
      "无法确认本地磁盘，请另存到本地普通目录",
    );
  }
  if (process.platform === "win32") {
    const drive = path.parse(p).root[0];
    ensure(/^[A-Z]$/i.test(drive), "仅支持本地磁盘");
    const { stdout } = await execFile(
      join(
        process.env.SystemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[System.IO.DriveInfo]::new('" + drive + "').DriveType",
      ],
      { windowsHide: true },
    );
    ensure(["Fixed", "Removable"].includes(stdout.trim()), "不支持网络驱动器");
  }
  const { type } = await metadata.statfs(p);
  ensure(
    ![0x6969, 0xff534d42, 0xfe534d42, 0x517b].includes(type >>> 0),
    "不支持网络共享目录",
  );
}
async function syncDir(p, verify) {
  if (process.platform === "win32") return;
  const h = await fs.open(p, "r");
  try {
    if (verify) await verify();
    await h.sync();
  } finally {
    await h.close();
  }
}
// 临时清单和差异日志也占用本次峰值。写入与刷盘分开，才能在两者之间按已付净额重查。
async function writeBudgeted(p, data, budget, created) {
  if (budget) await budget.verify();
  const h = await fs.open(p, "wx", 0o600);
  try {
    await created?.(h);
    if (budget) await budget.verify();
    await h.writeFile(data);
    if (budget) await budget.account(p);
    if (budget) await budget.verify();
    await h.sync();
  } finally {
    await h.close();
  }
}
// 仅沿当前保存调用传递阶段。登记和独立清理也会替换文件，不能据此推断入库。
const savePreparation = Symbol(), saveRecord = Symbol(), saveFinish = Symbol();
class SaveUnconfirmed extends Error {
  constructor(purpose) {
    super();
    this.finalRecord = purpose === saveRecord;
    // 只有最终记录提交已返回，才会进入本项收尾。来源状态不能由此推断。
    this.savedCount = purpose === saveFinish ? 1 : 0;
  }
}
function propagateUnconfirmed(error) {
  if (error instanceof SaveUnconfirmed) throw error;
}
// 登记的路径在改名后才出现，必须从独占创建起持有同一引用，不能事后认领同字节副本。
async function registryWriter(t, bytes, h) {
  const stamp = (s) => {
    ensure(s.isFile() && s.nlink === 1n && s.ino > 0n && s.birthtimeNs > 0n &&
      s.uid === BigInt(process.getuid()) && (s.mode & 0o7777n) === 0o600n,
      "登记文件归属或权限异常");
    return [s.dev, s.ino, s.birthtimeNs, s.gid].join(":");
  };
  const stat = () => h.stat({ bigint: true });
  const created = await stat(), id = stamp(created);
  ensure(created.size === 0n && stamp(await metadata.lstat(t, { bigint: true })) === id,
    "登记临时件身份异常");
  await h.writeFile(bytes);
  await h.sync();
  const flushed = await stat();
  // 改名可正常改变 ctime。跨改名固定实体、大小和 mtime，每次回读内部仍核 ctime。
  const version = (s) => {
    ensure(stamp(s) === id && s.size === BigInt(bytes.length) &&
      s.mtimeNs === flushed.mtimeNs, "登记文件已变化");
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  };
  const initial = version(flushed);
  return async (file) => {
    const expected = version(await stat());
    ensure(file !== t || expected === initial, "登记临时件已变化");
    ensure((await fixedBytes(file, expected)).equals(bytes), "登记内容已变化");
    // 关闭期间也可能换件。只沿用关闭前核准的版本，不能用关闭后的首次观察重新定基线。
    const pathCurrent = async () => ensure(
      version(await metadata.lstat(file, { bigint: true })) === expected, "登记实体已变化");
    return {
      async confirm() {
        ensure(version(await stat()) === expected, "登记实体已变化");
        await pathCurrent();
      },
      async afterClose(checkTarget) {
        await pathCurrent();
        ensure((await fixedBytes(file, expected)).equals(bytes), "登记内容已变化");
        await checkTarget();
        await pathCurrent();
      },
    };
  };
}
async function atomic(p, data, beforeRename, budget, writes, purpose, binding) {
  const t = p + "." + uuid() + ".tmp";
  let owned = !budget && !writes && !binding, handle, verify, confirmTemp, published;
  try {
    if (binding) {
      const bytes = Buffer.from(JSON.stringify(data));
      handle = await fs.open(t, "wx", 0o600);
      verify = await registryWriter(t, bytes, handle);
      confirmTemp = await verify(t);
    } else if (budget || writes)
      await writeBudgeted(t, JSON.stringify(data), budget, (h) => {
        if (writes) return writes.created(t, h);
        owned = true;
      });
    else
      await fs.writeFile(t, JSON.stringify(data), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    // 临时件刷盘可能让出执行权，登记的最终核验必须紧邻替换。
    if (writes) {
      await writes.confirm(t);
      ensure(!(await exists(p)), "目标已有清单，拒绝覆盖");
    }
    if (budget) await budget.verify();
    if (beforeRename) await beforeRename();
    if (confirmTemp) await confirmTemp.confirm();
    // 临时件复核也会让出执行权，登记沿革末检必须紧贴改名且不能再等待。
    if (binding?.beforeReplace) ensure(binding.beforeReplace() === undefined, "登记顺序未确认");
    await fs.rename(t, p);
    if (writes) writes.published = true;
    try {
      await syncDir(dirname(p), budget?.verify);
    } catch (error) {
      // 改名已返回，目录确认失败不能证明目标未变，禁止当成普通失败重试。
      if (purpose === saveRecord || purpose === savePreparation || purpose === saveFinish)
        throw new SaveUnconfirmed(purpose);
      throw error;
    }
    if (binding) {
      published = await verify(p);
      await binding();
      await published.confirm();
    }
  } finally {
    // 登记异常时临时名可能已由其他实体占用，不按名称清除或回滚。
    if (handle) await handle.close();
    if (owned) await fs.unlink(t).catch(() => {});
  }
  // 只有原写句柄正常关闭才到这里。关错直接上抛，不能重关或继续确认。
  if (published) await published.afterClose(binding);
}
async function stream(src, dest, progress = () => {}, beforeSync, writes) {
  const sha = createHash("sha256");
  const out = dest && (await fs.open(dest, "wx", 0o600));
  let n = 0;
  try {
    if (out && writes) await writes.created(dest, out);
    for await (const chunk of createReadStream(src, {
      highWaterMark: 1024 * 1024,
    })) {
      sha.update(chunk);
      if (out) await out.writeFile(chunk);
      n += chunk.length;
      progress(n);
    }
    if (out) {
      if (beforeSync) await beforeSync(n);
      await out.sync();
    }
    return sha.digest("hex");
  } finally {
    await out?.close();
  }
}
async function identity(p) {
  const s = await metadata.lstat(p, { bigint: true });
  ensure(s.isFile() && s.nlink === 1n, "只支持普通本地文件，请先另存副本");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}
async function createPrivate(dir) {
  if (process.platform !== "win32") return fs.mkdir(dir, { mode: 0o700 });
  // Windows 的 mkdir 不执行 0700。创建时限制访问者，不能确认 ACL 时保留来源。
  const script = `
$ErrorActionPreference = 'Stop'
$p = $env:SHIYE_PRIVATE_DIR
if ([IO.Directory]::Exists($p)) {throw 'exists'}
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))
$d = [IO.Directory]::CreateDirectory($p,$acl)
$actual = $d.GetAccessControl()
$rules = $actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $me.Value) {throw 'acl'}
`;
  try {
    await execFile(
      join(
        process.env.SystemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, env: { ...process.env, SHIYE_PRIVATE_DIR: dir } },
    );
  } catch {
    throw Error("无法创建私有隔离目录，原件保留在原处，请手动核对");
  }
}
async function checkPrivate(dir, expected) {
  const s = await fs.lstat(dir, { bigint: true });
  const owner = [s.dev, s.ino].join(":");
  ensure(
    s.isDirectory() &&
      s.ino !== 0n &&
      (!expected || owner === expected) &&
      (process.platform === "win32" ||
        (s.uid === BigInt(process.getuid()) && (s.mode & 0o077n) === 0n)),
    "隔离目录不可用或已变化，请手动核对",
  );
  return owner;
}
async function free(p) {
  let s = await fs.statfs(p);
  return s.bavail * s.bsize;
}
const allFiles = (db) => db.items.flatMap((r) => [...r.files, ...r.removed]);
const validDest = (db, p, h) =>
  Number.isInteger(p) &&
  (p === -1
    ? h === 0
    : !!db.projects[p] &&
      (h === 0 || db.folders.some((f) => f.id === h && f.p === p)));
const checkDest = (db, p, h) =>
  ensure(validDest(db, p, h), "目标已失效，请重新选择位置");
const record = (db, id) => {
  const r = db.items.find((r) => r.id === id);
  ensure(r, "资料不存在");
  return r;
};
// 成员被永久删除或再次拆分时不能继续保留原内容，只给仍在库内的成员留下原因。
function invalidateSplits(db, excluded, reason) {
  db.splitHistory = db.splitHistory.flatMap((group) => {
    const ids = group.ids.filter((id) => !excluded.has(id));
    if (ids.length === group.ids.length) return [group];
    return ids.length ? [{ token: group.token, ids, reason }] : [];
  });
}
// 合并暂时隐藏原条目。只有组合被永久清理时，才沿着合并关系释放不可再恢复的快照。
function pruneHistories(db) {
  const groups = db.mergeHistory || [],
    invalid = new Set();
  let live, changed;
  do {
    live = new Set(db.items.map((r) => r.id));
    // 新组合可能包含旧组合，按创建时间倒序可一次找到所有仍可还原的成员。
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (live.has(g.id) && !invalid.has(g.id))
        for (const r of g.originals) live.add(r.id);
    }
    changed = false;
    for (const g of db.splitHistory || []) {
      if (
        g.original &&
        !invalid.has(g.original.id) &&
        g.ids.some((id) => !live.has(id))
      ) {
        invalid.add(g.original.id);
        changed = true;
      }
    }
  } while (changed);
  if (groups.length)
    db.mergeHistory = groups.filter(
      (g) => live.has(g.id) && !invalid.has(g.id),
    );
  const lost = new Set(
    (db.splitHistory || []).flatMap((g) => g.ids).filter((id) => !live.has(id)),
  );
  if (lost.size) invalidateSplits(db, lost, "组内有资料已永久删除");
}
function composeRows(rows, id, title, p, dir) {
  const part = (i) => "【" + (i + 1) + "】";
  const field = (key) =>
    rows
      .map((r, i) => (r[key] ? part(i) + r[key] : ""))
      .filter(Boolean)
      .join(key === "summary" ? "\n" : " · ");
  let offset = 0;
  const text = rows
    .map((r, i) => {
      const start = offset + 1;
      offset += r.files.length;
      const range = r.files.length
        ? " · 附件 " + start + (offset > start ? "–" + offset : "")
        : "";
      return (
        part(i) +
        r.title +
        (r.fav ? " · 已收藏" : "") +
        range +
        (r.text ? "\n" + r.text : "")
      );
    })
    .join("\n\n");
  const now = Date.now();
  return {
    id,
    title,
    p,
    dir,
    kind: "组合资料",
    text,
    note: field("note"),
    tags: field("tags"),
    src: field("src"),
    summary: field("summary"),
    fav: rows.some((r) => r.fav),
    created: now,
    updated: now,
    moveRev: 0,
    deleted: false,
    files: rows.flatMap((r) => r.files),
    removed: rows.flatMap((r) => r.removed),
  };
}
function mapping(db) {
  return Object.fromEntries(
    db.items.flatMap((r) =>
      [...r.files, ...r.removed].map((f) => [
        f.key,
        {
          fileId: f.key,
          versionId: hash(f.key + ":" + f.hash),
          docId: r.id,
          state: r.removed.includes(f)
            ? "removed"
            : r.deleted
              ? "trash"
              : "active",
        },
      ]),
    ),
  );
}
function validate(db) {
  ensure(
    [1, 2].includes(db?.version) &&
      validId(db.id) &&
      Array.isArray(db.projects) &&
      Array.isArray(db.items) &&
      Array.isArray(db.folders),
    "资料库版本或清单错误",
  );
  const ids = new Set([0]);
  db.projects.forEach((p) =>
    ensure(
      safeName(p.n) && Number.isInteger(p.k) && p.k >= 0 && p.k < 5,
      "项目无效",
    ),
  );
  for (const f of db.folders) {
    ensure(
      Number.isSafeInteger(f.id) &&
        !ids.has(f.id) &&
        ids.has(f.parent) &&
        safeName(f.n) &&
        f.p >= 0 &&
        validDest(db, f.p, f.parent),
      "文件夹无效",
    );
    ids.add(f.id);
  }
  ids.clear();
  for (const r of db.items) {
    ensure(
      Number.isSafeInteger(r.id) &&
        r.id > 0 &&
        !ids.has(r.id) &&
        typeof r.title === "string" &&
        typeof r.text === "string" &&
        typeof r.note === "string" &&
        [r.tags, r.summary].every(
          (v) => v === undefined || typeof v === "string",
        ) &&
        Array.isArray(r.files) &&
        Array.isArray(r.removed),
      "资料记录错误",
    );
    ids.add(r.id);
    if (!r.deleted) checkDest(db, r.p, r.dir);
  }
  for (const f of allFiles(db)) {
    ensure(
      validId(f.key) &&
        !ids.has(f.key) &&
        safeName(f.name) &&
        safeName(f.original) &&
        /^[a-f0-9]{64}$/.test(f.hash) &&
        Number.isSafeInteger(f.size) &&
        f.size >= 0,
      "附件清单错误",
    );
    ids.add(f.key);
  }
  ensure(
    Number.isSafeInteger(db.seq) &&
      db.items.every((r) => r.id <= db.seq) &&
      Number.isSafeInteger(db.rev),
    "清单序号错误",
  );
  for (const f of [...(db.stage || []), ...(db.garbage || [])]) {
    ensure(
      validId(f.key) && safeName(f.name) && !ids.has(f.key),
      "操作记录与资料冲突",
    );
    ids.add(f.key);
  }
  if (db.version === 2)
    ensure(
      JSON.stringify(db.mapping) === JSON.stringify(mapping(db)),
      "附件映射与清单不符",
    );
  if (db.mergeHistory !== undefined) {
    ensure(Array.isArray(db.mergeHistory), "合并记录错误");
    const keys = new Set(),
      hidden = new Set();
    for (const g of db.mergeHistory) {
      ensure(
        validId(g.token) &&
          !keys.has(g.token) &&
          Number.isSafeInteger(g.id) &&
          g.id <= db.seq &&
          !keys.has(g.id) &&
          Array.isArray(g.originals) &&
          g.originals.length >= 2 &&
          Array.isArray(g.anchors) &&
          g.anchors.length === g.originals.length &&
          typeof g.digest === "string",
        "合并快照无效",
      );
      keys.add(g.token);
      keys.add(g.id);
      for (const r of g.originals) {
        ensure(
          Number.isSafeInteger(r.id) &&
            r.id > 0 &&
            r.id < g.id &&
            !ids.has(r.id) &&
            !hidden.has(r.id) &&
            !r.deleted &&
            Array.isArray(r.files) &&
            Array.isArray(r.removed),
          "合并成员重复或无效",
        );
        hidden.add(r.id);
      }
    }
  }
  if (db.splitHistory !== undefined) {
    ensure(Array.isArray(db.splitHistory), "拆分记录错误");
    const tokens = new Set(),
      members = new Set();
    for (const g of db.splitHistory) {
      ensure(
        validId(g.token) &&
          !tokens.has(g.token) &&
          Array.isArray(g.ids) &&
          g.ids.length > 0,
        "拆分记录无效",
      );
      tokens.add(g.token);
      for (const id of g.ids) {
        ensure(
          Number.isSafeInteger(id) && id > 0 && !members.has(id),
          "拆分成员重复或无效",
        );
        members.add(id);
      }
      ensure(
        g.reason
          ? typeof g.reason === "string" && !g.original
          : g.ids.length > 1 &&
              g.original?.id === g.ids[0] &&
              Array.isArray(g.original.files) &&
              g.original.files.length === g.ids.length &&
              Array.isArray(g.original.removed) &&
              Array.isArray(g.digests) &&
              g.digests.length === g.ids.length,
        "拆分快照无效",
      );
    }
  }
  if (db.undo) {
    ensure(
      Number.isInteger(db.undo.count) && Array.isArray(db.undo.moves),
      "撤销记录错误",
    );
    if (db.undo.kind === "auto-organize") {
      const org = db.undo.organize;
      const validCreatedFolder = (cf) =>
        Boolean(
          cf &&
            typeof cf === "object" &&
            !Array.isArray(cf) &&
            Number.isSafeInteger(cf.id) &&
            cf.id > 0 &&
            safeName(cf.n) &&
            Number.isInteger(cf.p) &&
            cf.p >= 0 &&
            cf.p < db.projects.length &&
            Number.isSafeInteger(cf.parent) &&
            cf.parent >= 0,
        );
      const validFileLog = (fl) =>
        Boolean(
          fl &&
            typeof fl === "object" &&
            !Array.isArray(fl) &&
            validId(fl.beforeKey) &&
            validId(fl.afterKey) &&
            safeName(fl.beforeName) &&
            safeName(fl.afterName) &&
            typeof fl.hash === "string" &&
            /^[0-9a-f]{64}$/.test(fl.hash) &&
            (fl.original === undefined || safeName(fl.original)),
        );
      const validItemLog = (it) =>
        Boolean(
          it &&
            typeof it === "object" &&
            !Array.isArray(it) &&
            Number.isSafeInteger(it.id) &&
            it.id > 0 &&
            Number.isSafeInteger(it.beforeMoveRev) &&
            it.beforeMoveRev >= 0 &&
            Number.isSafeInteger(it.afterMoveRev) &&
            it.afterMoveRev >= 0 &&
            Number.isInteger(it.beforeP) &&
            it.beforeP >= -1 &&
            it.beforeP < db.projects.length &&
            Number.isSafeInteger(it.beforeDir) &&
            it.beforeDir >= 0 &&
            Number.isInteger(it.afterP) &&
            it.afterP >= 0 &&
            it.afterP < db.projects.length &&
            Number.isSafeInteger(it.afterDir) &&
            it.afterDir >= 0 &&
            typeof it.beforeTitle === "string" &&
            typeof it.afterTitle === "string" &&
            Number.isSafeInteger(it.beforeUpdated) &&
            Number.isSafeInteger(it.afterUpdated) &&
            Array.isArray(it.files) &&
            it.files.every(validFileLog),
        );
      ensure(
        org &&
          typeof org === "object" &&
          !Array.isArray(org) &&
          Number.isInteger(org.projectIndex) &&
          org.projectIndex >= 0 &&
          org.projectIndex < db.projects.length &&
          Array.isArray(org.createdFolders) &&
          org.createdFolders.every(validCreatedFolder) &&
          Array.isArray(org.items) &&
          org.items.every(validItemLog),
        "智能整理撤销记录错误",
      );
    }
  }
}
function envelope(db) {
  if (
    db?.undo?.kind === "auto-organize" &&
    db.undo.organize &&
    db.undo.organize.projectName !== undefined &&
    typeof db.undo.organize.projectName !== "string"
  ) {
    db.undo.organize.projectName = "";
  }
  validate(db);
  return { db, checksum: hash(JSON.stringify(db)) };
}
// 清单和日志都以已打开对象为准，路径 A/B/A 换入不能借用 A 的身份读取 B。
async function fixedBytes(p, expected) {
  const before = expected ?? (await identity(p));
  return withFile(p, async (h, consume, step) => {
    const verify = async () => {
      const s = await step(() => h.stat({ bigint: true }));
      ensure(
        s.isFile() &&
          s.nlink === 1n &&
          [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") === before &&
          (await identity(p)) === before,
        "清单身份或路径变化",
      );
    };
    await verify();
    const parts = [];
    await consume((bytes) => parts.push(Buffer.from(bytes)));
    const bytes = Buffer.concat(parts);
    await verify();
    ensure(
      BigInt(bytes.length) === BigInt(before.split(":")[2]),
      "清单长度变化",
    );
    return bytes;
  });
}
async function read(root, name = "library.json", proof) {
  const p = join(root, name);
  const bytes = await fixedBytes(p, proof?.identity);
  if (proof) proof.hash = hash(bytes);
  const { db, checksum } = JSON.parse(bytes);
  ensure(hash(JSON.stringify(db)) === checksum, "清单校验失败，请从备份恢复");
  validate(db);
  return db;
}
// 避免把其他库的清单、备份或附件作为可移除的外部原件。
async function outsideLibraries(dir, attachment = false) {
  for (let d = dir; ; d = dirname(d)) {
    const manifest = (await statIfPresent(join(d, "library.json"))) ||
      (await statIfPresent(join(d, "backup.json")));
    const files = manifest && await statIfPresent(join(d, "files"));
    if (files) {
      const error = Error("位置属于已有资料库或备份，请先另存到库外");
      // 同一次 lstat 只细分提示。损坏的库和链接仍须拦截，不跟随标记或读取外部清单。
      if (attachment)
        error.attachmentReason = manifest.isFile() && manifest.nlink === 1 &&
          manifest.size > 0 && files.isDirectory()
          ? "library-marker" : "suspect-marker";
      throw error;
    }
    if (dirname(d) === d) break;
  }
}
// 路径只是计划，独占创建成功才有回收凭据。目录按创建顺序入账，逆序回收时父链必须仍在。
class BackupWrites {
  entries = new Map();
  stamp(s, folder) {
    ensure(
      (folder ? s.isDirectory() : s.isFile() && s.nlink === 1n) &&
        typeof s.dev === "bigint" &&
        s.ino > 0n &&
        typeof s.birthtimeNs === "bigint",
      "无法确认备份对象身份",
    );
    return [s.dev, s.ino, s.birthtimeNs].join(":");
  }
  async created(p, h, keep = false) {
    const e = { folder: !h, keep };
    this.entries.set(p, e);
    const stat = h
      ? await h.stat({ bigint: true })
      : await fs.lstat(p, { bigint: true });
    e.tag = this.stamp(stat, e.folder);
  }
  async confirm(p) {
    const e = this.entries.get(p);
    ensure(e?.tag, "缺少备份创建凭据");
    if (p !== this.root) await this.confirm(dirname(p));
    else ensure((await fs.realpath(p)) === p, "备份位置已变化");
    ensure(
      this.stamp(await fs.lstat(p, { bigint: true }), e.folder) === e.tag,
      "备份对象已被替换",
    );
  }
  async cleanup(error) {
    const left = [];
    // 改名后目录刷盘也可能失败。即使此后清单消失，仍不能再按未发布回收。
    for (const [p, e] of [...this.entries].reverse()) {
      if (e.keep) continue;
      try {
        if (
          this.published ||
          (this.manifest && (await exists(this.manifest)))
        ) {
          left.push(this.root);
          break;
        }
        await this.confirm(p);
        if (e.folder) await fs.rmdir(p);
        else await fs.unlink(p);
      } catch {
        left.push(p);
      }
    }
    if (left.length || error.code === "EEXIST")
      error.message +=
        " · 已保留，请核对备份残留 " + (left.join("、") || this.root);
  }
}
async function empty(root, budget, writes) {
  const parent = await fs.realpath(dirname(root));
  await outsideLibraries(parent);
  if (!(await exists(root))) {
    if (budget) await budget.verify();
    if (writes) writes.root = join(parent, basename(root));
    await fs.mkdir(writes?.root || root, { mode: 0o700 });
    if (writes) await writes.created(writes.root);
    if (budget) {
      budget.root = root;
      await budget.account(root);
    }
  }
  await local(root);
  ensure(
    !(await filteredEntries(root, false)).length,
    "请选择空目录，已有库请使用打开功能",
  );
  await fs.access(root, constants.W_OK);
  return fs.realpath(root);
}
function classify(files, text, kind) {
  return files.length > 1 || (files.length && text.trim())
    ? "组合资料"
    : files.length
      ? /\.(png|jpg|jpeg|gif|webp|bmp|avif|heic)$/i.test(files[0].name)
        ? "图片"
        : "文件"
      : kind === "聊天"
        ? "聊天"
        : "笔记";
}
class Library {
  constructor(root, db, secret) {
    this.root = root;
    this.db = db;
    this.secret = secret || uuid();
    this.warnings = [];
  }
  static async create(root, secret) {
    root = await empty(root);
    const db = {
      version: 2,
      mapping: {},
      id: uuid(),
      rev: 0,
      seq: 0,
      projects: [],
      folders: [],
      items: [],
      prefill: true,
      undo: null,
    };
    await fs.mkdir(join(root, "files"));
    await atomic(join(root, "library.json"), envelope(db));
    return new Library(root, db, secret);
  }
  static async open(root, secret, expectedId) {
    root = await fs.realpath(root);
    await local(root);
    const db = await read(root);
    ensure(
      db.version === 2,
      "旧版库禁止原地写入，请从已封存的旧版备份独立升级",
    );
    const lib = new Library(root, db, secret);
    ensure(
      !expectedId || lib.db.id === expectedId,
      "资料库已被替换，请重新核对",
    );
    ensure(
      (await fs.lstat(join(root, "files"))).isDirectory(),
      "附件目录不可用，请检查磁盘连接",
    );
    await lib.recover();
    return lib;
  }
  async check() {
    const actual = await read(this.root);
    ensure(
      actual.id === this.db.id &&
        actual.rev === this.db.rev &&
        hash(JSON.stringify(actual)) === hash(JSON.stringify(this.db)),
      "资料库已切换或外部修改，请重新打开",
    );
    await fs.access(this.root, constants.W_OK);
  }
  async commit(edit, purpose) {
    ensure(!this.frozen, "正在冻结增量，禁止写入");
    await this.check();
    const db = structuredClone(this.db);
    const result = edit(db);
    if (
      (db.splitHistory?.length || db.mergeHistory?.length) &&
      db.items.length < this.db.items.length
    )
      pruneHistories(db);
    db.rev++;
    db.mapping = mapping(db);
    ensure(!this.frozen, "正在冻结增量，禁止写入");
    await atomic(join(this.root, "library.json"), envelope(db), undefined, undefined, undefined, purpose);
    this.db = db;
    return result;
  }
  async file(f, create = false, verify, writes) {
    ensure(validId(f.key) && safeName(f.name), "附件路径无效");
    const base = join(this.root, "files"),
      dir = join(base, f.key);
    ensure((await fs.lstat(base)).isDirectory(), "附件根目录异常");
    if (create) {
      if (writes) await writes.confirm(base);
      if (verify) await verify();
      await fs.mkdir(dir);
      if (writes) await writes.created(dir);
    }
    ensure((await fs.lstat(dir)).isDirectory(), "附件目录异常");
    const p = join(dir, f.name);
    if (await exists(p)) ensure((await fs.lstat(p)).isFile(), "附件已被替换");
    return p;
  }
  async verify(f) {
    const p = await this.file(f);
    ensure(
      (await fs.stat(p)).size === f.size && (await stream(p)) === f.hash,
      f.name + " 校验失败，内容已变化或损坏",
    );
    return p;
  }
  async describe(p, moving = false) {
    const id = await identity(p),
      real = await fs.realpath(p);
    const pending = this.db.items.find((r) =>
      [...r.files, ...r.removed].some(
        (f) => f.pending?.source === real && f.pending.id === id,
      ),
    );
    if (pending) return { owner: pending.id };
    const rel = path.relative(this.root, real);
    if (!rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
      const owner = this.db.items.find((r) =>
        [...r.files, ...r.removed].some(
          (f) => rel === join("files", f.key, f.name),
        ),
      );
      if (!owner)
        throw Object.assign(Error("不能再次导入资料库内部文件"), { attachmentReason: "inside-library" });
      return { owner: owner.id };
    }
    await local(p);
    ensure(
      !/^\.shiye-[a-f0-9-]{36}$/i.test(basename(dirname(real))),
      "请先在原资料详情核对隔离文件",
    );
    await outsideLibraries(dirname(real), true);
    await fs.access(real, constants.R_OK);
    if (moving) {
      ensure(
        (await fs.stat(real)).mode & 0o222,
        "文件只读，请先另存到可写位置",
      );
      await fs.access(real, constants.W_OK);
      await fs.access(dirname(real), constants.W_OK);
    }
    ensure(safeName(basename(real)), "文件名不兼容，请先另存");
    return {
      source: real,
      identity: id,
      name: basename(real),
      size: (await fs.stat(real)).size,
    };
  }
  sign(f) {
    return createHmac("sha256", this.secret)
      .update(JSON.stringify([this.db.id, f.key, f.hash, f.pending]))
      .digest("hex");
  }
  async updateSource(key, pending, purpose) {
    await this.commit((db) => {
      const a = allFiles(db).find((a) => a.key === key);
      if (pending) {
        a.pending = pending;
        a.signature = this.sign(a);
      } else {
        delete a.pending;
        delete a.signature;
      }
    }, purpose);
  }
  async clean(key, purpose) {
    const f = allFiles(this.db).find((f) => f.key === key);
    ensure(
      f?.pending && f.signature === this.sign(f),
      "来源无法验证，请手动核对",
    );
    const { source, id } = f.pending;
    const parent = dirname(source);
    await this.check();
    await this.verify(f);
    await local(parent);
    await outsideLibraries(parent);
    let { hold, owner } = f.pending;
    // 隔离文件存在时只处理它。若上次在移动前退出，原路径仍须重新通过完整身份检查。
    if (hold && !(await exists(hold))) {
      if (await exists(dirname(hold))) {
        await checkPrivate(dirname(hold), owner);
        await fs.rmdir(dirname(hold));
      }
      await this.updateSource(key, { source, id }, purpose);
      return this.clean(key, purpose);
    }
    if (!hold) {
      ensure(
        (await identity(source)) === id && (await stream(source)) === f.hash,
        "原件已变化，保留原件",
      );
      await this.verify(f);
      await this.check();
      const dir = join(parent, ".shiye-" + uuid());
      await createPrivate(dir);
      hold = join(dir, "original");
      try {
        owner = await checkPrivate(dir);
        await syncDir(parent);
        // 先持久化定位信息，移动后即使立即退出也能从附件详情找回。
        await this.updateSource(key, { source, id, hold, owner }, purpose);
        await checkPrivate(dir, owner);
        ensure(!(await exists(hold)), "隔离位置已占用，原件保留在原处");
        ensure((await identity(source)) === id, "原件已变化，保留原件");
        await fs.rename(source, hold);
      } catch (e) {
        propagateUnconfirmed(e);
        if (!(await exists(hold))) {
          await fs.rmdir(dir).catch(() => {});
          if (
            allFiles(this.db).find((a) => a.key === key)?.pending?.hold === hold
          )
            await this.updateSource(key, { source, id }, purpose);
        }
        throw e;
      }
    }
    const dir = dirname(hold);
    let verified = false;
    try {
      await checkPrivate(dir, owner);
      await syncDir(dir);
      await syncDir(parent);
      // 重命名会改变 ctime，跨重命名比对设备、文件号、大小、mtime 和内容。
      const before = await identity(hold);
      ensure(
        before.split(":").slice(0, 4).join(":") ===
          id.split(":").slice(0, 4).join(":") &&
          (await stream(hold)) === f.hash,
        "原件已变化",
      );
      verified = true;
      await this.verify(f);
      await this.check();
      await checkPrivate(dir, owner);
      ensure((await identity(hold)) === before, "隔离文件已变化");
      await fs.unlink(hold);
    } catch (e) {
      if (verified) throw Error(e.message + "，已保留待重试文件 " + hold);
      // 硬链接只在原名空闲时成功。不能用覆盖式重命名回滚，否则会抹掉并发写入。
      try {
        await checkPrivate(dir, owner);
        const stat = await fs.lstat(hold, { bigint: true });
        ensure(stat.isFile(), "请人工核对");
        // 上一次可能在建链成功后退出。只有两个名字仍指向同一对象才可解除隔离。
        if (!(await exists(source))) await fs.link(hold, source);
        await syncDir(parent);
        const restored = await fs.lstat(source, { bigint: true });
        ensure(
          stat.dev === restored.dev && stat.ino === restored.ino,
          "来源再次变化",
        );
        await fs.unlink(hold);
      } catch {
        throw Error(e.message + "，请核对隔离位置（未覆盖原路径） " + hold);
      }
      await fs.rmdir(dir).catch(() => {});
      await this.updateSource(key, { source, id }, purpose);
      throw Error(e.message + "，已无覆盖恢复至 " + source);
    }
    await syncDir(dir);
    await fs.rmdir(dir);
    await syncDir(parent);
    await this.updateSource(key, null, purpose);
  }
  async recover() {
    // 中断后只自动核对，不根据磁盘清单主动删除库外文件。
    for (const f of allFiles(this.db)) {
      try {
        const p = await this.file(f);
        if ((await fs.stat(p)).size !== f.size) throw Object.assign(Error(), { code: "SIZE" });
        if (f.pending) await this.verify(f);
      } catch (e) {
        const missing = e?.code === "ENOENT" || e?.code === "ENOTDIR";
        this.warnings.push(
          f.name + (missing ? " 缺失，请在详情重新定位" : " 已变化或损坏，请在详情核对原件"),
        );
        continue;
      }
      if (f.pending) {
        const { source, hold } = f.pending;
        if (this.sign(f) !== f.signature) {
          this.warnings.push(f.name + " 来源无法验证，请手动核对");
        } else if (hold && (await exists(hold).catch(() => true))) {
          this.warnings.push(f.name + " 已入库，请核对隔离位置 " + hold);
        } else if (
          (await exists(dirname(source)).catch(() => false)) &&
          !(await exists(source).catch(() => true))
        ) {
          if (hold)
            await checkPrivate(dirname(hold), f.pending.owner)
              .then(() => fs.rmdir(dirname(hold)))
              .catch(() => {});
          await this.commit((db) => {
            const a = allFiles(db).find((a) => a.key === f.key);
            delete a.pending;
            delete a.signature;
          });
          this.warnings.push(f.name + " 已入库，来源已不在原处");
        } else this.warnings.push(f.name + " 已保存，原件待核对");
      }
    }
    if (this.db.stage) {
      this.warnings.push(
        "上次导入未提交，未执行源端清理。请核对后重新选择文件。",
      );
      await this.clearStage(true);
    }
    if (this.db.garbage)
      await this.sweep().catch(() =>
        this.warnings.push(
          "永久清理未完成，请核对权限和附件内容后重新打开资料库",
        ),
      );
  }
  async sweep(purpose) {
    await this.check();
    for (const f of this.db.garbage || []) {
      try {
        const p = await this.file(f);
        if (await exists(p)) {
          await this.verify(f);
          await fs.unlink(p);
        }
        await removeEmptyAttachmentDir(join(this.root, "files"), dirname(p)).catch(() => {});
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    await this.commit((db) => delete db.garbage, purpose);
  }
  async clearStage(afterCrash = false, purpose) {
    await this.check();
    for (const f of this.db.stage || []) {
      try {
        const p = await this.file(f);
        if (await exists(p)) {
          // 进程外中断时来源可能已被移走，不能删除可能是唯一副本的暂存内容。
          let uncertain = false;
          if (afterCrash) {
            if (f.copyOf && typeof f.hash === "string") {
              // 内部 CoW 重命名暂存件：核实原件仍在当前清单且磁盘 SHA-256 完整无损，可零残留删除暂存副本。
              const orig = allFiles(this.db).find(
                (a) => a.key === f.copyOf && a.hash === f.hash,
              );
              const origIntact = orig
                ? await this.verify(orig).then(
                    () => true,
                    () => false,
                  )
                : false;
              uncertain = !origIntact;
            } else {
              const origin = f.pending || f.copySource;
              uncertain =
                !origin ||
                f.signature !== this.sign({ ...f, pending: origin }) ||
                (await identity(origin.source).catch(() => null)) !== origin.id;
            }
          }
          if (uncertain) {
            const dir = await fs.mkdtemp(join(this.root, "待核对-"));
            await fs.rename(p, join(dir, f.name));
            await syncDir(dir);
            this.warnings.push(
              f.name + " 的暂存内容可能不完整，已保留在 " + dir,
            );
          } else await fs.unlink(p);
        }
        await removeEmptyAttachmentDir(join(this.root, "files"), dirname(p)).catch(() => {});
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
    await this.commit((db) => delete db.stage, purpose);
  }
  async save(input, progress = () => {}) {
    // 只有本次明确选择移动才登记清理任务，旧清单中待核对的移动仍沿用原签名。
    const moving = input.transfer === "move";
    let { id, title, text, note, src, p, dir, kind, files, rename } = input;
    checkDest(this.db, p, dir);
    ensure(text.trim() || files.length, "请输入正文或添加附件");
    const old = id ? record(this.db, id) : null;
    ensure(!old?.deleted, "资料已回收");
    if (this.db.stage) await this.clearStage(false, savePreparation);
    if (this.db.garbage) await this.sweep(savePreparation);
    const fresh = [],
      seen = new Set();
    const prepared = files.map((f) => {
      if (f.key) {
        const a = old?.files.find((a) => a.key === f.key);
        ensure(a && !seen.has(a.key), "附件无效");
        seen.add(a.key);
        if (!rename || rename === a.name) return a;
        ensure(
          files.length === 1 &&
            !text.trim() &&
            old.files.length === 1 &&
            safeName(rename) &&
            path.extname(rename).toLowerCase() ===
              path.extname(a.name).toLowerCase() &&
            !a.pending,
          "请检查新文件名或待清理原件",
        );
        ensure(
          !this.db.items.some(
            (r) =>
              r.id !== id &&
              r.p === p &&
              r.dir === dir &&
              r.files.some(
                (x) => x.name.toLowerCase() === rename.toLowerCase(),
              ),
          ),
          "目标目录存在同名文件",
        );
        f = { ...a, name: rename, copy: a };
      }
      ensure(
        safeName(f.name) && !seen.has(f.source || f),
        "重复来源或文件名无效",
      );
      seen.add(f.source || f);
      const a = {
        key: uuid(),
        name: f.name,
        original: f.copy?.original || f.name,
        size: f.size,
      };
      fresh.push({ a, f });
      return a;
    });
    ensure(
      (await free(this.root)) >
        fresh.reduce((n, v) => n + v.a.size, 0) + 1048576,
      "空间不足，请释放空间或更改位置",
    );
    const removed = [
      ...(old?.removed || []),
      ...(old?.files || []).filter((a) => !seen.has(a.key)),
    ];
    const r = {
      id: id || this.db.seq + 1,
      title:
        title.trim() ||
        text.trim().split("\n")[0].slice(0, 40) ||
        files[0].name,
      text,
      note,
      src,
      p,
      dir,
      tags: input.tags ?? old?.tags ?? "",
      summary: input.summary ?? old?.summary ?? "",
      kind:
        old?.kind === "组合资料" && !old.files.length && !prepared.length
          ? "组合资料"
          : classify(prepared, text, kind),
      files: prepared,
      removed,
      created: old?.created || Date.now(),
      updated: Date.now(),
      fav: old?.fav || false,
      moveRev: (old?.moveRev || 0) + Number(old?.p !== p || old?.dir !== dir),
      deleted: false,
    };
    // 暂存目录以独立标识隔离重名文件，只有整条记录落盘才允许清理来源。
    if (fresh.length)
      await this.commit((db) => {
        db.stage = fresh.map(({ a, f }) => {
          const stage = { key: a.key, name: a.name };
          if (f.source && !f.copy) {
            const origin = { source: f.source, id: f.identity };
            if (moving) stage.pending = origin;
            else stage.copySource = origin;
            stage.signature = this.sign({ ...stage, pending: origin });
          }
          return stage;
        });
      }, savePreparation);
    try {
      for (const { a, f } of fresh) {
        try {
          const dest = await this.file(a, true);
          progress(a.name, 0, a.size);
          if (f.bytes) {
            ensure(f.bytes.length === a.size, "剪贴板内容不完整");
            await fs.writeFile(dest, f.bytes, { flag: "wx", flush: true });
            a.hash = hash(f.bytes);
          } else {
            const source = f.copy ? await this.verify(f.copy) : f.source;
            if (!f.copy) {
              ensure(
                (await this.describe(source, moving)).identity === f.identity,
                "原件发生变化，请重新添加",
              );
              if (moving) a.pending = { source, id: f.identity };
            }
            a.hash = await stream(source, dest, (n) =>
              progress(a.name, n, a.size),
            );
            if (a.pending) a.signature = this.sign(a);
          }
          await this.verify(a);
          if (/\.(txt|md|markdown)$/i.test(a.name)) {
            const h = await fs.open(dest);
            try {
              const bytes = Buffer.alloc(1200);
              const { bytesRead } = await h.read(bytes);
              a.content = bytes.toString("utf8", 0, bytesRead);
            } finally {
              await h.close();
            }
          }
          await syncDir(dirname(dest));
          progress(a.name, a.size, a.size);
        } catch (e) {
          throw Error(a.name + " · " + e.message);
        }
      }
      // 后续大文件复制期间先写入的目标仍可能被改动，提交前重新核对整组。
      if (fresh.length) {
        await syncDir(join(this.root, "files"));
        for (const { a, f } of fresh) {
          if (fresh.length > 1) await this.verify(a);
          if (f.source && !f.copy)
            ensure(
              (await identity(f.source)) === f.identity,
              a.name + " 原件已变化，请重新添加",
            );
          if (f.copy) ensure(a.hash === f.copy.hash, a.name + " 原附件已变化");
          progress(a.name, a.size, a.size);
        }
      }
      await this.commit((db) => {
        delete db.stage;
        if (id) db.items[db.items.findIndex((a) => a.id === id)] = r;
        else {
          db.items.unshift(r);
          db.seq = r.id;
        }
        const copies = fresh.filter((v) => v.f.copy).map((v) => v.f.copy);
        if (copies.length) db.garbage = copies;
      }, saveRecord);
    } catch (e) {
      // 已替换时不能按旧暂存回收。回收自己若发生确认异常，也不能被先前的附件错误覆盖。
      propagateUnconfirmed(e);
      if (this.db.stage)
        await this.clearStage(false, savePreparation).catch(propagateUnconfirmed);
      throw e;
    }
    const errors = [];
    for (const { a } of fresh)
      if (a.pending)
        try {
          await this.clean(a.key, saveFinish);
        } catch (e) {
          propagateUnconfirmed(e);
          errors.push(a.name + " · " + e.message);
        }
    if (this.db.garbage)
      await this.sweep(saveFinish).catch((e) => {
        propagateUnconfirmed(e);
        errors.push(e.message);
      });
    return { id: r.id, errors };
  }
  async verifyMergeFiles(rows) {
    for (const f of allFiles({ items: rows })) {
      ensure(!f.pending, "请先核对待处理原件，包括已移除的附件");
      try {
        await this.verify(f);
      } catch {
        throw Error("附件「" + f.name + "」缺失或内容已变化，请先核对");
      }
    }
  }
  async merge({ ids, title, p, dir, rev }) {
    ensure(rev === this.db.rev, "资料已变化，请重新选择");
    ensure(
      Array.isArray(ids) && ids.length >= 2 && new Set(ids).size === ids.length,
      "至少选择两条不同资料",
    );
    ensure(
      typeof title === "string" && title.trim() && title.trim().length <= 100,
      "请填写 1 到 100 字的组合标题",
    );
    checkDest(this.db, p, dir);
    const byId = new Map(this.db.items.map((r) => [r.id, r]));
    const rows = ids.map((id) => byId.get(id));
    ensure(
      rows.every((r) => r && !r.deleted),
      "资料已回收或不存在，请重新选择",
    );
    await this.verifyMergeFiles(rows);
    return this.commit((db) => {
      ensure(db.rev === rev, "资料已变化，请重新选择");
      const chosen = new Set(ids),
        merged = composeRows(rows, ++db.seq, title.trim(), p, dir);
      // 附件按点选顺序，撤销按原列表顺序。用下一条未选资料定位，避免后来新增的资料挤乱位置。
      const originals = [],
        anchors = [];
      let next = null;
      for (let i = db.items.length - 1; i >= 0; i--) {
        const row = db.items[i];
        if (chosen.has(row.id)) {
          originals.push(row);
          anchors.push(next);
        } else next = row.id;
      }
      originals.reverse();
      anchors.reverse();
      const group = {
        id: merged.id,
        token: uuid(),
        originals,
        anchors,
        digest: hash(JSON.stringify(merged)),
      };
      if (db.undo && db.undo.kind !== "auto-organize") {
        const moves = db.undo.moves.filter((m) => chosen.has(m.id));
        if (moves.length)
          group.archive = { batch: db.undo.batch, at: db.undo.at, moves };
        db.undo.moves = db.undo.moves.filter((m) => !chosen.has(m.id));
        db.undo.count = db.undo.moves.length;
        if (!db.undo.count) db.undo = null;
      }
      (db.mergeHistory ??= []).push(group);
      db.items = [merged, ...db.items.filter((r) => !chosen.has(r.id))];
      return merged.id;
    });
  }
  async undoMerge(token) {
    const group = this.db.mergeHistory?.find((g) => g.token === token),
      rev = this.db.rev;
    ensure(group, "撤销合并记录已失效");
    const row = this.db.items.find((r) => r.id === group.id);
    ensure(row && !row.deleted, "组合资料已回收或再次合并");
    ensure(
      !this.db.splitHistory?.some((g) => g.original?.id === row.id),
      "请先撤销该组合的拆分",
    );
    ensure(
      hash(JSON.stringify(row)) === group.digest,
      "合并后的资料已变化，为保留修改无法撤销",
    );
    for (const r of group.originals) checkDest(this.db, r.p, r.dir);
    const keys = (rows) =>
      allFiles({ items: rows })
        .map((f) => JSON.stringify(f))
        .sort();
    ensure(
      JSON.stringify(keys([row])) === JSON.stringify(keys(group.originals)),
      "附件关联已变化",
    );
    await this.verifyMergeFiles([row]);
    return this.commit((db) => {
      ensure(db.rev === rev, "资料已变化，请重新核对");
      const remaining = db.items.filter((r) => r.id !== group.id);
      const live = new Set(remaining.map((r) => r.id)),
        before = new Map();
      group.originals.forEach((r, i) => {
        const target = live.has(group.anchors[i]) ? group.anchors[i] : null;
        if (!before.has(target)) before.set(target, []);
        before.get(target).push(r);
      });
      db.items = remaining
        .flatMap((r) => [...(before.get(r.id) || []), r])
        .concat(before.get(null) || []);
      db.mergeHistory = db.mergeHistory.filter((g) => g.token !== token);
      const a = group.archive;
      if (a && (!db.undo || db.undo.batch === a.batch)) {
        db.undo ??= { batch: a.batch, at: a.at, moves: [] };
        db.undo.moves = db.undo.moves.concat(a.moves);
        db.undo.count = db.undo.moves.length;
      }
      return group.originals.map((r) => r.id);
    });
  }
  async split(id, rev) {
    const r = record(this.db, id);
    ensure(
      this.db.rev === rev && !r.deleted && r.files.length > 1,
      "资料已变化，请重新打开",
    );
    ensure(
      ![...r.files, ...r.removed].some((f) => f.pending),
      "请先在资料详情核对待处理原件",
    );
    for (const f of r.files) await this.verify(f);
    // 一次替换清单，每个附件只归属一条。保留原 ID 可让移除记录仍在第一条恢复。
    return this.commit((db) => {
      ensure(db.rev === rev, "资料已变化，请重新打开");
      const index = db.items.findIndex((x) => x.id === id),
        old = db.items[index],
        updated = Date.now();
      const rows = old.files.map((f, i) => ({
        ...old,
        id: i ? ++db.seq : id,
        title: i ? f.name : old.title,
        kind: classify([f], old.text, old.kind),
        files: [f],
        removed: i ? [] : old.removed,
        updated,
        moveRev: i ? 0 : (old.moveRev || 0) + 1,
      }));
      db.items = db.items
        .slice(0, index)
        .concat(rows, db.items.slice(index + 1));
      // 快照与拆分结果同时发布。深拷贝避免后续编辑附件时一起改写快照。
      db.splitHistory ??= [];
      invalidateSplits(db, new Set([id]), "组内有资料已再次拆分");
      db.splitHistory.push({
        token: uuid(),
        original: structuredClone(old),
        ids: rows.map((x) => x.id),
        digests: rows.map((x) => hash(JSON.stringify(x))),
      });
      // 原归档撤销不能只搬走拆分后的第一条。
      if (db.undo && db.undo.kind !== "auto-organize") {
        const { batch, at, moves } = db.undo;
        const index = moves.findIndex((m) => m.id === id);
        if (index !== -1)
          db.splitHistory.at(-1).archive = {
            batch,
            at,
            index,
            move: moves[index],
          };
        db.undo.moves = db.undo.moves.filter((m) => m.id !== id);
        db.undo.count = db.undo.moves.length;
        if (!db.undo.count) db.undo = null;
      }
      return rows.map((x) => x.id);
    });
  }
  async undoSplit(token) {
    const group = this.db.splitHistory?.find((g) => g.token === token);
    ensure(group, "撤销记录已失效，请重新打开资料");
    ensure(!group.reason, group.reason);
    const { original, ids, digests } = group,
      rev = this.db.rev;
    const members = new Map(this.db.items.map((r) => [r.id, r]));
    checkDest(this.db, original.p, original.dir);
    for (const [i, id] of ids.entries()) {
      const row = members.get(id),
        prefix = "第 " + (i + 1) + " 条资料";
      ensure(row, prefix + "已合并或删除，请先撤销对应合并");
      ensure(!row.deleted, prefix + "已移入回收站");
      ensure(
        row.p === original.p &&
          row.dir === original.dir &&
          row.moveRev === (i ? 0 : (original.moveRev || 0) + 1),
        prefix + "已移动或回收过",
      );
      ensure(row.fav === original.fav, prefix + "的收藏状态已变化");
      ensure(
        row.files.length === 1 &&
          JSON.stringify(row.files[0]) === JSON.stringify(original.files[i]) &&
          JSON.stringify(row.removed) ===
            JSON.stringify(i ? [] : original.removed),
        prefix + "的附件已变化",
      );
      // 对完整记录比对，避免遗漏标签、摘要及后续新增的可编辑字段。
      ensure(hash(JSON.stringify(row)) === digests[i], prefix + "已被编辑");
      for (const f of [...row.files, ...row.removed]) {
        try {
          await this.verify(f);
        } catch {
          throw Error("附件「" + f.name + "」缺失或无法通过校验，请先核对文件");
        }
      }
    }
    return this.commit((db) => {
      ensure(db.rev === rev, "资料已变化，请重新核对");
      const extra = new Set(ids.slice(1));
      db.items = db.items
        .filter((r) => !extra.has(r.id))
        .map((r) => (r.id === original.id ? structuredClone(original) : r));
      db.splitHistory = db.splitHistory.filter((g) => g.token !== token);
      // 仍属于同一次归档时补回该条的撤销能力，不能替换后来的归档记录。
      const a = group.archive;
      if (a && (!db.undo || db.undo.batch === a.batch)) {
        db.undo ??= { batch: a.batch, at: a.at, moves: [], count: 0 };
        db.undo.moves.splice(a.index, 0, a.move);
        db.undo.count = db.undo.moves.length;
      }
      // 不回退序号，防止旧窗口中的操作命中新建资料。
      return original.id;
    });
  }
  async organize(moves, undo = false) {
    const successes = [],
      errors = [],
      batch = uuid();
    for (const m of moves) {
      try {
        await this.commit((db) => {
          const r = db.items.find((v) => v.id === m.id);
          // 用户已经归档或撤销过一次后，即使当前列表为空也不能再复活旧批次。
          for (const group of db.splitHistory || []) delete group.archive;
          for (const group of db.mergeHistory || []) delete group.archive;
          // 每次撤销与记录删除同一事务落盘，磁盘错误时保留该项以供重试。
          if (undo) {
            ensure(
              db.undo?.moves.some((v) => v.id === m.id && v.rev === m.rev),
              "撤销记录已失效",
            );
            db.undo.moves = db.undo.moves.filter((v) => v.id !== m.id);
            db.undo.count = db.undo.moves.length;
            if (!db.undo.count) db.undo = null;
            if (
              !r ||
              r.deleted ||
              r.moveRev !== m.rev ||
              r.p !== m.fp ||
              r.dir !== m.fh ||
              !validDest(db, m.tp, m.th)
            )
              return null;
          }
          ensure(r, "资料不存在");
          ensure(
            !r.deleted && r.moveRev === m.rev && r.p === m.fp && r.dir === m.fh,
            "资料已移动或回收",
          );
          checkDest(db, m.tp, m.th);
          ensure(m.tp !== m.fp || m.th !== m.fh, "位置未改变");
          r.p = m.tp;
          r.dir = m.th;
          r.moveRev++;
          r.updated = Date.now();
          const inverse = {
            id: r.id,
            rev: r.moveRev,
            fp: r.p,
            fh: r.dir,
            tp: m.fp,
            th: m.fh,
          };
          if (!undo) {
            const list = [...successes, inverse];
            db.undo = {
              batch,
              at: Date.now(),
              count: list.length,
              moves: list,
            };
          }
          return inverse;
        }).then((v) =>
          v
            ? successes.push(v)
            : errors.push({
                id: m.id,
                message: "资料已移动、回收或原位置不可用",
              }),
        );
      } catch (e) {
        errors.push({ id: m.id, message: e.message });
      }
    }

    return { count: successes.length, errors };
  }
  async backup(target, restore = false, space) {
    if (!restore) await this.check();
    else for (const f of allFiles(this.db)) await this.verify(f);
    let copied = 0;
    const budget = space && {
      verify: () => space.verify(copied),
      account: async (p) => {
        await space.account("target", p);
        if (budget.root && dirname(p) === budget.root)
          await space.account("target", budget.root);
      },
    };
    const writes = new BackupWrites();
    try {
      const root = await empty(target, budget, writes);
      if (!writes.root) {
        writes.root = root;
        await writes.created(root, null, true);
      }
      await writes.confirm(root);
      ensure(
        !root.startsWith(this.root + path.sep) && root !== this.root,
        "请选择库外目录",
      );
      const db = structuredClone(this.db);
      delete db.stage;
      delete db.garbage;
      const manifest = join(root, restore ? "library.json" : "backup.json");
      const copy = new Library(root, db);
      writes.manifest = manifest;
      const files = join(root, "files");
      if (budget) await budget.verify();
      await fs.mkdir(files);
      await writes.created(files);
      if (budget) await budget.account(files);
      for (const f of allFiles(db)) {
        delete f.pending;
        delete f.signature;
        const dest = await copy.file(f, true, budget?.verify, writes);
        const src = await this.file(f);
        await writes.confirm(dirname(dest));
        if (budget) {
          await budget.account(files);
          await budget.account(dirname(dest));
          await budget.verify();
        }

        // 只抵扣已写完的逐键取整前缀，写到一半和未写入的附件不能预支。
        const beforeSync =
          budget &&
          (async (n) => {
            ensure(n === f.size, "复制长度变化");
            const block = space.record.target.block;
            copied += Math.ceil(n / block) * block;
            await budget.account(dirname(dest));
            await budget.verify();
          });
        ensure(
          (await stream(src, dest, undefined, beforeSync, writes)) === f.hash,
          f.name + " 校验失败",
        );
        await copy.verify(f);
        await syncDir(dirname(dest), budget?.verify);
      }
      await syncDir(files, budget?.verify);
      if (restore) {
        db.id = uuid();
        delete db.migration;
      }
      if (budget) await budget.verify();
      if (!restore) await this.check();
      ensure(!(await exists(manifest)), "目标已有清单，拒绝覆盖");
      await atomic(manifest, envelope(db), undefined, budget, writes);
      const saved = await read(root, basename(manifest));
      ensure(
        saved.id === db.id && saved.items.length === db.items.length,
        "备份记录数量不一致",
      );
      return db.items.length;
    } catch (error) {
      await writes.cleanup(error);
      throw error;
    }
  }
  static async restore(source, target, space) {
    const db = await read(source, "backup.json");
    ensure(db.version === 2, "旧版备份请独立升级");
    const lib = new Library(await fs.realpath(source), db);

    await lib.backup(target, true, space);
    return Library.open(target);
  }
  async copyIndependent(src, dest, expectedHash, progress) {
    // 严禁跟随符号链接或硬链接：先以 O_RDONLY | O_NOFOLLOW 打开源句柄并核验普通文件且 nlink === 1n。
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const hSrc = await fs.open(src, constants.O_RDONLY | noFollow);
    let cloned = false;
    try {
      const srcSt = await hSrc.stat({ bigint: true });
      ensure(srcSt.isFile() && srcSt.nlink === 1n, "源附件类型或链接数异常");
      const sameStamp = (a, b) =>
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs;

      if (typeof constants.COPYFILE_FICLONE === "number") {
        try {
          const beforeLstat = await fs.lstat(src, { bigint: true });
          ensure(
            beforeLstat.isFile() && beforeLstat.nlink === 1n && sameStamp(beforeLstat, srcSt),
            "源附件在复制前发生变化",
          );
          await fs.copyFile(
            src,
            dest,
            constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
          );
          const afterLstat = await fs.lstat(src, { bigint: true });
          ensure(
            afterLstat.isFile() && afterLstat.nlink === 1n && sameStamp(afterLstat, srcSt),
            "源附件在克隆期间发生变化",
          );
          if (process.platform !== "win32") await fs.chmod(dest, 0o600);
          const hDest = await fs.open(dest, constants.O_RDWR | noFollow);
          try {
            const dstSt = await hDest.stat({ bigint: true });
            ensure(dstSt.isFile() && dstSt.nlink === 1n, "复制实体链接数异常");
            await hDest.sync();
          } finally {
            await hDest.close();
          }
          const actualHash = await stream(dest);
          ensure(actualHash === expectedHash, "克隆附件校验失败");
          cloned = true;
          progress?.(Number(srcSt.size));
        } catch (err) {
          if (err && err.code === "EEXIST") throw err;
          await fs.unlink(dest).catch(() => {});
        }
      }
      if (!cloned) {
        // 回退流复制直接从已持有的 O_NOFOLLOW 源句柄读取，并独占不跟随创建目标文件。
        const hDest = await fs.open(
          dest,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
          0o600,
        );
        try {
          const h = createHash("sha256");
          const buf = Buffer.allocUnsafe(262144);
          let offset = 0;
          let copied = 0;
          for (;;) {
            const { bytesRead } = await hSrc.read(buf, 0, buf.length, offset);
            if (!bytesRead) break;
            const slice = buf.subarray(0, bytesRead);
            h.update(slice);
            let written = 0;
            while (written < bytesRead) {
              const r = await hDest.write(slice, written, bytesRead - written);
              written += r.bytesWritten;
            }
            offset += bytesRead;
            copied += bytesRead;
            progress?.(copied);
          }
          await hDest.sync();
          const dstSt = await hDest.stat({ bigint: true });
          ensure(dstSt.isFile() && dstSt.nlink === 1n, "复制实体链接数异常");
          const actualHash = h.digest("hex");
          ensure(actualHash === expectedHash, "复制附件校验失败");
        } catch (err) {
          await fs.unlink(dest).catch(() => {});
          throw err;
        } finally {
          await hDest.close();
        }
      }
    } finally {
      await hSrc.close();
    }
  }
  async applyAutoOrganize(plan, opts = {}) {
    await this.check();
    if (this.db.stage) await this.clearStage(false);
    if (this.db.garbage) await this.sweep();
    ensure(plan && typeof plan === "object", "整理方案无效");
    const { projectIndex } = plan;
    ensure(
      Number.isInteger(projectIndex) && !!this.db.projects[projectIndex],
      "目标项目不存在",
    );
    const rawItems = Array.isArray(plan.items) ? plan.items : [];
    ensure(rawItems.length > 0, "没有可执行的整理条目");
    const seenIds = new Set();
    for (const entry of rawItems) {
      ensure(
        Number.isSafeInteger(entry?.id) && !seenIds.has(entry.id),
        "整理条目重复或无效",
      );
      seenIds.add(entry.id);
    }

    const rawFolders = Array.isArray(plan.foldersToCreate)
      ? plan.foldersToCreate
      : [];
    const folderSpecBySlot = new Map();
    for (const fsSpec of rawFolders) {
      ensure(
        typeof fsSpec?.slotId === "string" &&
          fsSpec.slotId &&
          !folderSpecBySlot.has(fsSpec.slotId),
        "新建目录槽位无效或重复",
      );
      const fname = String(fsSpec.name || "").normalize("NFC").trim();
      ensure(safeName(fname) && fname.length <= 48, "新建目录名称无效：" + fname);
      folderSpecBySlot.set(fsSpec.slotId, {
        slotId: fsSpec.slotId,
        name: fname,
        parentSlotId: fsSpec.parentSlotId || null,
        parentExistingFolderId: Number.isSafeInteger(fsSpec.parentExistingFolderId)
          ? fsSpec.parentExistingFolderId
          : 0,
      });
    }

    // 仅按需创建实际有条目落入的目录（及其祖先）
    const neededSlotIds = new Set();
    for (const entry of rawItems) {
      if (entry.targetSlotId) {
        ensure(folderSpecBySlot.has(entry.targetSlotId), "目标新建目录不存在");
        let cur = folderSpecBySlot.get(entry.targetSlotId);
        const guardChain = new Set();
        while (cur) {
          ensure(!guardChain.has(cur.slotId), "新建目录存在循环父子关系");
          guardChain.add(cur.slotId);
          neededSlotIds.add(cur.slotId);
          if (cur.parentSlotId) {
            ensure(folderSpecBySlot.has(cur.parentSlotId), "父级新建目录缺失");
            cur = folderSpecBySlot.get(cur.parentSlotId);
          } else {
            ensure(
              validDest(this.db, projectIndex, cur.parentExistingFolderId),
              "父级目录无效",
            );
            cur = null;
          }
        }
      }
    }
    const orderedFoldersToCreate = [];
    for (const spec of folderSpecBySlot.values()) {
      if (neededSlotIds.has(spec.slotId)) orderedFoldersToCreate.push(spec);
    }
    // 验证拓扑顺序与同级去重
    const createdSlotOrder = new Set();
    const siblingNames = new Set();
    for (const spec of orderedFoldersToCreate) {
      if (spec.parentSlotId) {
        ensure(createdSlotOrder.has(spec.parentSlotId), "新建目录必须父先子后");
      }
      const parentKey = spec.parentSlotId
        ? "slot:" + spec.parentSlotId
        : "dir:" + spec.parentExistingFolderId;
      const normName = spec.name.normalize("NFC").toLowerCase();
      ensure(
        !siblingNames.has(parentKey + "|" + normName),
        "同级新建目录名称冲突：" + spec.name,
      );
      siblingNames.add(parentKey + "|" + normName);
      if (!spec.parentSlotId) {
        ensure(
          !this.db.folders.some(
            (f) =>
              f.p === projectIndex &&
              f.parent === spec.parentExistingFolderId &&
              f.n.normalize("NFC").toLowerCase() === normName,
          ),
          "目标位置已存在同名目录：" + spec.name,
        );
      }
      createdSlotOrder.add(spec.slotId);
    }

    const byId = new Map(this.db.items.map((r) => [r.id, r]));
    const validatedEntries = [];
    const renames = [];

    for (const entry of rawItems) {
      const r = byId.get(entry.id);
      ensure(r && !r.deleted, "资料不存在或已移入回收站");
      ensure(r.p === projectIndex, "仅允许整理指定项目内的资料");
      ensure(
        (r.moveRev || 0) === entry.moveRev,
        "资料位置已变化，请重新生成整理预览",
      );
      const targetSlotId = entry.targetSlotId || null;
      const targetDir = targetSlotId
        ? 0
        : Number.isSafeInteger(entry.targetDir)
          ? entry.targetDir
          : r.dir || 0;
      if (!targetSlotId) {
        ensure(validDest(this.db, projectIndex, targetDir), "目标目录无效");
      }
      const afterTitle =
        typeof entry.afterTitle === "string" && entry.afterTitle.trim()
          ? entry.afterTitle.normalize("NFC").trim()
          : r.title;
      ensure(afterTitle.length >= 1 && afterTitle.length <= 100, "标题长度无效");

      const renameReqByKey = new Map();
      for (const fr of entry.files || []) {
        if (!fr || typeof fr.key !== "string") continue;
        ensure(!renameReqByKey.has(fr.key), "同一附件重复指定改名");
        renameReqByKey.set(fr.key, String(fr.afterName || "").normalize("NFC"));
      }

      const fileActions = [];
      for (const f of r.files) {
        const reqName = renameReqByKey.has(f.key) ? renameReqByKey.get(f.key) : f.name;
        const willRename = reqName !== f.name;
        if (willRename) {
          ensure(!f.pending, "存在待核对原件，禁止重命名磁盘文件：" + f.name);
          ensure(safeName(reqName), "新文件名无效：" + reqName);
          ensure(
            path.extname(reqName).toLowerCase() === path.extname(f.name).toLowerCase(),
            "禁止修改文件扩展名：" + f.name,
          );
          await this.verify(f);
          const newFile = {
            key: uuid(),
            name: reqName,
            original: f.original,
            size: f.size,
            hash: f.hash,
            ...(f.content !== undefined ? { content: f.content } : {}),
          };
          const task = { itemId: r.id, oldFile: f, newFile };
          renames.push(task);
          fileActions.push({ oldFile: f, newFile, renamed: true });
        } else {
          fileActions.push({ oldFile: f, newFile: f, renamed: false });
        }
      }

      // 校验条目内有实际变动（目录、标题或磁盘文件名至少一项变更）
      const dirChanged = !!targetSlotId || targetDir !== (r.dir || 0);
      const titleChanged = afterTitle !== r.title;
      const fileChanged = fileActions.some((a) => a.renamed);
      if (!dirChanged && !titleChanged && !fileChanged) continue;

      validatedEntries.push({
        r,
        targetSlotId,
        targetDir,
        afterTitle,
        fileActions,
      });
    }

    ensure(validatedEntries.length > 0, "没有需要应用的目录或名称变更");

    // 批后完整命名空间冲突检测（天然支持 A↔B 互换、循环轮换与仅改大小写）
    const entryById = new Map(validatedEntries.map((v) => [v.r.id, v]));
    const postSlots = new Set();
    for (const r of this.db.items) {
      if (r.deleted) continue;
      const v = entryById.get(r.id);
      if (!v) {
        const dirKey = `${r.p}|dir:${r.dir || 0}`;
        for (const f of r.files) {
          postSlots.add(`${dirKey}|${f.name.normalize("NFC").toLowerCase()}`);
        }
      } else {
        const dirKey = v.targetSlotId
          ? `${projectIndex}|slot:${v.targetSlotId}`
          : `${projectIndex}|dir:${v.targetDir}`;
        const intra = new Set();
        for (const fa of v.fileActions) {
          const norm = fa.newFile.name.normalize("NFC").toLowerCase();
          ensure(!intra.has(norm), "组合资料内部存在同名附件冲突：" + fa.newFile.name);
          intra.add(norm);
          const slot = `${dirKey}|${norm}`;
          ensure(!postSlots.has(slot), "目标目录存在同名文件冲突：" + fa.newFile.name);
          postSlots.add(slot);
        }
      }
    }

    // 仅实际保留的条目进入 renames
    const activeItemIds = new Set(validatedEntries.map((v) => v.r.id));
    const activeRenames = renames.filter((x) => activeItemIds.has(x.itemId));

    if (activeRenames.length) {
      const neededBytes = activeRenames.reduce((acc, x) => acc + x.oldFile.size, 0);
      ensure(
        (await free(this.root)) > neededBytes + 1048576,
        "空间不足，请释放空间或更改位置",
      );
      await this.commit((db) => {
        db.stage = activeRenames.map((x) => ({
          key: x.newFile.key,
          name: x.newFile.name,
          copyOf: x.oldFile.key,
          hash: x.oldFile.hash,
        }));
      }, savePreparation);
      if (opts.onCommit) await opts.onCommit("stage", this.db);
    }

    const batch = uuid();
    let createdFolders = [];
    let movedCount = 0;
    let renamedCount = 0;

    try {
      for (let i = 0; i < activeRenames.length; i++) {
        const x = activeRenames[i];
        if (opts.isCancelled?.()) throw Error("已取消整理");
        const src = await this.verify(x.oldFile);
        const dest = await this.file(x.newFile, true);
        if (opts.copyFileFn) {
          await opts.copyFileFn(src, dest, x.oldFile, x.newFile);
        } else {
          await this.copyIndependent(src, dest, x.oldFile.hash, (n) =>
            opts.progress?.(x.newFile.name, n, x.oldFile.size, i + 1, activeRenames.length),
          );
        }
        await this.verify(x.newFile);
        await syncDir(dirname(dest));
      }
      if (activeRenames.length) {
        await syncDir(join(this.root, "files"));
        for (const x of activeRenames) {
          await this.verify(x.newFile);
          await this.verify(x.oldFile);
        }
      }

      const now = Date.now();
      await this.commit((db) => {
        delete db.stage;
        for (const group of db.splitHistory || []) delete group.archive;
        for (const group of db.mergeHistory || []) delete group.archive;

        // 按拓扑顺序（父先子后）创建按需子目录
        const slotToFolderId = new Map();
        createdFolders = [];
        for (const spec of orderedFoldersToCreate) {
          const parentId = spec.parentSlotId
            ? slotToFolderId.get(spec.parentSlotId)
            : spec.parentExistingFolderId;
          db.folderSeq =
            Math.max(
              db.folderSeq || 0,
              db.folders.reduce((m, f) => Math.max(m, f.id), 0),
            ) + 1;
          const folderObj = {
            id: db.folderSeq,
            n: spec.name,
            p: projectIndex,
            parent: parentId,
          };
          db.folders.push(folderObj);
          slotToFolderId.set(spec.slotId, folderObj.id);
          createdFolders.push(folderObj);
        }

        const logItems = [];
        const garbage = [];
        for (const v of validatedEntries) {
          const r = db.items.find((x) => x.id === v.r.id);
          ensure(r && !r.deleted, "资料状态已变化");
          const beforeP = r.p;
          const beforeDir = r.dir || 0;
          const beforeTitle = r.title;
          const beforeMoveRev = r.moveRev || 0;
          const beforeUpdated = r.updated;
          const afterDir = v.targetSlotId
            ? slotToFolderId.get(v.targetSlotId)
            : v.targetDir;

          const newFiles = [];
          const fileLogs = [];
          for (const fa of v.fileActions) {
            if (fa.renamed) {
              newFiles.push(structuredClone(fa.newFile));
              garbage.push(structuredClone(fa.oldFile));
              renamedCount++;
            } else {
              const kept = r.files.find((x) => x.key === fa.oldFile.key);
              ensure(kept, "附件关联已变化");
              newFiles.push(kept);
            }
            fileLogs.push({
              beforeKey: fa.oldFile.key,
              afterKey: fa.newFile.key,
              beforeName: fa.oldFile.name,
              afterName: fa.newFile.name,
              original: fa.oldFile.original,
              hash: fa.oldFile.hash,
            });
          }

          if (afterDir !== beforeDir || projectIndex !== beforeP) movedCount++;
          r.p = projectIndex;
          r.dir = afterDir;
          r.title = v.afterTitle;
          r.files = newFiles;
          r.kind =
            r.kind === "组合资料" && !r.files.length
              ? "组合资料"
              : classify(r.files, r.text, r.kind);
          r.moveRev = beforeMoveRev + 1;
          r.updated = now;

          logItems.push({
            id: r.id,
            beforeMoveRev,
            afterMoveRev: r.moveRev,
            beforeP,
            beforeDir,
            afterP: projectIndex,
            afterDir,
            beforeTitle,
            afterTitle: r.title,
            beforeUpdated,
            afterUpdated: now,
            files: fileLogs,
          });
        }

        if (garbage.length) db.garbage = garbage;
        db.undo = {
          kind: "auto-organize",
          batch,
          at: now,
          count: logItems.length,
          moves: [],
          organize: {
            projectIndex,
            projectName:
              typeof this.db.projects[projectIndex]?.n === "string"
                ? this.db.projects[projectIndex].n
                : "",
            templateId: typeof plan.templateId === "string" ? plan.templateId : "",
            templateName: typeof plan.templateName === "string" ? plan.templateName : "",
            createdFolders,
            items: logItems,
          },
        };
      }, saveRecord);
      if (opts.onCommit) await opts.onCommit("main", this.db);
    } catch (err) {
      propagateUnconfirmed(err);
      if (this.db.stage) {
        await this.clearStage(false, savePreparation).catch(propagateUnconfirmed);
      }
      throw err;
    }

    if (this.db.garbage) {
      await this.sweep(saveFinish);
      if (opts.onCommit) await opts.onCommit("sweep", this.db);
    }

    return {
      batch,
      createdFolders,
      movedCount,
      renamedCount,
      count: validatedEntries.length,
      db: this.db,
    };
  }
  async undoAutoOrganize(batch, opts = {}) {
    await this.check();
    if (this.db.stage) await this.clearStage(false);
    if (this.db.garbage) await this.sweep();
    const undo = this.db.undo;
    ensure(
      undo &&
        undo.kind === "auto-organize" &&
        undo.organize &&
        (!batch || undo.batch === batch),
      "智能整理撤销记录已失效",
    );
    const { createdFolders = [], items: logItems = [] } = undo.organize;
    const byId = new Map(this.db.items.map((r) => [r.id, r]));

    const skipped = [];
    const candidates = [];

    // 第一轮检测前 6 类条目冲突与附件物理完整性
    for (const log of logItems) {
      const r = byId.get(log.id);
      if (!r) {
        skipped.push({ id: log.id, title: log.afterTitle, reason: "资料已永久删除" });
        continue;
      }
      if (r.deleted) {
        skipped.push({ id: log.id, title: r.title, reason: "资料已移入回收站" });
        continue;
      }
      if (
        r.p !== log.afterP ||
        (r.dir || 0) !== log.afterDir ||
        (r.moveRev || 0) !== log.afterMoveRev
      ) {
        skipped.push({ id: log.id, title: r.title, reason: "整理后已移动位置" });
        continue;
      }
      if (r.title !== log.afterTitle || r.updated !== log.afterUpdated) {
        skipped.push({ id: log.id, title: r.title, reason: "整理后已被编辑" });
        continue;
      }
      const filesMatch =
        r.files.length === log.files.length &&
        r.files.every(
          (f, i) =>
            f.key === log.files[i].afterKey &&
            f.name === log.files[i].afterName &&
            f.hash === log.files[i].hash,
        );
      if (!filesMatch) {
        skipped.push({ id: log.id, title: r.title, reason: "附件已变化、合并或拆分" });
        continue;
      }
      if (r.files.some((f) => f.pending)) {
        skipped.push({ id: log.id, title: r.title, reason: "存在待核对原件" });
        continue;
      }
      if (!validDest(this.db, log.beforeP, log.beforeDir)) {
        skipped.push({ id: log.id, title: r.title, reason: "原目录已不可用" });
        continue;
      }
      let intact = true;
      for (let i = 0; i < r.files.length; i++) {
        if (log.files[i].beforeName !== log.files[i].afterName) {
          const ok = await this.verify(r.files[i]).then(
            () => true,
            () => false,
          );
          if (!ok) {
            intact = false;
            break;
          }
        }
      }
      if (!intact) {
        skipped.push({ id: log.id, title: r.title, reason: "附件缺失或内容已变化" });
        continue;
      }
      candidates.push({ r, log });
    }

    // 第 7 类冲突检测：回退目标目录同名新文件冲突（先排除本批将同步回退离位的条目，支持 A↔B 互换回退）
    const candidateIds = new Set(candidates.map((c) => c.r.id));
    const occupied = new Set();
    for (const r of this.db.items) {
      if (r.deleted || candidateIds.has(r.id)) continue;
      const dirKey = `${r.p}|dir:${r.dir || 0}`;
      for (const f of r.files) {
        occupied.add(`${dirKey}|${f.name.normalize("NFC").toLowerCase()}`);
      }
    }

    const restorable = [];
    for (const cand of candidates) {
      const { r, log } = cand;
      const dirKey = `${log.beforeP}|dir:${log.beforeDir}`;
      const clash = log.files.some((lf) =>
        occupied.has(`${dirKey}|${lf.beforeName.normalize("NFC").toLowerCase()}`),
      );
      if (clash) {
        skipped.push({
          id: log.id,
          title: r.title,
          reason: "原目录已存在同名新文件",
        });
        // 该条目留在当前位置，占住当前目录名槽
        const stayKey = `${r.p}|dir:${r.dir || 0}`;
        for (const f of r.files) {
          occupied.add(`${stayKey}|${f.name.normalize("NFC").toLowerCase()}`);
        }
      } else {
        restorable.push(cand);
        for (const lf of log.files) {
          occupied.add(`${dirKey}|${lf.beforeName.normalize("NFC").toLowerCase()}`);
        }
      }
    }

    // 为需要恢复磁盘文件名的附件准备 CoW 新 UUID 换入
    const renames = [];
    const restorePlans = restorable.map(({ r, log }) => {
      const fileActions = r.files.map((f, i) => {
        const lf = log.files[i];
        if (lf.beforeName !== lf.afterName) {
          const newFile = {
            key: uuid(),
            name: lf.beforeName,
            original: f.original,
            size: f.size,
            hash: f.hash,
            ...(f.content !== undefined ? { content: f.content } : {}),
          };
          renames.push({ itemId: r.id, oldFile: f, newFile });
          return { oldFile: f, newFile, renamed: true };
        }
        return { oldFile: f, newFile: f, renamed: false };
      });
      return { r, log, fileActions };
    });

    if (renames.length) {
      const neededBytes = renames.reduce((acc, x) => acc + x.oldFile.size, 0);
      ensure(
        (await free(this.root)) > neededBytes + 1048576,
        "空间不足，无法完成撤销重命名",
      );
      await this.commit((db) => {
        db.stage = renames.map((x) => ({
          key: x.newFile.key,
          name: x.newFile.name,
          copyOf: x.oldFile.key,
          hash: x.oldFile.hash,
        }));
      }, savePreparation);
      if (opts.onCommit) await opts.onCommit("stage", this.db);
    }

    const removedFolders = [];
    const keptFolders = [];

    try {
      for (const x of renames) {
        const src = await this.verify(x.oldFile);
        const dest = await this.file(x.newFile, true);
        await this.copyIndependent(src, dest, x.oldFile.hash);
        await this.verify(x.newFile);
        await syncDir(dirname(dest));
      }
      if (renames.length) {
        await syncDir(join(this.root, "files"));
        for (const x of renames) {
          await this.verify(x.newFile);
          await this.verify(x.oldFile);
        }
      }

      const now = Date.now();
      await this.commit((db) => {
        delete db.stage;
        for (const group of db.splitHistory || []) delete group.archive;
        for (const group of db.mergeHistory || []) delete group.archive;
        db.undo = null;

        const garbage = [];
        for (const rp of restorePlans) {
          const r = db.items.find((x) => x.id === rp.r.id);
          ensure(r && !r.deleted, "撤销期间资料状态变化");
          const newFiles = [];
          for (const fa of rp.fileActions) {
            if (fa.renamed) {
              newFiles.push(structuredClone(fa.newFile));
              garbage.push(structuredClone(fa.oldFile));
            } else {
              const kept = r.files.find((x) => x.key === fa.oldFile.key);
              ensure(kept, "撤销期间附件关联变化");
              newFiles.push(kept);
            }
          }
          r.p = rp.log.beforeP;
          r.dir = rp.log.beforeDir;
          r.title = rp.log.beforeTitle;
          r.files = newFiles;
          r.kind =
            r.kind === "组合资料" && !r.files.length
              ? "组合资料"
              : classify(r.files, r.text, r.kind);
          r.moveRev = (r.moveRev || 0) + 1;
          r.updated = now;
        }
        if (garbage.length) db.garbage = garbage;

        // 逆序（叶先父后）安全回收本次新建且满足 5 类引用检查的空目录，绝不回退 db.folderSeq
        for (const cf of [...createdFolders].reverse()) {
          const existsInDb = db.folders.find(
            (f) => f.id === cf.id && f.p === cf.p && f.parent === cf.parent,
          );
          if (!existsInDb) continue;
          const reasons = [];
          if (db.items.some((r) => r.dir === cf.id))
            reasons.push("目录内仍有活跃或回收站资料");
          if (db.folders.some((f) => f.parent === cf.id))
            reasons.push("目录内仍有子文件夹");
          if (
            db.mergeHistory?.some((g) =>
              g.originals.some((o) => o.dir === cf.id),
            )
          )
            reasons.push("合并撤销快照仍引用该目录");
          if (db.splitHistory?.some((g) => g.original?.dir === cf.id))
            reasons.push("拆分撤销快照仍引用该目录");
          if (
            db.undo?.moves?.some(
              (m) => m.fh === cf.id || m.th === cf.id,
            )
          )
            reasons.push("撤销记录仍引用该目录");

          if (reasons.length) {
            keptFolders.push({ id: cf.id, n: existsInDb.n, reason: reasons.join("；") });
          } else {
            db.folders = db.folders.filter((f) => f.id !== cf.id);
            removedFolders.push({ id: cf.id, n: existsInDb.n });
          }
        }
      }, saveRecord);
      if (opts.onCommit) await opts.onCommit("main", this.db);
    } catch (err) {
      propagateUnconfirmed(err);
      if (this.db.stage) {
        await this.clearStage(false, savePreparation).catch(propagateUnconfirmed);
      }
      throw err;
    }

    if (this.db.garbage) {
      await this.sweep(saveFinish);
      if (opts.onCommit) await opts.onCommit("sweep", this.db);
    }

    return {
      restoredCount: restorePlans.length,
      skipped,
      removedFolders,
      keptFolders,
      db: this.db,
    };
  }
}
module.exports = {
  SaveUnconfirmed,
  fixedBytes,
  mapping,
  envelope,
  local,
  syncDir,
  writeBudgeted,
  identity,
  outsideLibraries,
  Library,
  atomic,
  free,
  safeName,
  validDest,
  classify,
  allFiles,
  stream,
  exists,
  ensure,
  read,
  isBenignMacMeta,
  filteredEntries,
};
