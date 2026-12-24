const { Worker } = require("node:worker_threads"),
  { join } = require("node:path"),
  fs = require("node:fs");
const { hash } = require("./chunks");
const offline = { done: 0, total: 0, errors: [], hits: [], failed: true };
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
    this.pending = new Map();
  }
  paths(lib) {
    const id = hash([lib.root, lib.db.id]),
      dir = join(this.profile, "index-" + id);
    return {
      id,
      dir,
      stop: join(this.profile, "paused-" + id),
      cache: join(dir, "content.sqlite"),
      legacy: join(this.profile, "content-v1-" + id + ".sqlite"),
    };
  }
  sync(lib, action) {
    if (!lib) return;
    const { id, dir, cache, stop } = this.paths(lib);
    if (this.lib !== lib || !this.worker) {
      this.close();
      this.lib = lib;
      if (present(stop)) {
        if (action !== "rebuild") return;
        check(stop);
        if (fs.readFileSync(stop, "utf8") !== "paused")
          throw Error("清理尚未完成，请重新清理残留");
      }
      if (!present(dir)) fs.mkdirSync(dir, { mode: 0o700 });
      check(dir, true);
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
      worker.on("error", () => {});
      worker.on("exit", () => {
        if (worker === this.worker) this.close();
      });
    }
    if (this.rev === lib.db.rev && !action) return;
    this.invalidate();
    this.rev = lib.db.rev;
    this.worker.postMessage({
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
    if (this.epoch) Atomics.add(this.epoch, 0, 1);
    for (const resolve of this.pending.values()) resolve(offline);
    this.pending.clear();
  }
  async stop(lib, clear) {
    const { dir, cache, legacy, stop } = this.paths(lib);
    const mark = (value) => {
      const tmp = stop + "." + require("node:crypto").randomUUID();
      fs.writeFileSync(tmp, value, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmp, stop);
    };
    if (present(stop)) check(stop);
    if (clear || !present(stop)) mark(clear ? "clearing" : "paused");
    const fd = fs.openSync(this.profile, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    await this.close();
    if (!clear) return;
    const residual = [];
    if (present(dir)) check(dir, true);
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
    if (!residual.length) mark("paused");
    if (residual.length)
      throw Error("缓存仍有残留，请核对权限后重新清理 " + residual.join("、"));
  }
  async query(q) {
    const result = await this.request({ q: String(q).trim().slice(0, 256) });
    if (!this.lib) return result;
    const { cache, stop } = this.paths(this.lib);
    let size = 0;
    for (const s of suffixes)
      try {
        size += check(cache + s).size;
      } catch {}
    return { ...result, cache, size, paused: present(stop) };
  }
  async validate(key) {
    return !!(await this.request({ validate: key })).valid;
  }
  async excerpt(key, budget, signal) {
    const worker = this.worker;
    while (worker && worker === this.worker) {
      signal.throwIfAborted();
      const result = await this.request({ key, budget });
      if (!result.pending) return result;
      await require("node:timers/promises").setTimeout(120, null, { signal });
    }
    return offline;
  }
  request(message) {
    if (!this.worker || this.rev !== this.lib.db.rev)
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
    await worker?.terminate();
  }
}
module.exports = { ContentIndex };
