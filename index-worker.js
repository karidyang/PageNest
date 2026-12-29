const {
  parentPort,
  workerData: { root, cache, partition, epoch, registered, retire, cancelParse },
} = require("node:worker_threads");
const fs = require("node:fs"),
  { join } = require("node:path"),
  { DatabaseSync } = require("node:sqlite");
const { readText } = require("./read-text"),
  { summarize } = require("./ai-content");
const {
  hash,
  chunks,
  matches,
  normalize,
  environment,
  environmentFor,
  officeVersion,
} = require("./chunks");
const guard = require("./guard"),
  directory = require("node:path").dirname(cache);
let expected, ticket;
let verifiedManifest;
const profile = require("node:path").dirname(directory);
// 两格只属于本线程。退订不靠业务消息，关库结果也不能代替主侧的 exit。
function shared(view, type, length) {
  return view instanceof type && view.buffer instanceof SharedArrayBuffer &&
    view.length === length && !view.byteOffset && view.byteLength === view.buffer.byteLength;
}
if (!parentPort || registered !== true || !shared(epoch, Int32Array, 11) ||
    !shared(retire, Int32Array, 2) || !shared(cancelParse,Int32Array,1) || cancelParse.buffer === epoch.buffer || cancelParse.buffer === retire.buffer) throw Error("缺少独立退出槽或登记会话");

let ending = false, closingPort = false, portClosed = false, pumping, waitingStart, round, linked;
// 单调期限只约束当前同步请求及其提交，不把已完成维护的期限套给后续后台提取。
let deadline;
const timely=()=>deadline===undefined || process.hrtime.bigint()<deadline;
const limits=new WeakMap();
function fresh(generation) {
  return !ending && Atomics.load(retire, 0) === 0 && Atomics.load(retire, 1) === 0 &&
    Atomics.load(epoch, 2) >= 0 && generation === Atomics.load(epoch, 0);
}
function currentRound(generation) {
  return timely() && generation === round && (!ticket.start || Atomics.load(ticket.start, 0) >= 0) &&
    fresh(generation);
}
function fault() {
  // 不等主侧请求才报错，否则主侧可能还在等一个永远不会有的维护答。
  Atomics.store(retire, 1, -1);
  Atomics.notify(retire, 1);
  stop();
}
function stop() {
  if (ending) return;
  ending = true;
  queue.length = 0;
  // 换轮后 ticket 可以已变，仍须叫醒旧提取实际等待的那一格。
  if (waitingStart) {
    Atomics.compareExchange(waitingStart, 0, 0, -1);
    Atomics.notify(waitingStart, 0);
  }
  Atomics.notify(retire, 0);
  // 故障可发生在写段内部。先让同步栈归还两种占用，再收取在途提取及其 finally。
  queueMicrotask(() => finish().catch(fault));
}
async function finish() {
  try {
    await pumping;
  } catch {
    fault();
  }
  closeDatabase();
  closingPort = true;
  if (!portClosed) parentPort.close();
}
function closeDatabase() {
  // 初始化中止与最终收尾共用一次脱离，关闭抛错也不按旧句柄重试。
  const owned = db;
  db = undefined;
  if (owned) {
    try {
      if (owned.isTransaction !== false) fault();
      checkCache();
    } catch {
      fault();
    }
    try {
      owned.close();
      if (owned.isOpen !== false) fault();
      checkCache();
    } catch {
      fault();
    }
  }
}
async function watchStop() {
  while (!ending && Atomics.load(retire, 0) === 0) {
    const wait = Atomics.waitAsync(retire, 0, 0);
    if (wait.async) await wait.value;
  }
  if (!ending) {
    if (Atomics.load(retire, 0) !== 1) return fault();
    stop();
  }
}

