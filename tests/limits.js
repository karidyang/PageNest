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
        const f = {
          name: name === "file" ? "a.docx" : "a.txt",
          size: name === "file" ? n : (await fs.stat(p)).size,
        };
        let accessed = false;
        const r = await readText(f, () => {
          accessed = true;
          return p;
        });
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
