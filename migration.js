const { metadata, observe, session } = require("./read-session");
const fs = require("node:fs/promises"),
  { join, dirname } = require("node:path"),
  { randomUUID, createHash } = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const {
  Library,
  fixedBytes,
  ensure,
  exists,
  allFiles,
  syncDir,
  writeBudgeted,
  identity,
  outsideLibraries,
  local,
  mapping,
  envelope,
  filteredEntries: libraryFilteredEntries,
} = require("./library");
const filteredEntries =
  libraryFilteredEntries ||
  (async (dir) => {
    const names = await metadata.readdir(dir);
    if (process.platform !== "darwin") return names;
    const kept = [];
    for (const n of names) {
      if (n === ".DS_Store") {
        try {
          const st = await metadata.lstat(join(dir, n), { bigint: true });
          if (st.isFile() && !st.isSymbolicLink() && BigInt(st.nlink) === 1n) continue;
        } catch (e) {
          if (!e || e.code !== "ENOENT") throw e;
        }
      }
      kept.push(n);
    }
    return kept;
  });
const { capacity, unknownHfs } = require("./capacity");
const { held } = require("./holder-session");
const { verified, inspect, rootId, bind, load } = require("./protection");
const hash = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const tool = join(__dirname, "dist", "publish"),
  native = (...args) =>
    observe(() =>
      require("node:util").promisify(execFile)(tool, args, {
        signal: session.getStore()?.signal,
      }),
    );
const ino = async (path) =>
  String((await metadata.lstat(path, { bigint: true })).ino);