function localScope() {
  // ticket 只定位原轮和登记，不能携带主侧准入结论。线程须在自身持有内独立取得事实。
  return { profile, root, partition, digest: expected, ticket, generation: round };
}
// 只有已装入的本线程能指认这套共享槽与当前连接。消息里的库名、代次和许可位不单独作证。
function localContext(scope, intent) {
  if (intent || !linked || !ticket || ticket !== scope.ticket || ticket.invalid ||
      scope.profile !== profile || scope.root !== root || scope.partition !== partition ||
      scope.digest !== expected || ticket.digest !== expected || ticket.partition !== partition ||
      (scope.generation !== undefined && scope.generation !== round) || !currentRound(round) ||
      Atomics.load(ticket.gate, 0) || Atomics.load(ticket.dispute, 0) ||
      join(profile, "index-" + partition, "content.sqlite") !== cache) throw withdrawn;
  return { key: ticket, library: ticket.library, rev: ticket.rev, digest: expected, row: ticket.row };
}
function localChoice(scope, index) {
  localContext(scope);
  const f = active.get(index.key);
  if (!db || !f || !valid(f) || index.stamp !== f.stamp) throw withdrawn;
  checkCache();
  const selected = db.prepare("SELECT stamp,error,attempt FROM files WHERE key=?").get(f.key);
  const pending = db.prepare("SELECT stamp,attempt,evidence FROM pending WHERE key=?").get(f.key);
  // 只有原同步栈能把刚落的 pending 推进到第二次提交。普通冷开不借此解释未决。
  if (index.evidence !== undefined) {
    if (!(pending ? pending.stamp === f.stamp && pending.attempt === index.attempt &&
        pending.evidence === index.evidence : selected?.stamp === f.stamp &&
        selected.attempt === index.attempt)) throw withdrawn;
  }
  checkCache();
  localContext(scope);
  return { stamp: f.stamp, selected: selected ?? null, pending: pending ?? null };
}
guard.bindWorker(module,Object.freeze({localContext,localChoice}));
// 只带键和摘要的笔记仍是活动项，能否取用正文必须另判。
function noteBody(f) {
  return typeof f.text === "string" && !!f.text.trim() && hash(f.text) === f.hash;
}
function piece(f, decision, use) {
  if (!f || !permitted() || active.get(f.key) !== f) return false;
  const r = records.get(f.key);
  // 普通模式没有受管选择的第二道核对，摘录和校验也不能只凭同键或同一尝试号放行。
  if (decision === "retain" && officeVersion(environmentFor(f)) &&
      (!f.stamp || !r || r.stamp !== f.stamp || r.unconfirmed)) return false;
  const ref = { key: f.key, stamp: f.stamp, attempt: r?.attempt ?? null };
  let used = false;
  guard.local.item(localScope(), ref, decision, mode => {
    if (!current() || !fresh(f.generation)) return;
    let transient = false;
    try {
      if (mode === "managed") {
        // 先核原连接上的选择和未决，再取正文。空行仅在本次 build 已通过授权后才有意义。
        if (!valid(f)) return;
        const row = db.prepare("SELECT stamp,error,attempt FROM files WHERE key=?").get(f.key);
        const pending = staged(f.key);
        if (decision === "build" && f.note) {
          if (r || row || pending !== undefined || f.text !== undefined) return;
          f.text = guard.noteText(root, expected, f);
          transient = true;
        }
        if (!require("./index-list.cjs").matches(decision, f, r, row, pending, hash)) return;
      }
      if (decision === "build" && f.note && !noteBody(f)) return;
      use(mode);
    } finally {
      // extract 在首个等待前已按原段落取值。不能把正文留给异步后继或仅沿用的记录。
      if (transient) delete f.text;
    }
    used = true;
  });
  return used;
}
function permitted() {
  return !!ticket && currentRound(round) && !ticket.invalid && ticket.partition === partition &&
    ticket.digest === expected && guard.indexCurrent(profile, root, ticket);
}
// 登记写方先阻止新占用再等旧段退出。临时解析和异步回执不能持有占用槽。
function protectedRun(fn) {
  if (!ticket || !fresh(round)) return;
  const gate = ticket.gate;
  if (Atomics.compareExchange(gate, 1, 0, 1) !== 0) throw Error("索引重复占用");
  try {
    if (permitted()) return fn();
  } finally {
    Atomics.store(gate, 1, 0);
    Atomics.notify(gate, 1);
  }
}
// 共享格只用于否决，过期后不归零。换轮同键的后继有自己的活动对象和票。
const receiptFlags = new WeakMap();
// 选择号在事务前推进，回滚也会变。只给同一票、同一镜像上的在建查询留一份非授权通知。
const watches = new WeakMap();
const expectedIssue = error => /^仅可按文件名搜索，请用可信软件另存为 (DOCX|XLSX)$/.test(error);
function buildStamp() {
  // 提示核验失败应撤下提示，不改变原来的事务、故障和退场路径。
  try { return guard.cacheStamp(cache); } catch { return null; }
}
function watchBuild(proof, result) {
  if (!proof || result.working !== true || !Number.isSafeInteger(proof.serial) || proof.serial <= 0 ||
      result.errors.some(e => !expectedIssue(e.error))) return;
  const image = proof.image ?? buildStamp();
  if (!image) return;
  let watch = watches.get(ticket);
  if (!watch || watch.serial !== proof.serial || watch.image !== image) {
    watch = { serial: proof.serial, image, signal: new Int32Array(new SharedArrayBuffer(36)) };
    watches.set(ticket, watch);
  }
  // 只在原连接内部核对答复，动态的普通进度位随提取结束失效，不参与摘要。
  proof.advance = { signal: watch.signal, check: hash([result, { ...proof, progress: undefined }]) };
}
function receiptFlag(owner) {
  let flag = receiptFlags.get(owner);
  if (!flag) {
    flag = new Int32Array(new SharedArrayBuffer(4));
    receiptFlags.set(owner, flag);
  }
  return flag;
}
function expireReceipts(owner) {
  const flag = receiptFlags.get(owner);
  if (!flag) return;
  Atomics.store(flag, 0, 1);
  receiptFlags.delete(owner);
}
// 早退、末检失败和异常都可能先于下一次写入。原判断只做一次，仍由原调用方分类。
function verified(f, check, failure) {
  let value;
  try {
    value = check(f, failure);
    return value;
  } finally {
    if (!value) expireReceipts(f);
  }
}
function source(f) {
  return verified(f, readSource);
}
function readSource(f) {
  const read = () => {
    if (!valid(f) || !current()) return;
    return guard.bytes(root, f);
  };
  // 事务内复核原件已处于同一同步段，不递归获取登记占用。
  const data = ticket && Atomics.load(ticket.gate, 1) ? read() : protectedRun(read);
  if (data && permitted()) return data;
}
function current() {
  if (!permitted()) return false;
  try {
    const stat = fs.lstatSync(join(root, "library.json"), { bigint: true });
    const tag = [
      expected,
      stat.dev,
      stat.ino,
      stat.size,
      stat.ctimeNs,
      stat.mode,
      stat.nlink,
    ].join(":");
    if (verifiedManifest === tag) return true;
    if (!guard.manifest(root, expected)) return false;
    verifiedManifest = tag;
    return true;
  } catch {
    return false;
  }
}
let db;
const records = new Map();
let folderId, cacheId;
function checkCache() {
  try {
    if (
      Atomics.load(epoch, 2) >= 0 &&
      guard.owned(directory, true) === folderId &&
      guard.owned(cache) === cacheId
    )
      return;
  } catch {
    // 即使下次能读到原路径，当次无法核实的连接也不能重新签发回执。
  }
  Atomics.store(epoch, 2, -1);
  throw Error("索引路径身份已变化");
}
// 撤代发生在发出写入前可以退让。已经交给 SQLite 的写入必须另做返回后核验。
const withdrawn = Symbol();
function checkWrite(generation) {
  if (!permitted() || !currentRound(generation)) throw withdrawn;
}
function confirmWrite(generation) {
  checkCache();
  if (db.isTransaction !== false || !guard.sameRegistration(profile, root, ticket) ||
      !currentRound(generation)) throw Error("索引写入结果未确认");
}
function maintenance(generation, sql) {
  checkCache();
  checkWrite(generation);
  // 建表提交和隐式提交也不能越过已生效的否决。
  guard.publishIndex(ticket, () => {
    checkCache();
    if (!currentRound(generation) || !guard.sameRegistration(profile,root,ticket)) throw withdrawn;
    if (!timely()) throw withdrawn;
    db.exec(sql);
    confirmWrite(generation);
    return true;
  });
}
let rollbackFailed = false;
function rollback() {
  // 不能把已不在事务中、回滚抛错或返回后仍有事务当作证实的忙。
  try {
    if (db.isTransaction !== true) throw Error("没有可核对的索引事务");
    db.exec("ROLLBACK");
    if (db.isTransaction !== false) throw Error("索引回滚结果未确认");
  } catch (error) {
    rollbackFailed = true;
    fault();
    throw error;
  }
  return false;
}

function initialize(generation) {
  let original;
  function inspect() {
    folderId = guard.owned(directory, true);
    checkWrite(generation);
    original=guard.owned(cache);
    if (original!==require("node:worker_threads").workerData.cacheId ||
        ["-journal","-wal","-shm"].some(t=>fs.lstatSync(cache+t,{throwIfNoEntry:false})))
      throw Error("索引主件或旁件未核实");
  }
  function open() {
    cacheId=original;
    checkCache();
    checkWrite(generation);
    db = new DatabaseSync(cache,{timeout:0,allowExtension:false});
    db.exec("PRAGMA busy_timeout=0");
    if (db.prepare("PRAGMA busy_timeout").get().timeout !== 0) throw Error("索引忙等待未禁用");
    maintenance(generation,
      "PRAGMA secure_delete=ON;PRAGMA temp_store=MEMORY;PRAGMA cache_size=-8192;PRAGMA journal_mode=DELETE",
    );
    if (fs.statSync(cache).size) {
      if (
        db.prepare("PRAGMA user_version").get().user_version !== 704 ||
        db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok"
      )
        throw Error("索引损坏");
      db.prepare("SELECT key,stamp,error,attempt FROM files LIMIT 0").all();
      db.prepare("SELECT key,loc,body,meta,attempt FROM chunks LIMIT 0").all();
      db.prepare("SELECT key,stamp,attempt,evidence FROM pending LIMIT 0").all();
      if (db.prepare("SELECT 1 FROM files WHERE length(attempt)<>64 OR attempt IS NULL LIMIT 1").get() ||
          db.prepare("SELECT 1 FROM chunks c LEFT JOIN files f ON c.key=f.key AND c.attempt=f.attempt WHERE f.key IS NULL LIMIT 1").get())
        throw Error("未确认的索引格式");
      maintenance(generation, "INSERT INTO search(search) VALUES('integrity-check')");
    } else {
      checkWrite(generation);
      db.exec(`BEGIN;
 CREATE TABLE pending(key TEXT PRIMARY KEY,stamp TEXT NOT NULL,attempt TEXT NOT NULL,evidence TEXT NOT NULL);
 CREATE TABLE files(key TEXT PRIMARY KEY,stamp TEXT,error TEXT,attempt TEXT NOT NULL);
 CREATE TABLE chunks(key TEXT,loc TEXT,body TEXT,meta TEXT,attempt TEXT NOT NULL);
 CREATE INDEX owner ON chunks(key);
 CREATE VIRTUAL TABLE search USING fts5(body,tokenize='trigram');
 INSERT INTO search(search,rank) VALUES('secure-delete',1);
 PRAGMA user_version=704`);
      // 建表也有独立提交点，撤代时必须还能回滚未提交的表。
      maintenance(generation, "COMMIT");
    }
  }
  inspect();
  open();
  // 只公布本连接的目录与主件实体，不绑定会随正常写入变化的大小和时间。
  checkCache();
  new Uint8Array(epoch.buffer, 12).set(
    Buffer.from(hash([folderId, cacheId]), "hex"),
  );
  if (Atomics.compareExchange(epoch, 2, 0, 1) !== 0) throw Error("索引身份已失效");
}
// 私有试验只恢复已确认的选择。未决列只用于阻止自动重提，绝不取回正文进行补认。
function recoverChoices() {
  records.clear();
  for (const r of db.prepare("SELECT * FROM files").all()) records.set(r.key, r);
  for (const r of db.prepare("SELECT key,stamp,attempt FROM pending").all()) {
    const prev = records.get(r.key);
    if (prev && prev.stamp !== r.stamp) throw Error("候选版本异常");
    if (prev && !prev.error) prev.pendingId = r.attempt;
    else records.set(r.key, {
      stamp: r.stamp, attempt: prev?.attempt, pendingId: r.attempt,
      unconfirmed: true, error: "索引尚未确认，请手动重试",
    });
  }
}
function selected(key) {
  return db.prepare("SELECT attempt FROM files WHERE key=?").get(key)?.attempt;
}
function staged(key) {
  return db.prepare("SELECT attempt FROM pending WHERE key=?").get(key)?.attempt;
}
// 删除和回收欠账同事务提交，崩溃或磁盘不足后必须先完成回收，才可恢复检索。
// application_id 属于本应用私有 SQLite 文件，不改变原表结构或 user_version。
function compact(generation) {
  const state = db.prepare("PRAGMA application_id").get().application_id;
  if (!state) return;
  if (state !== 1) throw Error("索引维护状态异常");
  maintenance(generation, "INSERT INTO search(search) VALUES('optimize')");
  maintenance(generation, "VACUUM");
  // 旧版 chunks 使用隐式 rowid，VACUUM 后必须仍和 FTS 一一对应。
  if (
    db
      .prepare(
        "SELECT EXISTS(SELECT rowid FROM chunks EXCEPT SELECT rowid FROM search) OR EXISTS(SELECT rowid FROM search EXCEPT SELECT rowid FROM chunks) AS mismatch",
      )
      .get().mismatch
  )
    throw Error("全文索引与正文不一致");
  maintenance(generation, "PRAGMA application_id=0");
}
let active = new Map(),
  queue = [];
