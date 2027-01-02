"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { join } = path;
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { readText } = require("./read-text");
const { summarize } = require("./ai-content");
const {
  hash,
  chunks,
  matches,
  normalize,
  environmentFor,
  officeVersion,
} = require("./chunks");

const { root, cache, partition } = workerData || {};
if (!parentPort || typeof root !== "string" || typeof cache !== "string" || typeof partition !== "string") {
  throw Error("索引工作线程初始化参数缺失");
}

const SUPPORTED_EXT_RE = /^(pdf|jpe?g|png|docx?|xlsx?|txt|md|markdown)$/;
const PERMANENT_ERROR_RE = /超过|不支持|不符|另存|损坏|密码|禁止复制/;

let db = null;
let filesRootReal = null;
let ending = false;
let round = 0;
let active = new Map();
let records = new Map();
let queue = [];
let pumping = null;
let inFlight = null;
let currentAbort = null;

function resolveFilesRoot() {
  if (filesRootReal) return filesRootReal;
  const dir = join(root, "files");
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error("附件根目录无效");
  filesRootReal = fs.realpathSync(dir);
  return filesRootReal;
}

function isSafeSegment(seg) {
  return (
    typeof seg === "string" &&
    seg.length > 0 &&
    seg !== "." &&
    seg !== ".." &&
    !/[/\\\0]/.test(seg)
  );
}

// 严格只读原件访问：拒绝符号链接、目录逃逸与多硬链接。
function safeFilePath(f) {
  if (!f || f.note) return null;
  if (!isSafeSegment(f.key) || !isSafeSegment(f.name)) return null;
  try {
    const baseReal = resolveFilesRoot();
    const keyDir = join(root, "files", f.key);
    const keyStat = fs.lstatSync(keyDir);
    if (!keyStat.isDirectory() || keyStat.isSymbolicLink()) return null;
    const filePath = join(keyDir, f.name);
    const st = fs.lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) return null;
    const realFile = fs.realpathSync(filePath);
    if (!realFile.startsWith(baseReal + path.sep)) return null;
    fs.accessSync(filePath, fs.constants.R_OK);
    return { path: filePath, stat: st };
  } catch {
    return null;
  }
}

function computeStamp(f) {
  try {
    const env = environmentFor(f);
    if (f.note) {
      return hash([partition, f.docId, f.hash, env]);
    }
    const resolved = safeFilePath(f);
    if (!resolved) return "";
    const { stat } = resolved;
    if (Number.isSafeInteger(f.size) && Number(stat.size) !== f.size) return "";
    return hash([
      partition,
      f.docId,
      f.hash,
      f.name,
      env,
      String(stat.dev),
      String(stat.ino),
      String(stat.size),
      String(stat.mtimeNs),
      String(stat.ctimeNs),
    ]);
  } catch {
    return "";
  }
}

function isValidFile(f) {
  if (!f || f.generation !== round || !f.stamp || active.get(f.key) !== f) return false;
  return computeStamp(f) === f.stamp;
}

function pdfAttachment(f) {
  return !!f && !f.note && /\.pdf$/i.test(f.name || "");
}

function pdfPage(page) {
  return Number.isInteger(page) && page >= 1 && page <= 100;
}

function partialMessage(pages) {
  const message = "部分完成，位置或区域缺失，请重试";
  return pages?.size
    ? message + "（缺区页：" + [...pages].sort((a, b) => a - b).join("、") + "）"
    : message;
}

