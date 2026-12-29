const fs = require("node:fs/promises"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { Library, exists } = require("../library");
(async () => {
  const root = await fs.mkdtemp(path.resolve(".test-large-"));
  try {
    const lib = await Library.create(path.join(root, "库"));
    const p = path.join(root, "样本.bin");
    await fs.writeFile(p, "开始");
    await fs.truncate(p, 1024 ** 3);
    const source = await lib.describe(p);
    const start = Date.now();
    let ticks = 0,
      progress = 0;
    const timer = setInterval(() => ticks++, 50);
    try {
      await lib.save(
        {
          transfer: "move",
          p: -1,
          dir: 0,
          title: "",
          text: "",
          src: "",
          note: "",
          files: [source],
        },
        () => progress++,
      );
    } finally {
      clearInterval(timer);
    }
    assert.equal(await exists(p), false);
    const next = await Library.open(lib.root);
    await next.verify(next.db.items[0].files[0]);
    console.log("1 GiB 文件导入与重启验证通过", {
      ms: Date.now() - start,
      ticks,
      progress,
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})();
