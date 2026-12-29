const fs = require("node:fs"),
  { join, extname } = require("node:path"),
  { createHash, randomUUID } = require("node:crypto");
const { hash, environmentFor } = require("./chunks");
function check(ok) {
  if (!ok) throw Error("对象、内容或权限已变化");
}
const tag = (s) => [s.dev, s.ino, s.birthtimeNs].join(":");
const fingerprint = (s) =>
  [tag(s), s.size, s.ctimeNs, s.mtimeNs, s.mode, s.uid, s.gid].join(":");
function opened(path, read, closeFailed) {
  const before = fs.lstatSync(path, { bigint: true });
  check(before.isFile() && before.nlink === 1n);
  fs.accessSync(path, fs.constants.R_OK);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let rejected;
  try {
    const same = () =>
      fingerprint(before) === fingerprint(fs.fstatSync(fd, { bigint: true })) &&
      fingerprint(before) === fingerprint(fs.lstatSync(path, { bigint: true }));
    check(same());
    const value = read(fd, before);
    check(same());
    return value;
  } catch (error) {
    if (closeFailed) rejected = { error };
    throw error;
  } finally {
    try {
      fs.closeSync(fd);
    } catch (error) {
      closeFailed?.();
      if (rejected)
        throw new AggregateError([rejected.error, error], "排序助手核验与关闭失败", { cause: rejected.error });
      throw error;
    }
  }
}
function manifest(root, digest) {
  try {
    return opened(join(root, "library.json"), (fd) => {
      const { db, checksum } = JSON.parse(fs.readFileSync(fd));
      return checksum === digest && hash(db) === digest;
    });
  } catch {
    return false;
  }
}
// 未决项仍须留在活动清单。拒绝缺键、重复键和错版整单，不能把未授权读取解释为删除。
class IndexListMismatch extends Error {}
function completeList(root, digest, files) {
  const complete = opened(join(root, "library.json"), fd => {
    const { db, checksum } = JSON.parse(fs.readFileSync(fd));
    check(checksum === digest && hash(db) === digest);
    return Array.isArray(files) && Array.from(files).every(f => f && typeof f === "object") &&
      require("./index-list.cjs").complete(db, files, hash);
  });
  // 等句柄末检和关闭都成功，才可将单纯的错单与存储异常分开。
  if (!complete) throw new IndexListMismatch("索引清单与当前资料不符");
  return true;
}
// 受管清单不夹带正文。仅在线程确认确无选择且无未决后，按当前活动关系取这一件。
function noteText(root, digest, f) {
  return opened(join(root, "library.json"), fd => {
    const { db, checksum } = JSON.parse(fs.readFileSync(fd));
    check(checksum === digest && hash(db) === digest && db.id === f.library &&
      f.note === true && f.key === "note-" + f.docId);
    const matches = db.items.filter(row => !row.deleted && row.id === f.docId);
    check(matches.length === 1 && matches[0].text?.trim() && hash(matches[0].text) === f.hash);
    return matches[0].text;
  }, stopOrder);
}
// 不在另一端打开 SQLite 或创建伴件。指纹变化只能否决，选择仍须来自原连接和有效写入代。
function cacheStamp(cache) {
  const dir = require("node:path").dirname(cache);
  const folder = owned(dir, true), file = owned(cache);
  check(join(dir, "content.sqlite") === cache && fs.realpathSync(dir) === dir);
  for (const suffix of ["-wal", "-shm", "-journal"])
    check(!fs.lstatSync(cache + suffix, { throwIfNoEntry: false }));
  fs.accessSync(cache, fs.constants.R_OK);
  const s = fs.lstatSync(cache, { bigint: true });
  check(s.isFile() && s.size > 0n && tag(s) === file && owned(dir, true) === folder &&
    owned(cache) === file && (s.mode & 0o7777n) === 0o600n);
  return hash([folder, fingerprint(s)]);
}
function bytes(root, f) {
  const base = join(root, "files"),
    dir = join(base, f.key);
  for (const path of [root, base, dir]) check(fs.lstatSync(path).isDirectory());
  return opened(join(dir, f.name), (fd, s) => {
    check(s.size === BigInt(f.size) && s.size <= 64000000n);
    const data = fs.readFileSync(fd);
    check(createHash("sha256").update(data).digest("hex") === f.hash);
    return data;
  });
}
// 线程已在受保护的文件描述符上核过全文哈希。只传递核验对象的身份，
// 消费时重新打开核对权限和连续性，避免在主线程重复整读大附件。
function sourceIdentity(root, key, name, expectedSize) {
  const facts = sourceFacts(root, key, name);
  if (expectedSize !== undefined) check(facts.size === expectedSize);
  return facts.identity;
}
function sourceFacts(root, key, name) {
  const files = join(root, "files"),
    dir = join(files, key);
  // 同一次打开同时给出回执身份和选代字段，避免两次取样之间换件或把出生时间误拼进戳。
  const fields = [];
  const folders = [root, files, dir].map((p) => {
    const s = fs.lstatSync(p, { bigint: true });
    check(s.isDirectory());
    fields.push(String(s.dev), String(s.ino));
    return tag(s);
  });
  return opened(join(dir, name), (_, s) => ({
    identity: [...folders, fingerprint(s)].join(":"),
    size: Number(s.size),
    fields: [...fields, String(s.ino), String(s.ctimeNs), String(s.mode)],
  }));
}
function review(lib, receipt, keys) {
  try {
    const { proof, id, digest, partition, generation } = receipt;
    check(
      proof.id === id &&
        proof.nonce === receipt.nonce &&
        proof.partition === partition &&
        proof.generation === generation,
    );
    const { root, db } = lib;
    // 对齐线程已验清单版本；换根、换清单或失权时不能沿用旧线程的肯定答复。
    const manifestId = opened(join(root, "library.json"), (_, s) =>
      [digest, s.dev, s.ino, s.size, s.ctimeNs, s.mode, s.nlink].join(":"),
    );
    check(
      manifestId === proof.manifest &&
        proof.root === tag(fs.lstatSync(root, { bigint: true })),
    );
    const denied = new Set(keys);
    if (!denied.size) return denied;
    const claims = new Map(proof.sources.map((s) => [s.key, s]));
    check(claims.size === proof.sources.length && claims.size === denied.size);
    for (const row of db.items) {
      if (row.deleted) continue;
      const note = "note-" + row.id;
      if (
        denied.has(note) &&
        claims.get(note)?.note &&
        claims.get(note).docId === row.id &&
        claims.get(note).hash === hash(row.text)
      )
        denied.delete(note);
      for (const f of row.files) {
        if (!denied.has(f.key)) continue;
        const claim = claims.get(f.key);
        if (
          !claim ||
          claim.note ||
          claim.docId !== row.id ||
          claim.hash !== f.hash ||
          claim.name !== f.name ||
          claim.size !== f.size
        )
          continue;
        try {
          if (claim.identity === sourceIdentity(root, f.key, f.name))
            denied.delete(f.key);
        } catch {
          // 一件被替换不应阻断其余仍可核实的检索结果。
        }
      }
      if (!denied.size) break;
    }
    return denied;
  } catch {
    return null;
  }
}
function owned(path, folder = false) {
  const s = fs.lstatSync(path, { bigint: true });
  check(
    (folder ? s.isDirectory() : s.isFile() && s.nlink === 1n) &&
      s.uid === BigInt(process.getuid()) &&
      (s.mode & 0o077n) === 0n,
  );
  return tag(s);
}
function flush(dir) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function clean(dir, kind) {
  const marker = join(dir, kind + ".pending");
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })) return;
  owned(dir, true);
  owned(marker);
  const { name, id } = JSON.parse(fs.readFileSync(marker));
  check(/^[0-9a-f-]{36}\.[a-zA-Z0-9]{1,12}$/.test(name));
  const path = join(dir, name);
  if (fs.lstatSync(path, { throwIfNoEntry: false })) {
    check(owned(path) === id);
    fs.unlinkSync(path);
  }
  fs.unlinkSync(marker);
  flush(dir);
}
async function staged(dir, kind, name, data, fn) {
  owned(dir, true);
  const file = randomUUID() + extname(name),
    path = join(dir, file),
    marker = join(dir, kind + ".pending");
  check(/^[0-9a-f-]{36}\.[a-zA-Z0-9]{1,12}$/.test(file));
  const fd = fs.openSync(path, "wx", 0o600);
  let registered = false;
  try {
    const id = tag(fs.fstatSync(fd, { bigint: true }));
    // 先登记空文件身份，确保崩溃后没有未登记的明文。
    fs.writeFileSync(marker, JSON.stringify({ name: file, id }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    registered = true;
    flush(dir);
    fs.writeFileSync(fd, data);
    const expected = fingerprint(fs.fstatSync(fd, { bigint: true }));
    const verify = () =>
      check(fingerprint(fs.lstatSync(path, { bigint: true })) === expected);
    verify();
    // 让每次使用都能与创建时的句柄指纹比对，不能靠第一次交出的路径认领对象。
    const value = await fn(path, verify);
    verify();
    return value;
  } finally {
    try {
      if (registered) clean(dir, kind);
      else if (owned(path) === tag(fs.fstatSync(fd, { bigint: true })))
        fs.unlinkSync(path);
    } finally {
      fs.closeSync(fd);
    }
  }
}
// 普通改名会替换竞入者，硬链接方案在中断后又可能让两个名字同时指向请求。
function publishRequest(dir, tmp, kind = "clear") {
  check(["clear", "guard", "cancel"].includes(kind));
  const folder = owned(dir, true),
    file = owned(tmp);
  const { basename, dirname } = require("node:path");
  const profile = dirname(dir), name = basename(tmp);
  check(
    /^index-[0-9a-f]{64}$/.test(basename(dir)) && join(profile, basename(dir)) === dir &&
    join(dir, name) === tmp &&
      (kind === "cancel"
        ? name === "guard.pending"
        : name.startsWith(kind + "-") &&
          /^(clear|guard)-[0-9a-f-]{36}\.tmp$/.test(name)),
  );
  // 请求也会改动停建凭据，不能沿用上次取锁时的助手核验或越过已停发的会话。
  observePublisher();
  orderProof(profile);
  check(!isolated);
  require("node:child_process").execFileSync(
    helper,
    [kind + "-request", dir, folder, name, file],
    { stdio: "ignore", timeout: 5000 },
  );
  check(
    owned(dir, true) === folder && owned(join(dir, kind + ".pending")) === file,
  );
}
// 只给同一主进程的登记写方与索引线程排序。槽 0 阻止新操作，槽 1 仅覆盖同步整读或事务。
const readers = new Map();
const retired = new WeakSet();
let stopPublisher, capturePublisher, publisherHealthy, isolated = false;
// 通知能安装不代表线程已接入退出与末检，缺整套配对证明就不能发布。
const wiring = require("./order-wiring.cjs").connect(stopOrder, () =>
  !isolated && typeof stopPublisher === "function" && (!require("node:worker_threads").isMainThread ||
    (typeof capturePublisher === "function" && typeof publisherHealthy === "function")));
const orderPairing = wiring.pairing;
// 只有主侧拥有登记会话和在用线程。缺少它的核验不能按线程订阅降级。
function watchOrderFailure(stop, capture, healthy) {
  if (require("node:worker_threads").isMainThread !== true || arguments.length !== 3 ||
      typeof capture !== "function" || typeof healthy !== "function") return false;
  return subscribe(stop, capture, healthy);
}
function watchWorkerOrderFailure(stop) {
  if (require("node:worker_threads").isMainThread !== false || arguments.length !== 1) return false;
  return subscribe(stop);
}
function subscribe(stop, capture, healthy) {
  if (stopPublisher || typeof stop !== "function") return false;
  stopPublisher = stop;
  capturePublisher = capture;
  publisherHealthy = healthy;
  if (isolated) {
    try { stop(); } catch {}
    return false;
  }
  return wiring.subscribe() && orderPairing() && !isolated;
}
// 故障槽可能早于消息回调可见。这里只核故障，不能把没有故障当作已配对或已授权。
function observePublisher() {
  if (isolated || !publisherHealthy) return;
  try {
    if (publisherHealthy() === true) return;
  } catch {}
  stopOrder();
}
function stopOrder() {
  if (isolated) return;
  // 回调可能重入或抛错，先封住所有旧门和新门，不能让通知失败掩盖原错。
  isolated = true;
  for (const group of readers.values())
    for (const gate of group) Atomics.store(gate, 0, 1);
  // 先封共享门，再让同一配对停止取证。通知只能停发，不能再次开启。
  try { orderAuthority?.stop(); } catch {}
  try { stopPublisher?.(); } catch {}
}
// 确认窗口和排空都可能让出执行权，不能等到异常到达才找当时的发布者。
function bindingScope(path) {
  try {
    return capturePublisher?.(path);
  } catch {
    stopOrder();
  }
}
function bindingFailed(path, uncertain, scope) {
  // 内部登记可能未取锁就返回，旧会话比较也不能吞掉已发生的共享故障。
  observePublisher();
  if (uncertain || isolated) return stopOrder();
  try {
    const result = scope?.();
    // 后继已完成旧线程退出交接，不能把它的新门也标成旧票。
    if (result === "successor") return;
    if (result !== "paused" && result !== "other") return stopOrder();
  } catch {
    // 无法确认同步暂停时不能靠旧门挡住下一条替换线程。
    return stopOrder();
  }
  // 明确未进入保存也不能复用旧票。以后同一路径再放门时仍须排除它。
  for (const gate of readers.get(path) || []) {
    retired.add(gate);
    Atomics.store(gate, 0, 1);
  }
}
function watchIndex(profile, worker) {
  const path = join(profile, "location-v2.json");
  const group = readers.get(path) || new Set();
  readers.set(path, group);
  // 第三格只仲裁纯查询与登记封门。原门及写占用仍由前两格独立否决。
  const gate = new Int32Array(new SharedArrayBuffer(12));
  if (isolated || group.writing) Atomics.store(gate, 0, 1);
  group.add(gate);
  worker.on("exit", () => {
    // 只有真实退出才能代替线程释放占用，不能用超时推断已退。
    Atomics.store(gate, 1, 0);
    Atomics.notify(gate, 1);
    if (Atomics.compareExchange(gate, 2, 3, -1) === 3) {
      // 线程退出不能代替本次查询的离锁确认。
      stopOrder();
      Atomics.notify(gate, 2);
    }
    group.delete(gate);
    if (!group.writing && !group.size) readers.delete(path);
  });
  return gate;
}
async function beforeBinding(path) {
  const group = readers.get(path) || new Set();
  readers.set(path, group);
  group.writing = true;
  const release = () => {
    // 持锁期间也可能有旧解析或收尾失败，放门前再看一次。
    observePublisher();
    group.writing = false;
    for (const gate of group)
      if (!isolated && !retired.has(gate)) {
        Atomics.store(gate, 0, 0);
        Atomics.store(gate, 2, 0);
      }
    if (!group.size) readers.delete(path);
  };
  try {
    await Promise.all(Array.from(group, async (gate) => {
      // 置位即拒绝新查询。只有正在同步读的本人能在原末检与归还后代为封门。
      const prior = Atomics.or(gate, 2, 2);
      if (prior === 1) {
        const wait = Atomics.waitAsync(gate, 2, 3, 15000);
        check((wait.async ? await wait.value : wait.value) !== "timed-out" &&
          Atomics.load(gate, 2) === 2 && Atomics.load(gate, 0) === 1 && !Atomics.load(gate, 1));
        return;
      }
      // 明确退役的旧门会留到本人退出。只认仍封闭的旧门，重登也必须等占用归零。
      if (prior === 0) Atomics.store(gate, 0, 1);
      else check(prior === 2 && retired.has(gate) && Atomics.load(gate, 0) === 1);
      const w = Atomics.waitAsync(gate, 1, 1, 15000);
      check((w.async ? await w.value : w.value) !== "timed-out" &&
        Atomics.load(gate, 1) === 0);
    }));
    observePublisher();
    return release;
  } catch (error) {
    // 等待失败不能代替占用者退场，须在本函数自行放门之前撤票。
    stopOrder();
    release();
    throw error;
  }
}
// 0 空闲，1 查询独占，2 已封，3 查询尚未归还且登记已请求封门。只允许同步读栈交接。
// 不忽略 gate[0]，也不捕获末检错误当作让路。异常先停发再唤醒登记方。
function readQuery(gate, read) {
  const prior = Atomics.compareExchange(gate, 2, 0, 1);
  if (prior === 2) return false;
  try {
    check(prior === 0 && !isolated && !Atomics.load(gate, 1));
    read();
    check(!isolated && !Atomics.load(gate, 1));
    const state = Atomics.compareExchange(gate, 2, 1, 0);
    if (state === 1) return true;
    check(state === 3 && Atomics.compareExchange(gate, 0, 0, 1) === 0);
    Atomics.store(gate, 2, 2);
    return false;
  } catch (error) {
    stopOrder();
    Atomics.store(gate, 2, -1);
    throw error;
  } finally {
    Atomics.notify(gate, 2);
  }
}
function registryStamp(file) {
  const s = fs.lstatSync(file, { bigint: true });
  check(s.isFile() && s.nlink === 1n && s.uid === BigInt(process.getuid()) &&
    !(s.mode & 0o077n));
  fs.accessSync(file, fs.constants.R_OK);
  return fingerprint(s);
}
// 只有主侧读取登记内容。线程只持有同轮实体指纹与内存槽，不能由文件名或登记存在推定许可。
function indexBinding(profile, lib, digest, gate) {
  const { root, db } = lib, r = registration(profile, lib);
  check(digest === r.digest && readers.get(join(profile, "location-v2.json"))?.has(gate) && !retired.has(gate));
  // 主侧交出登记摘要，不交出密钥。线程还须核对本人轮次、当前实体与发布门。
  const ticket = { gate, identity: r.entity, registry: r.stamp, digest, instance:lib.instance ?? null, partition: require("./records.cjs").part(root,db.id,lib.instance),
    library: db.id, row: r.row, rev: r.rev };
  localTickets.set(ticket, lib);
  check(indexCurrent(profile, root, ticket));
  return ticket;
}
// 写方等候不表示登记已经替换。提交返回后的这次反查只可增加隔离，不能据此放行。
function sameRegistration(profile, root, ticket) {
  try {
    return owned(root, true) === ticket.identity && fs.realpathSync(root) === root &&
      registryStamp(join(profile, "location-v2.json")) === ticket.registry;
  } catch {
    return false;
  }
}
// 仅真实的当前目录持有能绑定授权检查。独立宿主负责两端配对、权限沿革和各职责现场取证。
// 票据另有发布门。这里只核登记原件，不能在已经持有目录时调用 indexCurrent 再次取锁。
function registration(profile, lib) {
  return inspectRegistration(profile, lib);
}
// 只有实际登记改名前的借用段容许新清单与旧登记同时存在，不能借此签发普通票。
function inspectRegistration(profile, lib, old) {
  const path = join(profile, "location-v2.json"), { root, db } = lib;
  const stamp = registryStamp(path), entity = owned(root, true), digest = hash(db);
  const row = opened(path, fd => {
    const { data, checksum } = JSON.parse(fs.readFileSync(fd));
    const r = data.roots[db.id];
    check(hash(data) === checksum && data.id === db.id && r && r.root === root &&
      r.identity === entity && r.secret && r.secret === lib.secret && (r.instance ?? null) === (lib.instance ?? null) &&
      (old ? old.stamp === stamp && old.entity === entity && r.rev === old.rev && db.rev > old.rev &&
        r.checksum === old.digest && hash([db.id, r]) === old.row :
        r.rev === db.rev && r.checksum === digest) && !Object.entries(data.roots).some(([id, other]) =>
        id !== db.id && (other.root === root || other.identity === entity)));
    return r;
  }, stopOrder);
  check(fs.realpathSync(root) === root && manifest(root, digest) &&
    owned(root, true) === entity && registryStamp(path) === stamp);
  return Object.freeze({ stamp, entity, row: hash([db.id, row]), rev: row.rev, digest: row.checksum });
}
const heldOrders = new WeakMap();
// 持有、会话和动作均留在本模块。调用者的 scope 只用于比对，不提供授权函数或身份。
const localTickets = new WeakMap(), seats = new WeakMap(), spentClears = new WeakSet();
const barriers = ["clear", "question", "cancel", "oldRoots", "conflict", "quarantine", "handoff"];
const encode = JSON.stringify;
const label = x => typeof x === "string" && x.length > 0 && x.trim() === x;
let localHolder, boundMain, boundRole, boundWorker, workerRole;
function bindWorker(entry,role) {
  const file=require.resolve("./index-worker.js");
  check(!boundWorker && !require("node:worker_threads").isMainThread && entry===require.cache[file] &&
    entry.filename===file && !entry.loaded && Object.isFrozen(role) &&
    typeof role.localContext==="function" && typeof role.localChoice==="function");
  boundWorker=entry; workerRole=role;
}
function bindMain(entry,role) {
  const file=require.resolve("./main.js");
  check(!boundMain && require("node:worker_threads").isMainThread && entry===require.cache[file] &&
    entry.filename===file && !entry.loaded && Object.isFrozen(role) &&
    ["localContext","localChoice","managed","managementSeat"].every(k=>typeof role[k]==="function"));
  boundMain=entry; boundRole=role;
}
function localRole() {
  // 只取本端已经装载的正式入口，禁止为了授权检查在主侧加载线程入口或反过来。
  const main = require("node:worker_threads").isMainThread;
  const path = main ? require.resolve("./main.js") : require.resolve("./index-worker.js");
  const entry = require.cache[path];
  if (main) {
    check(boundMain && boundMain===entry && entry.loaded && entry.filename===path);
    return { main,entry:boundRole };
  }
  check(boundWorker && boundWorker===entry && entry.loaded && entry.filename===path);
  return {main,entry:workerRole};
}
function localSeat(role, scope, intent, management) {
  const current = localRole();
  check(role.main === current.main && role.entry === current.entry);
  if (role.main && role.entry.managed?.(scope)) check(!!management);
  const now = management ? role.entry.managementSeat(scope, management.cause, management.event) :
    role.entry.localContext(scope, intent);
  check(now && label(now.library) && label(now.digest) && Number.isSafeInteger(now.rev) && now.rev >= 0 &&
    now.digest === scope.digest && (!scope.library || now.library === scope.library) &&
    require("./records.cjs").part(scope.root,now.library,role.main ? now.lib.instance : scope.ticket?.instance) === scope.partition);
  if (scope.ticket) {
    const t = scope.ticket;
    check(t.library === now.library && t.rev === now.rev && t.partition === scope.partition &&
      t.digest === now.digest && !Atomics.load(t.gate, 0) && !t.invalid && sameRegistration(scope.profile, scope.root, t));
    if (role.main) check(localTickets.get(t) === now.lib);
  } else check(role.main);
  let seat = seats.get(now.key);
  if (!seat) {
    seat = Object.freeze({ owner: Symbol(), publisher: Symbol(), session: randomUUID(),
      profile: scope.profile, root: scope.root, library: now.library });
    seats.set(now.key, seat);
  }
  check(seat.profile === scope.profile && seat.root === scope.root && seat.library === now.library);
  return { seat, now };
}
function localRow(role, scope, now, old) {
  const t = scope.ticket;
  if (role.main) {
    const r = inspectRegistration(scope.profile, now.lib, old);
    if (t) check(!old && r.stamp === t.registry && r.row === t.row && r.entity === t.identity);
    return r;
  }
  // 线程只核同轮登记实体、主清单及根；绝不读取登记里的来源凭据。
  check(!old && t && label(t.row) && t.row === now.row && sameRegistration(scope.profile, scope.root, t) &&
    manifest(scope.root, now.digest) && sameRegistration(scope.profile, scope.root, t));
  return { stamp: t.registry, entity: t.identity, row: t.row, rev: now.rev, digest: now.digest };
}
// 冻结对象仍可能含取值器。不得把两次取值结果不一致的证据交给后续判定。
function fixedData(o, fields) {
  return o && typeof o === "object" && Object.isFrozen(o) && fields.every(k =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(o,k) || {}, "value"));
}
// 读者也必须处在能同步推进的同一配对内。禁止给只读快照或动态取值器降级。
function localProvider() {
  check(typeof orderAuthority === "function" && Object.isFrozen(orderAuthority) &&
    ["localEvidence","localUpdate"].every(k =>
      typeof Object.getOwnPropertyDescriptor(orderAuthority,k)?.value === "function"));
}
const transitions = new WeakMap(), probes = new WeakMap();
let publication;
// 只有同一请求的冻结拒绝可走正常退持。拒绝不构成一次成功取证。
function libraryDenied(a, query) {
  if (Object.getOwnPropertyDescriptor(a,"type")?.value !== "library-denied") return false;
  check(fixedData(a, ["type","reason","query","writer","pending","readers"]) &&
    !a.then && a.query === query && a.writer === query.writer &&
    Array.isArray(a.readers) && Object.isFrozen(a.readers) && a.readers.length === 0 &&
    (["untracked","pending-review","ineligible-review","revoked","blocked"].includes(a.reason) ||
      (a.reason === "uninitialized" && query.side === "main" && query.pending === null && !query.stop &&
        (query.purpose === "probe" || query.purpose === undefined))) &&
    (a.pending === null || label(a.pending)) &&
    (query.purpose === "review-clear" || a.pending === query.pending ||
      (query.purpose === "probe" && query.side === "main" && query.pending === null)));
  return true;
}
const creationBasis = new WeakMap();
const proofHash = proof => proof ? hash([proof.stamp,proof.data]) : null;
function localPolicy(target, negative, asking, pending, refresh = false) {
  // 同一持有内也可能撤权。每次复核都用新请求，旧回答不能重复交回。
  const query = Object.freeze({ ...target, pending });
  const a = orderAuthority.localEvidence(target, query);
  if (libraryDenied(a,query)) {
    check(refresh || query.purpose === "probe");
    return a;
  }
  check(fixedData(a, ["query","installation","lineage","access","cache","readers","blocks","history","head","copy","version","pending","writer"]) &&
    a.writer === query.writer && a.pending === pending && Number.isSafeInteger(a.version) && a.version >= 0 &&
    (a.copy === null || (label(a.copy) && /^[a-f0-9]{64}$/.test(a.copy))) &&
    a.query === query && !a.then && [a.installation, a.lineage, a.access, a.cache].every(label) &&
    Array.isArray(a.readers) && fixedData(a.readers, Array.from(a.readers.keys())) && a.readers.every(label) &&
    fixedData(a.blocks, barriers) && barriers.every(k => a.blocks[k] === null || label(a.blocks[k])));
  if (!negative) check(a.readers.includes(a.installation) &&
    barriers.every(k => a.blocks[k] === null || (asking && k === "question")));
  check(a.history === "tracked" ? label(a.head) && /^[a-f0-9]{64}$/.test(a.head) :
    (a.history === "never-stopped" || a.history === "untracked" || a.history === "never-enrolled") &&
      a.head === null && a.copy === null);
  if (a.genesis !== undefined) {
    check(query.side==="main" && a.history==="untracked" && a.pending===null);
    if (!refresh) creationBasis.set(target,a.genesis);
    else check(creationBasis.get(target)===a.genesis);
  }
  return { installation: a.installation, lineage: a.lineage, access: a.access, cache: a.cache,
    readers: [...a.readers], blocks: Object.fromEntries(barriers.map(k => [k, a.blocks[k]])),
    history: a.history, head: a.head, copy: a.copy, version: a.version, pending: a.pending };
}
function localPiece(role, scope, now, s, ref, query) {
  check(label(ref.key));
  let choice;
  if (role.main) {
    // 只接受原活动关系。主侧无权另开线程数据库，缺独立的当前选择证据时不解释为缺项。
    const matches = [];
    for (const item of now.lib.db.items) if (!item.deleted) {
      // 线程答复中两栏相等仍可能都是旧戳。按本端当前清单、分区和解析环境独立计算。
      if (item.text?.trim() && "note-" + item.id === ref.key) {
        const digest = hash(item.text);
        matches.push({ doc: item.id, digest, identity: null,
          stamp: hash([scope.partition, item.id, digest, undefined, environmentFor({ note: true })]) });
      }
      for (const f of item.files) if (f.key === ref.key) {
        check([f.key,f.name].every(x => label(x) && x !== "." && x !== ".." && !/[\\/]/.test(x)));
        const src = sourceFacts(scope.root, f.key, f.name);
        check(src.size === f.size);
        matches.push({ doc: item.id, digest: f.hash, identity: src.identity,
          stamp: hash([scope.partition, item.id, f.hash, f.name, environmentFor({ name:f.name }), ...src.fields]) });
      }
    }
    check(matches.length === 1 && ref.result && typeof role.entry.localChoice === "function");
    const target = Object.freeze({ ...query, key: ref.key, ...matches[0], cache: s.cache,
      access: s.access, manifest: s.manifest, registration: s.registration });
    choice = role.entry.localChoice(scope, ref, target);
    check(fixedData(choice, ["query","stamp","pending","selected"]) && !choice.then && choice.query === target);
    // 主侧只消费完整选择，空缺由原连接在建项时自行核实。
    check(choice.pending === null && fixedData(choice.selected, ["error","stamp","attempt"]) &&
      choice.stamp === target.stamp && choice.selected.stamp === target.stamp);
  } else choice = role.entry.localChoice(scope,ref);
  check(choice && label(choice.stamp) && (!ref.stamp || ref.stamp === choice.stamp) &&
    Object.hasOwn(choice,"pending") && Object.hasOwn(choice,"selected") &&
    choice.pending !== undefined && choice.selected !== undefined);
  const r = choice.selected;
  // 有错误、缺证或半成品只能保留待核，不能转换成空缺。
  const selected = r === null ? null : r?.error === "" && label(r.stamp) &&
    typeof r.attempt === "string" && /^[a-f0-9]{64}$/.test(r.attempt)
    ? { state: "complete", stamp: r.stamp, attempt: r.attempt } : { state: "partial" };
  return Object.freeze({ library: s.library, manifest: s.manifest, cache: s.cache, readers: s.localReaders,
    relation: "active", stamp: choice.stamp, pending: choice.pending === null ? null : "pending", selected });
}
// 只让同一次持有提交原预记，不向登记职责交出授权推进接口。
function registrationTransition(profile, leave, previous, record, mode, source, verifyOnly=false) {
  // 迁移命令与外层双目录锁共用同一原句柄。匿名对象、普通保存或新取一把锁都不能冒充原 holder。
  const upgrade = mode === "upgrade";
  const pin = upgrade ? require("./migration").heldUpgrade(leave) : heldOrders.get(leave);
  const isHeld = () => !isolated && pin && pin.profile === profile &&
    (upgrade ? require("./migration").heldUpgrade(leave) === pin : heldOrders.get(leave) === pin);
  const held = () => check(isHeld() && orderPairing() === true && pin.verify());
  held();
  const { data, checksum } = record, item = data.roots[data.id];
  check(checksum === hash(data) && item && (!upgrade || item.retired?.id === source?.id));
  const R = require("./records.cjs");
  const rows = require("./private.cjs").freeze(Object.keys(data.roots).sort().map(k =>
    R.describe(profile,k,data.roots[k],upgrade && k === data.id)));
  const file = join(profile,"location-v2.json");
  const prevStamp = previous === null ? null : registryStamp(file);
  const op = transitions.get(leave)?.op;
  check(mode === "ordinary-binding" ? op?.kind === mode : !op);
  const intent = Object.freeze({ dir:profile, dirId:pin.identity, writer:pin.writer,
    request:mode==="create" && source ? source.id : randomUUID(),
    activeId:data.id, kind:mode, mode, operation:op?.id ?? null, prevStamp, prevChecksum:previous, checksum, rows });
  function send(stage, stamp) {
    held();
    const x = Object.freeze({ stage, intent, stamp, root:item.root,
      previousRoot:mode==="relocate" ? item.priorRoots.at(-1) : null });
    wiring.bind(x,pin,() => !!isHeld() && !!pin.intact(),
      () => ({intent,cause:stage,purpose:"registry",record,source}));
    const r = orderAuthority.registryUpdate(x,x);
    check(fixedData(r,["command","version","pending","stamp"]) && !r.then && r.command === x &&
      Number.isSafeInteger(r.version) && r.version > 0);
    held();
    return r;
  }
  if (verifyOnly) {
    check(upgrade && prevStamp);
    const now = send("verify",prevStamp);
    check(now.pending === null && now.stamp === prevStamp && registryStamp(file) === prevStamp);
    return;
  }
  const first = send("prepare",null);
  check(first.pending === intent.request && first.stamp === prevStamp);
  let spent = false;
  return stamp => {
    check(!spent);
    spent = true;
    check(stamp !== prevStamp && stamp === registryStamp(file));
    const last = send("commit",stamp);
    check(last.version === first.version + 1 && last.pending === null && last.stamp === stamp &&
      registryStamp(file) === stamp);
  };
}
// 弹窗前仅取只读前序。独立方须另核本机主侧的真实来源，writer 为空绝不代表目录持有。
const earlyStops = new WeakMap();
function prepareStop(scope, intent) {
  const role = localRole();
  check(role.main && !localHolder && !isolated && typeof orderPairing === "function" &&
    orderPairing() === true && intent.early === true && Object.isFrozen(intent) &&
    ["clear","pause"].includes(intent.kind) && label(intent.request) && label(intent.token?.identity));
  localProvider();
  const { seat, now } = localSeat(role,scope,intent), row = localRow(role,scope,now);
  check(row.entity === intent.bound);
  const stop = Object.freeze({ id:randomUUID(), kind:intent.kind, request:intent.request,
    question:intent.token.identity, before:encode([row.row,row.rev,row.digest]) });
  const query = Object.freeze({ dir:scope.profile, dirId:owned(scope.profile,true), library:seat.library,
    root:scope.root, partition:scope.partition, entity:row.entity, registry:row.stamp,
    side:"main", writer:null, session:seat.session, stop });
  // 弹窗只携带原 token。确认回栈后才允许针对同一前序设置否决。
  const entry = { query };
  wiring.bind(query, entry, () => {
    const v = localSeat(role,scope,intent);
    return !isolated && !localHolder && v.seat === seat && v.now.lib === now.lib &&
      intent.token.identity === stop.question && encode(localRow(role,scope,v.now)) === encode(row) &&
      (!entry.position || earlyStops.get(intent.token) === entry);
  }, () => ({ early:true, before:stop.before, intent, purpose:"negative",
    confirmed:earlyStops.get(intent.token) === entry }));
  const p = localPolicy(query,true,false,null);
  const previous = Object.freeze({ version:p.version, history:p.history,
    pending:null, head:p.head, copy:p.copy });
  let used = false;
  return () => {
    check(!used && !localHolder && !earlyStops.has(intent.token));
    used = true;
    const current = localSeat(role,scope,intent);
    check(!isolated && orderPairing() === true && current.seat === seat && current.now.lib === now.lib &&
      intent.token.identity === stop.question && Number.isSafeInteger(p.version + 1));
    // 先记原前序。失答后不能凭相同编号接管未完，也不能把旧确认改投新的顺位。
    Object.assign(entry,{ p, previous, position:previous });
    earlyStops.set(intent.token,entry);
    const op = Object.freeze({ ...stop, session:seat.session, writer:null,
      key:encode([p.installation,seat.library]), lineage:p.lineage, access:p.access, cache:p.cache });
    const command = Object.freeze({ query, op, stage:"block", cursor:0, previous, edge:null });
    const next = { ...previous, version:p.version+1, pending:stop.id };
    const answer = orderAuthority.localUpdate(query,command);
    check(fixedData(answer,["command",...Object.keys(next)]) && !answer.then &&
      answer.command === command && Object.keys(next).every(k => answer[k] === next[k]));
    const actual = localPolicy(query,true,false,stop.id);
    check(encode(actual) === encode({ ...p, ...next }) && localSeat(role,scope,intent).seat === seat);
    entry.position = next;
  };
}
function localIndex(scope, { existing, acquire }, phase, probe) {
  const role = localRole(), borrowed = existing !== undefined;
  check(borrowed ? !acquire && typeof existing === "function" : typeof acquire === "function");
  if (phase) check(role.main && (borrowed ? ["before","advance"] : ["question","enroll","first","found"]).includes(phase.kind));
  let intent, token, offer, entered = false;
  function claim(value) {
    check(role.main && !entered && !intent && !borrowed && !phase && Object.isFrozen(value) &&
      ["clear","pause","cleared"].includes(value.kind) && label(value.request) && !spentClears.has(value));
    localSeat(role, scope, value);
    spentClears.add(value);
    intent = value;
    return token = Object.freeze({});
  }
  function take(x) {
    check(!entered && token && token === x);
    token = undefined;
    localSeat(role, scope, intent);
    return offer = Object.freeze({ kind: intent.kind, request: intent.request });
  }
  function enter(action) {
    check(!entered && !localHolder && !token &&
      (intent ? !!offer && offer === action : !action || (role.main && !borrowed && !phase && action.kind === "rebuild")));
    entered = true;
    const negative = !!intent && intent.kind !== "cleared", lease = Symbol();
    const asking = phase?.kind === "question";
    const dir = scope.profile, order = borrowed ? existing : acquire();
    const pin = heldOrders.get(order);
    // 先验出处再接管。借用者始终只做末检，原登记或 COMMIT 独占释放责任。
    if (typeof order !== "function" || !pin) { stopOrder(); throw Error("目录持有来源未确认"); }
    localHolder = lease;
    let closed = false;
    // H/R 和暂停标记是核验输入。读取其字节只验证实际持有，不能递归签发一次新的使用资格。
    function fileHeld() {
      observePublisher();
      check(!closed && localHolder === lease && !isolated && heldOrders.get(order) === pin &&
        pin.profile === dir && pin.intact());
      return lease;
    }
    function locked() {
      fileHeld();
      check(orderPairing() === true);
      return lease;
    }
    function release() {
      check(!closed && localHolder === lease);
      closed = true;
      if (publication?.lease === lease) publication = undefined;
      try {
        if (borrowed) check(heldOrders.get(order) === pin && pin.verify());
        else { order(); check(!heldOrders.has(order)); }
      } catch (error) { stopOrder(); throw error; }
      finally { localHolder = undefined; }
    }
    try {
      locked();
      const { seat, now } = localSeat(role, scope, intent);
      const { owner, publisher, session, library } = seat, partition = scope.partition, dirId = pin.identity;
      const old = phase?.kind === "before" ? phase.old : undefined;
      const row = localRow(role, scope, now, old);
      if (intent) check(row.entity === intent.bound);
      // 本机只用原问题对象找回这一次确认，持有仍由新取得的 pin 独立证明。
      const token = asking ? phase.token : negative ? intent.token : null;
      const early = token && earlyStops.get(token);
      if (early) earlyStops.delete(token);
      const stop = early?.query.stop, pending = early?.position.pending ?? null;
      const query = Object.freeze({ dir, dirId, library, root: scope.root, partition, entity: row.entity,
        registry: row.stamp, side: role.main ? "main" : "worker", writer: pin.writer, session,
        ...(probe ? {purpose:"probe"} : {}), ...(pending ? { stop } : {}) });
      if (early) check((asking ? phase.question === stop.question && phase.version === early.previous.version :
        intent.kind === stop.kind && intent.request === stop.request) && token.identity === stop.question &&
        stop.before === encode([row.row,row.rev,row.digest]) &&
        encode({ ...query, writer:null, stop }) === encode(early.query));
      // 登记改名前后借用同一外层持有。跨异步只留本笔操作及前序值，不传借用票或回调。
      check(label(pin.writer));
      const bridge = transitions.get(order);
      check(!!bridge === (phase?.kind === "advance"));
      let op = bridge?.op;
      const founding = phase?.kind==="found" || !!action?.genesis;
      if (founding) check(role.main && !borrowed && !intent && !probe && !scope.ticket && !bridge);
      const purpose = founding ? "found" : probe ? "probe" : negative ? "negative" : asking || phase?.kind === "first" ? "first" :
        phase?.kind === "enroll" ? "enroll" : intent?.kind === "cleared" ? "cleared" :
        action || phase ? "update" : "publish";
      wiring.bind(query,pin,() => !closed && !isolated && localHolder === lease &&
        heldOrders.get(order) === pin && pin.writer === query.writer && !!pin.intact() &&
        localSeat(role,scope,intent).seat === seat,
        () => ({purpose,action,intent,phase,ongoing:op?.id,after:op?.after,before:encode([row.row,row.rev,row.digest])}));
      let position = localPolicy(query,negative,asking,op?.id ?? pending);
      if (position.type === "library-denied") {
        check(probe && role.main && !action && !intent && !borrowed && !phase && !bridge && !pending);
        // 仅允许原 visit 做持有末检和 leave。拒绝时不能调用读写、补签或移交方法。
        return Object.freeze({ dir, dirId, library, instance:now.lib?.instance, partition, owner, publisher, order, lease,
          assertHeld:locked, classify() {
            if (probe.untracked && position.reason === "untracked" && position.pending === null) throw probe.untracked;
            if (probe.uninitialized && position.reason === "uninitialized" && position.pending === null) throw probe.uninitialized;
            throw Error("本库暂不可用");
          },
          leave() { try { return locked(); } finally { release(); } } });
      }
      if (early) check(Object.keys(early.position).every(k => position[k] === early.position[k]) &&
        ["installation","lineage","access","cache"].every(k => position[k] === early.p[k]));
      if (bridge) {
        transitions.delete(order);
        check(op.request === phase.request && op.writer === pin.writer && op.session === session &&
          op.before === phase.before && op.observed === phase.observed &&
          op.after === encode([row.row,row.rev,row.digest]) && encode(position) === bridge.position);
      }
      const profile = position.installation;
      const key = encode([profile,library]);
      // 内部读件只回查真实持有，避免在读取主件时递归调用同一份授权采样。
      const f = require("./local-files.cjs").files({ dir, dirId, lease, assertHeld: fileHeld },key);
      const path = join(dir,"index-" + partition);
      const before = encode(row);
      let bound, initialFacts, creationStart, enrollmentTaken = false;
      let refused = false;
      const unavailable = new Error("本库已停止取证");
      function checkCurrent(physical=false) {
        if (physical) locked(); else fileHeld();
        if (refused) throw unavailable;
        const current = localSeat(role,scope,intent);
        check(current.seat === seat && current.now.rev === now.rev &&
          current.now.lib === now.lib && current.now.digest === now.digest &&
          registryStamp(join(dir,"location-v2.json")) === row.stamp &&
          owned(scope.root,true) === row.entity && fs.realpathSync.native(scope.root) === scope.root);
        if (physical) return position;
        const p = localPolicy(query,negative,asking,position.pending,true);
        if (p.type === "library-denied") { refused = true; throw unavailable; }
        check(encode(p) === encode(position));
        return p;
      }
      function observe(paired) {
        // 先核当前实体再采集本段内部证据。返回给任何调用者前必须另取最新顺位并完整比对。
        const p = checkCurrent(true);
        check(encode(localRow(role,scope,now,old)) === before);
        const head = fs.lstatSync(f.head,{throwIfNoEntry:false}) ? f.read(f.head) : null;
        check(p.head === (head ? hash([head.stamp,head.data]) : null));
        if (!head) check(!fs.lstatSync(f.copy,{throwIfNoEntry:false}));
        const blockers = { ...p.blocks };
        for (const [name,k] of [["clear.pending","clear"],["guard.pending","question"],["cancel.pending","cancel"]])
          if (fs.lstatSync(join(path,name),{throwIfNoEntry:false})) blockers[k] = name;
        if (!negative && !asking) check(barriers.every(k => blockers[k] === null));
        if (asking) check(blockers.question === "guard.pending" && !blockers.clear && !blockers.cancel);
        let stop = null;
        if (!negative && !asking && fs.lstatSync(join(dir,"paused-"+partition),{throwIfNoEntry:false}))
          stop = f.marker(partition);
        if (intent?.kind === "cleared") check(stop && intent.marker === stop.entity);
        const registry = { library, root: scope.root, entity: row.entity, lineage: p.lineage,
          rev: row.rev, manifest: row.digest };
        const facts = { ...registry, profile, partition, currentId: library, registration: row.row, registry,
          rev: now.rev, manifest: now.digest, session, access:p.access, cache:p.cache,
          localReaders:p.readers, blocks:blockers, stop };
        const state = paired && head ? require("./adapter.cjs").pairedState(f,key,head) : null;
        if (state) check(p.copy === proofHash(f.read(f.copy)));
        check(encode(p) === encode(checkCurrent()));
        if (initialFacts) check(encode(facts) === initialFacts);
        return { p, state, facts };
      }
      let cursor = 0, proposed, ended = false;
      const plans = {
        found:require("./records.cjs").plans.found,
        "first-stop": [], enroll: ["head.blocked","copy.sealed"],
        clear: ["head.blocked","copy.sealed"], pause: ["head.blocked","copy.sealed"],
        cleared: ["head.blocked","copy.sealed"],
        rebuild: ["copy.candidate","head.prepared","head.adopted","copy.sealed"],
        "ordinary-binding": ["copy.candidate","head.adopted","copy.sealed"],
      };
      // 只有显式写调用能改变最新事实。每步同时核原请求回指、精确前序、应答和独立重读。
      function move(stage, edge = null, patch = {}) {
        const p = checkCurrent(), version = p.version + 1;
        check(role.main && !ended && Number.isSafeInteger(version) && op.writer === pin.writer &&
          p.pending === (stage === "begin" ? pending : op.id));
        const previous = Object.freeze({ version:p.version, history:p.history,
          pending:p.pending, head:p.head, copy:p.copy });
        const command = Object.freeze({ query, op, stage, cursor, previous, edge });
        if (action?.kind === "rebuild")
          require("./rebuild-action.cjs").recheck(action,owner,publisher,JSON.parse(creationStart || initialFacts));
        const answer = orderAuthority.localUpdate(query,command);
        const next = { ...previous, ...patch, version, pending:stage === "finish" ? null : op.id };
        check(fixedData(answer,["command",...Object.keys(next)]) && !answer.then &&
          answer.command === command && Object.keys(next).every(k => answer[k] === next[k]));
        position = { ...p, ...next };
        checkCurrent();
      }
      function begin(a) {
        check(!op && !ended && role.main && label(a.request) && Object.hasOwn(plans,a.kind));
        const kind = a.genesis ? "found" : a.kind;
        if (asking) check(kind === "first-stop" && position.head === null && !position.copy);
        else if (phase?.kind === "enroll") check(kind === "enroll" && !position.head && !position.copy);
        else if (old) check(kind === "ordinary-binding" && borrowed && label(a.after) && label(a.before));
        else if (intent) check(a.request === intent.request && kind === intent.kind);
        else check(action === a && a.kind==="rebuild" && (kind==="rebuild" ||
          kind==="found" && founding && a.genesis===creationBasis.get(query) && a.observed===0 && !position.version));
        op = Object.freeze({ id:randomUUID(), writer:pin.writer, session, key, kind,
          ...(kind==="found"?{genesis:a.genesis}:{}),
          request:asking && early ? stop.request : a.request,
          previous:a.previous ?? null, observed:a.observed ?? null, marker:a.marker ?? null,
          notice:a.notice ?? null, before:a.before ?? encode([row.row,row.rev,row.digest]),
          after:a.after ?? null, lineage:position.lineage, access:position.access, cache:position.cache,
          question:intent?.token?.identity ?? a.question ?? null });
        move("begin");
        if (old) transitions.set(order,Object.freeze({ op, position:encode(position) }));
      }
      function foundMarker(a) {
        check(founding && a===action && op?.kind==="found" && !creationStart && !cursor &&
          !position.head && !position.copy && !JSON.parse(initialFacts).stop);
        creationStart = initialFacts;
        const path = join(dir,"paused-"+partition);
        // 阻断意图先提交。专有保护件独占创建，绝不把它当作停建完成的凭据。
        const proof = f.publish(path,null,"found-v1");
        f.stable(path,proof);
        move("found-marker",Object.freeze({stamp:proof.stamp}));
        initialFacts = encode({...JSON.parse(creationStart),stop:{value:"found-v1",entity:proof.stamp}});
        observe(false);
        return proof.stamp;
      }
      function pre(roleName, prior, data) {
        check(op && !proposed && !old && !asking && proofHash(prior) === position[roleName]);
        const [,roleKey,slot,seq,,step] = JSON.parse(data);
        check(roleKey === roleName && slot === key && plans[op.kind][cursor] === roleName+"."+step);
        observe(false);
        proposed = Object.freeze({ role:roleName, seq, step, data, prior:proofHash(prior) });
        move("pre",proposed);
      }
      function landed(roleName, proof) {
        check(proposed && proposed.role === roleName && proof.data === proposed.data &&
          label(proof.stamp) && encode(f.read(f[roleName])) === encode(proof));
        const digest = proofHash(proof);
        move("landed",Object.freeze({ ...proposed, stamp:proof.stamp }),
          roleName === "head" ? {head:digest,history:"tracked"} : {copy:digest});
        cursor++;
        proposed = undefined;
        observe(false);
      }
      function finish() {
        check(op && !old && !proposed && cursor === plans[op.kind].length);
        const { state } = observe(true);
        check(asking ? !state && op.kind === "first-stop" : !!state);
        // 首次确认之后即使清理被中断，也不能再用 never-stopped 打开普通发布。
        move("finish",null,asking && position.history === "never-stopped" ? {history:"untracked"} : {});
        ended = true;
        observe(true);
        return position.version;
      }
      // 已确认的否决先占独立顺位。旧 H 读不回、R 损坏或正文失权都不能撤回这一阻断。
      if (negative) begin(intent);
      initialFacts = encode(observe(false).facts);
      if (!role.main) {
        check(!publication && scope.ticket && !phase && !intent && !action);
        publication = { lease, ticket:scope.ticket, query, verify() {
          locked();
          const {p} = observe(true);
          return p.pending === null && localHolder === lease && heldOrders.get(order) === pin;
        } };
      }
      if (action?.kind === "rebuild") require("./rebuild-action.cjs").recheck(action, owner, publisher, JSON.parse(initialFacts));
      function classify() {
        check(!negative && !old && phase?.kind !== "question");
        const {p,state,facts:s} = observe(true);
        let kind = "untracked";
        if (!state && !s.stop && p.history === "never-stopped") kind = "ordinary";
        if (state?.row) {
          const r = state.row;
          check(s.stop && ["profile","library","root","entity","partition","lineage"].every(k => r.scope[k] === s[k]));
          if (r.op === "cleared" && r.marker === s.stop.entity) kind = "cleared";
          if (r.op === "local" && state.phase === "adopted" && r.oldMarker === s.stop.entity &&
              r.access === s.access && r.cache === s.cache && r.basis === encode([s.registration,s.rev,s.manifest]))
            kind = "managed";
        }
        return Object.freeze({ owner, lease, publisher, library, partition, kind, history:p.history,
          marker:s.stop?.entity ?? null, enrollment:p.history === "never-enrolled" ? p.history : undefined });
      }
      function bindClear(a) {
        check(offer && offer === a && !bound && intent);
        const s = observe(false).facts;
        bound = Object.freeze({ ...a, owner, key, previous:intent.previous,
          marker:s.stop?.entity, fence:randomUUID() });
        return bound;
      }
      function recheck(a, start) {
        check(a.owner === owner && a.key === key && label(a.request) && encode(start) === initialFacts);
        const {facts} = observe(false);
        if (intent) check(bound && a.request === bound.request && a.kind === bound.kind &&
          a.fence === bound.fence && a.previous === bound.previous && a.marker === bound.marker);
        else if (phase?.kind === "advance") check(a.kind === "ordinary-binding" && borrowed &&
          a.observed === phase.observed && a.before === phase.before &&
          a.after === encode([facts.registration,facts.rev,facts.manifest]));
        else check(a === action && a.kind === "rebuild");
        return lease;
      }
      return Object.freeze({
        dir, dirId, profile, library, instance:now.lib?.instance, partition, owner, publisher, order, lease, classify, bindClear, recheck,
        begin, pre, landed, finish, foundMarker,
        creation() {
          check(founding && !op && !action && !position.version && !position.pending);
          const proof = creationBasis.get(query);
          check(proof && !observe(true).facts.stop);
          return proof;
        }, version:() => checkCurrent().version,
        // 首次资格只比对询问前的顺位，当前版本另由每次 checkCurrent 和条件写核实。
        questionVersion() { check(asking && !op); return early?.previous.version ?? checkCurrent().version; },
        fileHeld, assertHeld() { checkCurrent(); return lease; },
        sample() { return { owner, lease, publisher, facts:observe(false).facts }; },
        revision() {
          // 两端会话身份不同。只比本次仍在位的同一库、同一授权顺位和缓存权限。
          check(!phase && !action);
          const { p, facts:s } = observe(true);
          check(p.history === "tracked" && s.stop);
          return hash([dirId,s.profile,s.library,s.root,s.entity,s.partition,s.lineage,s.registration,
            s.manifest,s.rev,s.access,s.cache,s.stop.entity,p.head]);
        },
        currentVeto(a) {
          check(negative && bound && a === bound);
          observe(false);
          return { owner, lease, key, kind:a.kind, request:a.request, fence:a.fence };
        },
        takeEnrollment() {
          check(!enrollmentTaken && phase?.kind === "enroll");
          enrollmentTaken = true;
          const {p,facts:s} = observe(false);
          check(p.history === "never-enrolled" && s.stop);
          return { owner, key, marker:s.stop.entity, registration:encode([s.registration,s.rev,s.manifest]), request:randomUUID() };
        },
        inspect(index) {
          check(!phase && !action && index && Object.isFrozen(index));
          const {facts} = observe(true);
          const piece = localPiece(role, scope, now, facts, index, query);
          observe(true);
          return { owner, lease, index, facts:piece };
        },
        leave() {
          check(!closed && localHolder === lease);
          // 取证中途若已明确拒绝，原 pin 已消费。再次取证会把正常撤权误报成协议故障。
          try { if (refused) locked(); else observe(!negative); }
          catch (error) {
            if (!probe || error !== unavailable) { stopOrder(); throw error; }
            // 只分类的最后一读也能撤权。退出原段后由 route 拒绝，不能把旧分类交给调用方。
            probe.denied = true;
            locked();
          }
          finally { release(); }
          return lease;
        }
      });
    } catch (error) {
      try { release(); } catch (failure) { throw new AggregateError([error,failure]); }
      throw error;
    }
  }
  return Object.freeze({ claim, take, enter, isolate: stopOrder });
}

const boundLocal = require("./index-resume.cjs").bind({
  registration,
  stamp: profile => registryStamp(join(profile, "location-v2.json")),
  source(scope, existing, phase) {
    observePublisher();
    check(!isolated && typeof orderPairing === "function" && orderPairing() === true);
    localProvider();
    if (existing) check(heldOrders.get(existing)?.profile === scope.profile);
    const service = localIndex(Object.freeze({ ...scope }), Object.freeze({
      existing, acquire: existing ? undefined : () => module.exports.publicationOrder(scope.profile),
    }), phase, !existing && !phase && !scope.ticket && probes.has(scope) && localRole().main && probes.get(scope));
    check(typeof service?.enter === "function" && typeof service.isolate === "function");
    return service;
  },
  verify(scope, h, existing) {
    const order = heldOrders.get(h.order);
    check(!isolated && order && order.profile === scope.profile && (!existing || existing === h.order) &&
      require("./records.cjs").part(scope.root,h.library,scope.ticket?.instance ?? h.instance) === scope.partition && order.intact() &&
      h.dirId === order.identity && typeof h.lease === "symbol" && typeof h.owner === "symbol" &&
      Symbol.keyFor(h.lease) === undefined && Symbol.keyFor(h.owner) === undefined && h.owner !== h.lease);
  },
  released(order, existing) {
    // 借用者不得提前释放外层持有，独占申请者不得将未释放的段误报成正常离开。
    if (existing ? order !== existing || !heldOrders.get(order)?.verify() : heldOrders.has(order)) {
      stopOrder();
      throw Error("目录顺序交接未确认");
    }
  },
  physical({ profile, partition }) {
    const dir = join(profile, "index-" + partition);
    for (const name of ["clear.pending", "guard.pending", "cancel.pending"])
      check(!fs.lstatSync(join(dir, name), { throwIfNoEntry: false }));
    return !!fs.lstatSync(join(profile, "paused-" + partition), { throwIfNoEntry: false });
  },
  isolate: stopOrder,
});
// 只有分类入口能标记探路。复用相同参数的 use、记录动作和借用段不能自报该身份。
const local = Object.freeze({ ...boundLocal,
  prepareAction(scope) {
    // 仅明确的 birth 拒绝可转向主侧创世核查。异常、争议及失答不作为重试依据。
    if (localRole().main && !scope.ticket && !fs.lstatSync(join(scope.profile,"paused-"+scope.partition),{throwIfNoEntry:false}) &&
        local.untracked(scope)) return boundLocal.prepareFound(scope);
    return boundLocal.prepareAction(scope);
  },
  untracked(scope) {
    const target = Object.freeze({ ...scope }), refusal = Object.freeze({});
    probes.set(target,{denied:false,untracked:refusal});
    try { boundLocal.route(target); return false; }
    catch (error) { return error === refusal && !isolated; }
    finally { probes.delete(target); }
  },
  uninitialized(scope) {
    const target = Object.freeze({ ...scope }), refusal = Object.freeze({});
    probes.set(target,{denied:false,uninitialized:refusal});
    try { boundLocal.route(target); return false; }
    catch (error) { return error === refusal && !isolated; }
    finally { probes.delete(target); }
  },
  route(scope) {
  const target = Object.freeze({ ...scope });
  const probe = { denied:false };
  probes.set(target,probe);
  try {
    const result = boundLocal.route(target);
    check(!probe.denied);
    return result;
  }
  finally { probes.delete(target); }
} });
// 只有刚完成本库重开的主侧可以核对。旧会话的票、持有、调用栈都不复用。
function settleClear(scope) {
  const role = localRole();
  check(role.main && !localHolder && !isolated && scope.reviewing === true &&
    Object.isFrozen(scope) && !scope.ticket && typeof scope.session === "function" &&
    typeof orderPairing === "function" && orderPairing() === true);
  localProvider();
  for (const name of ["readClear", "settleClear"])
    check(typeof Object.getOwnPropertyDescriptor(orderAuthority, name)?.value === "function");
  const { seat, now } = localSeat(role, scope);
  const dir = scope.profile, leave = module.exports.publicationOrder(dir), pin = heldOrders.get(leave);
  const lease = Symbol();
  let entered = false, dirty = false;
  try {
    check(!localHolder && pin && pin.profile === dir && label(pin.writer));
    localHolder = lease;
    entered = true;
    const { root, partition, library } = scope, dirId = pin.identity;
    check(label(library) && library === now.library && label(dirId));
    function locked() {
      observePublisher();
      check(localHolder === lease && heldOrders.get(leave) === pin && !isolated &&
        orderPairing() === true && pin.verify(pin));
      return lease;
    }
    locked();
    const row = localRow(role, scope, now);
    const target = Object.freeze({ dir, dirId, library, root, partition, entity:row.entity,
      registry:row.stamp, side:"main", writer:pin.writer, session:seat.session });
    let firstQuery, reviewed=false;
    wiring.bind(target,pin,() => localHolder === lease && !isolated && heldOrders.get(leave) === pin &&
      !!pin.intact() && localSeat(role,scope).seat === seat,
      () => ({reviewing:!reviewed,purpose:reviewed ? "publish" : "update",lastQuery:firstQuery,before:encode([row.row,row.rev,row.digest])}));
    function current() {
      locked();
      const again = localSeat(role, scope);
      check(again.seat === seat && again.now.lib === now.lib &&
        encode(localRow(role, scope, again.now)) === encode(row));
      locked();
    }
    function read() {
      current();
      const query = Object.freeze({ ...target, purpose:"review-clear" });
      firstQuery ??= query;
      const answer = orderAuthority.readClear(target,query);
      if (libraryDenied(answer,query)) {
        current();
        throw Error("本库清理凭据不足，保留停建");
      }
      check(fixedData(answer, ["query","writer","previous","survey"]) && !answer.then &&
        answer.query === query && answer.writer === pin.writer && label(answer.previous));
      current();
      return answer;
    }
    const first = read(), { previous, survey } = first;
    check(label(survey));
    const w = JSON.parse(previous), a = JSON.parse(survey);
    const source = w.origin, op = w.operation;
    // 跨持有仅接受首问原引用所属、宿主逐代核回的证明。旧指纹不成为当前票据。
    check(fixedData(first,["registry"]));
    const chain = first.registry;
    check(fixedData(chain,["installation","dirId","library","from","to",
      "first","last","before","entity","rootHash","digest"]) && encode(chain) === encode(a.registry) &&
      chain.installation === a.installation && chain.dirId === dirId && chain.library === library &&
      chain.from === source.registry && chain.to === row.stamp && chain.before === source.before &&
      chain.entity === row.entity && chain.rootHash === createHash("sha256").update(root).digest("hex") &&
      Number.isSafeInteger(chain.first) && chain.first > 0 && Number.isSafeInteger(chain.last) &&
      chain.last >= chain.first && (chain.first === chain.last) === (chain.from === chain.to) &&
      /^[0-9a-f]{64}$/.test(chain.digest) && orderAuthority.confirmRegistry(target,Object.freeze({query:first.query,proof:chain})) === true);
    const site = { profile:a.installation, library, root, entity:row.entity, partition, lineage:a.lineage };
    const key = encode([site.profile,library]);
    // 独立记录必须保留原命令和已核的确认。清理时物理上也会暂停，不能倒推操作种类。
    check(encode(w) === previous && encode(a) === survey &&
      a.latest === "unchanged" && a.pending === w.pending && a.operation === encode(op) &&
      Number.isSafeInteger(w.version) && w.version > 0 && Number.isSafeInteger(w.version + 1) &&
      [a.installation,a.lineage,a.access,a.cache,a.fence,a.inventory,a.completion,
       source.id,source.session,source.question,source.request,source.confirmation,op.id,op.request].every(label));
    check(w.key === key && source.cmd === "clearIndex" && source.kind === "clear" && source.key === key &&
      source.dirId === dirId && source.registry === a.registry.from &&
      source.before === encode([row.row,row.rev,row.digest]) && encode(source.scope) === encode(site) &&
      source.access === a.access && source.cache === a.cache && source.session !== seat.session &&
      source.question.startsWith(a.folder + "/") && label(source.question.slice(a.folder.length + 1)) &&
      a.completion !== source.confirmation && a.prior === previous && a.original === encode(source) && a.confirmation === source.confirmation &&
      a.request === source.request && a.session === seat.session && a.writer === pin.writer &&
      a.permission === "current" && a.owner === "verified" && a.writers === "retired" &&
      a.transactions === "closed" && a.inventoryState === "empty-verified" &&
      a.result === "clear-complete" && a.conflict === "none" && a.exclusive === true &&
      Array.isArray(a.readers) && a.readers.includes(site.profile) &&
      barriers.every(k => a.blocks[k] === null));
    // 原未完只可来自本次清空的阻断、初登或清后登记。普通改登、重建、暂停均不在此集合。
    const stage = w.stage, kind = op.kind, initial = source.basis === "first";
    check(initial || source.basis === "registered");
    check(op.session === source.session && op.origin === source.id && op.before === source.before &&
      (stage === "finish" ? w.pending === null : w.pending === op.id) &&
      (stage === "block" ? op.writer === null && op.id === source.id :
        label(op.writer) && op.writer !== pin.writer && op.id !== source.id));
    if (stage === "block" || kind === "clear" || kind === "first-stop") {
      check(op.request === source.request && op.question === source.question &&
        (stage === "block" ? kind === "clear" :
          initial ? kind === "first-stop" && stage === "finish" :
          kind === "clear" && ["begin","sealed","finish"].includes(stage)));
    } else {
      check((kind === "enroll" && initial && ["begin","sealed","finish"].includes(stage)) ||
        (kind === "cleared" && ["begin","sealed"].includes(stage) &&
         op.previous === (initial ? null : source.request)));
      check(op.marker === a.marker);
    }
    const folder = join(dir,"index-" + partition);
    const f = require("./local-files.cjs").files({ dir,dirId,lease,assertHeld:locked },key);
    function clean() {
      current();
      // 原职责还须核未知临时件、旧代、全部写方和真实清理落点。这里只对可枚举的固定名再收紧。
      check(f.marker(partition).entity === a.marker && owned(folder,true) === a.folder);
      const absent = path => check(!fs.lstatSync(path,{throwIfNoEntry:false}));
      for (const name of ["parse.pending","excerpt.pending"]) absent(join(folder,name));
      for (const path of [join(folder,"content.sqlite"),join(dir,"content-v1-" + partition + ".sqlite")])
        for (const suffix of ["","-journal","-wal","-shm"]) absent(path + suffix);
      locked();
    }
    function pieces() {
      const get = name => fs.lstatSync(f[name],{throwIfNoEntry:false}) ? f.read(f[name]) : null;
      const h = get("head"), r = get("copy");
      check(!!h === !!r);
      return { h, r, state:h && require("./adapter.cjs").pairedState(f,key,h) };
    }
    clean();
    const old = pieces(), head = old.state, prior = head?.row;
    check(proofHash(old.h) === w.head && proofHash(old.r) === w.copy &&
      (head ? w.history === "tracked" : ["never-stopped","untracked","never-enrolled"].includes(w.history)));
    if (prior) check(encode(prior.scope) === encode(site));
    const sealed = kind === "cleared" && stage === "sealed";
    if (sealed) check(prior?.op === "cleared" && prior.request === op.request && prior.marker === a.marker &&
      (initial ? head.seq === 1 : head.seq > 1));
    else if (initial) {
      const zero = kind === "cleared" || (kind === "enroll" && stage !== "begin");
      check(zero ? head?.seq === 0 : !head);
    } else if (stage === "block" || (stage === "begin" && kind === "clear")) {
      // 新清理可以在更早否决之后发生，旧请求的完成证据不能证明这一次。
      check(w.pending && prior && ["local","clear","cleared"].includes(prior.op) &&
        prior.request === source.predecessor && prior.request !== source.request &&
        (prior.op !== "local" || (head.phase === "adopted" && prior.oldMarker !== a.marker)) &&
        (prior.op !== "cleared" || prior.marker !== a.marker));
    } else check(prior?.op === "clear" && prior.request === source.request);
    const seq = sealed ? head.seq : (head?.seq ?? 0) + 1;
    check(Number.isSafeInteger(seq) && seq > 0);
    const request = sealed ? op.request : a.completion;
    const bytes = encode({ v:1,key,seq,id:encode([key,seq]),previous:encode([key,seq-1]),
      op:"cleared",marker:a.marker,scope:site,request });
    const command = Object.freeze({ query:first.query, stage:"settle-clear", previous, survey,
      version:w.version + 1, key, seq, bytes });
    // 原顺序域内宿主先独占并比对完整前值、清理证明及当前排空代。回调不得外借、留用或跨等待。
    let active = true, called = false, result;
    function project(received) {
      check(active && !called && received === command);
      called = true;
      clean();
      check(encode(pieces()) === encode(old));
      dirty = true;
      let h = old.h, r = old.r;
      function write(n, body) {
        const replace = (name, prior, step, link) => {
          clean();
          return f.publish(f[name],prior,encode([1,name,key,n,body,step,link]),clean);
        };
        h = replace("head",h,"blocked",null);
        check(encode(f.read(f.head)) === encode(h));
        r = replace("copy",r,"sealed",h.stamp);
        check(encode(pieces().h) === encode(h) && encode(f.read(f.copy)) === encode(r));
      }
      // 新登记仍先写双零。仅可生成阻断行，绝不在补记时生成 local 或接管凭据。
      if (!h) write(0,null);
      if (!sealed) write(seq,bytes);
      f.stable(f.head,h);
      f.stable(f.copy,r);
      clean();
      check(pieces().state?.bytes === bytes);
      return result = Object.freeze({ head:proofHash(h),copy:proofHash(r),history:"tracked",
        pending:null,version:command.version });
    }
    const again = read();
    check(again.previous === previous && again.survey === survey && fixedData(again,["registry"]) &&
      fixedData(again.registry,Object.keys(chain)) && encode(again.registry) === encode(chain));
    let answer;
    try { answer = orderAuthority.settleClear(target,command,project); }
    finally { active = false; }
    check(result && fixedData(answer,["command","next"]) && !answer.then &&
      answer.command === command && label(answer.next) && answer.next !== previous);
    const actual = read(), next = JSON.parse(actual.previous);
    check(actual.previous === answer.next && actual.survey === null &&
      next.stage === "settled" && next.request === request && next.origin === source.id &&
      next.marker === a.marker && next.key === key && next.seq === seq &&
      Object.keys(result).every(k => result[k] === next[k]));
    reviewed = true;
    const policy = localPolicy(target,false,false,null);
    check(Object.keys(result).every(k => result[k] === policy[k]) &&
      ["installation","lineage","access","cache"].every(k => policy[k] === a[k]));
    clean();
    const final = pieces();
    check(final.state?.bytes === bytes && proofHash(final.h) === result.head && proofHash(final.r) === result.copy);
    current();
    return true;
  } catch (error) {
    // 本地落点和独立提交不能假定跨介质原子。部分可见或提交失答都只能留待下一次独立复核。
    if (dirty) stopOrder();
    throw error;
  } finally {
    try {
      const valid = entered && localHolder === lease && heldOrders.get(leave) === pin;
      leave();
      check(valid && !heldOrders.has(leave));
    } catch (error) { stopOrder(); throw error; }
    finally { if (entered) localHolder = undefined; }
  }
}
function indexCurrent(profile, root, ticket) {
  try {
    if (Atomics.load(ticket.gate, 0) || Atomics.load(ticket.gate, 2) === 3 ||
        !sameRegistration(profile, root, ticket)) return false;
    const scope = { profile, root, partition: ticket.partition, digest: ticket.digest, ticket };
    // 嵌套调用会借用当前 visit，仍要核这张票属于原发布者。
    localSeat(localRole(), scope);
    return local.use(scope, () => !Atomics.load(ticket.gate, 0) && sameRegistration(profile, root, ticket));
  } catch {
    return false;
  }
}
module.exports = {
  bindMain, bindWorker, local, prepareStop, settleClear, registrationTransition,
  spawnIndex: wiring.spawn,
  orderTurn:wiring.turn, localYield:wiring.deferred,
  publishIndex(ticket, commit) {
    const p = publication;
    check(p && localHolder === p.lease && ticket === p.ticket && !isolated);
    return wiring.publish(p.query,p.verify,commit);
  },
  // 事件编号只是查找键。安装层还须按原引用核对真实职责、代与本次动作证据。
  manageOrder(scope, cause, event) {
    const role = localRole();
    check(role.main && !localHolder && !isolated && event && typeof event === "object" && Object.isFrozen(event));
    const { seat, now } = localSeat(role,scope,undefined,{cause,event});
    const leave = module.exports.publicationOrder(scope.profile), pin = heldOrders.get(leave);
    const lease = Symbol();
    try {
      localHolder = lease;
      const row = localRow(role,scope,now);
      const target = Object.freeze({dir:scope.profile,dirId:pin.identity,library:seat.library,
        root:scope.root,partition:scope.partition,entity:row.entity,registry:row.stamp,
        side:"main",writer:pin.writer,session:seat.session});
      wiring.bind(target,pin,() => localHolder === lease && !isolated && heldOrders.get(leave) === pin &&
        !!pin.intact() && localSeat(role,scope,undefined,{cause,event}).seat === seat && encode(localRow(role,scope,now)) === encode(row),
        () => ({scope,cause,event,purpose:"update",before:encode([row.row,row.rev,row.digest])}));
      return wiring.manage(target,cause);
    } finally {
      localHolder = undefined;
      leave();
    }
  },
  registration,
  registrationStamp: profile => registryStamp(join(profile, "location-v2.json")),
  watchOrderFailure,
  watchWorkerOrderFailure,
  bindingScope,
  bindingFailed,
  watchIndex,
  beforeBinding,
  failPublication: stopOrder,
  readQuery,
  indexBinding,
  indexCurrent,
  sameRegistration,
  sourceIdentity,
  noteText,
  cacheStamp,
  review,
  tag,
  publishRequest,
  manifest,
  completeList,
  IndexListMismatch,
  bytes,
  owned,
  staged,
  clean,
  flush,
};

// 试验封口：须由独立可信宿主在两端同步核准本次目录、卷、ACL 与可执行件。
// 不能把同目录的文件、自报版本或首次见到的摘要当作授权。未接入时一律拒绝。
const orderAuthority = wiring.authority;
const helper = join(__dirname, "dist", "publish");
const big = { bigint: true };
class OrderBusy extends Error {}
module.exports.orderBusy = (e) => e instanceof OrderBusy;

function orderProof(profile, held) {
  check([fs.constants.O_RDONLY, fs.constants.O_DIRECTORY, fs.constants.O_NOFOLLOW]
    .every(Number.isInteger));
  check(!isolated && process.platform === "darwin" && process.getuid() > 0 &&
    process.getuid() === process.geteuid() && process.getgid() === process.getegid());
  if (typeof orderAuthority !== "function")
    throw Error("尚未核准配置目录与排序助手，停止写入");
  const proof = held ? wiring.heldProof(held,profile,helper) : orderAuthority(profile, helper);
  check(proof?.profile === profile && proof.helper === helper &&
    proof.command === "config-lock-v1" && proof.ready === true &&
    typeof proof.sha256 === "string" && /^[0-9a-f]{64}$/.test(proof.sha256));
  const dir = fs.lstatSync(profile, big);
  check(profile !== "/" && require("node:path").isAbsolute(profile) &&
    fs.realpathSync(profile) === profile && dir.isDirectory() &&
    dir.uid === BigInt(process.getuid()) && (dir.mode & 0o7777n) === 0o700n &&
    dir.dev >= 0n && dir.ino > 0n && dir.birthtimeNs > 0n && tag(dir) === proof.identity);
  fs.accessSync(profile, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  check(fs.realpathSync(helper) === helper);
  fs.accessSync(helper, fs.constants.X_OK);
  const stamp = opened(helper, (fd, s) => {
    check((s.uid === 0n || s.uid === dir.uid) && !(s.mode & 0o7022n) && s.size > 0n);
    check(createHash("sha256").update(fs.readFileSync(fd)).digest("hex") === proof.sha256);
    return fingerprint(s);
  }, stopOrder);
  // 登记替换会改变目录时间戳，不能据此把自己的写入误判成换目录。
  return { identity: tag(dir), gid: dir.gid, stamp, digest: proof.sha256 };
}

// 写前只核准入，既不占用目录也不为后续提交缓存许可。
module.exports.requireOrder = (profile) => {
  observePublisher();
  orderProof(profile);
};

module.exports.publicationOrder = function publicationOrder(profile) {
  const release = wiring.enter();
  try { return acquirePhysical(profile, release); }
  catch (error) { release(); throw error; }
};
function acquirePhysical(profile, release) {
  // 排空承诺交回登记方时让过一次执行权，取锁前不能沿用先前的观察。
  observePublisher();
  const proof = orderProof(profile);
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(profile, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let closed = false;
  function verify(held) {
    const now = orderProof(profile,held);
    check(now.identity === proof.identity && now.gid === proof.gid &&
      now.stamp === proof.stamp && now.digest === proof.digest);
    return intact();
  }
  // 宿主已在 exclusive 中，不能递归向自己取证明。此处只查原 fd 与目录实体。
  function intact() {
    check(!closed && owned(profile,true) === proof.identity);
    const s = fs.fstatSync(fd, big);
    check(s.isDirectory() && s.uid === BigInt(process.getuid()) &&
      (s.mode & 0o7777n) === 0o700n && tag(s) === proof.identity && s.gid === proof.gid);
    return s;
  }
  function close() {
    check(!closed);
    closed = true;
    try {
      fs.closeSync(fd);
    } catch (cause) {
      // 关闭失败不能按编号重关，也不能把已经提交的操作报成未进入。
      stopOrder();
      throw Error("配置目录关闭未确认，请停止写入并核对结果", { cause });
    }
  }
  try {
    check(fd > 3);
    const s = verify(), dev = String(s.dev), ino = String(s.ino);
    const nonce = require("node:crypto").randomBytes(16).toString("hex");
    const cmd = "config-lock-v1";
    const frame = (state) => Buffer.from([cmd, nonce, dev, ino, state].join(" ") + "\n");
    // 各线程只映射自己的独开引用。助手退出后仍由原打开者持有至后检结束。
    let busy;
    try {
      const r = require("node:child_process").spawnSync(helper,
        [cmd, profile, dev, ino, nonce], {
          cwd: __dirname, env: { LC_ALL: "C" }, shell: false,
          stdio: ["ignore", "pipe", "pipe", fd], maxBuffer: Infinity,
        });
      check(!r.error && Number.isSafeInteger(r.pid) && r.pid > 0 && r.signal === null &&
        Buffer.isBuffer(r.stderr) && !r.stderr.length && Buffer.isBuffer(r.stdout));
      busy = r.status === 75 && r.stdout.equals(frame("busy"));
      check(busy || (r.status === 0 && r.stdout.equals(frame("locked"))));
      verify();
    } catch (cause) {
      stopOrder();
      throw Error("配置目录锁未确认，请停止写入并核对", { cause });
    }
    if (busy) throw new OrderBusy("配置目录正被占用");
    const leave = () => {
      check(heldOrders.delete(leave));
      try { finish(); } finally { release(); }
    };
    function finish() {
      try {
        verify();
      } catch (cause) {
        stopOrder();
        closeAfter(Error("提交后目录核验失败，请停止写入并核对结果", { cause }));
      }
      close();
    };
    heldOrders.set(leave, { profile, verify, intact, identity: proof.identity, writer:randomUUID() });
    return leave;
  } catch (error) {
    closeAfter(error);
  }
  function closeAfter(error) {
    try {
      close();
    } catch (failure) {
      // 即使先收到忙帧，关错后也不能再按明确争用处理。
      throw new AggregateError([error, failure], failure.message, { cause: error });
    }
    throw error;
  }
};
