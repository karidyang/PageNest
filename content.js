"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { join } = path;
const { randomUUID } = require("node:crypto");
const { Worker } = require("node:worker_threads");
const { hash } = require("./chunks");

const CACHE_SUFFIXES = ["", "-wal", "-shm", "-journal"];
const OFFLINE = Object.freeze({
  done: 0,
  total: 0,
  errors: [],
  hits: [],
  working: false,
  current: null,
  failed: true,
});

const receipts = new WeakMap();

function safeLibId(lib) {
  const raw = String(lib?.db?.id || "");
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(raw)) return raw;
  return hash([lib?.root || "", raw]).slice(0, 32);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  const payload = JSON.stringify(data);
  try {
    fs.writeFileSync(tmp, payload, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function computeCacheSize(cachePath) {
  let total = 0;
  for (const suffix of CACHE_SUFFIXES) {
    try {
      const st = fs.lstatSync(cachePath + suffix);
      if (st.isFile() && !st.isSymbolicLink()) total += st.size;
    } catch {}
  }
  return total;
}

class ContentIndex {
  constructor(profile) {
    this.profile = profile;
    this.lib = null;
    this.worker = null;
    this.workerDir = null;
    this.rev = null;
    this.syncedDb = null;
    this.generation = 0;
    this.seq = 0;
    this.pending = new Map();
    this.stopping = false;
    this.closing = null;
    this.temporaryJobs = new Set();
    this.excerptsAbort = new AbortController();
  }

  get publishing() {
    return true;
  }

  paths(lib) {
    const id = safeLibId(lib);
    const dir = join(this.profile, "index-" + id);
    return {
      id,
      dir,
      stateFile: join(dir, "index-state.json"),
      cache: join(dir, "content.sqlite"),
    };
  }

  readState(lib) {
    if (!lib) return { enabled: false, paused: true, updatedAt: null };
    const { stateFile } = this.paths(lib);
    const parsed = readJsonSafe(stateFile);
    if (parsed && typeof parsed === "object" && typeof parsed.paused === "boolean") {
      return {
        enabled: parsed.enabled !== false && !parsed.paused,
        paused: parsed.paused === true,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      };
    }
    return { enabled: true, paused: false, updatedAt: null };
  }

  writeState(lib, next) {
    const { stateFile } = this.paths(lib);
    const state = {
      enabled: !!next.enabled,
      paused: !!next.paused,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(stateFile, state);
    return state;
  }

  isPaused(lib) {
    if (!lib) return true;
    const st = this.readState(lib);
    return st.paused === true || st.enabled === false;
  }

  stopState(lib) {
    return this.isPaused(lib) ? "paused" : null;
  }

  blocked(lib) {
    return !lib || !!this.closing || this.stopping || this.isPaused(lib);
  }

  indexFiles(lib) {
    return (lib.db.items || [])
      .filter((r) => !r.deleted)
      .flatMap((r) => {
        const common = { library: lib.db.id, docId: r.id };
        const rows = (r.files || []).map(({ key, name, size, hash: fileHash }) => ({
          ...common,
          key,
          name,
          size,
          hash: fileHash,
        }));
        if (typeof r.text === "string" && r.text.trim()) {
          rows.push({
            ...common,
            key: "note-" + r.id,
            note: true,
            hash: hash(r.text),
            text: r.text,
          });
        }
        return rows;
      });
  }

  #spawnWorker(lib) {
    const { id, dir, cache } = this.paths(lib);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const worker = new Worker(join(__dirname, "index-worker.js"), {
      workerData: { root: lib.root, cache, partition: id },
    });
    worker.on("message", (reply) => {
      if (this.worker !== worker) return;
      if (!reply || typeof reply !== "object" || reply.id === undefined) return;
      const resolve = this.pending.get(reply.id);
      if (!resolve) return;
      this.pending.delete(reply.id);
      resolve(reply.result || OFFLINE);
    });
    worker.on("error", () => {
      if (this.worker === worker) {
        this.#failPending();
        this.worker = null;
        this.workerDir = null;
      }
    });
    worker.on("exit", () => {
      if (this.worker === worker) {
        this.#failPending();
        this.worker = null;
        this.workerDir = null;
      }
    });
    this.worker = worker;
    this.workerDir = dir;
    return worker;
  }

  #failPending() {
    for (const resolve of this.pending.values()) {
      try { resolve(OFFLINE); } catch {}
    }
    this.pending.clear();
  }

  #send(message, timeoutMs = 15000, signal) {
    const worker = this.worker;
    if (!worker) return Promise.resolve(OFFLINE);
    const id = ++this.seq;
    const generation = this.generation;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        resolve(val);
      };
      const onAbort = () => finish(OFFLINE);
      const timer = setTimeout(() => finish(OFFLINE), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      if (signal?.aborted) return finish(OFFLINE);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, (result) => {
        if (generation !== this.generation && !message.files) return finish(OFFLINE);
        finish(result);
      });
      try {
        worker.postMessage({ id, ...message });
      } catch {
        finish(OFFLINE);
      }
    });
  }

  async sync(lib, action) {
    if (!lib || this.stopping) return false;
    if (this.closing) await this.closing.catch(() => {});

    const isRebuild = action === "rebuild" || action === "clearAndRebuild";
    const isRetry = action === "retry";

    if (isRebuild) {
      this.writeState(lib, { enabled: true, paused: false });
    } else if (this.isPaused(lib)) {
      this.lib = lib;
      if (this.worker) await this.close();
      return false;
    }

    const { dir } = this.paths(lib);
    if (this.worker && (this.lib !== lib || this.workerDir !== dir)) {
      await this.close();
    }

    this.lib = lib;
    if (this.isPaused(lib)) return false;

    if (!action && this.worker && this.syncedDb === lib.db && this.rev === lib.db.rev) {
      return true;
    }

    // 确保索引状态文件落盘为已启用（冷开新库或升级旧库均写入轻量状态）。
    const st = this.readState(lib);
    if (!st.updatedAt) {
      this.writeState(lib, { enabled: true, paused: false });
    }

    if (!this.worker) {
      this.#spawnWorker(lib);
    }

    this.generation++;
    const gen = this.generation;
    this.syncedDb = lib.db;
    this.rev = lib.db.rev;

    const files = this.indexFiles(lib);
    const ack = await this.#send(
      {
        files,
        generation: gen,
        retry: isRetry,
        reset: isRebuild,
      },
      15000,
    );
    return !!(ack && ack.ok === true && this.generation === gen);
  }

  async query(q = "") {
    if (!this.lib) {
      return { ...OFFLINE, paused: false, awaiting: false, size: 0, cache: "" };
    }
    const { cache } = this.paths(this.lib);
    const size = computeCacheSize(cache);
    if (this.isPaused(this.lib)) {
      return {
        ...OFFLINE,
        paused: true,
        awaiting: false,
        cache,
        size,
      };
    }
    if (!this.worker) {
      // 尚未启动 worker 时返回温和的非报错占位，待 sync 后立即恢复。
      return {
        ...OFFLINE,
        paused: false,
        awaiting: false,
        cache,
        size,
      };
    }
    const gen = this.generation;
    const lib = this.lib;
    const result = await this.#send({ q: String(q || "").trim().slice(0, 256) }, 10000);
    if (!result || result.failed || this.lib !== lib || this.generation !== gen || this.isPaused(lib)) {
      return {
        ...OFFLINE,
        paused: this.isPaused(lib),
        awaiting: false,
        cache,
        size: computeCacheSize(cache),
      };
    }
    const out = {
      ...result,
      paused: false,
      awaiting: false,
      cache,
      size: computeCacheSize(cache),
    };
    receipts.set(out, { generation: gen, lib, rev: lib.db.rev });
    return out;
  }

  async validateDetail(key) {
    if (!this.lib || !this.worker || this.blocked(this.lib)) {
      return { valid: false, reason: "preview-index-stale" };
    }
    const gen = this.generation;
    const res = await this.#send({ validate: key }, 10000);
    if (this.generation !== gen || this.blocked(this.lib)) {
      return { valid: false, reason: "preview-index-stale" };
    }
    if (res && res.valid === true) return { valid: true };
    return { valid: false, reason: res?.reason || "preview-index-stale" };
  }

  async validate(key) {
    const detail = await this.validateDetail(key);
    return detail.valid === true;
  }

  async excerpt(key, budget, signal) {
    const worker = this.worker;
    const gen = this.generation;
    const lib = this.lib;
    while (worker && this.worker === worker && this.generation === gen && this.lib === lib && !this.blocked(lib)) {
      signal?.throwIfAborted();
      const res = await this.#send({ key, budget }, 15000, signal);
      signal?.throwIfAborted();
      if (this.worker !== worker || this.generation !== gen || this.lib !== lib || this.blocked(lib)) {
        return OFFLINE;
      }
      if (!res?.pending) {
        if (res && !res.failed) {
          receipts.set(res, { generation: gen, lib, rev: lib.db.rev, key });
        }
        return res || OFFLINE;
      }
      await require("node:timers/promises").setTimeout(80, null, { signal });
    }
    return OFFLINE;
  }

  accepts(result, key) {
    if (!result || result.failed || !this.lib || this.blocked(this.lib)) return false;
    const r = receipts.get(result);
    if (!r) return false;
    if (r.lib !== this.lib || r.generation !== this.generation || r.rev !== this.lib.db.rev) return false;
    if (r.key !== undefined && r.key !== key) return false;
    return true;
  }

  async temporary(lib, name, bytes, fn) {
    if (!lib || this.closing || this.stopping || this.blocked(lib)) {
      throw Error("索引会话已失效");
    }
    const { dir } = this.paths(lib);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ext = path.extname(String(name || "")).replace(/[^a-zA-Z0-9.]/g, "").slice(0, 16);
    const tempPath = join(dir, "excerpt-" + randomUUID() + ext);
    const buf = Buffer.from(bytes);
    fs.writeFileSync(tempPath, buf, { flag: "wx", mode: 0o600, flush: true });
    const initialStat = fs.lstatSync(tempPath, { bigint: true });
    const tag = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
    const expectedTag = tag(initialStat);
    const verify = () => {
      const s = fs.lstatSync(tempPath, { bigint: true });
      if (s.isSymbolicLink() || !s.isFile() || s.nlink !== 1n || tag(s) !== expectedTag) {
        throw Error("临时文件身份已变化");
      }
    };
    const job = (async () => {
      try {
        verify();
        const value = await fn(tempPath, verify, this.excerptsAbort.signal);
        verify();
        return value;
      } finally {
        try { fs.unlinkSync(tempPath); } catch {}
      }
    })();
    this.temporaryJobs.add(job);
    try {
      return await job;
    } finally {
      this.temporaryJobs.delete(job);
    }
  }

  async clearIndex(lib = this.lib) {
    if (!lib) return;
    if (this.stopping) throw Error("正在清理，请稍后重试");
    this.stopping = true;
    try {
      this.generation++;
      await this.close(2000);
      const { cache } = this.paths(lib);
      for (const suffix of CACHE_SUFFIXES) {
        try { fs.unlinkSync(cache + suffix); } catch {}
      }
      this.writeState(lib, { enabled: false, paused: true });
    } finally {
      this.stopping = false;
    }
  }

  // 兼容旧调用名称 stop(lib, clear)
  async stop(lib, _clear) {
    return this.clearIndex(lib);
  }

  close(timeoutMs = 2000) {
    if (this.closing) return this.closing;
    const worker = this.worker;
    this.worker = null;
    this.workerDir = null;
    this.syncedDb = null;
    this.rev = null;
    this.generation++;
    this.#failPending();

    const prevAbort = this.excerptsAbort;
    this.excerptsAbort = new AbortController();
    try { prevAbort.abort(); } catch {}

    const pending = (async () => {
      if (this.temporaryJobs.size) {
        await Promise.race([
          Promise.allSettled([...this.temporaryJobs]),
          new Promise((r) => setTimeout(r, Math.min(timeoutMs, 1000))),
        ]);
      }
      if (!worker) return;
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { worker.terminate().catch(() => {}); } catch {}
          finish();
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        worker.once("exit", finish);
        try {
          worker.postMessage({ stop: true });
        } catch {
          try { worker.terminate().catch(() => {}); } catch {}
          finish();
        }
      });
    })().finally(() => {
      if (this.closing === pending) this.closing = null;
    });

    this.closing = pending;
    return pending;
  }
}

module.exports = { ContentIndex };
