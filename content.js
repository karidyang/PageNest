const { Worker } = require("node:worker_threads"),
  { join } = require("node:path"),
  { createHash } = require("node:crypto");
const offline = { done: 0, total: 0, errors: [], hits: [], failed: true };
class ContentIndex {
  constructor(profile) {
    this.profile = profile;
    this.pending = new Map();
    this.seq = 0;
  }
  sync(lib, action) {
    if (!lib) return;
    if (this.lib !== lib || !this.worker) {
      this.close();
      this.lib = lib;
      const id = createHash("sha256")
        .update(JSON.stringify([lib.root, lib.db.id]))
        .digest("hex");
      const worker = (this.worker = new Worker(
        join(__dirname, "index-worker.js"),
        {
          workerData: {
            root: lib.root,
            cache: join(this.profile, "content-v1-" + id + ".sqlite"),
          },
        },
      ));
      worker.on("message", ({ id, result }) => {
        this.pending.get(id)?.(result);
        this.pending.delete(id);
      });
      worker.on("error", () => {});
      worker.on("exit", () => {
        if (worker === this.worker) this.close();
      });
    }
    if (this.rev === lib.db.rev && !action) return;
    this.rev = lib.db.rev;
    // 只传在用的库内副本，避免把移动凭据、历史资料或配置送进解析流程。
    this.worker.postMessage({
      files: lib.db.items
        .filter((r) => !r.deleted)
        .flatMap((r) =>
          r.files.map(({ key, name, size, hash }) => ({
            key,
            name,
            size,
            hash,
          })),
        ),
      retry: action === "retry",
      reset: action === "rebuild",
    });
  }
  query(q) {
    return this.request({ q: String(q).trim().toLowerCase().slice(0, 256) });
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
    if (!this.worker) return Promise.resolve(offline);
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.worker.postMessage({
        id,
        ...message,
      });
    });
  }
  async close() {
    for (const resolve of this.pending.values()) resolve(offline);
    this.pending.clear();
    const worker = this.worker;
    this.worker = null;
    this.rev = null;
    await worker?.terminate();
  }
}
module.exports = { ContentIndex };
