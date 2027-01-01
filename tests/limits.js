const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
const { readText } = require(
  join(resolve(process.env.SHIYE_MODULES || "."), "read-text"),
);
(async () => {
  const root = await fs.mkdtemp(resolve(".test-limits-"));
  try {
    for (const [name, limit] of [
      ["text", 6000000],
      ["file", 64000000],
      ["body", 1500000],
      ["lines", 50000],
    ]) {
      for (const offset of [-1, 0, 1]) {
        const n = limit + offset,
          p = join(root, "check.txt");
        const value =
          name === "text"
            ? Buffer.alloc(n, 32)
            : name === "body"
              ? "a".repeat(n - 2)
              : name === "lines"
                ? "a\n".repeat(n)
                : "";
        await fs.writeFile(p, value);
        // 文件限额需要真实大小。空文件谎报长度会在句柄核验被拒，无法触达格式验证。
        if (name === "file") await fs.truncate(p, n);
        const f = {
          name: name === "file" ? "a.docx" : "a.txt",
          size: (await fs.stat(p)).size,
        };
        if (name === "file") assert.equal(f.size,n);
        let accessed = false;
        const r = await readText(
          f,
          () => {
            accessed = true;
            return p;
          },
          undefined,
          (fn) => {
            fn();
            return true;
          },
        );
        assert(!r.authorizationLost && !r.sourceFailed);
        if (name==="file")assert.equal(r.error,offset>0 ? "文件超过 64 MB，请拆分" : "文件损坏、加密或结构不受支持");
        console.log(
          JSON.stringify({
            name,
            n,
            accessed,
            error: r.error,
            parts: r.parts?.length,
          }),
        );
        if (["text", "file"].includes(name))
          assert.equal(accessed, offset <= 0);
        else assert.equal(!!r.error, offset > 0);
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})();
