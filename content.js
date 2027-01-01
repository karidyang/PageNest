"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { join } = path;
const { randomUUID, createHash } = require("node:crypto");
const { Worker } = require("node:worker_threads");
const { hash } = require("./chunks");

const CACHE_SUFFIXES = ["", "-wal", "-shm", "-journal"];
const LEGACY_PENDING_FILES = ["clear.pending", "guard.pending", "cancel.pending"];

function legacyPartId(root, libraryId, instance = null) {
  return createHash("sha256")
    .update(JSON.stringify(instance ? [root, libraryId, instance] : [root, libraryId]))
    .digest("hex");
}

function unlinkStrict(filePath) {
  try {
    fs.unlinkSync(filePath);
    return null;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    return {
      path: filePath,
      code: err?.code || "EIO",
      message: err?.message || "删除失败",
    };
  }
}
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

function probePath(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    return { status: "present", stat, code: null };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "absent", stat: null, code: err.code };
    }
    return { status: "unverifiable", stat: null, code: err?.code || "EIO" };
  }
}

function readStateFileProbe(filePath) {
  const probe = probePath(filePath);
  if (probe.status === "absent") return { status: "absent", data: null, code: probe.code };
  if (probe.status === "unverifiable") return { status: "unverifiable", data: null, code: probe.code };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && typeof parsed.paused === "boolean") {
      return { status: "present", data: parsed, code: null };
    }
    return { status: "unverifiable", data: null, code: "EINVAL" };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "absent", data: null, code: err.code };
    }
    return { status: "unverifiable", data: null, code: err?.code || "EIO" };
  }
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

