const { pkg, exe, modules } = require("./package-bound"),
  { _electron } = require("playwright-core"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  { join, relative, resolve } = require("node:path"),
  { randomUUID, createHash } = require("node:crypto"),
  { offline } = require("./offline");
const { Library, identity, allFiles } = require(join(pkg, "library")),
  { inspect, bind, registered } = require(join(pkg, "protection"));
const hash = (b) => createHash("sha256").update(b).digest("hex");
async function run(src, mode) {
  const root = fs.mkdtempSync(resolve(".six-")),
    dir = (n) => {
      const f = join(root, n);
      fs.mkdirSync(f, { mode: 0o700 });
      return f;
    },
    profile = dir("profile"),
    dest = dir("dest"),
    tmp = dir("tmp"),
    sample = dir("A-check"),
    file = join(profile, "location-v2.json"),
    trace = join(root, "trace.jsonl");
  const log = (o) => {
    const row = JSON.stringify({ run: process.env.RUN_ID, mode, root, ...o });
    console.log(row);
    fs.appendFileSync(trace, row + "\n");
  };
  assert.equal(process.cwd(), fs.realpathSync(process.env.HOME));
  const A = await Library.create(join(root, "A")),
    Old = require(join(modules(src, false), "library")).Library,
    B = await Old.create(join(root, "old")),
    backup = join(root, "backup");
  for (const [lib, name] of [
    [A, "AppleA"],
    [B, "BananaB"],
  ]) {
    const f = join(root, name + ".txt");
    fs.writeFileSync(f, name);
    await lib.save({
      title: name,
      p: -1,
      dir: 0,
      note: "",
      text: "",
      src: "",
      files: [await lib.describe(f)],
      transfer: "copy",
    });
  }
  await bind(profile, A);
  await B.backup(backup);
  const { source, witness } = await offline(B.root, backup);
  const inputs = async () =>
    Promise.all(
      [
        [B.root, "library.json"],
        [backup],
        [source],
        [witness, "witness.json"],
      ].map(async (a) => (await inspect(...a)).evidence),
    );
  const original = await inputs();
  const receipt = async (phase) => {
    const x = {
      path: relative(root, file),
      identity: await identity(file),
      digest: hash(fs.readFileSync(file)),
    };
    log({ phase, ...x });
    return x;
  };
  const watcher = fs.watch(profile, (event, n) => {
    if (n?.startsWith("location-v2.json")) log({ event, path: "profile/" + n });
  });
  let target,
    snapshot,
    after,
    initial,
    turn = 0;
  async function window(work) {
    const launch_id = randomUUID(),
      app = await _electron.launch({
        executablePath: exe,
        args: ["--user-data-dir=" + profile],
        env: {
          ...process.env,
          HOME: root,
          CFFIXED_USER_HOME: root,
          TMPDIR: tmp + "/",
        },
      }),
      child = app.process();
    try {
      const w = await app.firstWindow();
      await w.waitForSelector(".tiles", { timeout: 30000 });
      await app.evaluate(({ app }, tmp) => app.setPath("temp", tmp), tmp);
      const actual = await app.evaluate(({ app }) => [
        app.getPath("home"),
        app.getPath("userData"),
        app.getPath("temp"),
        process.env.TMPDIR,
        app.getAppPath(),
        app.getPath("exe"),
      ]);
      assert.deepEqual(
        actual.map((x) => fs.realpathSync(x)),
        [root, profile, tmp, tmp, pkg, exe],
      );
      log({ launch_id, pid: child.pid, turn: turn++, actual });
      const request = (cmd, arg) =>
        w.evaluate(([c, a]) => window.desktop.request(c, a), [cmd, arg]);
      await app.evaluate(
        ({ app, dialog }, [choices, trace, kill]) => {
          dialog.showOpenDialog = async () => ({
            filePaths: [choices.shift()],
          });
          dialog.showMessageBox = async () => ({ response: 1 });
          const req = process
              .getBuiltinModule("module")
              .createRequire(app.getAppPath() + "/main.js"),
            cp = req("node:child_process"),
            fs = req("node:fs"),
            spawn = cp.spawn;
          cp.spawn = function (tool, args, ...opts) {
            const h = spawn.call(this, tool, args, ...opts);
            if (args[0] === "hold") {
              const emit = (o) =>
                fs.appendFileSync(
                  trace,
                  JSON.stringify({ caller: process.pid, holder: h.pid, ...o }) +
                    "\n",
                );
              const send = h.stdin.write.bind(h.stdin);
              h.stdin.write = (b, ...a) => {
                const header = String(b).split("\n")[0],
                  op = header.split(" ")[0];
                emit({
                  op,
                  file: op === "save" ? header.split(" ")[1] : undefined,
                });
                if (kill && header.startsWith("save location-v2.json ")) {
                  h.kill("SIGKILL");
                  return true;
                }
                return send(b, ...a);
              };
              h.stdout.on("data", (b) =>
                emit({
                  reply: String(b)
                    .trim()
                    .replace(/^[a-f0-9-]{36}:\d+ /, ""),
                }),
              );
              h.on("exit", (code, signal) => emit({ code, signal }));
            }
            return h;
          };
        },
        [target ? [sample, target] : [source, dest, witness], trace, !target],
      );
      await work(request, w);
    } finally {
      await app.close();
      log({ launch_id, exit: child.exitCode });
      assert.equal(child.exitCode, 0);
    }
  }
  try {
    await window(async (request, w) => {
      initial = await receipt("A-ready");
      const fail = await request("recover");
      log({ interrupt: fail.error });
      assert.match(fail.error, /失锁/);
      const intent = fs.readdirSync(profile).find((n) => n.endsWith(".intent"));
      const data = JSON.parse(fs.readFileSync(join(profile, intent))).data;
      target = data.target;
      snapshot = data.snapshot;
      after = (await inspect(snapshot)).evidence;
      assert.equal(data.registryBefore.id, initial.identity);
      assert.deepEqual(await receipt("interrupted"), initial);
      assert(fs.existsSync(join(profile, data.id + ".retired")));
      assert(!fs.existsSync(join(profile, data.id + ".unseal")));
    });
    await window(async (request, w) => {
      const reopen = await receipt("auto-A");
      const checked = await request("backup");
      assert(!checked.error, checked.error);
      assert.deepEqual((await inspect(sample)).db, A.db);
      if (mode === "replace") {
        fs.copyFileSync(file, file + ".other");
        fs.renameSync(file + ".other", file);
      }
      if (mode === "change")
        assert(!(await request("project", { n: "合法改动", k: 1 })).error);
      const before = await receipt("before-B"),
        r = await request("open");
      log({ result: r.error || "opened" });
      if (mode !== "resume") {
        assert.notEqual(before.identity, initial.identity);
        assert.equal(before.digest === initial.digest, mode === "replace");
        assert.match(r.error, /登记变化/);
        assert.deepEqual(await receipt("denied"), before);
        return;
      }
      assert.deepEqual(reopen, initial);
      assert.deepEqual(before, initial);
      assert(!r.error, r.error);
      assert.equal(r.data.root, target);
      assert(!(await request("project", { n: "B补验后编辑", k: 1 })).error);
      await receipt("edited-B");
    });
    if (mode === "resume") {
      for (let i = 0; i < 2; i++)
        await window(async (request) => {
          const x = (await request("start")).data;
          assert.equal(x.root, target);
          assert(x.db.projects.some((p) => p.n === "B补验后编辑"));
          await receipt("reopen-B");
        });
    }
    const rows = fs
        .readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse),
      once = mode === "resume" ? 1 : 0;
    for (const [reply, count] of [
      ["published", 1],
      ["activated", once],
      ["released", once * 5],
    ])
      assert.equal(rows.filter((x) => x.reply === reply).length, count);
    assert.equal(rows.filter((x) => x.signal === "SIGKILL").length, 1);
    assert.equal((await inspect(snapshot)).evidence, after);
    assert.deepEqual(await inputs(), original);
    const current = await registered(profile, A.root);
    assert.equal(current.db.items[0].title, "AppleA");
    for (const f of allFiles(current.db)) await current.verify(f);
    log({ pass: true, after, original, trace: hash(fs.readFileSync(trace)) });
  } finally {
    watcher.close();
  }
}
(async () => {
  for (const mode of process.argv.slice(3)) await run(process.argv[2], mode);
})();
