const { pkg } = require("./package-bound");
const fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
let duration = 0,
  now = 0;
// 只在该隔离进程替换时钟和解析器回包，验证同一毫秒内截止优先级，不依赖调度抖动。
Object.defineProperty(performance, "now", { value: () => now });
require("node:worker_threads").Worker = class extends EventEmitter {
  constructor() {
    super();
    queueMicrotask(() => {
      now += duration;
      this.emit("message", { parts: [{ text: "合成" }] });
      this.emit("exit");
    });
  }
};
require("node:child_process").execFile = (_tool, _args, _opts, fn) => {
  now += duration;
  fn(null, JSON.stringify([{ text: "合成" }]));
};
const { readText } = require(join(pkg, "read-text"));
(async () => {
  const root = fs.mkdtempSync(resolve(".test-clock-"));
  try {
    for (const [name, limit] of [
      ["doc.txt", 20000],
      ["doc.pdf", 90000],
    ]) {
      const path = join(root, name);
      fs.writeFileSync(path, "模拟");
      for (const delta of [-1, 0, 1]) {
        duration = limit + delta;
        const result = await readText({ name, size: 6 }, () => path);
        if (delta < 0) assert.equal(result.parts[0].text, "合成");
        else assert.match(result.error, /超时/);
        console.log(
          JSON.stringify({
            name,
            duration,
            error: result.error,
            accepted: !!result.parts,
          }),
        );
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
})();
