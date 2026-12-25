const {
  parentPort,
  workerData: { root, cache, partition, epoch },
} = require("node:worker_threads");
const fs = require("node:fs"),
  { join } = require("node:path"),
  { DatabaseSync } = require("node:sqlite");
const { readText } = require("./read-text"),
  { summarize } = require("./ai-content");
const { hash, chunks, matches, normalize, environment } = require("./chunks");
const guard = require("./guard"),
  directory = require("node:path").dirname(cache);
let expected;
let verifiedManifest;
function current() {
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
guard.clean(directory, "parse");
let db;
function open() {
  if (!fs.existsSync(cache)) fs.closeSync(fs.openSync(cache, "wx", 0o600));
  db = new DatabaseSync(cache);
  db.exec(
    "PRAGMA secure_delete=ON;PRAGMA temp_store=MEMORY;PRAGMA cache_size=-8192;PRAGMA journal_mode=DELETE",
  );
  if (fs.statSync(cache).size) {
    if (
      db.prepare("PRAGMA user_version").get().user_version !== 2 ||
      db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok"
    )
      throw Error("索引损坏");
    db.prepare("SELECT key,stamp,error FROM files LIMIT 0").all();
    db.prepare("SELECT key,loc,body,meta FROM chunks LIMIT 0").all();
    db.exec("INSERT INTO search(search) VALUES('integrity-check')");
  } else
    db.exec(`BEGIN;
 CREATE TABLE files(key TEXT PRIMARY KEY,stamp TEXT,error TEXT);
 CREATE TABLE chunks(key TEXT,loc TEXT,body TEXT,meta TEXT);
 CREATE INDEX owner ON chunks(key);
 CREATE VIRTUAL TABLE search USING fts5(body,tokenize='trigram');
 INSERT INTO search(search,rank) VALUES('secure-delete',1);
 PRAGMA user_version=2;COMMIT`);
}
try {
  open();
} catch (e) {
  db?.close();
  if (![1, 11, 26, undefined].includes(e.errcode)) throw e;
  for (const suffix of ["", "-journal", "-wal", "-shm"])
    if (fs.existsSync(cache + suffix)) fs.unlinkSync(cache + suffix);
  open();
}
// 删除和回收欠账同事务提交，崩溃或磁盘不足后必须先完成回收，才可恢复检索。
// application_id 属于本应用私有 SQLite 文件，不改变原表结构或 user_version。
function compact() {
  const state = db.prepare("PRAGMA application_id").get().application_id;
  if (!state) return;
  if (state !== 1) throw Error("索引维护状态异常");
  db.exec("INSERT INTO search(search) VALUES('optimize')");
  db.exec("VACUUM");
  // 旧版 chunks 使用隐式 rowid，VACUUM 后必须仍和 FTS 一一对应。
  if (
    db
      .prepare(
        "SELECT EXISTS(SELECT rowid FROM chunks EXCEPT SELECT rowid FROM search) OR EXISTS(SELECT rowid FROM search EXCEPT SELECT rowid FROM chunks) AS mismatch",
      )
      .get().mismatch
  )
    throw Error("全文索引与正文不一致");
  db.exec("PRAGMA application_id=0");
}
compact();
const records = new Map(
  db
    .prepare("SELECT * FROM files")
    .all()
    .map((r) => [r.key, r]),
);
let active = new Map(),
  queue = [],
  running = false;
let refreshing = new Set();
function stamp(f) {
  try {
    const base = [partition, f.docId, f.hash, f.name, environment];
    if (f.note) return hash(base);
    const dir = join(root, "files", f.key),
      path = join(dir, f.name);
    for (const d of [root, join(root, "files"), dir]) {
      const s = fs.lstatSync(d, { bigint: true });
      if (!s.isDirectory()) return "";
      base.push(String(s.dev), String(s.ino));
    }
    const stat = fs.lstatSync(path, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && Number(stat.size) === f.size) {
      fs.accessSync(path, fs.constants.R_OK);
      return hash([
        ...base,
        String(stat.ino),
        String(stat.ctimeNs),
        String(stat.mode),
      ]);
    }
  } catch {}
  return "";
}
function authorized(f) {
  try {
    if (!valid(f) || !current()) return false;
    if (!f.note) guard.bytes(root, f);
    return valid(f);
  } catch {
    return false;
  }
}
function valid(f) {
  return (
    !!f &&
    f.generation === Atomics.load(epoch, 0) &&
    !!f.stamp &&
    active.get(f.key)?.stamp === f.stamp &&
    stamp(f) === f.stamp
  );
}
function remove(key, obsolete = true) {
  if (obsolete) db.exec("PRAGMA application_id=1");
  db.prepare(
    "DELETE FROM search WHERE rowid IN (SELECT rowid FROM chunks WHERE key=?)",
  ).run(key);
  db.prepare("DELETE FROM chunks WHERE key=?").run(key);
  db.prepare("DELETE FROM files WHERE key=?").run(key);
  records.delete(key);
}
function reconcile(files, retry, reset, generation) {
  active = new Map(
    files.map((f) => [f.key, { ...f, generation, stamp: stamp(f) }]),
  );
  refreshing = new Set();
  db.exec("BEGIN");
  for (const [key, r] of records) {
    if (!active.has(key) || active.get(key).stamp !== r.stamp) remove(key);
    else if (
      reset ||
      (retry &&
        r.error &&
        !/超过|不支持|不符|另存|损坏|密码|禁止复制/.test(r.error))
    )
      refreshing.add(key);
  }
  db.exec("COMMIT");
  compact();
  queue = [...active.values()].filter(
    (f) => !records.has(f.key) || refreshing.has(f.key),
  );
  pump();
}
function excerpt(key, budget) {
  const f = active.get(key);
  if (!authorized(f) || f.note) return { error: "附件已变化" };
  const record = records.get(key);
  if (!record) return { pending: true };
  if (record.error) return { error: record.error };
  const parts = db
    .prepare("SELECT meta,body FROM chunks WHERE key=? ORDER BY rowid")
    .all(key);
  return summarize(
    parts.map((r) => ({ ...JSON.parse(r.meta), text: r.body })),
    budget,
  );
}
async function extract(f) {
  if (!valid(f)) return { error: "附件缺失或权限变化" };
  if (f.note)
    return {
      parts: f.text.split(/\r\n?|\n/).map((text, i) => ({
        source: "text",
        paragraph: i + 1,
        loc: "正文",
        text,
      })),
    };
  if (f.size > 64000000) return { error: "文件超过 64 MB，请拆分" };
  const data = guard.bytes(root, f);
  return guard.staged(directory, "parse", f.name, data, (path) =>
    readText(f, () => path),
  );
}
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const f = queue.shift(),
      key = f.key;
    if (records.has(key) && !refreshing.has(key)) continue;
    const { parts = [], error } = await extract(f).catch(() => ({
      error: "附件校验失败",
    }));
    if (
      active.get(key)?.stamp !== f.stamp ||
      f.generation !== Atomics.load(epoch, 0)
    )
      continue;
    const size = parts.reduce((n, p) => n + p.text.length + p.loc.length, 0);
    const reason = !valid(f)
      ? "权限或身份变化"
      : error ||
        (size > 1500000
          ? "正文超过上限"
          : !parts.some((p) => p.text.trim())
            ? "未识别到文字"
            : "");
    const rows = reason
      ? []
      : chunks(
          f,
          parts.filter((p) => p.text.trim()),
          partition,
        );
    const previous = records.get(key);
    // 完整代在重建期间仍可核验，部分结果不得覆盖完整代。
    if (
      previous &&
      !previous.error &&
      valid(f) &&
      (reason || parts.some((p) => p.partial))
    ) {
      refreshing.delete(key);
      continue;
    }
    db.exec("BEGIN");
    // 同一仍有效的完整代只是在原事务内换新，避免全库重建时逐件 VACUUM。
    if (previous) remove(key, !valid(f));
    const insert = db.prepare("INSERT INTO chunks VALUES(?,?,?,?)"),
      fts = db.prepare("INSERT INTO search(rowid,body) VALUES(?,?)");
    for (const { text, meta } of rows) {
      const id = insert.run(
        key,
        meta.loc,
        text,
        JSON.stringify(meta),
      ).lastInsertRowid;
      fts.run(id, normalize(text));
    }
    const issue =
      reason ||
      (parts.some((p) => p.partial) ? "部分完成，位置或区域缺失，请重试" : "");
    db.prepare("INSERT INTO files VALUES(?,?,?)").run(key, f.stamp, issue);
    if (
      f.generation !== Atomics.load(epoch, 0) ||
      (rows.length && !authorized(f))
    ) {
      db.exec("ROLLBACK");
      if (previous) records.set(key, previous);
      if (f.generation === Atomics.load(epoch, 0)) {
        if (!current()) throw Error("资料库版本变化");
        refreshing.delete(key);
        db.exec("BEGIN");
        remove(key);
        const error = "对象或权限变化，拒绝发布";
        db.prepare("INSERT INTO files VALUES(?,?,?)").run(key, f.stamp, error);
        db.exec("COMMIT");
        compact();
        records.set(key, { stamp: f.stamp, error });
      }
      continue;
    }
    db.exec("COMMIT");
    if (previous) compact();
    refreshing.delete(key);
    records.set(key, { stamp: f.stamp, error: issue });
  }
  running = false;
}
function query(q) {
  if (!current())
    return { failed: true, hits: [], errors: [], done: 0, total: 0 };
  const hits = [],
    errors = [];
  for (const [key, r] of records)
    if (r.error) errors.push({ key, error: r.error });
  if (q && !q.includes("\0")) {
    q = normalize(q);
    const long = [...q].length >= 3,
      checked = new Map();
    const rows = db
      .prepare(
        "SELECT key,body,meta FROM chunks" +
          (long
            ? " WHERE rowid IN (SELECT rowid FROM search WHERE search MATCH ?)"
            : ""),
      )
      .iterate(...(long ? ['"' + q.replaceAll('"', '""') + '"'] : []));
    for (const { key, body, meta } of rows) {
      if (!normalize(body).includes(q)) continue;
      if (!checked.has(key))
        checked.set(
          key,
          active.get(key)?.note
            ? valid(active.get(key))
            : authorized(active.get(key)),
        );
      if (!checked.get(key)) {
        errors.push({ key, error: "附件已变化，请重建" });
        continue;
      }
      const data = JSON.parse(meta);
      for (const m of matches(body, q)) hits.push({ key, ...data, ...m });
    }
    hits.sort(
      (a, b) =>
        a.docId - b.docId ||
        a.key.localeCompare(b.key) ||
        a.order - b.order ||
        a.range[0] - b.range[0],
    );
  }
  return {
    hits,
    errors,
    done: records.size - refreshing.size,
    total: active.size,
  };
}
parentPort.on(
  "message",
  ({
    files,
    digest,
    generation,
    retry,
    reset,
    id,
    q,
    key,
    budget,
    validate,
  }) => {
    if (files) {
      expected = digest;
      reconcile(files, retry, reset, generation);
    } else
      parentPort.postMessage({
        id,
        result: validate
          ? { valid: authorized(active.get(validate)) }
          : key
            ? excerpt(key, budget)
            : query(q),
      });
  },
);
