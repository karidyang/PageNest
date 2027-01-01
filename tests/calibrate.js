const fs = require("node:fs/promises"),
  path = require("node:path"),
  { createHash, randomUUID } = require("node:crypto"),
  assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { pkg, exe } = require("./package-bound"),
  { _electron } = require("playwright-core");
const { Library, allFiles } = require(path.join(pkg, "library"));
const { ContentIndex } = require(path.join(pkg, "content"));
(async () => {
  const root = await fs.mkdtemp(path.resolve(".test-cal-")),
    profile = path.join(root, "profile");
  await fs.mkdir(profile, { mode: 0o700 });
  const lib = await Library.create(path.join(root, "library"));
  let app;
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
      const privateProfile = path.join(profile, String(round));
      await fs.mkdir(privateProfile, { mode: 0o700 });
      await require("./registry-helper.cjs").bindRegistry(privateProfile, lib);
      const index = new ContentIndex(privateProfile),
        { dir } = index.paths(lib);
      let transient = 0;

      const start = Date.now();
      app = await _electron.launch({
        executablePath: exe,
        args: ["--user-data-dir=" + privateProfile],
        env: { ...process.env, HOME: root, TMPDIR: root },
      });
      const w = await app.firstWindow();
      await w.waitForSelector("#head button");
      assert.equal(
        await app.evaluate(({ app }) => app.getPath("userData")),
        privateProfile,
      );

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
        const ids = new Set([app.process().pid]);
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
        const result = (
          await w.evaluate(() => window.desktop.request("contentQuery", ""))
        ).data;
        const files = await fs.readdir(dir).catch(() => []);
        let scratch = 0;
        for (const f of files)
          if (f !== "content.sqlite")
            scratch += (
              await fs.stat(path.join(dir, f)).catch(() => ({ size: 0 }))
            ).size;
        transient = Math.max(transient, scratch);
        console.log(
          JSON.stringify({
            round,
            ms: Date.now() - start,
            done: result.done,
            failures: result.errors.length,
            treeKiB: tree.reduce((n, r) => n + r[2], 0),
            cpuPct: tree.reduce((n, r) => n + r[3], 0),
            scratch,
            index: result.size,
          }),
        );
        assert(Date.now() - start < 1200000);
        if (!result.total && Date.now() - start < 30000) continue;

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
              transient,
              errors: result.errors,
              bytes,
              size: result.size,
              failures: result.errors.length,
              throughput: ((1000 - result.errors.length) * 1000) / elapsed,
            }),
          );
          await app.close();
          app = null;
          break;
        }
      }
    }
    for (const f of allFiles(lib.db)) await lib.verify(f);
    console.log("1000 件原件校验通过");
  } finally {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})();
