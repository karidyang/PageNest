const { pkg, exe, modules } = require("./package-bound");
const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process"),
  { randomUUID } = require("node:crypto");
const { inspect, upgrade, registered } = require(join(pkg, "protection"));
const { allFiles } = require(join(pkg, "library"));
function paths(root) {
  return {
    profile: join(root, "profile"),
    old: join(root, "old"),
    backup: join(root, "backup"),
    dest: join(root, "dest"),
  };
}
async function crash(root, point, kind) {
  const { profile, old, backup, dest } = paths(root);
  const fail = () => {
    if (kind === "kill") process.kill(process.pid, "SIGKILL");
    throw Object.assign(Error("合成满盘"), { code: "ENOSPC" });
  };
  const { open, writeFile, rename } = fs;
  fs.open = async (p, ...a) => {
    const h = await open(p, ...a);
    if (point === "copy" && p.includes("snapshot-") && p.endsWith(".txt"))
      h.sync = fail;
    if (point === "sync" && p.includes(".stage-") && p.endsWith("files"))
      h.sync = fail;
    if (
      point === "published" &&
      p === dest &&
      (await fs.readdir(dest)).some((n) => n.startsWith("Shiye-"))
    )
      h.sync = fail;
    return h;
  };
  fs.writeFile = async (p, data, ...a) => {
    if (p.endsWith(".intent") && point === "intent") fail();
    await writeFile(p, data, ...a);
    if (p.endsWith(".intent")) {
      const r = JSON.parse(data).data;
      if (point === "before") fail();
      if (point === "race") await fs.mkdir(join(dest, "Shiye-" + r.id));
      if (point === "replace") {
        const f = allFiles((await inspect(backup)).db)[0],
          file = join(backup, "files", f.key, f.name);
        await fs.copyFile(file, file + ".swap");
        await rename(file + ".swap", file);
      }
      if (point === "sealed") {
        const f = allFiles((await inspect(backup)).db)[0];
        for (const base of [
          r.snapshot,
          join(dest, ".stage-" + r.id, "library"),
        ])
          await assert.rejects(
            writeFile(join(base, "files", f.key, f.name), "外部写入"),
            { code: "EPERM" },
          );
        fail();
      }
    }
  };
  fs.rename = async (a, b) => {
    if (point === "retire" && b.endsWith("location-v2.json")) fail();
    return rename(a, b);
  };
  try {
    await upgrade(backup, dest, profile, async () => true, old);
    assert.fail("未触发故障");
  } catch (e) {
    if (kind === "race") assert.match(e.message, /占用|发布失败/);
    else if (kind === "replace") assert.match(e.message, /发生变化/);
    else assert.equal(e.code, "ENOSPC", String(e));
    process.exitCode = 77;
  }
}
async function cold(root, target, round, rev) {
  const { profile } = paths(root),
    launch_id = randomUUID();
  const { _electron } = require("playwright-core");
  const app = await _electron.launch({
    executablePath: exe,
    args: ["--user-data-dir=" + profile],
    env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root },
  });
  try {
    const state = await app.evaluate(({ app }) => ({
      profile: app.getPath("userData"),
      exe: app.getPath("exe"),
      pkg: app.getAppPath(),
      root: app.getPath("home"),
    }));
    assert.deepEqual(
      { ...state, root: await fs.realpath(state.root) },
      { profile, exe, pkg, root },
    );
    const w = await app.firstWindow();
    if (!target || round === 1) await w.waitForSelector('[data-a="createLib"]');
    if (target) {
      if (round === 1) {
        await app.evaluate(({ dialog }, target) => {
          dialog.showOpenDialog = async () => ({ filePaths: [target] });
        }, target);
        await w.locator('[data-a="open"]').first().click();
        await w.waitForSelector('[data-a="createLib"]', {
          state: "detached",
          timeout: 60000,
        });
      }
      await w.waitForSelector(".tiles", { timeout: 30000 });
      const lib = await registered(profile);
      assert.equal(lib.root, target);
      assert.equal(lib.db.rev, rev + 1);
      for (const f of allFiles(lib.db)) await lib.verify(f);
    } else assert.equal(await registered(profile), null);
    console.log(
      JSON.stringify({
        launch_id,
        stage: "restart" + round,
        root,
        disk: target ? "N" : "O",
        pid: app.process().pid,
        actual: state,
      }),
    );
  } finally {
    await app.close();
  }
}
async function test(src, point, kind) {
  const { Library } = require(join(modules(src, false), "library"));
  const root = await fs.mkdtemp(resolve(".test-fault-"));
  const { profile, old, backup, dest } = paths(root);
  for (const d of [profile, dest]) await fs.mkdir(d, { mode: 0o700 });
  const lib = await Library.create(old);
  const file = join(root, "a.txt");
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
  await lib.backup(backup);
  const oldProof = (await inspect(old, "library.json")).evidence,
    before = (await inspect(backup)).evidence;
  const result = spawnSync(
    process.execPath,
    [__filename, "child", root, point, kind],
    { encoding: "utf8" },
  );
  assert.equal(
    result.signal || result.status,
    kind === "kill" ? "SIGKILL" : 77,
    result.stderr,
  );
  const published = ["published", "retire"].includes(point);
  const names = (await fs.readdir(dest)).filter((n) => n.startsWith("Shiye-"));
  assert.equal(names.length, published || point === "race" ? 1 : 0);
  if (point === "race")
    assert.deepEqual(await fs.readdir(join(dest, names[0])), []);
  assert.equal(await registered(profile), null);
  const target = published ? join(dest, names[0], "library") : null;
  console.log(
    JSON.stringify({
      src,
      root,
      point,
      kind,
      exit: result.signal || result.status,
      oldProof,
      before,
      disk: target ? "N" : "O",
    }),
  );
  if (["before", "published", "retire"].includes(point))
    for (const round of [1, 2]) await cold(root, target, round, lib.db.rev);
  else
    for (let i = 0; i < 2; i++) assert.equal(await registered(profile), null);
  assert.equal((await inspect(old, "library.json")).evidence, oldProof);
  if (point !== "replace")
    assert.equal((await inspect(backup)).evidence, before);
  else assert.notEqual((await inspect(backup)).evidence, before);
  if (!published)
    await assert.rejects(fs.stat(join(profile, "location-v2.json")), {
      code: "ENOENT",
    });
}
(async () => {
  if (process.argv[2] === "child") return crash(...process.argv.slice(3));
  assert(process.argv.length >= 3);
  for (const src of process.argv.slice(2)) {
    for (const point of [
      "before",
      "published",
      "retire",
      "copy",
      "sync",
      "intent",
    ])
      for (const kind of ["kill", "space"]) await test(src, point, kind);
    for (const point of ["race", "replace", "sealed"])
      await test(src, point, point === "sealed" ? "space" : point);
  }
})();
