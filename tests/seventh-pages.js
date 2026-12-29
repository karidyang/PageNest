const { pkg } = require("./package-bound"),
  fs = require("node:fs"),
  cp = require("node:child_process"),
  assert = require("node:assert/strict"),
  { join } = require("node:path"),
  { createHash } = require("node:crypto");
const base = process.argv[2],
  inputs = JSON.parse(fs.readFileSync(join(base, "inputs.json"))),
  exec = cp.execFile;
let result;
cp.execFile = (tool, args, ...opts) => {
  assert.equal(tool, join(pkg, "recognize"));
  const child = exec(tool, args, ...opts),
    samples = [];
  const timer = setInterval(() => {
    const rss = cp.spawnSync(
      "/bin/ps",
      ["-o", "rss=", "-p", String(child.pid)],
      { encoding: "utf8" },
    );
    if (!rss.status) samples.push(Number(rss.stdout) * 1024);
  }, 100);
  child.once("exit", (code, signal) => {
    clearInterval(timer);
    result = {
      pid: child.pid,
      code,
      signal,
      peakSample: Math.max(0, ...samples),
      samples,
    };
  });
  return child;
};
const { readText } = require(join(pkg, "read-text"));
(async () => {
  const failures = [];
  for (const n of [101, 100, 99]) {
    const name = n + ".pdf",
      file = join(base, name),
      bytes = fs.readFileSync(file),
      sha = createHash("sha256").update(bytes).digest("hex");
    assert.deepEqual(inputs[name], [bytes.length, sha]);
    const gold = JSON.parse(fs.readFileSync(join(base, n + ".json")));
    assert.deepEqual(
      gold,
      Array.from({ length: n }, (_, i) => "Page " + (i + 1)),
    );
    const start = Date.now();
    result = null;
    const r = await readText({ name, size: bytes.length }, () => file),
      lines = r.parts
        ?.filter((x) => x.source === "text")
        .map((p) => [p.page, p.text.trim()]);
    console.log(
      JSON.stringify({
        n,
        sha,
        ms: Date.now() - start,
        ...result,
        error: r.error,
        lines,
      }),
    );
    try {
      if (n === 101) {
        assert.equal(result.code, 7);
        assert.match(r.error, /超过 100 页/);
      } else {
        assert(!r.error, r.error);
        assert.equal(result.code, 0);
        assert.deepEqual(
          lines,
          gold.map((s, i) => [i + 1, s]),
        );
      }
    } catch (e) {
      failures.push([n, e.message]);
    }
  }
  const damaged = join(base, "damaged.pdf"),
    size = fs.statSync(damaged).size;
  const r = await readText({ name: "damaged.pdf", size }, () => damaged);
  console.log(JSON.stringify({ damaged: r.error, ...result }));
  assert.match(r.error, /损坏/);
  assert.deepEqual(failures, []);
})();
