const { parentPort, workerData } = require("node:worker_threads"),
  { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs"),
  { join } = require("node:path");
const { readText } = require("./read-text"),
  { summarize } = require("./ai-content");
const { Library } = require("./library");
const { cache, root } = workerData;
const lib = new Library(root, {});
let db;
function open(fresh) {
  if (fresh)
    for (const suffix of ["", "-journal", "-wal", "-shm"])
      fs.rmSync(cache + suffix, { force: true });
  db = new DatabaseSync(cache);
  fs.chmodSync(cache, 0o600);
  db.exec(`PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-8192;
CREATE TABLE IF NOT EXISTS files(key TEXT PRIMARY KEY, stamp TEXT, error TEXT, firstId INTEGER, lastId INTEGER);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(key UNINDEXED,loc UNINDEXED,body,tokenize='trigram');
INSERT INTO chunks(chunks,rank) VALUES('secure-delete',1);
`);
}
try {
  open(false);
} catch (e) {
  if (![11, 26].includes(e.errcode)) throw e;
  db?.close();
  open(true);
}
let active = new Map(),
  queue = [],
  running = false;
const records = new Map(
  db
    .prepare("SELECT * FROM files")
    .all()
    .map((r) => [r.key, r]),
);
function stamp(f) {
  try {
    const dir = join(root, "files", f.key),
      path = join(dir, f.name);
    if (
      !fs.lstatSync(join(root, "files")).isDirectory() ||
      !fs.lstatSync(dir).isDirectory()
    )
      return "";
    const stat = fs.lstatSync(path, { bigint: true });
    if (stat.isFile() && Number(stat.size) === f.size)
      return JSON.stringify([
        f.hash,
        f.name,
        String(stat.ino),
        String(stat.ctimeNs),
        // 升级识别器后只刷新可能使用 OCR 的格式，包括旧版有部分结果的图片。
        ...(/\.(?:png|jpe?g|pdf)$/i.test(f.name) ? ["ocr-2"] : []),
      ]);
  } catch {}
  return "";
}
function remove(key) {
  const { firstId, lastId } = records.get(key);
  if (firstId)
    db.prepare("DELETE FROM chunks WHERE rowid BETWEEN ? AND ?").run(
      firstId,
      lastId,
    );
  db.prepare("DELETE FROM files WHERE key=?").run(key);
  records.delete(key);
}
function reconcile(files, retry, reset) {
  if (reset) {
    db.close();
    open(true);
    records.clear();
  }
  active = new Map(files.map((f) => [f.key, { ...f, stamp: stamp(f) }]));
  db.exec("BEGIN");
  for (const [key, r] of records) {
    if (r.stamp !== active.get(key)?.stamp || (retry && r.error)) remove(key);
  }
  db.exec("COMMIT");
  queue = [...active.values()].filter((f) => !records.has(f.key));
  pump();
}
async function extract(f) {
  if (!f.stamp) return { error: "文件缺失或大小变化" };
  return readText(f, (file) => lib.verify(file));
}
function excerpt(key, budget) {
  const f = active.get(key);
  if (!f || stamp(f) !== f.stamp) return { error: "附件已变化" };
  const record = records.get(key);
  if (!record) {
    const pos = queue.findIndex((v) => v.key === key);
    if (pos > 0) queue.unshift(...queue.splice(pos, 1));
    return { pending: true };
  }
  if (record.error) return { error: record.error };
  // 从当前附件的连续行号读取，在后台截取，完整正文不经过窗口。
  const parts = db
    .prepare(
      "SELECT loc,body AS text FROM chunks WHERE rowid BETWEEN ? AND ? AND key=? ORDER BY rowid",
    )
    .all(record.firstId, record.lastId, key);
  return summarize(parts, budget);
}
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const f = queue.shift(),
      key = f.key;
    if (records.has(key)) continue;
    const { parts = [], error } = await extract(f).catch(() => ({
      error: "附件校验失败",
    }));
    // 异步识别期间可能已删除、改名或拆分，提交前重新核对当前清单。
    if (active.get(key)?.stamp !== f.stamp) continue;
    let size = 0,
      rows = [];
    for (const { loc, text } of parts) {
      const body = text.replace(/\s+/g, " ").trim();
      if (!body) continue;
      size += body.length;
      if (size > 1500000) break;
      rows.push([key, loc, body]);
    }
    const reason =
      error ||
      (size > 1500000 ? "正文超过上限" : rows.length ? "" : "未识别到文字");
    db.exec("BEGIN");
    let firstId = 0,
      lastId = 0;
    if (!reason) {
      const insert = db.prepare("INSERT INTO chunks VALUES(?,?,?)");
      for (const row of rows) {
        lastId = insert.run(...row).lastInsertRowid;
        firstId ||= lastId;
      }
    }
    db.prepare("INSERT INTO files VALUES(?,?,?,?,?)").run(
      key,
      f.stamp,
      reason,
      firstId,
      lastId,
    );
    db.exec("COMMIT");
    records.set(key, { stamp: f.stamp, error: reason, firstId, lastId });
  }
  running = false;
}
function query(q) {
  const hits = [],
    errors = [];
  for (const [key, r] of records)
    if (r.error) errors.push({ key, error: r.error });
  if (q && !q.includes("\0")) {
    // 三元索引覆盖长词，短中文或单字符在后台精确扫描，查询符号按字面处理。
    const long = [...q].length >= 3;
    const rows = db
      .prepare(
        "SELECT key,loc,body FROM chunks" +
          (long ? " WHERE chunks MATCH ?" : ""),
      )
      .iterate(...(long ? ['"' + q.replaceAll('"', '""') + '"'] : []));
    const seen = new Set();
    for (const { key, loc, body } of rows) {
      if (seen.has(key)) continue;
      const i = body.toLowerCase().indexOf(q);
      if (i < 0) continue;
      const f = active.get(key);
      if (!f) continue;
      if (stamp(f) !== f.stamp) {
        errors.push({ key, error: "附件已变化，请核对后重建" });
        seen.add(key);
        continue;
      }
      seen.add(key);
      hits.push({
        key,
        loc,
        before: body.slice(Math.max(0, i - 35), i),
        match: body.slice(i, i + q.length),
        after: body.slice(i + q.length, i + 55),
      });
    }
  }
  return { hits, errors, done: records.size, total: active.size };
}
parentPort.on("message", ({ files, retry, reset, id, q, key, budget }) => {
  if (files) reconcile(files, retry, reset);
  else
    parentPort.postMessage({
      id,
      result: key ? excerpt(key, budget) : query(q),
    });
});
