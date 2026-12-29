const { pkg, exe, modules } = require("./package-bound"),
  { offline } = require("./offline"),
  { _electron } = require("playwright-core"),
  fs = require("node:fs"),
  cp = require("node:child_process"),
  assert = require("node:assert/strict"),
  { join, resolve } = require("node:path"),
  { randomUUID, createHash } = require("node:crypto");
const { Library, identity } = require(join(pkg, "library")),
  { bind, upgrade, inspect } = require(join(pkg, "protection")),
  Old = require(join(modules(process.argv[2], false), "library")).Library;
const sha = (p) =>
  createHash("sha256").update(fs.readFileSync(p)).digest("hex");
async function test(mode) {
  const root = fs.mkdtempSync(resolve(".reg-")),
    dir = (name) => {
      const d = join(root, name);
      fs.mkdirSync(d, { mode: 0o700 });
      return d;
    },
    p = dir("profile"),
    dest = dir("dest"),
    other = dir("other"),
    f = join(p, "location-v2.json");
  const A = await Library.create(join(root, "A")),
    C = await Library.create(join(root, "C")),
    old = await Old.create(join(root, "old")),
    backup = join(root, "backup");
  for (const lib of [A, C])
    await lib.save({
      title: "测试",
      text: "合成资料",
      note: "",
      src: "",
      p: -1,
      dir: 0,
      files: [],
      transfer: "copy",
    });
  await old.backup(backup);
  const { source, witness } = await offline(old.root, backup);
  if (mode !== "new") await bind(p, A);
  await bind(other, C);
  const incoming = join(root, "incoming");
  fs.copyFileSync(
    mode === "replace" ? f : join(other, "location-v2.json"),
    incoming,
  );
  const expected = sha(incoming),
    before = (await inspect(source)).evidence;
  const spawn = cp.spawn;
  let injected = false,
    error,
    ino,
    holder;
  cp.spawn = function (tool, args, ...opts) {
    const child = spawn(tool, args, ...opts);
    if (args[0] !== "hold") return child;
    holder = child.pid;
    const send = child.stdin.write.bind(child.stdin);
    child.stdin.write = (b, ...a) => {
      if (/^save location-v2.json /.test(String(b))) {
        fs.renameSync(incoming, f);
        injected = true;
        ino = String(fs.statSync(f, { bigint: true }).ino);
      }
      return send(b, ...a);
    };
    return child;
  };
  delete require.cache[require.resolve(join(pkg, "migration"))];
  try {
    await upgrade(source, dest, p, async () => true, witness);
  } catch (e) {
    error = e.message;
  } finally {
    cp.spawn = spawn;
  }
  const flags = () =>
    fs
      .readdirSync(p)
      .filter((n) => /\.(activated|intent|retired|unseal)$/.test(n))
      .sort();
  const record = {
    mode,
    root,
    holder,
    injected,
    expected,
    ino,
    actual: sha(f),
    current: String(fs.statSync(f, { bigint: true }).ino),
    flags: flags(),
    error,
  };
  console.log(JSON.stringify(record));
  assert(injected);
  assert(error);
  assert.equal(record.actual, expected);
  assert.equal(record.current, ino);
  assert.equal(record.flags.length, 2);
  const state = await identity(f),
    target = join(
      dest,
      fs.readdirSync(dest).find((n) => n.startsWith("Shiye-")),
      "library",
    ),
    snapshot = join(
      dest,
      fs.readdirSync(dest).find((n) => n.startsWith("snapshot-")),
    ),
    evidence = (await inspect(snapshot)).evidence;
  for (const round of [1, 2]) {
    const app = await _electron.launch({
        executablePath: exe,
        args: ["--user-data-dir=" + p],
        env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root },
      }),
      child = app.process(),
      launch_id = randomUUID();
    try {
      const w = await app.firstWindow();
      await w.waitForSelector(".tiles");
      const paths = await app.evaluate(({ app, dialog }, t) => {
        dialog.showOpenDialog = async () => ({ filePaths: [t] });
        dialog.showMessageBox = async () => ({ response: 1 });
        return [
          app.getPath("home"),
          app.getPath("userData"),
          app.getPath("exe"),
        ];
      }, target);
      assert.deepEqual(
        paths.map((x) => fs.realpathSync(x)),
        [root, p, exe],
      );
      assert.equal(
        (await w.evaluate(() => window.desktop.request("start"))).data.root,
        (mode === "replace" ? A : C).root,
      );
      const r = await w.evaluate(() => window.desktop.request("open"));
      assert.match(r.error, /登记变化/);
      assert.equal(await identity(f), state);
      assert.deepEqual(flags(), record.flags);
      console.log(
        JSON.stringify({
          mode,
          launch_id,
          round,
          pid: child.pid,
          paths,
          refused: r.error,
          sha: sha(f),
        }),
      );
    } finally {
      await app.close();
      assert.equal(child.exitCode, 0);
    }
  }
  assert.equal((await inspect(snapshot)).evidence, evidence);
  assert.equal((await inspect(source)).evidence, before);
}
(async () => {
  for (const m of ["replace", "change", "new"]) {
    try {
      await test(m);
    } catch (e) {
      console.error(m, e);
      process.exitCode = 1;
    }
  }
})();
