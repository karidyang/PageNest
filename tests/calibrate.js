const fs = require("node:fs/promises"),
  path = require("node:path"),
  { createHash, randomUUID } = require("node:crypto"),
  assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const pkg = process.env.SHIYE_MODULES;
const { Library, allFiles } = require(path.join(pkg, "library"));
const { ContentIndex } = require(path.join(pkg, "content"));
(async () => {
  const root = await fs.mkdtemp(path.resolve(".test-cal-")),
    profile = path.join(root, "profile");
  await fs.mkdir(profile, { mode: 0o700 });
  const lib = await Library.create(path.join(root, "library"));
  const index = new ContentIndex(profile);
  try {
    const samples = process.argv.slice(2);
    assert.equal(samples.length, 5);
    const inputs = await Promise.all(
      samples.map(async (p) => {
        const bytes = await fs.readFile(p);
        return {
          p,
          hash: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        };
      }),
    );
    console.log(JSON.stringify(inputs));
    const row = {
      id: 1,
      kind: "组合资料",
      title: "校准",
      text: "",
      note: "",
      src: "",
      p: -1,
      dir: 0,
      created: Date.now(),
      updated: Date.now(),
      files: [],
      removed: [],
    };
    for (let i = 0; i < 1000; i++) {
      const { p, hash, size } = inputs[i % 5],
        name = i + path.extname(p),
        f = { key: randomUUID(), name, original: name, hash, size };
      await fs.copyFile(p, await lib.file(f, true));
      row.files.push(f);
    }
    await lib.commit((db) => {
      db.seq = 1;
      db.items.push(row);
    });
    const bytes = row.files.reduce((n, f) => n + f.size, 0);
    for (let round = 1; round <= 3; round++) {
      await index.stop(lib, true);
      const start = Date.now();
      index.sync(lib, "rebuild");
      let rss = 0,
        cpu = 0,
        peak = 0;
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        const stats = execFileSync(
          "/bin/ps",
          ["-axo", "pid=,ppid=,rss=,%cpu="],
          { encoding: "utf8" },
        )
          .trim()
          .split("\n")
          .map((s) => s.trim().split(/\s+/).map(Number));
        const ids = new Set([process.pid]);
        for (let i = 0; i < 4; i++)
          for (const [pid, ppid] of stats) if (ids.has(ppid)) ids.add(pid);
        const tree = stats.filter((s) => ids.has(s[0]));
        rss = Math.max(
          rss,
          tree.reduce((n, r) => n + r[2], 0),
        );
        cpu = Math.max(
          cpu,
          tree.reduce((n, r) => n + r[3], 0),
        );
        const result = await index.query("");
        peak = Math.max(peak, result.size);
        assert(!result.failed);
        if (result.done === 1000) {
          const elapsed = Date.now() - start;
          console.log(
            JSON.stringify({
              round,
              elapsed,
              rss,
              cpu,
              peak,
              bytes,
              size: result.size,
              failures: result.errors.length,
              throughput: ((1000 - result.errors.length) * 1000) / elapsed,
            }),
          );
          break;
        }
      }
    }
    for (const f of allFiles(lib.db)) await lib.verify(f);
    console.log("1000 件原件校验通过");
  } finally {
    await index.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})();