function configurePragmas(conn) {
  conn.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -8192;
  `);
}

function createSchema(conn) {
  conn.exec(`
    BEGIN;
    CREATE TABLE IF NOT EXISTS files(key TEXT PRIMARY KEY, stamp TEXT, error TEXT, attempt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chunks(key TEXT, loc TEXT, body TEXT, meta TEXT, attempt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS owner ON chunks(key);
    CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(body, tokenize='trigram');
    PRAGMA user_version = 704;
    COMMIT;
  `);
}

function unlinkCacheFiles() {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      fs.unlinkSync(cache + suffix);
    } catch {}
  }
}

function ensureDatabase() {
  if (db) return;
  fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
  const tryOpen = () => {
    const conn = new DatabaseSync(cache, { allowExtension: false });
    try {
      configurePragmas(conn);
      const size = fs.existsSync(cache) ? fs.statSync(cache).size : 0;
      const version = conn.prepare("PRAGMA user_version").get()?.user_version;
      if (size > 0 && version === 704) {
        const check = conn.prepare("PRAGMA quick_check").get()?.quick_check;
        if (check !== "ok") throw Error("corrupt");
        conn.prepare("SELECT key,stamp,error,attempt FROM files LIMIT 0").all();
        conn.prepare("SELECT key,loc,body,meta,attempt FROM chunks LIMIT 0").all();
        conn.prepare("SELECT rowid FROM search LIMIT 0").all();
        // 清理历史 Phase 1 遗留的 pending 表（如存在），平滑迁移至轻量 WAL 架构。
        conn.exec("DROP TABLE IF EXISTS pending");
      } else if (size === 0 || version === 0) {
        createSchema(conn);
      } else {
        throw Error("old-schema");
      }
      return conn;
    } catch (err) {
      try { conn.close(); } catch {}
      throw err;
    }
  };
  try {
    db = tryOpen();
  } catch {
    // 损坏或旧版缓存自动干净重建，绝不阻塞启动或损伤原件。
    unlinkCacheFiles();
    db = new DatabaseSync(cache, { allowExtension: false });
    configurePragmas(db);
    createSchema(db);
  }
  records.clear();
  for (const r of db.prepare("SELECT key, stamp, error, attempt FROM files").all()) {
    records.set(r.key, r);
  }
}

function removeKey(key) {
  db.prepare("DELETE FROM search WHERE rowid IN (SELECT rowid FROM chunks WHERE key=?)").run(key);
  db.prepare("DELETE FROM chunks WHERE key=?").run(key);
  db.prepare("DELETE FROM files WHERE key=?").run(key);
}

function reconcile(files, retry, reset, generation) {
  ensureDatabase();
  if (currentAbort) {
    try { currentAbort.abort(); } catch {}
  }
  round = generation;
  active = new Map();
  for (const f of files) {
    active.set(f.key, { ...f, generation, stamp: computeStamp(f) });
  }

  db.exec("BEGIN");
  try {
    if (reset) {
      db.exec("DELETE FROM search; DELETE FROM chunks; DELETE FROM files;");
      records.clear();
    } else {
      for (const [key, r] of [...records]) {
        const item = active.get(key);
        const shouldRetry =
          retry &&
          r.error &&
          !PERMANENT_ERROR_RE.test(r.error);
        if (!item || item.stamp !== r.stamp || shouldRetry) {
          removeKey(key);
          records.delete(key);
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
    throw err;
  }

  queue = [...active.values()].filter((f) => !records.has(f.key));
  if (queue.length && !pumping && !ending) {
    runPump();
  }
}

async function extractItem(f, signal) {
  if (!f.stamp || !isValidFile(f)) {
    return { error: "附件缺失或权限变化" };
  }
  if (f.note) {
    if (typeof f.text !== "string" || !f.text.trim() || hash(f.text) !== f.hash) {
      return { error: "笔记正文无效" };
    }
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
  const ext = path.extname(f.name || "").slice(1).toLowerCase();
  if (!SUPPORTED_EXT_RE.test(ext)) return { error: "暂不支持该格式" };
  const resolved = safeFilePath(f);
  if (!resolved) return { error: "附件缺失或权限变化" };
  const filePath = resolved.path;
  return readText(
    f,
    () => filePath,
    signal,
    (start) => {
      if (ending || signal.aborted || f.generation !== round) return false;
      start();
      return !ending && !signal.aborted && f.generation === round;
    },
  );
}

function saveItemResult(f, parsed) {
  if (ending || !db || f.generation !== round || active.get(f.key) !== f) return;
  const parts = Array.isArray(parsed?.parts) ? parsed.parts : [];
  const error = parsed?.error || "";
  const stillValid = isValidFile(f);
  const size = parts.reduce((n, p) => n + (p.text?.length || 0) + (p.loc?.length || 0), 0);
  const partial = parts.some((p) => p.partial);
  const reason = !stillValid
    ? "权限或身份变化"
    : error ||
      (size > 1500000
        ? "正文超过上限"
        : !partial && !parts.some((p) => p.text?.trim())
          ? "未识别到文字"
          : "");

  const pages = new Set();
  if (!reason && partial && pdfAttachment(f)) {
    for (const p of parts) {
      if (p.partial === true && p.text === "" && p.source === "ocr" && p.box == null && pdfPage(p.page)) {
        pages.add(p.page);
      }
    }
  }
  const rows = reason
    ? []
    : chunks(
        f,
        parts.filter((p) => p.text?.trim()),
        partition,
      );
  const issue = reason || (partial ? partialMessage(pages) : "");
  const attempt = hash(randomUUID());

  db.exec("BEGIN");
  try {
    removeKey(f.key);
    const insertChunk = db.prepare("INSERT INTO chunks(key, loc, body, meta, attempt) VALUES(?,?,?,?,?)");
    const insertFts = db.prepare("INSERT INTO search(rowid, body) VALUES(?,?)");
    for (const { text, meta } of rows) {
      const id = insertChunk.run(f.key, meta.loc, text, JSON.stringify(meta), attempt).lastInsertRowid;
      insertFts.run(id, normalize(text));
    }
    db.prepare("INSERT INTO files(key, stamp, error, attempt) VALUES(?,?,?,?)").run(
      f.key,
      f.stamp,
      issue,
      attempt,
    );
    db.exec("COMMIT");
    records.set(f.key, { key: f.key, stamp: f.stamp, error: issue, attempt });
  } catch (err) {
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function pump() {
  while (!ending && queue.length > 0) {
    const f = queue.shift();
    if (!f || f.generation !== round || active.get(f.key) !== f || records.has(f.key)) continue;
    const ctl = new AbortController();
    currentAbort = ctl;
    inFlight = {
      f,
      key: f.key,
      name: f.note ? "笔记正文" : path.basename(f.name || "附件"),
      startedAt: Date.now(),
    };
    let parsed;
    try {
      parsed = await extractItem(f, ctl.signal);
    } catch (err) {
      parsed = { error: err?.message || "解析失败" };
    } finally {
      if (inFlight?.f === f) inFlight = null;
      if (currentAbort === ctl) currentAbort = null;
    }
    if (ending || ctl.signal.aborted || f.generation !== round || active.get(f.key) !== f) {
      continue;
    }
    if (parsed?.authorizationLost || parsed?.sourceUnknown === "cancel") continue;
    saveItemResult(f, parsed);
    // 每项后短暂让出事件循环，确保主进程的状态轮询与退出消息零延迟响应。
    await yieldEventLoop();
  }
}

function runPump() {
  pumping = pump()
    .catch(() => {})
    .finally(() => {
      pumping = null;
      if (!ending && queue.length > 0) runPump();
    });
}

function queryIndex(q) {
  if (!db) {
    return { failed: true, hits: [], errors: [], done: 0, total: 0, working: false, current: null };
  }
  const hits = [];
  const errors = [];
  const pendingPartial = new Map();
  const checked = new Map();

  for (const [key, r] of records) {
    if (!r.error) continue;
    const f = active.get(key);
    if (!f) continue;
    const baseMsg = partialMessage();
    const annotated = r.error.startsWith(baseMsg + "（缺区页：");
    if (!annotated && (r.error !== baseMsg || !pdfAttachment(f))) {
      errors.push({ key, error: r.error });
      continue;
    }
    const hasChunks = !!db.prepare("SELECT 1 FROM chunks WHERE key=? LIMIT 1").get(key);
    const issue = { key, error: baseMsg, partial: hasChunks };
    const m = /^（缺区页：([1-9]\d{0,2}(?:、[1-9]\d{0,2}){0,99})）$/.exec(r.error.slice(baseMsg.length));
    const pages = m?.[1].split("、").map(Number);
    if (pages?.every((n, i) => pdfPage(n) && (!i || n > pages[i - 1]))) {
      issue.missingPages = pages;
    }
    pendingPartial.set(key, issue);
  }

  if (q && !q.includes("\0")) {
    const nq = normalize(q);
    if (nq) {
      const long = [...nq].length >= 3;
      const stmt = db.prepare(
        "SELECT rowid, key, attempt FROM chunks" +
          (long ? " WHERE rowid IN (SELECT rowid FROM search WHERE search MATCH ?)" : ""),
      );
      const rows = long ? stmt.all('"' + nq.replaceAll('"', '""') + '"') : stmt.all();
      const chunkStmt = db.prepare("SELECT body, meta FROM chunks WHERE rowid=? AND key=? AND attempt=?");
      for (const { rowid, key, attempt } of rows) {
        const r = records.get(key);
        if (!r || r.attempt !== attempt) continue;
        const f = active.get(key);
        if (!f) continue;
        if (!checked.has(key)) checked.set(key, isValidFile(f));
        if (!checked.get(key)) continue;
        const row = chunkStmt.get(rowid, key, attempt);
        if (!row) continue;
        if (!normalize(row.body).includes(nq)) continue;
        const meta = JSON.parse(row.meta);
        const version = environmentFor(f);
        if (officeVersion(version) && meta?.environment !== version) {
          checked.set(key, false);
          continue;
        }
        for (const m of matches(row.body, nq)) {
          hits.push({ key, ...meta, ...m });
        }
      }
      hits.sort(
        (a, b) =>
          a.docId - b.docId ||
          a.key.localeCompare(b.key) ||
          a.order - b.order ||
          a.range[0] - b.range[0],
      );
    }
  }

  const rejected = new Set();
  for (const key of new Set([...pendingPartial.keys(), ...checked.keys()])) {
    const f = active.get(key);
    if (
      checked.get(key) === false ||
      (pendingPartial.has(key) && !pdfAttachment(f)) ||
      !isValidFile(f) ||
      records.get(key)?.stamp !== f.stamp
    ) {
      rejected.add(key);
      errors.push({ key, error: "附件已变化，请重建" });
    } else if (pendingPartial.has(key)) {
      errors.push(pendingPartial.get(key));
    }
  }

  const visibleHits = rejected.size ? hits.filter((h) => !rejected.has(h.key)) : hits;
  const inRound = (f) => !!f && f.generation === round && active.get(f.key) === f;
  const working = (inFlight && inRound(inFlight.f)) || queue.some(inRound);
  let done = 0;
  for (const [key, r] of records) {
    if (active.has(key) && !r.error && !rejected.has(key)) done++;
  }
  const current =
    inFlight && inRound(inFlight.f)
      ? { name: inFlight.name, elapsedMs: Math.max(0, Date.now() - inFlight.startedAt) }
      : null;

  return {
    working,
    hits: visibleHits,
    errors,
    done,
    total: active.size,
    current,
  };
}

function validateItem(key) {
  if (!db) return { failed: true, reason: "preview-index-stale" };
  const f = active.get(key);
  if (!f) return { failed: true, reason: "preview-index-stale" };
  const r = records.get(key);
  if (!r || inFlight?.f === f || queue.includes(f)) {
    return { failed: true, reason: "preview-indexing" };
  }
  if (!isValidFile(f) || r.stamp !== f.stamp) {
    return { failed: true, reason: "preview-index-stale" };
  }
  if (r.error) {
    if (
      r.error === "请转换为 UTF-8 文本" ||
      r.error === "不支持的文本编码" ||
      r.error === "未识别到文字"
    ) {
      return { failed: true, reason: "preview-encoding" };
    }
    return { failed: true, reason: "preview-index-stale" };
  }
  return { valid: true };
}

function excerptItem(key, budget) {
  if (!db) return { failed: true, error: "索引尚未就绪" };
  const f = active.get(key);
  if (!f || f.note || !isValidFile(f)) return { failed: true, error: "附件已变化" };
  const r = records.get(key);
  if (!r) {
    if (inFlight?.f === f || queue.includes(f)) return { pending: true };
    return { failed: true, error: "索引尚未就绪" };
  }
  if (r.stamp !== f.stamp) return { failed: true, error: "附件已变化" };
  if (r.error) return { error: r.error };
  const parts = db
    .prepare("SELECT meta, body FROM chunks WHERE key=? AND attempt=? ORDER BY rowid")
    .all(key, r.attempt);
  const parsed = parts.map((row) => ({ ...JSON.parse(row.meta), text: row.body }));
  const version = environmentFor(f);
  if (officeVersion(version) && parsed.some((p) => p.environment !== version)) {
    return { failed: true, error: "索引版本待核对" };
  }
  return summarize(parsed, budget);
}

async function shutdown() {
  if (ending) return;
  ending = true;
  queue.length = 0;
  if (currentAbort) {
    try { currentAbort.abort(); } catch {}
  }
  try {
    await pumping;
  } catch {}
  if (db) {
    const owned = db;
    db = null;
    try {
      if (owned.isTransaction) owned.exec("ROLLBACK");
    } catch {}
    try {
      owned.close();
    } catch {}
  }
  parentPort.close();
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.stop === true) {
    shutdown().catch(() => {
      try { parentPort.close(); } catch {}
    });
    return;
  }
  if (ending) return;
  const { id } = msg;
  try {
    if (Array.isArray(msg.files)) {
      reconcile(msg.files, !!msg.retry, !!msg.reset, msg.generation || round + 1);
      if (id !== undefined) parentPort.postMessage({ id, result: { ok: true, generation: round } });
    } else if (typeof msg.q === "string") {
      const result = queryIndex(msg.q);
      if (id !== undefined) parentPort.postMessage({ id, result });
    } else if (typeof msg.validate === "string") {
      const result = validateItem(msg.validate);
      if (id !== undefined) parentPort.postMessage({ id, result });
    } else if (typeof msg.key === "string") {
      const result = excerptItem(msg.key, msg.budget || 6000);
      if (id !== undefined) parentPort.postMessage({ id, result });
    }
  } catch (err) {
    if (id !== undefined) {
      parentPort.postMessage({
        id,
        result: { failed: true, error: err?.message || "索引操作失败", hits: [], errors: [], done: 0, total: 0, working: false, current: null },
      });
    }
  }
});