function inspectCacheFiles(cachePath) {
  let bytes = 0;
  let unverifiable = false;
  for (const suffix of CACHE_SUFFIXES) {
    const probe = probePath(cachePath + suffix);
    if (probe.status === "unverifiable") {
      unverifiable = true;
    } else if (probe.status === "present" && probe.stat.isFile() && !probe.stat.isSymbolicLink()) {
      bytes += probe.stat.size;
    }
  }
  return { bytes, unverifiable };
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
      fallbackStateFile: join(this.profile, "index-state-" + id + ".json"),
      cache: join(dir, "content.sqlite"),
    };
  }

  // 严格按旧版 a5f6ebf9 公式推导仅属于“当前这一资料库（lib.db.id）”的历史分区，绝不模糊扫描或误触他库。
  legacyPartitions(lib) {
    const libId = typeof lib?.db?.id === "string" ? lib.db.id : "";
    if (!libId) return [];
    const newDirName = "index-" + safeLibId(lib);
    const pairs = [];
    const seenPairs = new Set();
    const addPair = (rootPath, instance = null) => {
      if (typeof rootPath !== "string" || !rootPath || !path.isAbsolute(rootPath)) return;
      const inst = typeof instance === "string" && instance ? instance : null;
      const key = JSON.stringify([rootPath, inst]);
      if (seenPairs.has(key)) return;
      seenPairs.add(key);
      pairs.push([rootPath, inst]);
    };

    if (typeof lib.root === "string" && lib.root) {
      addPair(lib.root, null);
      if (lib.instance) addPair(lib.root, lib.instance);
      try {
        const real = fs.realpathSync(lib.root);
        if (real && real !== lib.root) {
          addPair(real, null);
          if (lib.instance) addPair(real, lib.instance);
        }
      } catch {}
    }

    for (const regName of ["location-v2.json", "library-registry.json"]) {
      const raw = readJsonSafe(join(this.profile, regName));
      const data = raw?.data && typeof raw.data === "object" ? raw.data : raw;
      const row =
        data?.roots && typeof data.roots === "object" && Object.hasOwn(data.roots, libId)
          ? data.roots[libId]
          : null;
      if (!row || typeof row !== "object") continue;
      if (typeof row.root === "string") {
        addPair(row.root, null);
        if (typeof row.instance === "string" && row.instance) addPair(row.root, row.instance);
      }
      if (Array.isArray(row.priorRoots)) {
        for (let i = 0; i < row.priorRoots.length; i++) {
          const pr = row.priorRoots[i];
          if (typeof pr !== "string") continue;
          addPair(pr, null);
          const pi = Array.isArray(row.priorInstances) ? row.priorInstances[i] : null;
          if (typeof pi === "string" && pi) addPair(pr, pi);
        }
      }
    }

    const out = [];
    const seenIds = new Set();
    for (const [rootPath, inst] of pairs) {
      const pid = legacyPartId(rootPath, libId, inst);
      if (seenIds.has(pid) || "index-" + pid === newDirName) continue;
      seenIds.add(pid);
      const dir = join(this.profile, "index-" + pid);
      out.push({
        id: pid,
        dir,
        cache: join(dir, "content.sqlite"),
        stop: join(this.profile, "paused-" + pid),
        v1: join(this.profile, "content-v1-" + pid + ".sqlite"),
      });
    }
    return out;
  }

  inspectLegacyPartitions(lib) {
    let hasPauseOrPending = false;
    let hasUnverifiable = false;
    let legacyBytes = 0;
    for (const lp of this.legacyPartitions(lib)) {
      const stopProbe = probePath(lp.stop);
      if (stopProbe.status === "present") hasPauseOrPending = true;
      else if (stopProbe.status === "unverifiable") hasUnverifiable = true;

      const v1Info = inspectCacheFiles(lp.v1);
      legacyBytes += v1Info.bytes;
      if (v1Info.unverifiable) hasUnverifiable = true;

      const dirProbe = probePath(lp.dir);
      if (dirProbe.status === "unverifiable") {
        hasUnverifiable = true;
        continue;
      }
      if (dirProbe.status === "absent") continue;

      for (const name of LEGACY_PENDING_FILES) {
        const p = probePath(join(lp.dir, name));
        if (p.status === "present") hasPauseOrPending = true;
        else if (p.status === "unverifiable") hasUnverifiable = true;
      }
      const cacheInfo = inspectCacheFiles(lp.cache);
      legacyBytes += cacheInfo.bytes;
      if (cacheInfo.unverifiable) hasUnverifiable = true;
    }
    return { hasPauseOrPending, hasUnverifiable, legacyBytes };
  }

  inspectLibraryCache(lib) {
    if (!lib) return { size: 0, unverifiable: false, hasPendingMarker: false };
    const { cache, stateFile, fallbackStateFile } = this.paths(lib);
    const newInfo = inspectCacheFiles(cache);
    const statePrimary = readStateFileProbe(stateFile);
    const stateFallback = readStateFileProbe(fallbackStateFile);
    const stateUnverifiable =
      statePrimary.status === "unverifiable" || stateFallback.status === "unverifiable";
    const legacyInfo = this.inspectLegacyPartitions(lib);
    return {
      size: newInfo.bytes + legacyInfo.legacyBytes,
      unverifiable: newInfo.unverifiable || stateUnverifiable || legacyInfo.hasUnverifiable,
      hasPendingMarker: legacyInfo.hasPauseOrPending,
    };
  }

  computeLibraryCacheSize(lib) {
    return this.inspectLibraryCache(lib).size;
  }

  cleanupLegacyPartitions(lib) {
    const failures = [];
    let removed = 0;
    for (const lp of this.legacyPartitions(lib)) {
      const targets = [
        ...CACHE_SUFFIXES.map((s) => lp.cache + s),
        ...CACHE_SUFFIXES.map((s) => lp.v1 + s),
        lp.stop,
        ...LEGACY_PENDING_FILES.map((name) => join(lp.dir, name)),
      ];
      for (const filePath of targets) {
        const existed = probePath(filePath).status === "present";
        const fail = unlinkStrict(filePath);
        if (fail) failures.push(fail);
        else if (existed) removed++;
      }
      try {
        fs.rmdirSync(lp.dir);
      } catch {}
    }
    return { failures, removed };
  }

  hasLegacyPauseOrPending(lib) {
    const info = this.inspectLegacyPartitions(lib);
    return info.hasPauseOrPending || info.hasUnverifiable;
  }

  // 首次升级迁移旧停建/未完成清理意图：仅当新版主/备状态均确认为 absent 时运行。
  // 若旧分区探测遇 EACCES/EPERM/EIO（如 0400 目录），必须 fail-closed 持久化停建并打标 legacyVerifyPending，
  // 绝不写入 enabled: true、绝不触发自动同步、不破坏旧目录内未完成清理意图；
  // 仅在可读确认命中旧标记时先持久化停建，再清理仅属本库的旧明文与旧标记，绝不触碰他库。
  inheritLegacyPauseState(lib) {
    const legacy = this.inspectLegacyPartitions(lib);
    if (legacy.hasUnverifiable) {
      try {
        const state = this.writeState(lib, {
          enabled: false,
          paused: true,
          legacyVerifyPending: true,
        });
        return { ...state, unverifiedLegacy: true };
      } catch {
        return {
          enabled: false,
          paused: true,
          updatedAt: null,
          legacyVerifyPending: true,
          unverifiedLegacy: true,
        };
      }
    }
    if (!legacy.hasPauseOrPending) return null;
    let state;
    try {
      state = this.writeState(lib, { enabled: false, paused: true });
    } catch {
      return { enabled: false, paused: true, updatedAt: null, unverifiedLegacy: true };
    }
    try {
      const cleaned = this.cleanupLegacyPartitions(lib);
      if (cleaned.failures.length > 0) {
        try {
          state = this.writeState(lib, {
            enabled: false,
            paused: true,
            legacyVerifyPending: true,
          });
        } catch {}
        return { ...state, legacyVerifyPending: true, unverifiedLegacy: false };
      }
    } catch {}
    return state;
  }

  readState(lib) {
    if (!lib) return { enabled: false, paused: true, updatedAt: null };
    const { stateFile, fallbackStateFile } = this.paths(lib);
    const primaryProbe = readStateFileProbe(stateFile);
    const fallbackProbe = readStateFileProbe(fallbackStateFile);

    // 若读取主/备状态文件本身遇 EACCES/EPERM/EIO 或损坏，fail-closed 视为停建 + 残留待核查，绝不默认启用。
    if (primaryProbe.status === "unverifiable" || fallbackProbe.status === "unverifiable") {
      return {
        enabled: false,
        paused: true,
        updatedAt: null,
        unverifiedLegacy: true,
        stateUnverifiable: true,
      };
    }

    let chosen = null;
    if (primaryProbe.status === "present" && fallbackProbe.status === "present") {
      const pt = Date.parse(primaryProbe.data.updatedAt || "") || 0;
      const ft = Date.parse(fallbackProbe.data.updatedAt || "") || 0;
      chosen = ft >= pt ? fallbackProbe.data : primaryProbe.data;
    } else if (fallbackProbe.status === "present") {
      chosen = fallbackProbe.data;
    } else if (primaryProbe.status === "present") {
      chosen = primaryProbe.data;
    }

    if (chosen) {
      const state = {
        enabled: chosen.enabled !== false && !chosen.paused,
        paused: chosen.paused === true,
        updatedAt: typeof chosen.updatedAt === "string" ? chosen.updatedAt : null,
        legacyVerifyPending: chosen.legacyVerifyPending === true,
        unverifiedLegacy: false,
      };
      // 若此前因旧分区不可读（如 0400）进入 fail-closed 停建，权限恢复后在冷启时重新核查并清理同库残留，仍严格保持停建。
      if (state.paused && state.legacyVerifyPending) {
        const legacy = this.inspectLegacyPartitions(lib);
        if (legacy.hasUnverifiable) {
          return { ...state, unverifiedLegacy: true };
        }
        try {
          const cleaned = this.cleanupLegacyPartitions(lib);
          if (cleaned.failures.length === 0) {
            const settled = this.writeState(lib, { enabled: false, paused: true });
            return { ...settled, legacyVerifyPending: false, unverifiedLegacy: false };
          }
        } catch {}
        return { ...state, unverifiedLegacy: false };
      }
      return state;
    }

    const inherited = this.inheritLegacyPauseState(lib);
    if (inherited) return inherited;
    return { enabled: true, paused: false, updatedAt: null };
  }

  writeState(lib, next) {
    const { stateFile, fallbackStateFile } = this.paths(lib);
    const state = {
      enabled: !!next.enabled,
      paused: !!next.paused,
      ...(next.legacyVerifyPending ? { legacyVerifyPending: true } : {}),
      updatedAt: new Date().toISOString(),
    };
    try {
      writeJsonAtomic(stateFile, state);
      try { fs.unlinkSync(fallbackStateFile); } catch {}
    } catch (err) {
      if (err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "EROFS") {
        // 索引分区目录只读或无写权时，在配置根目录原子落盘停建状态，确保冷重启依然保持停建。
        writeJsonAtomic(fallbackStateFile, state);
      } else {
        throw err;
      }
    }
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
    const ok = !!(ack && ack.ok === true && this.generation === gen);
    if (ok) {
      // 新 WAL 分区就绪后，自动清理本库旧分区陈旧明文副本，避免双份明文长期并存（绝不影响他库）。
      try {
        this.cleanupLegacyPartitions(lib);
      } catch {}
    }
    return ok;
  }

  async query(q = "") {
    if (!this.lib) {
      return { ...OFFLINE, paused: false, awaiting: false, size: 0, cache: "" };
    }
    const { cache } = this.paths(this.lib);
    const st = this.readState(this.lib);
    const cacheInfo = this.inspectLibraryCache(this.lib);
    const paused = st.paused === true || st.enabled === false;
    const residualCache =
      cacheInfo.size > 0 ||
      cacheInfo.unverifiable ||
      cacheInfo.hasPendingMarker ||
      st.unverifiedLegacy === true ||
      st.legacyVerifyPending === true ||
      st.stateUnverifiable === true;
    if (paused) {
      return {
        ...OFFLINE,
        paused: true,
        awaiting: false,
        residualCache,
        cache,
        size: cacheInfo.size,
      };
    }
    if (!this.worker) {
      // 尚未启动 worker 时返回温和的非报错占位，待 sync 后立即恢复。
      return {
        ...OFFLINE,
        paused: false,
        awaiting: false,
        cache,
        size: cacheInfo.size,
      };
    }
    const gen = this.generation;
    const lib = this.lib;
    const result = await this.#send({ q: String(q || "").trim().slice(0, 256) }, 10000);
    if (!result || result.failed || this.lib !== lib || this.generation !== gen || this.isPaused(lib)) {
      const curState = this.readState(lib);
      const curInfo = this.inspectLibraryCache(lib);
      const curPaused = curState.paused === true || curState.enabled === false;
      const curResidual =
        curPaused &&
        (curInfo.size > 0 ||
          curInfo.unverifiable ||
          curInfo.hasPendingMarker ||
          curState.unverifiedLegacy === true ||
          curState.legacyVerifyPending === true ||
          curState.stateUnverifiable === true);
      return {
        ...OFFLINE,
        paused: curPaused,
        awaiting: false,
        residualCache: curResidual,
        cache,
        size: curInfo.size,
      };
    }
    const out = {
      ...result,
      paused: false,
      awaiting: false,
      cache,
      size: this.computeLibraryCacheSize(lib),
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
    if (!lib) return { cleared: true, paused: true };
    if (this.stopping) throw Error("正在清理，请稍后重试");
    this.stopping = true;
    try {
      this.generation++;
      await this.close(2000);
      // 先原子写入 paused: true 保证停建生效，再严格清理新分区与同库所有旧分区缓存文件。
      this.writeState(lib, { enabled: false, paused: true });
      const { dir, cache } = this.paths(lib);
      const failures = [];
      for (const suffix of CACHE_SUFFIXES) {
        const fail = unlinkStrict(cache + suffix);
        if (fail) failures.push(fail);
      }
      try {
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith("excerpt-")) {
            const fail = unlinkStrict(join(dir, name));
            if (fail) failures.push(fail);
          }
        }
      } catch (err) {
        if (err?.code !== "ENOENT") {
          failures.push({ path: dir, code: err?.code || "EIO", message: err?.message || "读取目录失败" });
        }
      }
      const legacy = this.cleanupLegacyPartitions(lib);
      failures.push(...legacy.failures);
      if (legacy.failures.length > 0) {
        try {
          this.writeState(lib, { enabled: false, paused: true, legacyVerifyPending: true });
        } catch {}
      }
      if (failures.length > 0) {
        const names = [...new Set(failures.map((f) => path.basename(f.path)))].slice(0, 4).join("、");
        const err = Error(
          `索引已停建，但存在未清理缓存残留（${failures[0].code}：${names}），请检查权限后重试清空`,
        );
        err.code = failures[0].code;
        err.paused = true;
        err.failures = failures;
        throw err;
      }
      return { cleared: true, paused: true, removedLegacy: legacy.removed };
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
