const fs = require("node:fs/promises"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { pkg, modules } = require("./package-bound");
const fixture = modules(process.env.SHIYE_FIXTURE_MODULES);
assert.notEqual(fixture, pkg);
const { upgrade, registered, inspect, budget } = require(
  path.join(pkg, "protection"),
);
const { read } = require(path.join(pkg, "library"));
async function crash(root, point, kind) {
  const fail = () => {
    if (kind === "kill") process.kill(process.pid, "SIGKILL");
    throw Object.assign(Error("空间注入"), { code: "ENOSPC" });
  };
  const rename = fs.rename,
    open = fs.open;
  fs.rename = async (from, to) => {
    if (
      point === "intent" &&
      to.endsWith(".intent") &&
      JSON.parse(await fs.readFile(from)).data.stage === "intent"
    )
      fail();
    if (point === "retire" && to.endsWith("location-v2.json")) fail();
    return rename(from, to);
  };
  fs.open = async (p, ...args) => {
    const handle = await open(p, ...args);
    if (p.includes(".stage-") && p.endsWith(".txt") && point === "copy") fail();
    if (p.endsWith("files") && point === "sync" && p.includes(".stage-"))
      handle.sync = fail;
    if (
      p === root &&
      point === "published" &&
      (await fs.readdir(root)).some((n) => n.startsWith("拾页-"))
    )
      handle.sync = fail;
    return handle;
  };
  try {
    await require(path.join(fixture, "protection")).upgrade(
      path.join(root, "old"),
      root,
      path.join(root, "profile"),
    );
  } catch (e) {
    if (e.code !== "ENOSPC") throw e;
    process.exitCode = 77;
  }
}
async function test(src) {
  const { Library } = require(path.resolve(modules(src, false), "library"));
  const home = await fs.mkdtemp(path.resolve(".test-fault-"));
  try {
    const lib = await Library.create(path.join(home, "lib"));
    const file = path.join(home, "a.txt");
    await fs.writeFile(file, "模拟独立资料");
    await lib.save({
      title: "a",
      text: "",
      note: "",
      src: "",
      transfer: "copy",
      p: -1,
      dir: 0,
      files: [await lib.describe(file)],
    });
    for (const point of ["copy", "intent", "sync", "published", "retire"])
      for (const kind of ["kill", "space"]) {
        const root = await fs.mkdtemp(path.join(home, "case-")),
          profile = path.join(root, "profile"),
          backup = path.join(root, "old");
        await fs.mkdir(profile, { mode: 0o700 });
        await lib.backup(backup);
        const before = await inspect(backup);
        const run = spawnSync(
          process.execPath,
          [__filename, "child", root, point, kind],
          { encoding: "utf8" },
        );
        assert.equal(
          run.signal || run.status,
          kind === "kill" ? "SIGKILL" : 77,
          run.stderr,
        );
        const target = (await fs.readdir(root)).find((n) =>
          n.startsWith("拾页-"),
        );
        assert.equal(!!target, ["published", "retire"].includes(point));
        // 两个独立进程同时冷启，未退役新值不能凭目录存在获得写权。
        await Promise.all(
          [1, 2].map(() =>
            require("node:util").promisify(
              require("node:child_process").execFile,
            )(process.execPath, [
              __filename,
              "probe",
              profile,
              ...(target ? [path.join(root, target)] : []),
            ]),
          ),
        );
        assert.equal(before.evidence, (await inspect(backup)).evidence);
        console.log(
          JSON.stringify({
            src,
            point,
            kind,
            signal: run.signal,
            status: run.status,
            source: before.evidence,
            disk: target ? "N" : "O",
          }),
        );
      }
    const parent = path.join(home, "threshold"),
      backup = path.join(home, "old"),
      profile = path.join(home, "profile");
    await fs.mkdir(parent);
    await fs.mkdir(profile, { mode: 0o700 });
    await lib.backup(backup);
    const db = await read(backup, "backup.json");
    const plan = budget(db, 4096);
    for (const delta of [-1, 0, 1]) {
      const check = () =>
        require(path.join(pkg, "protection")).checkPools(
          [{ a: plan.F, b: plan.F + plan.M }],
          {
            a: { free: plan.required, quota: plan.required, pool: "x" },
            b: { free: plan.required, quota: plan.required, pool: "x" },
          },
          { x: plan.required + 4096 * delta },
        );
      if (delta < 0) assert.throws(check, /空间/);
      else check();
      console.log(JSON.stringify({ src, delta, plan, simulated: true }));
    }
    await assert.rejects(upgrade(backup, parent, profile), /静态|独占/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}
(async () => {
  if (process.argv[2] === "child") return crash(...process.argv.slice(3));
  if (process.argv[2] === "probe") {
    const [, , , profile, target] = process.argv;
    if (target) await assert.rejects(registered(profile, target), /退役|独占/);
    else assert.equal(await registered(profile), null);
    return;
  }
  assert.equal(process.argv.length, 4);
  for (const src of process.argv.slice(2)) await test(src);
})();
