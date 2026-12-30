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
  isBenignMacMeta: libraryIsBenignMacMeta,
  filteredEntries: libraryFilteredEntries,
} = require("./library");
const isBenignMacMeta =
  libraryIsBenignMacMeta ||
  (async (dir, name) => {
    if (process.platform !== "darwin" || name !== ".DS_Store") return false;
    try {
      const st = await metadata.lstat(join(dir, name), { bigint: true });
      return st.isFile() && !st.isSymbolicLink() && BigInt(st.nlink) === 1n;
    } catch (e) {
      if (e && e.code === "ENOENT") return false;
      throw e;
    }
  });
const filteredEntries =
  libraryFilteredEntries ||
  (async (dir) => {
    const names = await metadata.readdir(dir);
    if (process.platform !== "darwin") return names;
    const kept = [];
    for (const n of names) {
      if (await isBenignMacMeta(dir, n, true)) continue;
      kept.push(n);
    }
    return kept;
  });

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
// 在排空让出执行权前固定内存版本，取锁后再固定根和清单，不能把后读到的替身当作基线。
function captureBinding(lib) {
  const { root, db, secret } = lib, { id, rev } = db, checksum = digest(db);
  const current = () => ensure(lib.root === root && lib.db === db &&
    lib.secret === secret && db.id === id && db.rev === rev && digest(db) === checksum,
    "登记期间资料库已变化");
  return async () => {
    current();
    const target = await rootId(root), file = join(root, "library.json");
    const manifest = await identity(file);
    let bytes;
    const verify = async () => {
      const proof = { identity: manifest };
      const disk = await read(root, "library.json", proof);
      ensure((await rootId(root)) === target && disk.id === id && disk.rev === rev &&
        digest(disk) === checksum && (bytes === undefined || proof.hash === bytes),
        "登记期间目标或清单已变化");
      bytes = proof.hash;
      current();
    };
    await verify();
    return { current, verify, target };
  };
}
// 主窗口已有忙状态；同进程其他调用也不能同时提交同一份登记。
// 只有原创建对象能证明出生。退出后不重造出生，须另核本次完整清理的独立事实。
const newborn = new WeakMap(), virgin = new WeakMap(), claims = new WeakMap();
const registeredBirth = new WeakMap();
async function create(root, origin) {
  let disk;
  const lib = await Library.create(root, undefined, origin && (value => {
    ensure(!disk || disk === value, "初始清单已变化");
    disk = value;
  }));
  newborn.set(lib, { root: lib.root, db: lib.db, secret: lib.secret, digest: digest(lib.db), origin, disk });
  return lib;
}
// 只在原对象首次完整离锁后交付一次，恢复、旧库重选和手工接管均无此来源。
function takeCreation(lib, profile, origin) {
  const x = registeredBirth.get(lib);
  registeredBirth.delete(lib);
  ensure(origin && x?.birth.origin === origin && x.birth.db === lib.db && x.birth.secret === lib.secret &&
    x.birth.root === lib.root && x.first.profile === profile && virgin.get(lib) === x.first &&
    x.first.stamp === require("./guard").registrationStamp(profile), "创世来源未核回");
  return Object.freeze({request:origin.id,disk:x.birth.disk,stamp:x.first.stamp,row:x.first.row});
}
function takeFirst(token, profile) {
  const evidence = claims.get(token);
  claims.delete(token);
  ensure(evidence && evidence.profile === profile, "首次登记未确认");
  return evidence;
}
function firstClear(index, lib) {
  const guard = require("./guard"), profile = index.profile, db = lib.db, root = lib.root, secret = lib.secret;
  const scope = index.localScope(lib), first = virgin.get(lib);
  const current = () => index.lib === lib && lib.db === db && lib.root === root && lib.secret === secret &&
    !db.stage && !db.garbage && index.profile === profile &&
    index.publicationSession === scope.session && scope.session?.(lib) === true;
  if (!current()) return;
  const plan = guard.local.first(scope, lib, first?.profile === profile ? first : null);
  if (!plan) return;
  // 先核原问题与确认时的登记根。只能消费一次，不能从重开时的旧问题补办。
  let used = false;
  return (question, bound) => {
    ensure(!used && current() && virgin.get(lib) === first, "初建会话已变化");
    used = true;
    virgin.delete(lib);
    ensure(question?.created === true && question.identity && question.folder, "缺本次清理问题");
    const { identity, folder } = question;
    const check = () => {
      ensure(current() && question.identity === identity && question.folder === folder, "清理会话已变化");
      index.checkQuestion(lib, question);
    };
    const finish = plan(bound, current, check, identity, question);
    let finished = false;
    return () => {
      ensure(!finished, "清理已消费");
      finished = true;
      const marker = index.takeClearOrigin(lib, question);
      ensure(current() && marker && question.identity === identity && question.folder === folder &&
        index.stopState(lib) === "paused" && !index.stopping && !index.closing && !index.live &&
        !index.worker && !index.temporaryJobs.size, "本次停建落点未确认");
      // 新建、原职责独立沿革与本次完整清理都只可证明阻断零态，不能据此签发重建。
      finish(marker, (row, origin) => {
        const token = Object.freeze({});
        claims.set(token, Object.freeze({ profile, row, marker, origin,
          request: origin === "birth" ? first.request : require("node:crypto").randomUUID() }));
        return token;
      });
      // 只沿原清理栈回传刚消费的实体，禁止凭稍后读到的同名文件补认。
      return marker;
    };
  };
}
// 只从原普通编辑入口取得旧版。没有原证时主库仍可按原规则登记，绝不补接旧授权。
function update(index, lib, current) {
  const guard = require("./guard"), p = index.profile, db = lib.db, root = lib.root;
  const scope = index.localScope(lib), secret = lib.secret;
  const same = () => current() && index.lib === lib && lib.root === root && lib.secret === secret &&
    index.publicationSession === scope.session && scope.session?.(lib) === true;
  ensure(same() && !db.stage && !db.garbage, "资料库状态待核");
  let history;
  try { history = guard.local.history(scope, lib); }
  catch (error) {
    if (guard.orderBusy?.(error)) throw error;
    guard.requireOrder(p);
    // 只有独立核到负向前序才可走资料专用改登。取证异常本身没有放行含义。
    if (!guard.local.untracked(scope) || index.stopState(lib) || index.live) throw error;
  }
  if (!history?.before) {
    const old = guard.registration(p,lib);
    ensure(same() && old.digest === scope.digest && old.rev === db.rev, "原登记已变化");
    history = {old, restricted:true};
  }
  let used = false;
  return () => {
    ensure(!used, "登记沿革已消费");
    used = true;
    const next = lib.db;
    const valid = () => same() && next === lib.db && db !== next && next.id === db.id &&
      digest(db) === scope.digest && Number.isSafeInteger(next.rev) && next.rev > db.rev &&
      !next.stage && !next.garbage && digest(next.migration ?? null) === digest(db.migration ?? null);
    return bindScoped(p, lib, null, false, atomic, guard.bindingScope(registry(p)),
      { history, valid, scope: index.localScope(lib) });
  };
}
const writing = new Set();
function bind(p, lib, receipt, approval = false, save = atomic) {
  return bindScoped(p, lib, receipt, approval, save,
    save === atomic && require("./guard").bindingScope(registry(p)));
}
async function bindScoped(p, lib, receipt, approval, save, scope, change) {
  const birth = newborn.get(lib), previous = virgin.get(lib);
  newborn.delete(lib);
  virgin.delete(lib);
  const path = registry(p);
  const ordinary = save === atomic;
  if (ordinary && writing.has(path)) require("./guard").bindingFailed(path, false, scope);
  ensure(!writing.has(path), "登记正在更新，请重试");
  writing.add(path);
  let release, pinned;
  try {
    const capture = ordinary && captureBinding(lib);
    // 仅串行本进程参与的索引读写，登记内容、归属核验与原子替换仍走原实现。
    release = await require("./guard").beforeBinding(path);
    // 普通登记必须持有到目录刷盘、落点与目标回读全部完成。
    const leave = ordinary ? require("./guard").publicationOrder(p) : null;
    try {
      pinned = capture && await capture();
      await commitBinding(p, lib, receipt, approval, save, pinned, leave, change, birth, previous);
      if (pinned) pinned.current();
    } catch (error) {
      // 离锁仍须完成独立后检；两处都失败时不能让关错吞掉登记原错。
      try {
        leave?.();
      } catch (failure) {
        throw new AggregateError([error, failure], failure.message, { cause: error });
      }
      throw error;
    }
    leave?.();
    // 目录离锁未确认时，不能因持有期间曾核准就交出首建依据。
    if (pinned?.first) {
      virgin.set(lib, pinned.first);
      if (birth?.origin && pinned.founding) registeredBirth.set(lib, {birth,first:pinned.first});
    }
  } catch (error) {
    // 内部重新登记也走这里。先让离锁核验结束，再同步撤票，不能等主侧接到拒绝。
    if (ordinary) require("./guard").bindingFailed(path, pinned?.saving === true, scope);
    throw error;
  } finally {
    release?.();
    writing.delete(path);
  }
}
async function commitBinding(p, lib, receipt, approval, save, pinned, leave, change, birth, previous) {
  const proof = {};
  const data = await load(p, proof),
    { db, root, secret } = lib,
    old = data.roots[db.id],
    identity = await rootId(root);
  const relocate = approval && !!old;
  const selected = data.id === db.id;
  const prior = old && digest([db.id, old]);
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
  // 只对显式迁址换控制实例。业务 UUID 及旧根实体留在退役沿革，新实例绝不复用旧分区。
  const instance = relocate ? require("node:crypto").randomUUID() : old?.instance;
  if (relocate) {
    ensure(approval.confirmed && approval.state !== "clearing" && approval.state !== "question" &&
      !(old.priorRoots || []).includes(root) && old.rev === db.rev && old.checksum === digest(db), "迁址前序未核实");
    lib.instance = instance;
  } else ensure((lib.instance ?? null) === (old?.instance ?? null), "控制实例不符");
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
    ...(instance ? { instance, priorInstances:relocate ? [...(old.priorInstances || []),old.instance ?? null] : old.priorInstances } : {}),
  };
  data.id = db.id;
  const record = { data, checksum: digest(data) };
  // 迁移使用持锁助手核验原登记和目标；普通登记由 atomic 在临时件刷盘后核验。
  if (save !== atomic) {
    ensure(!old && !approval && receipt && db.migration?.protocol === 4 &&
      receipt.id === db.migration.id && !instance, "仅接受持锁的首次升级");
    return save(registry(p), record, proof.identity ? baseline.digest : null);
  }
  pinned.current();
  ensure(identity === pinned.target, "登记目标已变化");
  const recheck = async () => {
    if (relocate) {
      await checkMissing(old, db);
      for (const previous of old.priorRoots || [])
        ensure(!(await exists(previous)), "原登记根已重新出现，请核对副本冲突");
    }
    await pinned.verify();
    await unchanged(p, baseline, root, db);
    pinned.current();
  };
  const fresh = birth && !old && !approval && !receipt && !db.migration &&
    birth.db === db && birth.secret === secret && birth.root === root && birth.digest === digest(db);
  const step = change?.history;
  const guard = require("./guard");
  const priorValid = () => change.valid() && selected && !approval && !receipt &&
    old?.root === root && old.identity === identity && old.secret === secret &&
    (!old.retired || db.migration?.id === old.retired.id) && prior === step.old.row && old.rev === step.old.rev && old.checksum === step.old.digest;
  const beforeRename = async () => {
    await recheck();
    // 旧根的暂停或缓存不复制。新域由宿主在提交前独占建立禁读件。
    if (relocate) ensure(approval.index.stopState({root:old.root,db,instance:old.instance}) === approval.state,
      "迁址期间原状态变化");
    pinned.current();
  };
  // 原子写内部无法从抛错推断改名与刷盘进度，从调用前起保守处理。
  pinned.saving = true;
  // 临时件、关闭前后原核验仍由 atomic 完成。另把持柄时观察到的最终登记固定到接续点。
  let published, stamp;
  let carry = step && !step.restricted && !step.finish && previous?.profile === p && previous.row === prior &&
    previous.stamp === step.old.stamp && priorValid();
  const verify = async () => {
    await pinned.verify();
    // 所有切库都沿用持柄时的最终指纹，关闭后不能重新认领同内容的另一件。
    const seen = guard.registrationStamp(p);
    ensure(!stamp || stamp === seen, "登记关闭期间变化");
    stamp = seen;
    if (!step?.finish) return;
    const now = guard.registration(p, lib);
    ensure(priorValid() && now.row === digest([db.id, data.roots[db.id]]) &&
      (!published || published.stamp === now.stamp), "登记交接已变化");
    published = now;
  };
  let commitRegistry;
  if (relocate) {
    // 先把冲突检查和旧实例排空核验放在临时件创建前，避免失败时已改动派生分区。
    await beforeRename();
    approval.index.checkTransfer({root:old.root,db,instance:old.instance},lib,approval.state);
    commitRegistry = guard.registrationTransition(p,leave,baseline.digest,record,"relocate",approval);
  }
  verify.beforeReplace = () => {
    pinned.current();
    // 同字节替换也会切断首次身份。仅舍弃资格，不借派生记录回滚原资料。
    if (carry) carry = priorValid() && guard.registrationStamp(p) === previous.stamp;
    if (step?.restricted)
      ensure(priorValid() && guard.registrationStamp(p) === step.old.stamp, "资料专用登记前序不明");
    if (step?.before) {
      ensure(priorValid(), "普通登记前序不明");
      step.before(leave, change.scope, priorValid, Object.freeze({
        row: digest([db.id, data.roots[db.id]]), rev: db.rev, digest: digest(db),
      }));
    }
    // 在已核过临时件的最后同步段占住代际。迁址或恢复不能沿用现有索引身份。
    if (relocate) {
      ensure(commitRegistry && !step && !receipt && approval.confirmed, "迁址凭据不完整");
      return;
    }
    if (db.migration) {
      // 仅承接已经提交的升级代。原来源、退役及激活序列还须由独立宿主逐项复核。
      ensure(!commitRegistry && old?.retired?.id === db.migration.id && !receipt && !approval &&
        db.migration.protocol === 4 && old.retired.proof, "未核实升级沿革");
      commitRegistry = guard.registrationTransition(p,leave,baseline.digest,record,
        step?.before ? "ordinary-binding" : step?.restricted ? "restricted-binding" : "select");
      return;
    }
    ensure(!commitRegistry && !relocate && !receipt && !db.migration, "需独立登记");
    if (fresh && birth.origin) {
      ensure(!step && birth.disk === require("./records.cjs").emptyLibrary(root,db.id,identity), "原新建实体不符");
      pinned.founding = birth.origin;
    }
    commitRegistry = guard.registrationTransition(p, leave, proof.identity ? baseline.digest : null,
      record, step?.before ? "ordinary-binding" : step?.restricted ? "restricted-binding" : old ? "select" : "create", pinned.founding);
  };
  await save(registry(p), record, beforeRename, undefined, undefined, undefined, verify);
  pinned.current();
  // 原发布已完成目录刷盘、句柄关闭和落点回读，才可条件提交。失败保留未完。
  commitRegistry(stamp);
  if (step?.finish) {
    ensure(published && priorValid(), "登记后序不明");
    step.finish(leave, change.scope, priorValid, published);
  } else if ((fresh || (carry && priorValid())) && stamp && guard.registrationStamp(p) === stamp) {
    pinned.first = { profile: p, stamp, row: digest([db.id, data.roots[db.id]]),
      request: previous?.request || require("node:crypto").randomUUID() };
  }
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
function sanitizeEntryName(name) {
  const cleaned = String(name)
    .replace(/[\\/]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, (c) =>
      c === "\r" ? "\\r" : c === "\n" ? "\\n" : "",
    );
  return cleaned.length > 36
    ? cleaned.slice(0, 33) + "…"
    : cleaned || "(未命名项)";
}
function summarizeNames(names) {
  const shown = names.slice(0, 3).map((n) => "「" + sanitizeEntryName(n) + "」");
  return shown.join("、") + (names.length > 3 ? "等共 " + names.length + " 项" : "");
}
async function inspectEntryKind(parentDir, name) {
  const p = join(parentDir, name);
  const st = await metadata.lstat(p, { bigint: true });
  if (
    st.isSymbolicLink() ||
    (st.isFile() && BigInt(st.nlink) !== 1n) ||
    (!st.isFile() && !st.isDirectory()) ||
    name === ".DS_Store"
  )
    return "link";
  if (
    /\.(tmp|bak|wal|shm|journal|lock)$/i.test(name) ||
    /^\.lock$/i.test(name) ||
    /^待核对-/.test(name)
  )
    return "pending";
  if (/^\._/.test(name) || name === ".localized" || name === "Icon\r")
    return "system";
  if (st.isDirectory()) {
    const inner = await filteredEntries(p, true);
    if (inner.length === 0) return "emptyDir";
    return "extra";
  }
  return "extra";
}
async function describeUnexpectedEntries(parentDir, names, layer, missingCount = 0) {
  const links = [],
    pending = [],
    extra = [],
    system = [],
    emptyDirs = [];
  for (const name of names) {
    const kind = await inspectEntryKind(parentDir, name);
    if (kind === "link") links.push(name);
    else if (kind === "pending") pending.push(name);
    else if (kind === "system") system.push(name);
    else if (kind === "emptyDir") emptyDirs.push(name);
    else extra.push(name);
  }
  const suffix = missingCount > 0 ? "；同时缺少 " + missingCount + " 个已登记附件子目录" : "";
  if (links.length)
    return (
      "资料库" +
      layer +
      "存在符号链接、硬链接或异常项（" +
      summarizeNames(links) +
      "），已拒绝打开" +
      suffix +
      "。请检查来源并在库外核对后重试。"
    );
  if (pending.length)
    return (
      "资料库" +
      layer +
      "存在未完成写入或待核对残留（" +
      summarizeNames(pending) +
      "）" +
      suffix +
      "。请回原版本核对或保留现场，切勿直接覆盖或强制打开。"
    );
  if (extra.length)
    return (
      "资料库" +
      layer +
      "存在未知或未决的非拾页管理额外文件、旧缓存或嵌套备份（" +
      summarizeNames(extra) +
      "）" +
      suffix +
      "。资料库目录仅应保留 library.json 与 files 目录，请先将无关项移出库外再重试。"
    );
  const cat2 = [...system, ...emptyDirs];
  if (layer === " files 目录" && emptyDirs.length)
    return (
      "资料库" +
      layer +
      "存在系统隐藏文件或空/仅含 .DS_Store 的残留附件子目录（" +
      summarizeNames(cat2) +
      "）" +
      suffix +
      "。请先在文件管理器中核实其中无业务文件后移出，再重新打开资料库。"
    );
  return (
    "资料库" +
    layer +
    "存在系统隐藏文件（" +
    summarizeNames(cat2) +
    "）" +
    suffix +
    "。请先在文件管理器中核实不含业务文件后移出，再重新打开资料库。"
  );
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
  if (clean) {
    const rootEntries = await filteredEntries(root, true);
    const unexpectedRoot = rootEntries.filter((x) => x !== name && x !== "files");
    if (unexpectedRoot.length)
      throw Error(await describeUnexpectedEntries(root, unexpectedRoot, "根目录"));
    const baseEntries = await filteredEntries(base, true);
    const expectedKeys = new Set(files.map((f) => f.key));
    const actualKeys = new Set(baseEntries);
    const unexpectedBase = baseEntries.filter((x) => !expectedKeys.has(x));
    const missingBase = files.filter((f) => !actualKeys.has(f.key));
    if (unexpectedBase.length)
      throw Error(
        await describeUnexpectedEntries(base, unexpectedBase, " files 目录", missingBase.length),
      );
    if (missingBase.length)
      throw Error(
        "资料库 files 目录缺少已登记附件子目录（" +
          summarizeNames(missingBase.map((f) => f.name)) +
          "）。请检查磁盘连接或从备份核对恢复。",
      );
  }
  for (const f of files) {
    const dir = join(base, f.key),
      id = await rootId(dir);
    if (clean) {
      const rawSubEntries = await metadata.readdir(dir);
      if (!rawSubEntries.includes(f.name))
        throw Error(
          "附件子目录缺少已登记文件（" +
            summarizeNames([f.name]) +
            "）。请检查磁盘连接或从备份核对恢复。",
        );
      const extras = [];
      for (const extraName of rawSubEntries) {
        if (extraName === f.name) continue;
        if (await isBenignMacMeta(dir, extraName, true)) continue;
        extras.push(extraName);
      }
      if (extras.length) {
        const linkExtras = [];
        for (const extraName of extras) {
          if ((await inspectEntryKind(dir, extraName)) === "link")
            linkExtras.push(extraName);
        }
        if (linkExtras.length)
          throw Error(
            "附件子目录（" +
              sanitizeEntryName(f.name) +
              "）存在符号链接、硬链接或异常项（" +
              summarizeNames(linkExtras) +
              "），已拒绝打开。请检查来源并仅保留原登记附件后重试。",
          );
        throw Error(
          "附件子目录（" +
            sanitizeEntryName(f.name) +
            "）存在额外文件（" +
            summarizeNames(extras) +
            "），已拒绝打开。请核实后仅保留原登记附件再重试。",
        );
      }
    }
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
  // 重新定位可能跨越用户确认，失败只能暂停发起时的旧会话。
  const scope = require("./guard").bindingScope(registry(p));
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
    {
      const resumed=await protect(() => require("./migration").resume(p, root, db));
      upgraded.add(resumed);
      return resumed;
    }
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
      approval.state = approval.index.stopState({ root: old.root, db, instance:old.instance });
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
    let target;
    try {
      require("./guard").requireOrder(p);
      target = new Library(root, db);
    } catch (error) {
      require("./guard").bindingFailed(registry(p), false, scope);
      throw error;
    }
    if (!old && !moving) {
      const part = require("./records.cjs").part(root, db.id, null),
        F = require("node:fs");
      const legacyPrefix = "content-v1-" + part + ".sqlite";
      ensure(
        !F.lstatSync(join(p, "paused-" + part), { throwIfNoEntry: false }) &&
          !F.lstatSync(join(p, "index-" + part), { throwIfNoEntry: false }) &&
          !F.readdirSync(p).some((n) => n.startsWith(legacyPrefix)),
        "检测到该资料库的历史索引或保护文件残留，已停止接入初始化，请保留现场核对",
      );
    }
    if (moving) approval.confirmed = require("node:crypto").randomUUID();
    await bindScoped(p, target, null, Object.freeze(approval), atomic, scope);
    const opened=await registered(p,root);
    if (moving) relocated.add(opened);
    else adopted.add(opened);
    return opened;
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
  // 打开可能先恢复清单再登记。无须恢复的等值库仍可查看已有资料。
  if (data.id !== db.id || db.rev !== old.rev || db.stage || db.garbage ||
      allFiles(db).some(f => f.pending))
    require("./guard").requireOrder(p);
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
  lib.instance = old.instance;
  lib.priorInstances = old.priorInstances || [];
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
// 迁址与首次接入的初建资格只随同一次登记返回的原库对象，不根据缺件或路径猜测。
const relocated=new WeakSet(), upgraded=new WeakSet(), adopted=new WeakSet();
function takeUpgrade(lib) { return upgraded.delete(lib); }
function takeRelocation(lib) { return relocated.delete(lib); }
function takeAdoption(lib) { return adopted.delete(lib); }
async function upgrade(source, parent, p, authorize, witness) {
  await load(p);
  await local(source);
  await local(parent);
  await outsideLibraries(parent);
  ensure(!(await filteredEntries(parent, true)).length, "请选择独立空目标");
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
async function exportFile(source, target, expected, beforeCopy) {
  const parent = await metadata.realpath(dirname(target));
  await outsideLibraries(parent);
  const out = join(parent, require("node:path").basename(target));
  ensure(!(await exists(out)), "另存位置已存在，拒绝覆盖");
  beforeCopy?.();
  ensure(
    (await stream(source, out)) === expected,
    "导出时原件有变化，请核对副本",
  );
}
Object.assign(module.exports, {
  registered, takeRelocation, takeUpgrade, takeAdoption,
  create, takeCreation, firstClear, takeFirst, update,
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
