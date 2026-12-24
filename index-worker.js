const {
  parentPort,
  workerData: { root, cache, partition, epoch },
} = require("node:worker_threads");
const fs = require("node:fs"),
  { join } = require("node:path"),
  { DatabaseSync } = require("node:sqlite");
const { Library } = require("./library"),
  { readText } = require("./read-text"),
  { summarize } = require("./ai-content");
const { hash, chunks, matches, normalize, environment } = require("./chunks");
const lib = new Library(root, {});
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
function valid(f) {
  return (
    !!f &&
    f.generation === Atomics.load(epoch, 0) &&
    !!f.stamp &&
    active.get(f.key)?.stamp === f.stamp &&
    stamp(f) === f.stamp
  );
}
function remove(key) {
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
      (retry && r.error && !/超过|不支持|不符|另存/.test(r.error))
    )
      refreshing.add(key);
  }
  db.exec("COMMIT");
  queue = [...active.values()].filter(
    (f) => !records.has(f.key) || refreshing.has(f.key),
  );
  pump();
}
function excerpt(key, budget) {
  const f = active.get(key);
  if (!valid(f) || f.note) return { error: "附件已变化" };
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
  const result = await readText(f, (file) => lib.verify(file));
  await lib.verify(f);
  return result;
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
    if (previous) remove(key);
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
    if (f.generation !== Atomics.load(epoch, 0) || (rows.length && !valid(f))) {
      db.exec("ROLLBACK");
      if (previous) records.set(key, previous);
      if (f.generation === Atomics.load(epoch, 0)) queue.push(f);
      continue;
    }
    db.exec("COMMIT");
    refreshing.delete(key);
    records.set(key, { stamp: f.stamp, error: issue });
  }
  running = false;
}
function query(q) {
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
      if (!checked.has(key)) checked.set(key, valid(active.get(key)));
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
  ({ files, generation, retry, reset, id, q, key, budget, validate }) => {
    if (files) reconcile(files, retry, reset, generation);
    else
      parentPort.postMessage({
        id,
        result: validate
          ? { valid: valid(active.get(validate)) }
          : key
            ? excerpt(key, budget)
            : query(q),
      });
  },
);
