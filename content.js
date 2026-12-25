const { Worker } = require("node:worker_threads"),
  { join } = require("node:path"),
  fs = require("node:fs");
const guard = require("./guard");
const { hash } = require("./chunks");
const offline = { done: 0, total: 0, errors: [], hits: [], failed: true };
// 登记预检和当前窗口使用不同实例。只共享已确认且未完成的撤权，键同时绑定配置、规范根和库 ID。
const revoked = new Set();
const suffixes = ["", "-journal", "-wal", "-shm"];
function present(path) {
  return !!fs.lstatSync(path, { throwIfNoEntry: false });
}
function check(path, dir = false) {
  const s = fs.lstatSync(path);
  if (
    !(dir ? s.isDirectory() : s.isFile() && s.nlink === 1) ||
    s.uid !== process.getuid() ||
    s.mode & 0o077
  )
    throw Error("缓存权限或归属异常，请核对 " + path);
  return s;
}
class ContentIndex {
  constructor(profile) {
    this.profile = profile;
    this.seq = 0;
    this.failures = new Map();
    this.unavailable = new Set();
    this.generation = 0;
    this.temporaryJobs = new Set();
    this.pending = new Map();
  }
  paths(lib) {
    const id = hash([lib.root, lib.db.id]),
      dir = join(this.profile, "index-" + id);
    return {
      id,
      dir,
      stop: join(this.profile, "paused-" + id),
      request: join(dir, "clear.pending"),
      cache: join(dir, "content.sqlite"),
      legacy: join(this.profile, "content-v1-" + id + ".sqlite"),
    };
  }
  // 正式标记可能根本没创建。只认本分区的固定请求，不从随机临时件或旧库同名文件推定授权。
  clearRequest(lib) {
    const { dir, request, id } = this.paths(lib);
    if (!present(dir)) return false;
    check(dir, true);
    if (!present(request)) return false;
    this.verifyRequest(request, id);
    return true;
  }
  verifyRequest(path, id) {
    const expected = "clearing:" + id;
    try {
      const s = check(path);
      if (
        (s.mode & 0o7777) === 0o600 &&
        s.size === expected.length &&
        fs.readFileSync(path, "utf8") === expected
      )
        return;
    } catch (error) {
      throw Error(
        "清理请求归属不明，请保留并人工核对 " + path + " · " + error.message,
      );
    }
    throw Error("清理请求归属不明，请保留并人工核对 " + path);
  }
  rememberClear(lib) {
    const { dir, request, id } = this.paths(lib);
    if (!present(dir)) {
      fs.mkdirSync(dir, { mode: 0o700 });
      guard.flush(this.profile);
    }
    if (!this.clearRequest(lib)) {
      // 直接写最终名会把短写永久变成未知请求。只有核准的完整临时件才可独占发布。
      const tmp = join(
        dir,
        "clear-" + require("node:crypto").randomUUID() + ".tmp",
      );
      try {
        fs.writeFileSync(tmp, "clearing:" + id, {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        this.verifyRequest(tmp, id);
        guard.publishRequest(dir, tmp);
        guard.flush(dir);
        this.verifyRequest(request, id);
      } catch (error) {
        // 崩溃后没有临时件的创建凭据，不能凭文件名前缀接管或清扫。
        throw Error(error.message + " · 请人工核对临时件 " + tmp);
      }
    }
  }
  stopState(lib) {
    const stored = this.diskStop(lib);
    return revoked.has(this.paths(lib).stop) ? "clearing" : stored;
  }
  diskStop(lib) {
    const { stop } = this.paths(lib);
    const pending = this.clearRequest(lib);
    if (!present(stop)) return pending ? "clearing" : null;
    const s = check(stop);
    if (s.size > 8) throw Error("停建标记异常 " + stop);
    const value = fs.readFileSync(stop, "utf8");
    if (!["paused", "clearing"].includes(value))
      throw Error("停建标记异常 " + stop);
    return pending ? "clearing" : value;
  }
  checkTransfer(previous, next, from) {
    // 只有刚核准的当前根代表用户意图；历史根在退役清理后也有 paused。
    const { dir, legacy } = this.paths(next);
    const target = this.stopState(next);
    if (this.stopState(previous) !== from)
      throw Error("确认期间停建状态变化，请重新定位");
    if (
      present(dir) ||
      suffixes.some((s) => present(legacy + s)) ||
      (target && target !== from)
    )
      throw Error("新分区已有缓存或停建状态冲突，请核对后重新定位");
    return target;
  }
  async inheritStop(previous, next, from, recheck) {
    let target = this.checkTransfer(previous, next, from);
    if (!from) return;
    const { stop } = this.paths(next);
    const source = this.paths(previous);
    // 登记被替换前，重开只能找到原分区。先把内存撤权变成该分区可核对的请求，不能只留新根标记。
    const pending = this.clearRequest(previous);
    if (
      pending ||
      (revoked.has(source.stop) && this.diskStop(previous) !== "clearing")
    ) {
      try {
        // 上次可能已独占改名却没刷完目录，即使重载后也要补齐两级目录的持久化。
        if (pending) guard.flush(source.dir);
        else this.rememberClear(previous);
        guard.flush(this.profile);
      } catch (error) {
        throw Error(
          "原分区清理请求未能持久化，请恢复写入后重试重新定位 " +
            source.request +
            " · " +
            error.message,
        );
      }
      await recheck();
      target = this.checkTransfer(previous, next, from);
    }
    if (this.diskStop(previous) !== from)
      throw Error("原分区停建凭据已变化，请重新核对");
    // 登记不能先于禁读意图生效。前次中断可能只留下同值标记，必须重新刷盘。
    if (!target)
      fs.writeFileSync(stop, from, { flag: "wx", mode: 0o600, flush: true });
    else {
      const fd = fs.openSync(
        stop,
        fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0),
      );
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    guard.flush(this.profile);
    // 两次刷盘都可能较慢，登记和卷目录身份须在最后一次写入后再次核对。
    await recheck();
    if (
      this.checkTransfer(previous, next, from) !== from ||
      this.diskStop(next) !== from ||
      this.diskStop(previous) !== from
    )
      throw Error("迁址期间停建状态变化");
  }
  suspend() {
    this.invalidate();
    this.rev = null;
  }
  async temporary(lib, name, bytes, fn) {
    if (this.lib !== lib || !this.worker || this.rev !== lib.db.rev)
      throw Error("索引会话已失效");
    const worker = this.worker;
    const task = guard.staged(this.paths(lib).dir, "excerpt", name, bytes, fn);
    this.temporaryJobs.add(task);
    let result;
    try {
      result = await task;
    } finally {
      this.temporaryJobs.delete(task);
    }
    if (this.worker !== worker || this.rev !== lib.db.rev)
      throw Error("资料库已变化");
    return result;
  }
  sync(lib, action) {
    if (!lib) return;
    const { id, dir, cache, stop, request } = this.paths(lib);
    // 写入标记本身也可能失败；仅看磁盘会让 IPC 的 finally 重启旧任务。
    if (this.stopping || this.failures.has(stop)) {
      if (action === "rebuild") throw Error("清理尚未完成，请重新清理残留");
      return;
    }
    if (this.unavailable.has(stop) && !action) return;
    const stopped = revoked.has(stop) || present(stop) || present(request);
    if (this.lib !== lib || !this.worker || stopped) {
      this.close();
      this.lib = lib;
      if (stopped) {
        if (action !== "rebuild") return;
        if (this.stopState(lib) !== "paused")
          throw Error("清理尚未完成，请重新清理残留");
      }
      if (!present(dir)) fs.mkdirSync(dir, { mode: 0o700 });
      check(dir, true);
      guard.clean(dir, "excerpt");
      for (const suffix of suffixes)
        if (present(cache + suffix)) check(cache + suffix);
      if (present(stop)) fs.unlinkSync(stop);
      this.epoch = new Int32Array(new SharedArrayBuffer(4));
      const worker = (this.worker = new Worker(
        join(__dirname, "index-worker.js"),
        {
          workerData: {
            root: lib.root,
            cache,
            partition: id,
            epoch: this.epoch,
          },
        },
      ));
      worker.on("message", ({ id, result }) => {
        if (worker !== this.worker) return;
        this.pending.get(id)?.(result);
        this.pending.delete(id);
      });
      this.unavailable.delete(stop);
      worker.on("error", () => {
        // SQLite 回收失败必须先隔离该分区；普通 IPC 收尾不能无限重试并误报完成。
        if (worker === this.worker) {
          this.unavailable.add(stop);
          this.close();
        }
      });
      worker.on("exit", () => {
        if (worker === this.worker) this.close();
      });
    }
    if (this.rev === lib.db.rev && !action) return;
    this.invalidate();
    this.rev = lib.db.rev;
    this.worker.postMessage({
      digest: hash(lib.db),
      generation: Atomics.load(this.epoch, 0),
      files: lib.db.items
        .filter((r) => !r.deleted)
        .flatMap((r) => {
          const common = { library: lib.db.id, docId: r.id };
          return [
            ...r.files.map(({ key, name, size, hash }) => ({
              ...common,
              key,
              name,
              size,
              hash,
            })),
            ...(r.text?.trim()
              ? [
                  {
                    ...common,
                    key: "note-" + r.id,
                    note: true,
                    text: r.text,
                    hash: hash(r.text),
                  },
                ]
              : []),
          ];
        }),
      retry: action === "retry",
      reset: action === "rebuild",
    });
  }
  invalidate() {
    this.generation++;
    if (this.epoch) Atomics.add(this.epoch, 0, 1);
    for (const resolve of this.pending.values()) resolve(offline);
    this.pending.clear();
  }
  blocked(lib) {
    if (!lib || this.stopping) return true;
    const { stop, request } = this.paths(lib);
    return (
      revoked.has(stop) ||
      this.failures.has(stop) ||
      this.unavailable.has(stop) ||
      present(stop) ||
      present(request)
    );
  }
  // 只有主进程完成库登记和根身份核对后才能调用；查询本身绝不触发删除。
  async resume(lib) {
    const { stop } = this.paths(lib);
    this.lib = lib;
    try {
      if (this.stopState(lib) === "clearing") return await this.stop(lib, true);
      for (const root of lib.priorRoots || [])
        await this.stop({ root, db: lib.db }, true);
    } catch (e) {
      this.failures.set(stop, e.message);
      throw e;
    }
  }
  async stop(lib, clear) {
    if (this.stopping) throw Error("正在清理，请稍后重试");
    this.stopping = true;
    // 在任何可失败的磁盘操作之前撤销消息代次，先禁读，等线程及摘录退出后才删除。
    this.suspend();
    const { stop } = this.paths(lib);
    revoked.add(stop);
    try {
      await this.cleanPartition(lib, true);
      this.failures.delete(stop);
      this.unavailable.delete(stop);
    } catch (e) {
      const reason =
        "缓存清理未完成，请核对残留后重试 " + stop + " · " + e.message;
      this.failures.set(stop, reason);
      throw Error(reason);
    } finally {
      this.stopping = false;
    }
  }
  async cleanPartition(lib, closeCurrent = false) {
    const { dir, cache, legacy, stop, request } = this.paths(lib);
    const mark = (value) => {
      if (present(stop)) {
        check(stop);
        if (!["clearing", "paused"].includes(fs.readFileSync(stop, "utf8")))
          throw Error("未知停建标记 " + stop);
      }
      // 同名未知文件不能因写入异常而被兜底删除；未改名的随机标记仅含状态字。
      const tmp = stop + "." + require("node:crypto").randomUUID();
      fs.writeFileSync(tmp, value, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmp, stop);
      guard.flush(this.profile);
    };
    try {
      mark("clearing");
    } catch (error) {
      // 首次写入可能连临时件都没有。分区目录可写时另存已确认的请求，仍须正式标记刷盘才准清理。
      let fallback = "";
      try {
        if (!present(stop)) {
          this.rememberClear(lib);
          fallback = "已保留本分区清理请求，正式标记仍需重试 " + request;
        }
      } catch (e) {
        fallback =
          "无法确认分区清理请求，下次启动可能恢复索引 " +
          request +
          " · " +
          e.message;
      }
      try {
        mark("clearing");
      } catch {
        throw Error(
          "无法确认停建意图已持久化，下次启动前请核对 " +
            stop +
            " · " +
            error.message +
            (fallback ? " · " + fallback : ""),
        );
      }
      throw error;
    } finally {
      if (closeCurrent) await this.close();
    }
    // 重开也要走同一持久化关口。正式 clearing 已落盘且关库成功后，才可以移除已核对的请求。
    if (this.clearRequest(lib)) {
      fs.unlinkSync(request);
      guard.flush(dir);
    }
    const residual = [];
    if (present(dir)) {
      check(dir, true);
      for (const kind of ["parse", "excerpt"])
        try {
          guard.clean(dir, kind);
        } catch {
          residual.push(join(dir, kind + ".pending"));
        }
    }
    for (const base of [cache, legacy])
      for (const suffix of suffixes) {
        const path = base + suffix;
        try {
          check(path);
          fs.unlinkSync(path);
        } catch (e) {
          if (e.code !== "ENOENT") residual.push(path);
        }
      }
    if (lib.priorRoots?.length) {
      for (const root of lib.priorRoots)
        try {
          await this.cleanPartition({ root, db: lib.db });
        } catch (e) {
          residual.push(e.message);
        }
    }
    if (!residual.length) {
      if (present(dir)) guard.flush(dir);
      try {
        mark("paused");
        revoked.delete(stop);
      } catch (e) {
        mark("clearing");
        throw e;
      }
    }
    if (residual.length)
      throw Error("缓存仍有残留，请核对权限后重新清理 " + residual.join("、"));
  }
  async query(q) {
    const generation = this.generation;
    const result = await this.request({ q: String(q).trim().slice(0, 256) });
    if (!this.lib) return result;
    const { cache, stop } = this.paths(this.lib);
    let size = 0;
    for (const s of suffixes)
      try {
        size += check(cache + s).size;
      } catch {}
    return {
      ...(generation === this.generation ? result : offline),
      cache,
      size,
      paused: this.blocked(this.lib),
      residual:
        this.failures.get(stop) ||
        (this.unavailable.has(stop)
          ? "索引或空间回收失败，请核对空间后重建或清理 " + cache
          : undefined),
    };
  }
  async validate(key) {
    const generation = this.generation;
    return (
      !!(await this.request({ validate: key })).valid &&
      generation === this.generation
    );
  }
  async excerpt(key, budget, signal) {
    const worker = this.worker;
    while (worker && worker === this.worker) {
      signal.throwIfAborted();
      const generation = this.generation;
      const result = await this.request({ key, budget });
      if (generation !== this.generation || worker !== this.worker)
        return offline;
      if (!result.pending) return result;
      await require("node:timers/promises").setTimeout(120, null, { signal });
    }
    return offline;
  }
  request(message) {
    if (!this.worker || this.rev !== this.lib.db.rev || this.blocked(this.lib))
      return Promise.resolve(offline);
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.worker.postMessage({ id, ...message });
    });
  }
  async close() {
    this.invalidate();
    const worker = this.worker;
    this.worker = null;
    this.rev = null;
    // close 可在切库或重复失效时再次进入，后一次必须继承尚未完成的关闭。
    const pending = Promise.all([
      this.closing,
      worker?.terminate(),
      Promise.allSettled(this.temporaryJobs),
    ]);
    this.closing = pending;
    await pending;
    if (this.closing === pending) this.closing = null;
  }
}
module.exports = { ContentIndex };