async function privateDir(path) {
  const s = await metadata.lstat(path);
  ensure(
    s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077),
    "请选择当前账户独有的 0700 私有目录",
  );
  return rootId(path);
}
// 只导出核验方。原双锁会话的创建与撤销留在迁移模块，不能凭目录名再造持有。
const migrationOrders = new WeakMap();
function heldUpgrade(token) {
  const pin=migrationOrders.get(token);
  ensure(pin && pin.intact(),"迁移独占已失效");
  return pin;
}
async function hold(parent, p, fn) {
  const pid = await privateDir(parent),
    profile = await rootId(p);
  const nonce = randomUUID();
  const args = ["hold", parent, await ino(parent), p, await ino(p), nonce];
  session.getStore()?.signal.throwIfAborted();
  const child = spawn(tool, args);
  return held(child, nonce, async (signal, exchange, revoke) => {
    const check = async () => {
      signal.throwIfAborted();
      if (
        (await privateDir(parent)) !== pid ||
        (await rootId(p)) !== profile ||
        child.exitCode !== null ||
        child.signalCode !== null ||
        !child.stdin.writable ||
        !child.stdout.readable
      )
        revoke();
      signal.throwIfAborted();
    };
    await check();
    // 指令只能由持锁助手执行，调用方在收到刷盘回执之前不能推进阶段。
    check.command = async (line, expected, bytes, limit) => {
      await check();
      signal.throwIfAborted();
      // 询问、取身份和上一条指令都可能耗时。每次发令重新查两卷，不能复用等待前的准入。
      const { floors } = await check.budget();
      signal.throwIfAborted();
      if (typeof line === "function") line = line(floors);
      const result = await exchange(line, limit, bytes);
      if (line.startsWith("clone ") && /^unsupported (18|45|102)$/.test(result))
        throw Object.assign(Error("不支持克隆"), {
          code: Number(result.split(" ")[1]),
        });
      ensure(result !== "conflict", "原登记变化或目录冲突，停止提交");
      ensure(result !== "unknown-hfs", unknownHfs);
      ensure(result !== "insufficient", "临发布卷或共享池空间不足，未发布");
      ensure(result === expected, "失锁、目标已占用或持久化失败，请保留现场");
      await check();
    };
    check.mutate = (op, file, options = {}) => {
      const body = Buffer.from(
        JSON.stringify({
          path: require("node:path").relative(parent, file),
          ...options,
        }),
      );
      return check.command(
        op + " " + body.length,
        "done",
        body,
        op === "copy" ? options.size : undefined,
      );
    };
    check.flush = async (file) =>
      check.mutate("flush", file, { ino: await ino(file) });
    check.save = async (file, data, guard = "") => {
      ensure(dirname(file) === p, "登记位置异常");
      const bytes = Buffer.isBuffer(data)
        ? data
        : Buffer.from(JSON.stringify(data));
      await check.command(
        "save " +
          require("node:path").basename(file) +
          " " +
          bytes.length +
          guard,
        "saved",
        bytes,
      );
    };
    check.record = (file, data) =>
      check.save(file, { data, checksum: hash(data) });
    const token=Object.freeze({});
    const intact=()=>migrationOrders.get(token)===pin && !signal.aborted && child.exitCode===null &&
      child.signalCode===null && child.stdin.writable && child.stdout.readable &&
      require("./private.cjs").directory(p)===profile && require("./private.cjs").directory(parent)===pid;
    const pin=Object.freeze({profile:p,identity:profile,writer:randomUUID(),intact,verify:intact});
    migrationOrders.set(token,pin);
    check.order=token;
    try { return await fn(check, async (r) => {
      await check.command(
        (floors) =>
          [
            "publish",
            r.id,
            r.wrapper.split(":")[1],
            r.root.split(":")[1],
            ...floors,
          ].join(" "),
        "published",
      );
    }); } finally { migrationOrders.delete(token); }
  });
}
async function record(file, data, space) {
  // 只有完整增量副本通过再次核验后，才能按一份 F 已付计算差异日志余量。
  const verify = () => space.verify(space.record.F);
  await writeBudgeted(file, JSON.stringify({ data, checksum: hash(data) }), {
    verify,
    account: (p) => space.account("target", p),
  });
  await syncDir(dirname(file), verify);
}
async function readRecord(file) {
  const before = await identity(file),
    stat = await metadata.lstat(file);
  ensure(!(stat.mode & 0o077) && stat.uid === process.getuid(), "日志权限异常");
  const { data, checksum } = JSON.parse(await fixedBytes(file, before));
  ensure(
    hash(data) === checksum && before === (await identity(file)),
    "迁移日志损坏",
  );
  return data;
}
function treeNames(name, db) {
  const files = allFiles(db);
  return [
    ...files.map((f) => join("files", f.key, f.name)),
    ...files.map((f) => join("files", f.key)),
    "files",
    name,
    ".",
  ];
}
async function guardTree(root, name, db, op, expected, lock, transaction) {
  const names = treeNames(name, db);
  const ids = [];
  let protectedSeen = false;
  const stamps = [];
  for (const [i, n] of names.entries()) {
    const path = join(root, n),
      s = await metadata.lstat(path, { bigint: true });
    ensure(
      s.uid === BigInt(process.getuid()) &&
        (op === "offline" || !(s.mode & 0o077n)) &&
        !s.isSymbolicLink(),
      "封存对象权限或归属不可信",
    );
    const id = [s.dev, s.ino, s.birthtimeNs].join(":");
    ensure(!expected || id === expected[i], "封存对象被替换");
    ids.push(id);
    if (op === "offline" || op === "partial" || op === "released") {
      const { stdout } = await native("state", path, String(s.ino));
      const [flag, stamp] = stdout.trim().split(" ");
      if (op === "offline") {
        ensure(flag === "1", "请提供预先封存的离线备份与独立见证副本");
        stamps.push(stamp);
      } else if (op === "released") ensure(flag === "0", "解封未完成");
      else if (flag === "1") protectedSeen = true;
      else ensure(!protectedSeen, "解封次序与日志不符");
    } else if (op === "release")
      await lock.command(
        ["release", transaction, s.ino, n].join(" "),
        "released",
      );
    else if (op === "seal") await lock.mutate(op, path, { ino: String(s.ino) });
    else await native(op, path, String(s.ino));
  }
  if (op === "offline") return { ids, stamps };
  return ids;
}
async function copy(root, name, db, src, space, progress, check) {
  await check.mutate("mkdir", root);
  if (name === "library.json") await space.account("target", dirname(root));
  await space.account("target", root);
  const files = join(root, "files");
  await check.mutate("mkdir", files);
  await space.account("target", root);
  await space.account("target", files);
  for (const f of allFiles(db)) {
    const from = join(src, "files", f.key, f.name),
      to = join(root, "files", f.key, f.name);
    await check.mutate("mkdir", dirname(to));
    await space.account("target", files);
    await space.account("target", dirname(to));
    const same =
      (await metadata.stat(from)).dev === (await metadata.stat(root)).dev;
    let clone = same && space.record.target.apfs;
    if (clone) {
      // 只使用强制克隆，权限、空间或未知错误决不切换为普通复制。
      try {
        await check.mutate("clone", to, { from, ino: await ino(from) });
      } catch (e) {
        if (![18, 45, 102].includes(e.code)) throw e;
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
    if (!clone) {
      ensure(progress.consent, "未授权完整复制");
      await check.mutate("copy", to, {
        from,
        size: f.size,
        ino: await ino(from),
      });
      await verified(to, f);
      progress.copied +=
        Math.ceil(f.size / space.record.target.block) *
        space.record.target.block;
    }
    const stat = await metadata.stat(to, { bigint: true });
    ensure(
      !same || stat.ino !== (await metadata.stat(from, { bigint: true })).ino,
      "副本身份重复",
    );
    progress.operations.push({
      key: f.key,
      method: clone ? "clonefile" : "copy",
      blocks: String(stat.blocks),
      ino: String(stat.ino),
    });
    await space.account("target", dirname(to));
    await check.flush(to);
    await check.flush(dirname(to));
    await space.account("target", dirname(to));
  }
  await check.flush(files);
  await check.mutate("manifest", join(root, name), {
    data: JSON.stringify(envelope(db)),
  });
  await space.account("target", join(root, name));
  await space.account("target", join(root, "files"));
  await space.account("target", root);
  await check.flush(root);
  return guardTree(root, name, db, "seal", null, check);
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
async function registryState(p) {
  const f = join(p, "location-v2.json");
  if (!(await exists(f))) return { bytes: 0 };
  const id = await identity(f),
    bytes = (await metadata.lstat(f)).blocks * 512;
  const digest = createHash("sha256")
    .update(await fixedBytes(f, id))
    .digest("hex");
  ensure(id === (await identity(f)), "登记已变化");
  return { bytes, id, digest };
}
// 按文件系统报告的分配量统计，共享克隆块不能据此推算删除后可回收的字节数。
async function usage(r, db) {
  const files = allFiles(db);
  let bytes = 0,
    logical = 0,
    total = 0;
  const parts = [
    ...files.map((f) => join("files", f.key, f.name)),
    ...files.map((f) => join("files", f.key)),
    "files",
    "backup.json",
    ".",
  ];
  for (const [i, n] of parts.entries()) {
    const s = await metadata.lstat(join(r.snapshot, n), { bigint: true });
    ensure(
      [s.dev, s.ino, s.birthtimeNs].join(":") === r.snapshotIds[i],
      "快照统计对象变化",
    );
    const allocated = Number(s.blocks) * 512;
    total += allocated;
    if (i < files.length) {
      bytes += allocated;
      logical += Number(s.size);
    }
  }
  ensure(
    [bytes, total, logical].every((n) => Number.isSafeInteger(n) && n >= 0),
    "快照统计值异常",
  );
  return { bytes, usage: { logical, total } };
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
      prepared.id === id &&
      hash(prepared.registryBefore || null) === hash(r.registryBefore || null),
    "日志序列冲突",
  );
  await check();
  const old = await verifySnapshot(r);
  ensure(
    old.rev + 1 === db.rev && hash(mapping(old)) === hash(db.mapping),
    "版本或映射冲突",
  );
  const retired = join(p, id + ".retired"),
    intent = join(p, id + ".intent"),
    marker = join(p, id + ".unseal");
  const done = { ...r, stage: "complete", seq: 3 };
  const phase = {
    id,
    seq: 4,
    stage: "unsealing",
    previous: hash(done),
    root: r.root,
    N: r.N,
  };
  const resuming = await exists(marker);
  ensure(!(await exists(join(p, id + ".activated"))), "激活凭据冲突");
  if (resuming)
    ensure(
      (await exists(retired)) && hash(await readRecord(marker)) === hash(phase),
      "解封记录冲突",
    );
  const logs = [join(p, id + ".source"), join(p, id + ".prepared"), intent];
  if (await exists(retired)) logs.push(retired);
  if (resuming) logs.push(marker);
  ensure(
    createHash("sha256")
      .update(await fixedBytes(logs[0]))
      .digest("hex") === r.raw,
    "原始清单凭据损坏",
  );
  const registry = join(p, "location-v2.json"),
    baseline = r.registryBefore;
  const prior = (await load(p)).roots[db.id];
  // 重启可能已经登记。仅凭本次目标的完整凭据抵扣净新增，旧登记原有的块不计入。
  if (baseline) {
    if (prior) {
      ensure(
        prior.retired?.id === id &&
          prior.identity === r.root &&
          prior.checksum === r.N &&
          prior.root === target &&
          prior.rev === db.rev &&
          (await exists(retired)),
        "登记冲突",
      );
      logs.push({ file: registry, baseline: baseline.bytes });
    } else
      ensure(hash(await registryState(p)) === hash(baseline), "原登记变化");
  }

  const verify = async (state) => {
    await check();
    const proof = await inspect(target, "library.json");
    ensure(
      (await rootId(parent)) === r.parentId &&
        (await rootId(dirname(target))) === r.wrapper &&
        (await rootId(target)) === r.root &&
        proof.stable === r.stable &&
        hash(proof.db) === r.N &&
        (state !== "check" || proof.evidence === r.T),
      "发布身份变化",
    );
    await guardTree(target, "library.json", db, state, r.ids);
    ensure(
      hash(await readRecord(intent)) === hash(r) &&
        hash(await readRecord(join(p, id + ".prepared"))) === r.previous,
      "意图或日志变化",
    );
  };
  await verify(resuming ? "partial" : "check");
  // 发布只改变路径。两棵树均验明后，按封存顺序重计新目录与清单，附件只由复制前缀抵扣。
  const paidTree = (root, name, source, ids) => {
    const names = treeNames(name, source);
    ensure(ids.length === names.length, "封存对象数量不符");
    return names
      .map((n, i) => ({ file: join(root, n), expected: ids[i] }))
      .slice(allFiles(source).length);
  };
  const space = await capacity(parent, p, old, 2, {
    logs,
    copied: r.copied,
    target: [
      ...paidTree(r.snapshot, "backup.json", old, r.snapshotIds),
      ...paidTree(target, "library.json", db, r.ids),
      { file: dirname(target), expected: r.wrapper },
    ],
  });
  check.budget = () => space.verify(r.copied);
  if (await exists(retired))
    ensure(hash(await readRecord(retired)) === hash(done), "退役冲突");
  else {
    await check.record(retired, done);
    await space.account("logs", retired);
  }
  const reg = await load(p),
    entry = reg.roots[db.id];
  ensure(
    (!entry && !resuming) ||
      (entry?.retired?.id === id &&
        entry.identity === r.root &&
        entry.checksum === r.N &&
        entry.root === target &&
        entry.rev === db.rev &&
        entry.secret),
    "登记冲突",
  );
  await verify(resuming ? "partial" : "check");
  const lib = new Library(target, db, entry?.secret);
  const guard = (state) =>
    " " +
    [id, r.wrapper, r.root, state?.id || "absent", state?.digest || "-"].join(
      " ",
    );
  let bound = await registryState(p);
  if (!entry) {
    const allocation = await usage(r, old);
    if (baseline)
      ensure(hash(await registryState(p)) === hash(baseline), "原登记变化");
    await bind(
      p,
      lib,
      {
        id,
        N: r.N,
        rev: db.rev,
        snapshot: r.snapshot,
        ...allocation,
        time: r.time,
        proof: hash(done),
        protocol: 4,
      },
      false,
      async (file, data, previous) => {
        // bind 会重读登记，统计和组装期间发生的变化也必须在提交时拒绝。
        ensure(
          hash(await registryState(p)) === hash(baseline || { bytes: 0 }),
          "原登记变化",
        );
        await check();
        const order = require("./guard");
        const commit = order.registrationTransition(p,check.order,previous,data,"upgrade",done);
        await check.save(file, data, guard(baseline));
        const stamp = order.registrationStamp(p);
        bound = await registryState(p);
        ensure(
          bound.digest ===
            createHash("sha256").update(JSON.stringify(data)).digest("hex"),
          "登记写入不一致",
        );
        await check();
        await verify("check");
        commit(stamp);
      },
    );
    if (baseline) await space.account("logs", registry, baseline.bytes);
  }
  const registered = async () => {
    // 中断续程同样要查到原提交，不能根据已经改名的配置补认未决 G。
    await check();
    const data=await load(p);
    require("./guard").registrationTransition(p,check.order,hash(data),{data,checksum:hash(data)},"upgrade",done,true);
    const rec = (await load(p)).roots[db.id];
    ensure(
      hash(await registryState(p)) === hash(bound) &&
        rec?.secret === lib.secret &&
        rec.retired?.id === id &&
        rec.retired.protocol === 4 &&
        rec.root === target &&
        rec.identity === r.root &&
        rec.checksum === r.N &&
        hash(await readRecord(retired)) === hash(done),
      "登记或退役凭据变化",
    );
  };
  await registered();
  // 解封会改变 ctime，持久化该阶段后以固定对象、mtime、逐件内容和保护位前缀重新核实。
  if (!resuming) {
    await check.record(marker, phase);
    await space.account("logs", marker);
  }
  await verify("partial");
  await guardTree(target, "library.json", db, "release", r.ids, check, id);
  await verify("released");
  await registered();
  await verifySnapshot(r);
  const token = await ino(intent);
  ensure(
    hash(await readRecord(intent)) === hash(r) &&
      hash(await readRecord(marker)) === hash(phase),
    "解封日志变化",
  );
  await check.command(
    "activate " + id + " " + token + guard(bound),
    "activated",
  );
  lib.bound = true;
  return lib;
}
async function resume(p, target, db) {
  const id = db.migration.id,
    r = await readRecord(join(p, id + ".intent"));
  ensure(
    r.target === target && r.id === id && r.stage === "intent" && r.seq === 2,
    "退役中断或回滚意图冲突",
  );
  return hold(dirname(dirname(target)), p, async (check) => {
    // 失去终答不能推断改名结果。重新取得两把锁后先排除回滚或变更，再按磁盘实物补验。
    const current = await readRecord(join(p, id + ".intent"));
    ensure(
      current.stage === "intent" && hash(current) === hash(r),
      "回滚或提交意图冲突",
    );
    return finish(p, current, db, check);
  });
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
  ensure(
    (await exists(join(witness, "witness.json"))) &&
      !(await exists(join(witness, "library.json"))),
    "需要独立离线见证，禁止使用活动旧库",
  );
  const original = await inspect(witness, "witness.json");
  // 输入必须事先封存，两套独立对象均不能由旧库接口直接写入。时间取自系统保护位证据。
  const offline = async () => ({
    source: await guardTree(source, "backup.json", db, "offline"),
    witness: await guardTree(witness, "witness.json", original.db, "offline"),
  });
  const seal = await offline();
  const stamp = [...seal.source.stamps, ...seal.witness.stamps].reduce(
    (last, x) => Math.max(last, Number(x)),
    0,
  );
  ensure(
    Number.isFinite(stamp) && stamp <= Date.now() / 1000 + 1,
    "离线封存时点不可核实",
  );
  const time = new Date(stamp * 1000).toISOString();
  ensure(
    hash(original.db) === hash(db) && original.db.version === 1,
    "旧版原库与备份版本不符，请使用旧版重新完整备份",
  );
  ensure(!(await load(p)).roots[db.id], "旧库 ID 已登记，停止迁移");
  return hold(parent, p, async (check, publish) => {
    const request = authorize;
    authorize = (...args) => observe(() => request(...args), 0);
    const id = randomUUID(),
      snapshot = join(parent, "snapshot-" + id),
      stage = join(parent, ".stage-" + id),
      target = join(parent, "Shiye-" + id, "library");
    ensure(!(await filteredEntries(parent, true)).length, "目标被占用");
    const registryBefore = await registryState(p);
    const space = await capacity(parent, p, db);
    const physical =
      !space.record.target.apfs ||
      (await metadata.stat(source)).dev !== (await metadata.stat(parent)).dev;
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
    check.budget = () => space.verify(progress.copied);
    ensure(!physical || progress.consent, "未授权复制");
    const unchanged = async () => {
      await check();
      ensure(
        (await inspect(source)).evidence === evidence &&
          (await inspect(witness, "witness.json")).evidence ===
            original.evidence &&
          hash(await offline()) === hash(seal),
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
        protocol: 4,
      },
    };
    const r = {
      id,
      parent,
      parentId: await rootId(parent),
      source,
      witness,
      original: original.evidence,
      seal,
      raw: proof.manifestHash,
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
      registryBefore,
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
    const bytes = await fixedBytes(join(source, "backup.json"));
    ensure(
      createHash("sha256").update(bytes).digest("hex") === r.raw,
      "原始清单身份变化",
    );
    await check.save(join(p, id + ".source"), bytes);
    await space.account("logs", join(p, id + ".source"));
    await unchanged();
    await check.record(join(p, id + ".prepared"), r);
    await space.account("logs", join(p, id + ".prepared"));
    await check.mutate("mkdir", stage);
    await space.account("target", stage);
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
    await space.account("target", stage);
    await check.mutate("seal", stage, { ino: await ino(stage) });
    const targetProof = await inspect(dest, "library.json");
    const intent = {
      ...r,
      seq: 2,
      stage: "intent",
      previous: hash(r),
      ids,
      T: targetProof.evidence,
      stable: targetProof.stable,
      copied: progress.copied,
      root: await rootId(dest),
      wrapper: await rootId(stage),
      operations: progress.operations,
    };
    await check.record(join(p, id + ".intent"), intent);
    await space.account("logs", join(p, id + ".intent"));
    await unchanged();
    await verifySnapshot(r);
    await guardTree(dest, "library.json", next, "check", ids);
    ensure(
      (await inspect(dest, "library.json")).evidence === intent.T &&
        hash(await readRecord(join(p, id + ".intent"))) === hash(intent),
      "发布前身份或日志变化",
    );
    await unchanged();
    ensure(
      hash(await registryState(p)) === hash(registryBefore),
      "登记已变化，停止发布",
    );
    await publish(intent);

    return finish(p, intent, next, check);
  });
}
module.exports = { migrate, resume, verifySnapshot, readRecord, heldUpgrade };
// 旧包不会合并增量。先在私有库外保留新版全量副本和变化清单，再独立核算恢复目标。
async function rollbackCopy(p, lib, delta, dest, confirm, deliver) {
  ensure(!lib.frozen && confirm && deliver, "需要本次冻结与交接确认");
  lib.frozen = true;
  try {
    return await handoff(p, lib, delta, dest, confirm, deliver);
  } finally {
    lib.frozen = false;
  }
}
async function handoff(p, lib, delta, dest, confirm, deliver) {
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
    ensure(!(await filteredEntries(d, true)).length, "请选择独立的空目录");
  }
  ensure(delta !== dest, "两个目录必须独立");
  const old = await verifySnapshot(r);
  const saved = await capacity(delta, p, lib.db, 1);
  const dId = await privateDir(delta),
    tId = await privateDir(dest);
  const live = await inspect(lib.root, "library.json"),
    current = live.db;
  ensure(hash(current) === hash(lib.db), "新版已变化，停止回退");
  const backup = join(delta, "v2-backup");
  await lib.backup(backup, false, saved);
  const savedProof = await inspect(backup);
  ensure(hash(savedProof.db) === hash(current), "新版副本未核验");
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
  await record(join(delta, "changes.json"), diff, saved);
  const changes = join(delta, "changes.json"),
    changeId = await identity(changes);
  const summary =
    "封存时点 " +
    r.time +
    "，当前新版修订 " +
    current.rev +
    "。新增 " +
    diff.added.length +
    "，修改 " +
    diff.changed.length +
    "，删除 " +
    diff.deleted.length +
    "，关系变化 " +
    (diff.relations ? "有" : "无") +
    "。旧版不合并增量。请保留 " +
    delta;
  const space = await capacity(dest, p, old, 1);
  // 本次交接只在同一次冻结中有效，不能拿上轮的空间读数或历史差异清单重新授权。
  const validate = async () => {
    await lib.check();
    ensure(
      (await privateDir(delta)) === dId &&
        (await privateDir(dest)) === tId &&
        !(await filteredEntries(dest, true)).length,
      "交接目标变化或已占用",
    );
    ensure(
      hash(await readRecord(join(p, id + ".retired"))) === hash(r) &&
        !(await exists(join(p, id + ".intent"))),
      "退役或时点发生变化",
    );
    await verifySnapshot(r);
    ensure(
      (await inspect(backup)).evidence === savedProof.evidence &&
        (await identity(changes)) === changeId &&
        hash(await readRecord(changes)) === hash(diff),
      "增量副本或清单已变化",
    );
    ensure(
      (await inspect(lib.root, "library.json")).evidence === live.evidence &&
        hash(lib.db) === diff.current,
      "交接时新版已变化",
    );
    await space.verify();
  };
  await validate();
  ensure(
    await confirm("按此快照时点交接给旧版？", summary),
    "交接已取消，新版和增量均保留",
  );
  await validate();
  await deliver(
    summary +
      "\n旧版恢复来源 " +
      r.snapshot +
      "\n独立恢复目标 " +
      dest +
      "\n本窗口关闭、重启或继续编辑后，必须重新准备交接。",
  );
}
module.exports.rollbackCopy = rollbackCopy;
