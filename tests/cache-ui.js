const { pkg, exe } = require("./package-bound"),
  { _electron } = require("playwright-core"),
  fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict"),
  { createHash } = require("node:crypto"),
  { setTimeout: wait } = require("node:timers/promises");
const { Library } = require(join(pkg, "library")),
  { bind, inspect } = require(join(pkg, "protection")),
  { ContentIndex } = require(join(pkg, "content"));
const root = fs.mkdtempSync(resolve(".test-clear-")),
  profile = join(root, "profile"),
  dir = join(root, "library"),
  backup = join(root, "backup"),
  marker = "ClearProofA129",
  changed = "ClearProofB129";
const hash = (b) => createHash("sha256").update(b).digest("hex");
async function launch(round, work) {
  const app = await _electron.launch({
    executablePath: exe,
    args: ["--user-data-dir=" + profile],
    env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root },
  });
  const child = app.process();
  try {
    const actual = await app.evaluate(({ app, dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 });
      const req = process
        .getBuiltinModule("module")
        .createRequire(app.getAppPath() + "/main.js");
      const cls = req("./content").ContentIndex.prototype,
        query = cls.query;
      cls.query = function (...a) {
        globalThis.testIndex = this;
        return query.apply(this, a);
      };
      return [
        app.getPath("exe"),
        app.getPath("userData"),
        app.getAppPath(),
        app.getPath("home"),
      ];
    });
    assert.deepEqual(actual.slice(0, 3), [exe, profile, pkg]);
    assert.equal(fs.realpathSync(actual[3]), root);
    const w = await app.firstWindow();
    await w.waitForSelector(".tiles");
    const call = (cmd, arg) =>
      w.evaluate(([cmd, arg]) => window.desktop.request(cmd, arg), [cmd, arg]);
    const hit = async (text) =>
      (await call("contentQuery", text)).data.hits.length;
    const ready = async (text) => {
      for (let n = 0; n < 150; n++) {
        if (await hit(text)) return;
        await wait(40);
      }
      assert.fail("索引未就绪");
    };
    console.log(JSON.stringify({ round, actual, pid: app.process().pid }));
    await work({ app, call, hit, ready });
  } finally {
    if (child.signalCode === null) await app.close();
  }
}
(async () => {
  fs.mkdirSync(profile, { mode: 0o700 });
  const lib = await Library.create(dir),
    file = join(root, "marker.txt");
  fs.writeFileSync(file, marker);
  await lib.save({
    title: "缓存",
    note: "",
    text: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(file)],
    transfer: "copy",
  });
  await bind(profile, lib);
  await lib.backup(backup);
  const initial = (await inspect(backup)).evidence,
    f = lib.db.items[0].files[0],
    path = await lib.file(f),
    { cache, stop } = new ContentIndex(profile).paths(lib);
  await launch("修改前", async ({ app, call, hit, ready }) => {
    const state = (await call("start")).data;
    await ready(marker);
    const arg = { key: f.key, rev: state.db.rev, token: state.accessToken };
    assert.equal((await call("preview", arg)).data, marker);
    await app.evaluate(async ({ app }, key) => {
      const req = process
        .getBuiltinModule("module")
        .createRequire(app.getAppPath() + "/main.js");
      const index = globalThis.testIndex,
        lib = index.lib;
      const prepared = await req("./ai-content").prepareAttachments(
        lib,
        index,
        new Map(),
        {
          library: lib.db.id,
          itemId: lib.db.items[0].id,
          files: [{ key }],
          rev: lib.db.rev,
        },
        new AbortController().signal,
      );
      globalThis.verifySend = () => prepared.revalidate();
    }, f.key);
    const cached = hash(fs.readFileSync(cache));
    fs.writeFileSync(path + ".new", changed, { flag: "wx" });
    fs.renameSync(path + ".new", path);
    await lib.commit((db) => {
      db.items[0].files[0].hash = hash(changed);
    });
    assert.equal(await hit(marker), 0);
    assert((await call("preview", arg)).error);
    const status = await app.evaluate(async (_, key) => {
      const index = globalThis.testIndex;
      const excerpt = await index.excerpt(
        key,
        500,
        new AbortController().signal,
      );
      let sent = false;
      try {
        await globalThis.verifySend();
        sent = true;
      } catch {}
      return {
        valid: await index.validate(key),
        excerpt: !!excerpt.error,
        sent,
      };
    }, f.key);
    assert.deepEqual(status, { valid: false, excerpt: true, sent: false });
    assert.equal(hash(fs.readFileSync(cache)), cached);
    console.log(JSON.stringify({ status, cached, preview: "拒绝", hits: 0 }));
  });
  for (let i = 1; i <= 2; i++)
    await launch("修改后" + i, async ({ hit, ready }) => {
      await ready(changed);
      assert.equal(await hit(marker), 0);
    });
  await launch("清理中断", async ({ app, call, ready }) => {
    await ready(changed);
    await app.evaluate((_, cache) => {
      const fs = process.getBuiltinModule("fs"),
        unlink = fs.unlinkSync;
      fs.unlinkSync = function (file) {
        unlink(file);
        if (file === cache) process.kill(process.pid, "SIGKILL");
      };
    }, cache);
    const stopped = new Promise((resolve) =>
      app.process().once("exit", (_, sig) => resolve(sig)),
    );
    await call("clearIndex").catch(() => {});
    assert.equal(await stopped, "SIGKILL");
    assert.equal(fs.readFileSync(stop, "utf8"), "clearing");
  });
  for (let i = 1; i <= 2; i++)
    await launch("清理后" + i, async ({ hit, call }) => {
      assert.equal(await hit(changed), 0);
      assert(!fs.existsSync(cache));
      if (i === 1) {
        assert.match((await call("rebuildIndex")).error, /清理/);
        assert(!(await call("clearIndex")).error);
      }
      assert.equal(fs.readFileSync(stop, "utf8"), "paused");
    });
  assert.equal((await inspect(backup)).evidence, initial);
  assert.equal(fs.readFileSync(path, "utf8"), changed);
  console.log(JSON.stringify({ root, clear: "两启无旧索引", backup: initial }));
})();