let refreshing = new Set();
// 本次读取被撤回不等于旧选择作废。提示只跟活动对象走，不能污染同键后继或持久选择。
const readRevoked = Symbol(), interruptedRefresh = new WeakSet();
// 保旧时不能改写选择的错误列。只记本轮活动对象，换轮同键也不继承失败。
const refreshFailures = new WeakMap();
// 单泵出队后只在等开门或等提取时仍能产出本件。按对象认领，不能借同键旧轮续等。
let inFlight;
function stamp(f, oldOffice) {
  try {
    const version = environmentFor(f), identity = [];
    const digest = env => hash([partition, f.docId, f.hash, f.name, env, ...identity]);
    if (f.note) return digest(version);
    const dir = join(root, "files", f.key),
      path = join(dir, f.name);
    for (const d of [root, join(root, "files"), dir]) {
      const s = fs.lstatSync(d, { bigint: true });
      if (!s.isDirectory()) return "";
      identity.push(String(s.dev), String(s.ino));
    }
    const stat = fs.lstatSync(path, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && Number(stat.size) === f.size) {
      fs.accessSync(path, fs.constants.R_OK);
      identity.push(String(stat.ino), String(stat.ctimeNs), String(stat.mode));
      if (oldOffice && officeVersion(version)) {
        // 同一次实体核验只反推旧戳来阻止未决重放，绝不能拿它作现行选择或授权。
        oldOffice.set(f.key, digest(environment));
      }
      return digest(version);
    }
  } catch (e) {
    // 无法取得身份与已确认缺失或拒权必须分开，避免一次设备故障销毁完整代。
    if (uncertainRead(e)) return null;
  }
  return "";
}
function uncertainRead(e) {
  return (
    !!e?.code &&
    !["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(e.code)
  );
}
function authorized(f, failure) {
  return verified(f, mayRead, failure);
}
function mayRead(f, failure) {
  try {
    if (!valid(f, failure)) return false;
    if (!current()) {
      // 清单核验只返回布尔值，不能据一次失败认定附件失效。
      if (failure) failure.io = true;
      return false;
    }
    if (!f.note && !source(f)) return false;
    return valid(f, failure);
  } catch (e) {
    // 只有发布方需要区分整读故障与确证失效。所有调用者在异常时仍拒绝授权。
    if (failure && uncertainRead(e)) failure.io = true;
    return false;
  }
}
function valid(f, failure) {
  return verified(f, sameStamp, failure);
}
function sameStamp(f, failure) {
  if (!(
    !!f &&
    f.generation === Atomics.load(epoch, 0) &&
    !!f.stamp &&
    active.get(f.key)?.stamp === f.stamp
  ))
    return false;
  const actual = stamp(f);
  if (actual === null && failure) failure.io = true;
  return actual === f.stamp;
}
function remove(key, obsolete = true) {
  if (obsolete) db.exec("PRAGMA application_id=1");
  db.prepare(
    "DELETE FROM search WHERE rowid IN (SELECT rowid FROM chunks WHERE key=?)",
  ).run(key);
  db.prepare("DELETE FROM chunks WHERE key=?").run(key);
  db.prepare("DELETE FROM files WHERE key=?").run(key);
}
// 一个线程只执行一个同步写段。先占用再验代，主进程先撤代再看占用，
// 撤代后才到达的旧任务即使看见空闲也不能写。占用归零不代表回收已全部完成。
function writing(generation, fn) {
  return protectedRun(() => writeCurrent(generation, fn));
}
function writeCurrent(generation, fn) {
  if (!fresh(generation)) return false;
  if (Atomics.compareExchange(epoch, 1, 0, 1) !== 0) {
    fault();
    throw Error("索引维护未完成");
  }
  try {
    // 原连接的所有 SQL 写均在此同步段内。失败或回滚也不可复用前一份选择。
    if (Atomics.add(ticket.choices, 0, 1) === 0x7fffffff) throw Error("选择代次已用尽");
    checkWrite(generation);
    if (!db) {
      if (!current()) {
        checkWrite(generation);
        throw Error("资料库版本变化");
      }
      guard.requireOrder(profile);
      guard.local.use(localScope(), () => initialize(generation));
    }
    checkCache();
    checkWrite(generation);
    const result = fn();
    if (db.isTransaction !== false) throw Error("索引事务未收尾");
    return result;
  } catch (error) {
    ticket.invalid = true;
    if (error !== withdrawn) fault();
    try {
      // 初始化未完成的连接不能交给后继轮次。回滚已经失败时不做第二次尝试。
      if (db && !rollbackFailed && db.isTransaction !== false) rollback();
      if (db) checkCache();
    } catch (cleanup) {
      fault();
      throw cleanup;
    } finally {
      if (!ending && Atomics.load(epoch, 2) === 0) closeDatabase();
    }
    if (error === withdrawn && !ending) return false;
    throw error;
  } finally {
    Atomics.store(epoch, 1, Atomics.load(retire, 1) < 0 ? -1 : 0);
    Atomics.notify(epoch, 1);
  }
}
function commit(generation, key, validate) {
  checkWrite(generation);
  let leave;
  try {
    leave = guard.publicationOrder(profile);
    if (typeof leave !== "function") throw Error("配置目录持有结果未确认");
  } catch (e) {
    ticket.invalid = true;
    if (guard.orderBusy(e) !== true || ending) throw e;
    // 只有完整忙帧和正常等退才允许在尚未发出 COMMIT 时按争用回滚。
    return rollback();
  }
  let issued = false, confirmed, failure;
  function unconfirmed() {
    guard.failPublication();
    fault();
    ticket.invalid = true;
    // 不能等关引用返回才留证，也不能用后来的关错覆盖原争议。
    if (issued && key && !Atomics.load(ticket.dispute, 0)) {
      const digest = Buffer.from(hash(key), "hex");
      if (digest.length !== 32) throw Error("争议摘要不完整");
      ticket.dispute.set(digest, 1);
      Atomics.store(ticket.dispute, 0, 1);
    }
  }
  try {
    try {
      confirmed = guard.local.during(leave, () => guard.local.use(localScope(), () => {
        // 已在本次 COMMIT 的目录顺序内；验证本栈的实际参数，不接受上一次检查的布尔值。
        if (validate && !validate()) return rollback();
        return commitOrdered(generation, () => { issued = true; });
      }));
    } catch (error) {
      failure = error;
      unconfirmed();
      throw error;
    } finally {
      try { leave(); }
      catch (error) {
        // 失锁后的退持也会失败，不能覆盖先发的忙或提交争议。
        if (failure) throw new AggregateError([failure,error], "提交与退持均未确认", {cause:failure});
        throw error;
      }
    }
    if (issued && !currentRound(generation)) throw Error("关闭前后提交结果未确认");
    if (!confirmed) ticket.invalid = true;
    return confirmed;
  } catch (error) {
    unconfirmed();
    throw error;
  }
}
function commitOrdered(generation, issuing) {
  checkCache();
  if (!current()) {
    if (permitted()) throw Error("资料库版本变化");
    return rollback();
  }
  if (db.isTransaction !== true) throw Error("索引事务缺失");
  // 最后一次读不能撤回已经发出的 COMMIT。跨过撤代的返回也不能当作确认。
  if (!currentRound(generation)) return rollback();
  // 原目录锁不移交。否决与此处共用同一个非阻塞顺序域，失败不得改投旧事务。
  return guard.publishIndex(ticket, () => {
    checkCache();
    if (!currentRound(generation) || !guard.sameRegistration(profile,root,ticket)) return rollback();
    if (!db.isTransaction || db.prepare("PRAGMA busy_timeout").get().timeout !== 0)
      throw Error("索引提交前提已变化");
    if (!timely()) return rollback();
    issuing();
    db.exec("COMMIT");
    confirmWrite(generation);
    return true;
  });
}
function reconcile(files, retry, reset, generation) {
  const ready = writing(generation, () => {
    // 用当前主清单复核完整活动集，禁止减少未决项或把已接管库的重开升级为 reset。
    const managed = guard.local.use(localScope(), mode => {
      if (mode === "managed" && (reset || files.some(f => f.text !== undefined))) throw withdrawn;
      try {
        guard.completeList(root, expected, files);
      } catch (error) {
        // 描述符不合整单时不进入删改；不能吞掉真实存储、授权或关闭故障。
        if (error instanceof guard.IndexListMismatch) throw withdrawn;
        throw error;
      }
      compact(generation);
      return mode === "managed";
    });
    const removed = [], oldOffice = new Map();
    active = new Map(
      files.map((f) => [f.key, { ...f, generation, stamp: stamp(f, oldOffice) }]),
    );
    refreshing = new Set();
    checkWrite(generation);
    db.exec("BEGIN");
    recoverChoices();
    for (const [key, r] of records) {
      if (!currentRound(generation)) throw withdrawn;
      if (managed && active.has(key)) {
        // 留住全部旧选择及未决。不可读、失配和部分结果均等待原复核流程，不删、不重放。
        if (r.pendingId || r.error || r.unconfirmed || r.stamp !== active.get(key).stamp ||
            !piece(active.get(key), "retain", () => {})) {
          records.set(key, { ...r, unconfirmed: true, error: r.error || "索引待核对" });
        }
        continue;
      }
      const item = active.get(key);
      const requested = reset || (retry && r.error &&
        !/超过|不支持|不符|另存|损坏|密码|禁止复制/.test(r.error));
      const unknown = item?.stamp === null && officeVersion(environmentFor(item));
      if ((r.pendingId || r.error || r.unconfirmed) &&
          (unknown || (!requested && oldOffice.has(key) && oldOffice.get(key) === r.stamp))) {
        // 仅分版或暂时读不明不能把未决和部分结果删成自动补建的空缺。确证撤销仍走原流程。
        records.set(key, { ...r, unconfirmed: true, error: r.error || "索引待核对" });
        continue;
      }
      if (item?.note && item.text === undefined) {
        // 未交正文不等于删除或显式重算。旧版不能展示，原选择和未决留给后续核对。
        if (item.stamp !== r.stamp || r.pendingId)
          records.set(key, { ...r, unconfirmed: true, error: r.error || "索引待核对" });
        continue;
      }
      if (active.get(key)?.stamp === null && !(r.retained ?? r).error) {
        records.set(key, {
          stamp: r.stamp,
          error: "附件读取失败，请重试",
          retained: r.retained ?? r,
        });
        continue;
      }
      if (!active.has(key) || active.get(key).stamp !== r.stamp) {
        remove(key);
        db.prepare("DELETE FROM pending WHERE key=?").run(key);
        removed.push(key);
      } else if (requested) refreshing.add(key);
    }
    if (!commit(generation, undefined, () => guard.completeList(root, expected, files))) return false;
    for (const key of removed) records.delete(key);
    guard.local.use(localScope(), () => compact(generation));
    return true;
  });
  if (!ready || !permitted() || !fresh(generation)) return false;
  queue = [...active.values()].filter(
    (f) => (!records.has(f.key) || refreshing.has(f.key)) && piece(f, "build", () => {}),
  );
  if (!pumping) runPump();
  return true;
}
function excerpt(key, budget) {
  const f = active.get(key);
  const record = records.get(key);
  if (!record || record.unconfirmed || !record.attempt || selected(key) !== record.attempt)
    return { failed: true, error: "索引尚未确认" };
  // 拒绝未决和失权后才能整读原件，不能借摘录触发直接重读。
  if (!f || !authorized(f) || f.note) return { failed: true, error: "附件已变化" };
  if (record.error) return { error: record.error };
  const parts = db
    .prepare("SELECT meta,body FROM chunks WHERE key=? AND attempt=? ORDER BY rowid")
    .all(key, record.attempt);
  const parsed = parts.map((r) => ({ ...JSON.parse(r.meta), text: r.body }));
  const version = environmentFor(f);
  // 不能把新选择号下混入的旧块送给摘录，也不能只交付其余块。
  if (officeVersion(version) && parsed.some(p => p.environment !== version))
    return { failed: true, error: "索引版本待核对" };
  return summarize(parsed, budget);
}
async function extract(f, live) {
  if (!valid(f)) return { error: "附件缺失或权限变化" };
  if (f.note) {
    // 此处仍在本轮 piece 的同步持有内。正文缺失、错版或撤代只放弃本件，不能生成空白代。
    if (!noteBody(f) || active.get(f.key) !== f || !current() ||
        Atomics.load(ticket.dispute, 0) || !live()) return withdrawn;
    return {
      parts: f.text.split(/\r\n?|\n/).map((text, i) => ({
        source: "text",
        paragraph: i + 1,
        loc: "正文",
        text,
      })),
    };
  }
  if (f.size > 64000000) return { error: "文件超过 64 MB，请拆分" };
  const owner = ticket, data = source(f);
  const same = () => ticket === owner && active.get(f.key) === f &&
    guard.owned(directory, true) === folderId && current() && valid(f) &&
    !Atomics.load(owner.dispute, 0) && live();
  if (!data || !same()) return withdrawn;
  // 与 read-text.js:235 保持一致：在通过 valid/source 原件身份与 SHA-256 核验后，
  // 对非受支持扩展名（含 .DS_Store 及无扩展名附件）直接返回暂不支持该格式，避免以空扩展名调用 parseTemporary 触发临时件参数异常。
  const ext = require("node:path").extname(f.name).slice(1).toLowerCase();
  if (!/^(pdf|jpe?g|png|docx?|xlsx?|txt|md|markdown)$/.test(ext))
    return { error: "暂不支持该格式" };
  // 异步取票前退出原持有。主侧只接受本线程的专用一次性回复端口。
  return parseTemporary(f,data,live,async (path,verify)=>{
    if (!same()) return withdrawn;
    // 每个任务只接受自己这代的取消。退件端口仍由原线程持有，不能借撤代提前宣告关库。
    const control = new AbortController(), generation=f.generation;
    const cancel = () => control.abort();
    let finished=false;
    const observe=()=>{
      if (finished) return;
      if (!fresh(generation) || Atomics.load(cancelParse,0)!==generation) return cancel();
      const wait=Atomics.waitAsync(cancelParse,0,generation);
      if (wait.async) wait.value.then(observe,cancel); else cancel();
    };
    observe();
    const result = await readText(f, () => path, control.signal, start => {
      if (control.signal.aborted || Atomics.load(cancelParse,0)!==generation || owner !== ticket || !live()) return false;
      const use = () => piece(f, "build", () => {
        verify();
        if (same()) start();
      });
      return Atomics.load(owner.gate, 1) ? use() : protectedRun(use);
    },guard.orderTurn).finally(()=>{finished=true; Atomics.notify(cancelParse,0);});
    return result.authorizationLost ? readRevoked : result;
  });
}
function askInventory(message) {
  const {port1,port2}=new (require("node:worker_threads").MessageChannel)();
  return new Promise((resolve,reject)=>{
    port1.once("message",resolve);
    port1.once("messageerror",reject);
    port1.once("close",()=>reject(Error("临时票通道已关闭")));
    parentPort.postMessage({...message,port:port2,inventory:true},[port2]);
  }).finally(()=>port1.close());
}
async function parseTemporary(f,bytes,live,use) {
  await guard.orderTurn();
  if (!live() || !current()) return withdrawn;
  const reply=await askInventory({bytes,generation:round,extension:require("node:path").extname(f.name).slice(1)});
  if (!reply) return withdrawn;
  const {ref,initial}=reply,P=require("./private.cjs"),path=join(directory,ref.name);
  const verify=()=>{
    if (guard.owned(path)!==ref.id || P.stamp(P.check(P.stat(path),false))!==initial)
      throw Error("解析临时件换件");
  };
  try {
    await guard.orderTurn();
    verify(); const result=await use(path,verify); verify(); return result;
  }
  finally { if (await askInventory({retireParse:ref.instance})!==true) throw Error("临时件未退役"); }
}
function runPump() {
  pumping = pump().catch(fault).finally(() => {
    pumping = undefined;
    // 旧轮已退循环但承诺尚未结算时，后继清单可能已经替换队列。
    if (!ending && queue.length && !ticket?.invalid && fresh(round)) runPump();
  });
}
async function pump() {
  while (!ending && queue.length && !Atomics.load(retire, 0)) {
    // 未取得本地轮次前保留队首。换代时只能处理新清单，不能消费旧键。
    const first=queue[0], currentTicket=ticket;
    try { await guard.orderTurn(); }
    catch (error) {
      if (!guard.localYield(error)) throw error;
      if (currentTicket === ticket && queue[0] === first) {
        ticket.invalid=true;
        parentPort.postMessage({ unavailable:true, generation:round });
      }
      return;
    }
    if (ending || first !== queue[0] || ticket !== currentTicket || !fresh(first.generation)) {
      if (first === queue[0] && currentTicket === ticket) queue.shift();
      continue;
    }
    const f = queue.shift(),
      key = f.key,
      owner = ticket;
    if (records.has(key) && !refreshing.has(key)) continue;
    // 同件、同印记也可能属于后继轮次。旧异步操作只能收尾，不能修改新票。
    let cancelled = false;
    const live = () => !cancelled && owner === ticket && fresh(f.generation) && permitted();
    if (!fresh(f.generation)) continue;
    const start = owner.start;
    if (start) {
      inFlight = f;
      waitingStart = start;
      try {
        const until=limits.get(owner);
        while (Atomics.load(start,0)===0 && process.hrtime.bigint()<until) {
          const remaining=Number(until-process.hrtime.bigint())/1000000;
          if (remaining<=0) break;
          const wait=Atomics.waitAsync(start,0,0,Math.ceil(remaining));
          if (wait.async) await wait.value;
        }
        if (Atomics.load(start,0)===0) {
          Atomics.compareExchange(start, 0, 0, -1);
          owner.invalid = true;
          continue;
        }
        // 交接到下一同步段之前，最后一个键也必须始终可见，不能提前报告队列空闲。
        await guard.orderTurn();
      } finally {
        inFlight = undefined;
        waitingStart = undefined;
      }
      if (!live() || Atomics.load(start, 0) !== 1) continue;
    }
    // staged 的拒绝可能来自临时件核验、清理或关闭。只有明确返回的附件错误可按件处理。
    let task;
    // 只在本同步段发起提取。异步期间不占登记门和目录顺序，返回后重新验本件。
    try {
      if (!protectedRun(() => piece(f, "build", () => { task = extract(f, live); }))) continue;
    } catch (error) {
      // 发起段离开失败后只允许回收已发起的资源，不能再用新持有续读。
      cancelled = true;
      if (task) await task;
      throw error;
    }
    const prior = records.get(key);
    let parsed;
    inFlight = f;
    try {
      parsed = await task;
      await guard.orderTurn();
    } finally {
      // 超时保旧也会结束在途状态。原任务迟退时，不能撤销已经换入的后继票。
      expireReceipts(owner);
      inFlight = undefined;
    }
    if (parsed === readRevoked) {
      // 单泵已交回本件，只有原轮仍持有同一选择才可结束刷新。不能补读、改写或确认未决。
      if (prior && refreshing.has(key) && live() && active.get(key) === f &&
          records.get(key) === prior && prior.stamp === f.stamp && piece(f, "build", () => {}) &&
          !queue.some(next => next.key === key) && refreshing.delete(key))
        interruptedRefresh.add(f);
      continue;
    }
    if (!live() || parsed === withdrawn || active.get(key) !== f ||
        !piece(f, "build", () => {})) continue;
    const { parts = [], error } = parsed;
    // 首建、旧错和未决另有判断。只报告同一完整选择本轮未更新，不推断旧件仍可读。
    const notUpdated = message => {
      if (prior && !prior.error && !prior.unconfirmed && !prior.pendingId &&
          prior.stamp === f.stamp && records.get(key) === prior && refreshing.has(key))
        refreshFailures.set(f, message);
    };
    const unchecked = "本次刷新未通过原件核验，索引未更新。请核对原件和读取权限。";
    // 解析期间已换件或失权的结果整件作废，不能用这份产物去换掉旧记录。
    if (ticket && f.stamp && !valid(f)) {
      notUpdated(unchecked);
      refreshing.delete(key);
      continue;
    }
    const size = parts.reduce((n, p) => n + p.text.length + p.loc.length, 0);
    // 仅剩缺区标记时也应显示重试原因，不与普通空白文件混淆。
    const partial = parts.some((p) => p.partial);
    const failure = {};
    const reason = !valid(f, failure)
      ? "权限或身份变化"
      : error ||
        (size > 1500000
          ? "正文超过上限"
          : !partial && !parts.some((p) => p.text.trim())
            ? "未识别到文字"
            : "");
    // 空标记不会进入正文。只有识别器明确报缺的 PDF 页才能作为重试依据。
    const pdfIssue = !reason && partial && pdfAttachment(f);
    const pages = new Set();
    if (pdfIssue)
      for (const p of parts)
        if (
          p.partial === true &&
          p.text === "" &&
          p.source === "ocr" &&
          p.box == null &&
          pdfPage(p.page)
        )
          pages.add(p.page);
    const rows = reason
      ? []
      : chunks(
          f,
          parts.filter((p) => p.text.trim()),
          partition,
        );
    const record = records.get(key);
    const previous = record?.retained ?? record;
    // 完整代在重建期间仍可核验，部分结果不得覆盖完整代。
    if (
      previous &&
      !previous.error &&
      (reason || partial) &&
      (valid(f, failure) || failure.io)
    ) {
      if (failure.io) {
        active.set(key, { ...f, stamp: "" });
        records.set(key, {
          stamp: previous.stamp,
          error: "附件读取失败，请重试",
          retained: previous,
        });
      } else if (record.retained && authorized(f)) records.set(key, previous);
      // 超时有读者的结构化证据。其余未完成不回传异常原文，也不把缺区说成已发布。
      notUpdated(parsed.sourceUnknown === "timeout"
        ? "本次刷新解析超时，索引未更新。"
        : "本次刷新未完成，索引未更新。");
      refreshing.delete(key);
      continue;
    }
    const watch = watches.get(owner);
    watches.delete(owner);
    const watched = watch && watch.serial === Atomics.load(owner.choices, 0) &&
      watch.image === buildStamp();
    const committed = writing(f.generation, () => {
      // 首次提交只持久化不可选的尝试。外部换登记即便越过末检也不会替换已有选择。
      if (!ticket || !live()) return;
      const issue = reason || (partial ? partialMessage(pages) : "");
      // 新尝试即便正文相同也不能复用旧号。只持久化非敏感键、版本和不可逆摘要。
      const attempt = hash(require("node:crypto").randomUUID());
      const snapshot = () => rows.map(({ text, meta }) =>
        [meta.loc, text, JSON.stringify(meta), normalize(text)]);
      // 把实际 SQL 参数及其顺序与本次授权上下文一起核验，避免仅凭旧摘要发布已变内容。
      const proof = (values) => hash([
        "item-v704", attempt, previous?.attempt ?? null, previous?.pendingId ?? null,
        partition, ticket.partition, ticket.identity, ticket.registry, ticket.digest,
        expected, f.generation, key, f.stamp, f.hash, environmentFor(f), issue, values,
      ]);
      const evidence = proof(snapshot());
      let inserted = false, managed;
      if (!piece(f, "build", mode => {
        managed = mode === "managed";
        if (!authorized(f)) return notUpdated(unchecked);
        checkWrite(f.generation);
        db.exec("BEGIN");
        if (selected(key) !== previous?.attempt || staged(key) !== previous?.pendingId) {
          rollback();
          return;
        }
        db.prepare("INSERT INTO pending VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET stamp=excluded.stamp, attempt=excluded.attempt, evidence=excluded.evidence")
          .run(key, f.stamp, attempt, evidence);
        inserted = true;
      }) || !inserted) return;
      // 只在本件经 build 且实插一行的同步调用内存在；核本次数据库参数后才可再读原件。
      // 选择、未决和参数核对也会短路。只认本次原件复核明确返回的拒绝。
      let sourceRejected = false;
      const validAttempt = () => owner === ticket && active.get(key) === f && live() &&
        currentRound(f.generation) && proof(snapshot()) === evidence &&
        guard.local.flight(localScope(), { key, stamp: f.stamp, attempt, evidence }, () => {
          const ok = authorized(f);
          sourceRejected = ok === false;
          return ok;
        });
      // 仅在排序外收尾时沿用普通刷新提示。未决仍不可选，失效票不能借提示恢复。
      const reportRejection = () => {
        if (sourceRejected && managed === false && !f.note && owner === ticket &&
            !ticket.invalid && currentRound(f.generation) && active.get(key) === f &&
            !Atomics.load(ticket.dispute, 0) && !Atomics.load(ticket.gate, 0))
          notUpdated(unchecked);
      };
      const pendingHere = () => selected(key) === previous?.attempt &&
        !!db.prepare("SELECT 1 FROM pending WHERE key=? AND stamp=? AND attempt=? AND evidence=?")
          .get(key, f.stamp, attempt, evidence) && validAttempt();
      if (!commit(f.generation, undefined, pendingHere)) return;
      // 首次提交后的 pending 不能再走冷开 build。仅允许同一同步栈的本次原参数推进一次。
      if (!guard.local.use(localScope(), pendingHere)) return reportRejection();
      checkWrite(f.generation);
      db.exec("BEGIN");
      // 重新从当前内存取值。核后只绑定这一组原始标量，避免再次读取可变对象。
      const values = snapshot();
      const checked = proof(values);
      if (checked !== evidence || selected(key) !== previous?.attempt ||
          db.prepare("DELETE FROM pending WHERE key=? AND stamp=? AND attempt=? AND evidence=?")
            .run(key, f.stamp, attempt, checked).changes !== 1) {
        return rollback();
      }
      // 同一仍有效的完整代只是在原事务内换新，避免全库重建时逐件 VACUUM。
      if (previous) remove(key, !valid(f));
      const insert = db.prepare("INSERT INTO chunks VALUES(?,?,?,?,?)"),
        fts = db.prepare("INSERT INTO search(rowid,body) VALUES(?,?)");
      for (const [loc, text, metadata, normalized] of values) {
        if (!currentRound(f.generation)) throw withdrawn;
        const id = insert.run(
          key,
          loc,
          text,
          metadata, attempt,
        ).lastInsertRowid;
        fts.run(id, normalized);
      }
      // 旧库只有可读错误列。页号随同一代事务提交，避免重开后从命中位置猜测。
      db.prepare("INSERT INTO files VALUES(?,?,?,?)").run(key, f.stamp, issue, attempt);
      const choiceHere = () => selected(key) === attempt && staged(key) === undefined &&
        proof(values) === evidence && validAttempt();
      if (!choiceHere()) {
        // 回滚选择后磁盘只剩未决和原选择，不能再补写状态覆盖前代。
        const result = rollback();
        reportRejection();
        return result;
      }
      // 最终选择与首次未决、维护共用 commit 内的排序，防止登记在末检后抢先生效。
      if (!commit(f.generation, key, choiceHere)) return;
      if (previous) guard.local.use(localScope(), () => compact(f.generation));
      refreshing.delete(key);
      records.set(key, { stamp: f.stamp, error: issue, attempt,
        unconfirmed: managed && !!issue });
      return !issue || expectedIssue(issue);
    });
    // 两次提交和原持有均已退出。先发布末戳，最后才公布一次推进，任何未决都不发通知。
    if (watched && committed === true && owner === ticket && !owner.invalid && fresh(f.generation) &&
        !Atomics.load(owner.dispute, 0) && Atomics.load(owner.choices, 0) === watch.serial + 1) {
      const image = buildStamp();
      if (!image) continue;
      new Uint8Array(watch.signal.buffer, 4).set(Buffer.from(image, "hex"));
      Atomics.store(watch.signal, 0, watch.serial + 1);
    }
  }
}
function query(q) {
  const failed = { failed: true, hits: [], errors: [], done: 0, total: 0 };
  const generation = Atomics.load(epoch, 0);
  if (!current()) return failed;
  const hits = [],
    errors = [],
    pending = new Map(),
    checked = new Map();
  for (const [key, f] of active)
    if (f.note && f.text === undefined && !records.has(key) && !queue.includes(f))
      errors.push({ key, error: "笔记正文待核对" });
  for (const [key, r] of records) {
    if (!r.error) continue;
    const f = active.get(key);
    if (r.unconfirmed) {
      errors.push({ key, error: r.error });
      continue;
    }
    const message = partialMessage();
    const annotated = r.error.startsWith(message + "（缺区页：");
    if (!annotated && (r.error !== message || !pdfAttachment(f))) {
      errors.push({ key, error: r.error });
      continue;
    }
    // 旧记录无法区分全缺和部分完成，按同代实际入库块判断。
    const partial = !!db
      .prepare("SELECT 1 FROM chunks WHERE key=? LIMIT 1")
      .get(key);
    const issue = { key, error: message, partial };
    const match = /^（缺区页：([1-9]\d{0,2}(?:、[1-9]\d{0,2}){0,99})）$/.exec(
      r.error.slice(message.length),
    );
    const pages = match?.[1].split("、").map(Number);
    if (pages?.every((n, i) => pdfPage(n) && (!i || n > pages[i - 1])))
      issue.missingPages = pages;
    pending.set(key, issue);
  }
  if (q && !q.includes("\0")) {
    q = normalize(q);
    const long = [...q].length >= 3;
    const rows = db
      .prepare(
        "SELECT rowid,key,attempt FROM chunks" +
          (long
            ? " WHERE rowid IN (SELECT rowid FROM search WHERE search MATCH ?)"
            : ""),
      )
      .iterate(...(long ? ['"' + q.replaceAll('"', '""') + '"'] : []));
    const chunk = db.prepare("SELECT body,meta FROM chunks WHERE rowid=? AND key=? AND attempt=?");
    for (const { rowid, key, attempt } of rows) {
      if (records.get(key)?.unconfirmed || records.get(key)?.attempt !== attempt) continue;
      const f = active.get(key);
      if (!piece(f, "retain", () => {
        // 候选行号不代表正文可读。核本件选择后才取正文，交付前仍须复核。
        if (!checked.has(key)) checked.set(key, f.note ? valid(f) : authorized(f));
        if (!checked.get(key)) return;
        const { body, meta } = chunk.get(rowid, key, attempt);
        if (!normalize(body).includes(q)) return;
        const data = JSON.parse(meta);
        const version = environmentFor(f);
        if (officeVersion(version) && data?.environment !== version) {
          // 标记整件，末检一并撤回此前已收集的同件命中和展开依据。
          checked.set(key, false);
          return;
        }
        for (const m of matches(body, q)) hits.push({ key, ...data, ...m });
      })) checked.set(key, false);
    }
    hits.sort(
      (a, b) =>
        a.docId - b.docId ||
        a.key.localeCompare(b.key) ||
        a.order - b.order ||
        a.range[0] - b.range[0],
    );
  }
  // 后一件的整读期间前件可能已经换件。到返回前再核同代关系、分区与权限，
  // 同时撤下该件的正文和缺区提示，其他仍有效的对象继续可查。
  const rejected = new Set();
  for (const key of new Set([...pending.keys(), ...checked.keys()])) {
    const f = active.get(key);
    if (
      checked.get(key) === false ||
      (pending.has(key) && !pdfAttachment(f)) ||
      !valid(f) ||
      records.get(key)?.stamp !== f.stamp
    ) {
      rejected.add(key);
      errors.push({ key, error: "附件已变化，请重建" });
    } else if (pending.has(key)) errors.push(pending.get(key));
  }
  // done 只计已收尾的记录。原错误和当前失权优先，旧代能否命中仍由原授权链决定。
  for (const [key, f] of active) {
    const failure = refreshFailures.get(f);
    if (!(failure || interruptedRefresh.has(f)) || records.get(key)?.error || rejected.has(key)) continue;
    if (failure) errors.push({ key, error: failure });
    else
      // 刷新中断并不代表旧代可读或没有索引，页面不能从错误文案猜测。
      errors.push({ key, error: "本次刷新读取已中断，未更新索引，请核对权限后重建", refreshInterrupted: true });
  }
  const visible = rejected.size
    ? hits.filter((h) => !rejected.has(h.key))
    : hits;
  if (!current() || generation !== Atomics.load(epoch, 0)) return failed;
  // 待核项也会留下进度缺口。只认本轮活动对象，旧轮同键的收尾不能让页面继续追问。
  const inRound = f => f?.generation === generation && active.get(f.key) === f;
  return {
    working: inRound(inFlight) || queue.some(inRound),
    hits: visible,
    errors,
    done: [...records].filter(([k,r]) => !r.unconfirmed && !refreshing.has(k)).length,
    total: active.size,
  };
}
function partialMessage(pages) {
  const message = "部分完成，位置或区域缺失，请重试";
  return pages?.size
    ? message +
        "（缺区页：" +
        [...pages].sort((a, b) => a - b).join("、") +
        "）"
    : message;
}
function pdfAttachment(f) {
  return !!f && !f.note && /\.pdf$/i.test(f.name);
}
function pdfPage(page) {
  // 与原生 PDF 读取上限保持一致，拒绝字符串和越界页号。
  return Number.isInteger(page) && page >= 1 && page <= 100;
}
// 凭据仅用于本次线程应答。绑定已验代与实际对象，不把正文或票据写入索引。
function receipt(id, nonce, result, key) {
  if (result.failed || result.pending) return null;
  try {
    const sources = [];
    const keys = key
      ? new Set([key])
      : new Set([
          ...result.hits.map((h) => h.key),
          ...result.errors
            .filter((e) => e.partial !== undefined)
            .map((e) => e.key),
        ]);
    for (const k of keys) {
      const f = active.get(k);
      if (!f) return null;
      const { docId, name, hash, note, size } = f;
      let identity;
      try {
        if (!note) identity = guard.sourceIdentity(root, k, name);
        if (!valid(f)) identity = null;
      } catch {
        expireReceipts(f);
        identity = null;
      }
      sources.push({ key: k, docId, name, hash, note, size, identity });
    }
    return {
      id,
      nonce,
      partition,
      generation: Atomics.load(epoch, 0),
      manifest: verifiedManifest,
      root: guard.tag(fs.lstatSync(root, { bigint: true })),
      sources,
    };
  } catch {
    return null;
  }
}
// 只在原请求、原连接、原授权同步段内给出当前选择。空值和部分结果都不能交给主侧补认。
function attachChoices(proof) {
  if (!proof || !db || db.isTransaction !== false || Atomics.load(epoch,1) !== 0) return false;
  checkCache();
  const serial = Atomics.load(ticket.choices,0);
  if (serial <= 0) return false;
  const image = guard.cacheStamp(cache), revision = guard.local.revision(localScope());
  const select = db.prepare("SELECT stamp,error,attempt,EXISTS(SELECT 1 FROM pending p WHERE p.key=f.key) AS waiting FROM files f WHERE key=?");
  for (const s of proof.sources) {
    const f = active.get(s.key);
    let verified = false;
    if (!piece(f, "retain", () => {
      if (!authorized(f) || f.hash !== s.hash || f.docId !== s.docId ||
          (!f.note && guard.sourceIdentity(root,f.key,f.name) !== s.identity)) return;
      const rows = select.all(f.key), r = rows[0];
      if (rows.length !== 1 || r.waiting !== 0 ||
          !require("./index-list.cjs").matches("retain", f, records.get(f.key), r, undefined, hash)) return;
      s.stamp = f.stamp;
      s.environment = environmentFor(f);
      s.selected = { stamp:r.stamp, error:r.error, attempt:r.attempt };
      s.pending = null;
      verified = true;
    }) || !verified) return false;
  }
  checkCache();
  if (db.isTransaction !== false || Atomics.load(epoch,1) !== 0 || serial !== Atomics.load(ticket.choices,0) ||
      image !== guard.cacheStamp(cache) || revision !== guard.local.revision(localScope())) return false;
  Object.assign(proof,{ serial, image, revision });
  return true;
}
// 仅在受管 validate 未通过时提供非授权分类线索；主进程仍须独立通过 guard.bytes 全文 SHA-256 核验后才采用文案。
function validateHint(k) {
  const f = active.get(k);
  if (!f) return "preview-index-stale";
  const r = records.get(k);
  if (!r || inFlight === f || queue.includes(f) || refreshing.has(k) || staged(k) !== undefined)
    return "preview-indexing";
  const err = r.error || "";
  if (err === "请转换为 UTF-8 文本" || err === "不支持的文本编码" || err === "未识别到文字")
    return "preview-encoding";
  return "preview-index-stale";
}
function receive({
  files,
  ticket: next,
  digest,
  generation,
  retry,
  reset,
  id,
  nonce,
  q,
  key,
  budget,
  validate,
}, reply = value => parentPort.postMessage(value)) {
  if (files) {
    // 同代重送也不能复活一张因争用作废的票。
    if (!fresh(generation) || generation === round) return;
    if (!Array.isArray(files) || !shared(next?.gate, Int32Array, 3) ||
        !shared(next.choices, Int32Array, 1) || Atomics.load(next.choices,0) !== 0 ||
        (next.start && next.choices.buffer === next.start.buffer) ||
        !Number.isSafeInteger(next.rev) || next.rev < 0 || typeof next.library !== "string" ||
        !next.library || typeof next.row !== "string" || !/^[a-f0-9]{64}$/.test(next.row) ||
        require("./records.cjs").part(root,next.library,next.instance) !== partition || next.digest !== digest ||
        next.gate.buffer === retire.buffer || !shared(next.dispute, Uint8Array, 33) ||
        Atomics.load(next.dispute, 0) ||
        ((retry || reset || next.start !== undefined) && !shared(next.start, Int32Array, 1)) ||
        (next.start && Atomics.load(next.start, 0) > 0))
      return fault();
    // 主侧已安装不代表本线程有同一份模块，接口缺失时也不能尝试建库。
    if (!linked) {
      if (typeof guard.orderBusy !== "function" || guard.watchWorkerOrderFailure?.(fault) !== true)
        return fault();
      linked = true;
    }
    if (!fresh(generation)) return;
    ticket = next;
    limits.set(ticket,deadline);
    round = generation;
    expected = digest;
    const accepted = reconcile(files, retry, reset, generation);
    const response = { generation };
    if (!accepted) {
      response.failed = true;
      response.registrationChanged = !permitted();
      ticket.invalid = true;
    }
    if (db) checkCache();
    if (id && timely() && fresh(generation)) {
      if (response.failed) parentPort.postMessage({ id, result: response });
      else {
        // 收到成功即可能退订。先完成本次受保护的末检与退持，再允许主侧接收维护成功。
        const ready = guard.local.use(localScope(), () => current() && fresh(generation));
        if (ready && currentRound(generation) && !ticket.invalid && !Atomics.load(ticket.gate,0) &&
            !Atomics.load(ticket.dispute,0)) parentPort.postMessage({ id, result: response });
      }
    }
  } else {
    if (!fresh(round)) return;
    if (db) checkCache();
    const denied = { failed: true, hits: [], errors: [] };
    if (!db || !permitted() || Atomics.load(ticket.dispute, 0))
      return reply({ id, result: denied });
    guard.local.use(localScope(), mode => {
      // 本地续建不授予模型摘录，也不接受不明请求。
      if (mode === "managed" && (key !== undefined || !Number.isSafeInteger(id) || !nonce ||
          (typeof q === "string") === (typeof validate === "string")))
        return reply({ id, result: denied });
      let result = denied;
      const one = validate || key;
      if (!one) result = query(q);
      else if (key && !records.has(key)) {
        // 清单仍有键不代表有生产者。撤权、落单或持久未决都不能靠摘录反复询问或补建。
        const f = active.get(key);
        if (f && !f.note && (inFlight === f || queue.includes(f)) && valid(f) &&
            selected(key) === undefined && staged(key) === undefined &&
            piece(f, "build", () => {})) result = { pending: true };
      }
      else piece(active.get(one), "retain", () => {
        result = validate
          ? { valid: !!records.get(validate)?.attempt && !records.get(validate).unconfirmed && authorized(active.get(validate)) }
          : excerpt(key, budget);
      });
      if (typeof validate === "string" && result?.valid !== true) {
        checkCache();
        if (!fresh(round)) return;
        return reply({
          id,
          result: current() && !Atomics.load(ticket.dispute, 0)
            ? { ...denied, reason: validateHint(validate) }
            : denied,
        });
      }
      const proof = receipt(id, nonce, result, one);
      if (mode === "ordinary" && proof) {
        // 空词也含进度。只给仍在本轮的实际来源签发逐件失效格，不向页面传送。
        proof.serial = Atomics.load(ticket.choices, 0);
        proof.progress = receiptFlag(ticket);
        for (const s of proof.sources) {
          if (s.note) continue;
          const f = active.get(s.key);
          if (!f) return reply({ id, result: denied });
          s.read = receiptFlag(f);
        }
      }
      if (mode === "managed" && proof) proof.request = hash([id,nonce,q,validate]);
      checkCache();
      if (!fresh(round)) return;
      if ((mode === "managed" ? !attachChoices(proof) :
          proof?.sources.some(s => !piece(active.get(s.key), "retain", () => {}))) ||
          !current() || Atomics.load(ticket.dispute, 0))
        return reply({
          id,
          result: typeof validate === "string" && current() && !Atomics.load(ticket.dispute, 0)
            ? { ...denied, reason: "preview-indexing" }
            : denied,
        });
      if (typeof q === "string") watchBuild(proof, result);
      reply({ id, result, proof });
    });
  }
}
// 关闭请求可能早于启动。先订阅再接单，等待中的 Promise 本身不保证线程存活。
parentPort.once("close", () => {
  portClosed = true;
  if (!closingPort || Atomics.load(retire, 0) !== 1 ||
      Atomics.load(epoch, 1) !== 0 || Atomics.load(epoch, 2) < 0 ||
      (ticket && (Atomics.load(ticket.dispute, 0) || Atomics.load(ticket.gate, 1)))) return fault();
  // 只有正常初值能转为关库确认，任何更早的失败都必须保留。
  Atomics.compareExchange(retire, 1, 0, 1);
  Atomics.notify(retire, 1);
});
parentPort.on("messageerror", fault);
parentPort.ref();
if (Atomics.load(retire, 1) !== 0) fault();
else watchStop().catch(fault);
if (!ending) parentPort.on("message", async (packet) => {
  // 同一端的入场请求按消息顺序排队，真实的读写占用在入场以后才设置。
  if (typeof packet?.until !== "bigint") return fault();
  try { await guard.orderTurn(packet.until); }
  catch (error) {
    if (!guard.localYield(error)) return fault();
    if (packet.id) parentPort.postMessage({
      id: packet.id,
      result: {
        failed: true, hits: [], errors: [],
        ...(typeof packet.validate === "string" ? { reason: "preview-indexing" } : {}),
      },
    });
    return;
  }
  if (ending) return;
  const request = Atomics.load(retire, 0);
  if (request === 1) return stop();
  try {
    if (request !== 0 || Atomics.load(retire, 1) !== 0 ||
        (ticket && Atomics.load(ticket.dispute, 0))) return fault();
    const now=process.hrtime.bigint();
    if (typeof packet.until!=="bigint" || packet.until>now+15000000000n) return fault();
    deadline=packet.until;
    if (!timely()) { if (packet.ticket?.start) Atomics.compareExchange(packet.ticket.start,0,0,-1); return; }
    // 整段只认本连接的搜索与设置请求。写入、单件校验、摘录及异常仍走原保护。
    if (!db || !fresh(round) || typeof packet.q !== "string" ||
        !Number.isSafeInteger(packet.id) || !packet.nonce ||
        Object.keys(packet).some(k => k !== "q" && k !== "id" && k !== "nonce" && k !== "until"))
      return receive(packet,value=>{if(timely()) parentPort.postMessage(value)});
    const serial = Atomics.load(ticket.choices, 0);
    const clean = () => db.isTransaction === false && !Atomics.load(epoch, 1) &&
      !Atomics.load(ticket.dispute, 0) && Atomics.load(ticket.choices, 0) === serial;
    let answer;
    const send = guard.readQuery(ticket.gate, () => {
      if (!clean()) throw Error("查询前索引状态未确认");
      receive(packet, value => { answer = value; });
      if (!clean()) throw Error("查询后索引状态未确认");
    });
    // 回包必须晚于原持有的完整末检。登记抢先则丢弃本次所有字段和凭据。
    if (!timely()) return;
    if (!send) parentPort.postMessage({ id: packet.id, result: { failed: true, hits: [], errors: [] } });
    else if (answer) parentPort.postMessage(answer);
  } catch {
    // 普通清单没有请求号，故障仍须经独立槽送达。
    fault();
  } finally { deadline=undefined; }
});
