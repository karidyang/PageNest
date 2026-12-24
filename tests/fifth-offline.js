const { pkg, exe, modules } = require("./package-bound"),
  { _electron } = require("playwright-core");
const fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict"),
  { createHash } = require("node:crypto");
const hash = (x) => createHash("sha256").update(x).digest("hex");
async function launch(program, root, profile) {
  const app = await _electron.launch({
    executablePath: program,
    args: ["--user-data-dir=" + profile],
    env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root },
  });
  const actual = await app.evaluate(({ app }) => [
    app.getPath("exe"),
    app.getPath("home"),
    app.getPath("userData"),
    app.getAppPath(),
  ]);
  assert.deepEqual(
    [actual[0], fs.realpathSync(actual[1]), actual[2], actual[3]],
    [program, root, profile, resolve(program, "../../Resources/app")],
  );
  const launch_id = require("node:crypto").randomUUID(),
    child = app.process();
  console.log(JSON.stringify({ launch_id, pid: child.pid, actual }));
  child.once("exit", (exit, signal) =>
    console.log(JSON.stringify({ launch_id, exit, signal })),
  );
  return app;
}
function proof(dir) {
  const list = [];
  function collect(root) {
    for (const name of fs.readdirSync(root).sort()) {
      const path = join(root, name),
        s = fs.lstatSync(path, { bigint: true });
      list.push([
        path,
        String(s.ino),
        String(s.ctimeNs),
        s.isDirectory() ? null : hash(fs.readFileSync(path)),
      ]);
      if (s.isDirectory()) collect(path);
    }
  }
  collect(dir);
  return hash(JSON.stringify(list));
}
async function request(app, w, cmd, choices) {
  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ filePaths: [paths.shift()] });
    dialog.showMessageBox = async () => ({ response: 1 });
  }, choices);
  return w.evaluate((cmd) => window.desktop.request(cmd), cmd);
}
(async () => {
  for (const src of process.argv.slice(2)) {
    const oldPkg = modules(src, false),
      { Library } = require(join(oldPkg, "library"));
    const dir = fs.mkdtempSync(resolve(".test-offline-")),
      make = (name) => {
        const root = join(dir, name);
        fs.mkdirSync(root, { mode: 0o700 });
        return root;
      };
    const root = make("home"),
      profile = make("profile"),
      oldHome = make("oldHome"),
      oldProfile = make("oldProfile"),
      old = join(dir, "old"),
      backup = join(dir, "backup"),
      bad = join(dir, "bad"),
      target = make("target");
    const lib = await Library.create(old);
    const input = join(dir, "a.txt");
    fs.writeFileSync(input, "离线拒绝");
    await lib.save({
      title: "离线拒绝",
      text: "",
      note: "",
      p: -1,
      dir: 0,
      src: "",
      files: [await lib.describe(input)],
      transfer: "copy",
    });
    await lib.backup(backup);
    await lib.backup(bad);
    const file = join(bad, "backup.json"),
      { db } = JSON.parse(fs.readFileSync(file));
    db.stage = [];
    db.garbage = [];
    db.items[0].files[0].pending = {};
    fs.writeFileSync(
      file,
      JSON.stringify({ db, checksum: hash(JSON.stringify(db)) }),
    );
    const writer = await launch(
      resolve(src, "../../MacOS/拾页"),
      oldHome,
      oldProfile,
    );
    try {
      const window = await writer.firstWindow();
      await window.waitForSelector('[data-a="createLib"]');
      const opened = await request(writer, window, "open", [old]);
      assert(!opened.error, opened.error);
      assert.equal(opened.data.db.id, lib.db.id);
      const evidence = () => [old, backup, bad, target].map(proof);
      const before = evidence();
      for (let n = 1; n <= 2; n++) {
        const app = await launch(exe, root, profile);
        try {
          const w = await app.firstWindow();
          await w.waitForSelector('[data-a="createLib"]');
          await app.evaluate(({ app }) => {
            const req = process
              .getBuiltinModule("module")
              .createRequire(app.getAppPath() + "/main.js");
            const { Library } = req("./library"),
              { ContentIndex } = req("./content");
            globalThis.observed = {};
            for (const [obj, key] of [
              [Library.prototype, "recover"],
              [Library.prototype, "sweep"],
              [ContentIndex.prototype, "sync"],
            ]) {
              const fn = obj[key];
              globalThis.observed[key] = 0;
              obj[key] = function (...args) {
                if (key !== "sync" || args[0]) globalThis.observed[key]++;
                return fn.apply(this, args);
              };
            }
          });
          const direct = await request(app, w, "open", [old]),
            idle = await request(app, w, "recover", [backup, target, old]),
            pending = await request(app, w, "recover", [bad, target, old]);
          assert.match(direct.error, /禁止原地/);
          assert.match(idle.error, /离线/);
          assert.match(pending.error, /未决/);
          assert.equal(writer.process().exitCode, null);
          assert.deepEqual(evidence(), before);
          assert.deepEqual(
            fs
              .readdirSync(profile)
              .filter((x) =>
                /^(location|index-|content-|paused-)|\.(source|prepared|intent|retired)$/.test(
                  x,
                ),
              ),
            [],
          );
          const calls = await app.evaluate(() => globalThis.observed);
          assert.deepEqual(calls, { recover: 0, sweep: 0, sync: 0 });
          console.log(
            JSON.stringify({
              n,
              writer: writer.process().pid,
              direct,
              idle,
              pending,
              calls,
              before,
              after: evidence(),
            }),
          );
        } finally {
          await app.close();
        }
      }
    } finally {
      await writer.close();
    }
    // 旧写者已退出，用本次新建的双份封存材料重新走入口，不能沿用拒绝前的检查。
    const { source, witness } = await require("./offline").offline(old, backup);
    const app = await launch(exe, root, profile);
    try {
      const w = await app.firstWindow();
      await w.waitForSelector('[data-a="createLib"]');
      const result = await request(app, w, "recover", [
        source,
        target,
        witness,
      ]);
      assert(!result.error, result.error);
      assert.equal(result.data.db.version, 2);
      assert.equal(result.data.db.migration.sourceId, lib.db.id);
      console.log(
        JSON.stringify({
          stage: "recheck",
          src,
          source,
          witness,
          target,
          id: result.data.db.id,
        }),
      );
    } finally {
      await app.close();
    }
  }
})();
