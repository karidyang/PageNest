const fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict"),
  crypto = require("node:crypto");
const probe = require("./probe.cjs"),
  verdict = require("./verdict.cjs");
const root = process.cwd(),
  D = resolve(__dirname, "../../.."),
  code = resolve(D, ".."),
  final = join(D, "phase1-r9-final");
const appdir = join(final, "signed/拾页.app/Contents"),
  pkg = join(appdir, "Resources/app"),
  exe = join(appdir, "MacOS/拾页");
const profile = join(root, "profile"),
  dest = join(root, "dest"),
  log = join(root, "probe.jsonl");
const [surface, mode, roundText] = process.argv.slice(2),
  round = Number(roundText);
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex"),
  digest = (o) => sha(JSON.stringify(o));
const file = (p) => fs.readFileSync(p),
  read = (p) => JSON.parse(file(p)),
  exists = fs.existsSync;
const event = (type, fields = {}) =>
  fs.appendFileSync(
    join(root, "driver.jsonl"),
    JSON.stringify({
      type,
      pid: process.pid,
      time: Date.now(),
      us: String(process.hrtime.bigint() / 1000n),
      ...fields,
    }) + "\n",
  );
let app, child;
async function exercise() {
  assert(/^\/private\/tmp\/shiye-read9-[A-Za-z_0-9-]+$/.test(root));
  assert.equal(root, fs.realpathSync(root));
  assert.equal(root, process.env.HOME);
  assert.equal(root, process.env.CFFIXED_USER_HOME);
  assert.equal(root + "/tmp", process.env.TMPDIR);
  assert.equal(root + "/tmp", process.env.MAC_CHROMIUM_TMPDIR);
  assert.deepEqual(read(join(root, "binding.json")).args, [
    surface,
    mode,
    roundText,
  ]);
  for (const p of [root, profile, dest, root + "/tmp"]) {
    const s = fs.lstatSync(p);
    assert(s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077));
  }
  assert.deepEqual(fs.readdirSync(profile), []);
  assert.deepEqual(fs.readdirSync(dest), []);
  const old = join(
    D,
    "phase1/" +
      (round === 1 ? "ac6162a" : "5bfa434") +
      "/dist/拾页-darwin-arm64/拾页.app/Contents/Resources/app",
  );
  const Old = require(join(old, "library")).Library,
    lib = await Old.create(root + "/old");
  // 一次保存三件以固定见证末件顺序。避免超大稀疏文件与无关解析器。
  const files = [],
    orig = [];
  for (const [i, n] of [4096, 8192, 2 * 1024 * 1024 + 13].entries()) {
    const path = join(root, "s" + i + ".bin"),
      buf = Buffer.alloc(n, 65 + i);
    fs.writeFileSync(path, buf, { flag: "wx", mode: 0o600 });
    files.push(await lib.describe(path));
    orig.push({ path, size: n, hash: sha(buf) });
  }
  await lib.save({
    title: "三件独立合成资料",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files,
    transfer: "copy",
  });
  const backup = root + "/backup";
  await lib.backup(backup);
  const { source, witness } = await require(
    join(code, "tests/offline.js"),
  ).offline(lib.root, backup);
  const c = {
    pkg,
    exe,
    root,
    source,
    witness,
    profile,
    dest,
    log,
    mode,
    round,
  };
  const tree = (dir, manifest) => {
    const body = read(join(dir, manifest));
    assert.equal(body.checksum, digest(body.db));
    const list = body.db.items.flatMap((r) => [...r.files, ...r.removed]);
    assert.deepEqual(
      list.map((f) => f.name),
      ["s0.bin", "s1.bin", "s2.bin"],
    );
    const inputs = list.map((f, i) => {
      assert.match(f.key, /^[a-f0-9-]{36}$/);
      const path = join(dir, "files", f.key, f.name);
      assert.equal(fs.realpathSync(path), path);
      const b = file(path);
      assert.equal(b.length, orig[i].size);
      assert.equal(sha(b), orig[i].hash);
      assert.equal(f.hash, orig[i].hash);
      const stat = fs.lstatSync(path, { bigint: true });
      return [
        f.key,
        String(stat.dev),
        String(stat.ino),
        String(stat.ctimeNs),
        f.hash,
      ];
    });
    return {
      sum: body.checksum,
      inputs,
      manifest: sha(file(join(dir, manifest))),
    };
  };
  const original = () => ({
    files: orig.map((x) => sha(file(x.path))),
    old: tree(lib.root, "library.json"),
    backup: tree(backup, "backup.json"),
    sealed: tree(source, "backup.json"),
    witness: tree(witness, "witness.json"),
  });
  const before = original();
  assert.equal(before.witness.sum, before.sealed.sum);
  event("fixture", { c, before });
  let error, returned;
  if (surface === "module") {
    probe({}, c);
    try {
      const next = await require(join(pkg, "protection")).upgrade(
        source,
        dest,
        profile,
        async (prompt) => {
          assert.match(prompt, /完整复制|从已封存的旧版快照另建资料库/);
          return true;
        },
        witness,
      );
      returned = next.root;
    } catch (e) {
      error = e.message;
    } finally {
      if (mode !== "late") globalThis.__finishProbe?.();
    }
  } else {
    assert.equal(surface, "window");
    const { _electron } = require(join(code, "node_modules/playwright-core"));
    app = await _electron.launch({
      executablePath: exe,
      args: [
        "--user-data-dir=" + profile,
        "--disable-background-networking",
        "--disable-sync",
        "--disable-component-update",
        "--host-resolver-rules=MAP * ~NOTFOUND",
      ],
      env: { ...process.env },
      timeout: 30000,
    });
    child = app.process();
    event("app", { appPid: child.pid });
    const w = await app.firstWindow();
    await w.waitForSelector('[data-a="createLib"]', { timeout: 20000 });
    assert.deepEqual(
      (
        await app.evaluate(({ app }) => [
          app.getPath("home"),
          app.getPath("temp"),
          app.getPath("userData"),
          app.getPath("exe"),
          app.getAppPath(),
        ])
      ).map((x) => fs.realpathSync(x)),
      [root, root + "/tmp", profile, exe, pkg],
    );
    await app.evaluate(probe, c);
    const result = await w.evaluate(() => window.desktop.request("recover"));
    error = result.error;
    returned = result.data?.root;
    const active = await w.evaluate(() => window.desktop.request("start"));
    assert(!active.error);
    assert.equal(active.data?.root || null, returned || null);
  }
  event("result", { error, returned });
  if (mode === "stall") assert.match(error, /无进展/);
  if (mode === "eio") assert.match(error, /诊断结束/);
  if (mode === "channel") assert.match(error, /失锁/);
  const ended = Number(process.hrtime.bigint() / 1000n);
  if (mode === "late")
    await new Promise((resolve) => setTimeout(resolve, 3300));
  if (["loss", "late"].includes(mode)) assert.match(error, /失锁/);
  if (!error) assert(returned);
  const dirs = fs.readdirSync(dest).sort(),
    names = fs.readdirSync(profile);
  const snapshots = dirs.filter((n) => /^snapshot-[a-f0-9-]{36}$/.test(n));
  assert.equal(snapshots.length, 1);
  const id = snapshots[0].slice(9),
    target = join(dest, "Shiye-" + id, "library");
  const has = (ext) => names.includes(id + "." + ext);
  const record = (ext) => {
    const x = read(join(profile, id + "." + ext));
    assert.equal(digest(x.data), x.checksum);
    assert.equal(x.data.id, id);
    return x.data;
  };
  const prepared = record("prepared"),
    intent = record(has("intent") ? "intent" : "activated");
  assert.equal(prepared.seq, 1);
  assert.equal(intent.seq, 2);
  assert.equal(intent.previous, digest(prepared));
  assert.equal(intent.target, target);
  assert.equal(intent.O, before.sealed.sum);
  assert.equal(intent.raw, before.sealed.manifest);
  assert.equal(sha(file(join(profile, id + ".source"))), intent.raw);
  const state = {
    originals: true,
    snapshot: true,
    chain: true,
    error: !!error,
    intent: has("intent"),
    activated: has("activated"),
    retired: has("retired"),
    unseal: has("unseal"),
    registered: exists(join(profile, "location-v2.json")),
    published: dirs.includes("Shiye-" + id),
    stage: dirs.includes(".stage-" + id),
  };
  event("disk", { state, dirs, id });
  assert.deepEqual(
    dirs,
    [snapshots[0], (error ? ".stage-" : "Shiye-") + id].sort(),
  );
  const snapshot = tree(join(dest, snapshots[0]), "backup.json");
  assert.equal(snapshot.sum, intent.O);
  const actual = tree(
    error ? join(dest, ".stage-" + id, "library") : target,
    "library.json",
  );
  assert.equal(actual.sum, intent.N);
  if (!error) {
    assert.equal(returned, target);
    const reg = read(join(profile, "location-v2.json"));
    assert.equal(reg.checksum, digest(reg.data));
    assert.equal(reg.data.roots[reg.data.id].root, target);
    const done = record("retired"),
      phase = record("unseal");
    assert.equal(done.seq, 3);
    assert.equal(done.N, intent.N);
    assert.equal(phase.previous, digest(done));
  }
  assert.deepEqual(original(), before);
  const trace = exists(log)
    ? file(log).toString().trim().split("\n").map(JSON.parse)
    : [];
  verdict(c, trace, state);
  if (["loss", "late", "channel"].includes(mode)) {
    const start = trace.find((x) => x.event === "gate");
    assert(ended - start.us < 2500000);
    if (mode === "late")
      assert(ended < trace.find((x) => x.event === "resume").us);
  }
  if (error && app) {
    const facts = () => ({
      dirs: fs.readdirSync(dest).sort(),
      logs: fs
        .readdirSync(profile)
        .filter((x) => x.startsWith(id) || x === "location-v2.json")
        .sort()
        .map((x) => [x, sha(file(join(profile, x)))]),
      stage: tree(join(dest, ".stage-" + id, "library"), "library.json"),
      snapshot: tree(join(dest, snapshots[0]), "backup.json"),
    });
    const pre = facts();
    await app.close();
    assert.equal(child.exitCode, 0);
    event("appExit", { code: child.exitCode });
    app = null;
    const { _electron } = require(join(code, "node_modules/playwright-core"));
    const ids = new Set([child.pid]);
    for (let i = 1; i <= 2; i++) {
      app = await _electron.launch({
        executablePath: exe,
        args: [
          "--user-data-dir=" + profile,
          "--disable-background-networking",
          "--disable-sync",
          "--disable-component-update",
          "--host-resolver-rules=MAP * ~NOTFOUND",
        ],
        env: { ...process.env },
        timeout: 30000,
      });
      child = app.process();
      assert(!ids.has(child.pid));
      ids.add(child.pid);
      const w = await app.firstWindow();
      await w.waitForSelector('[data-a="createLib"]', { timeout: 20000 });
      assert.deepEqual(
        (
          await app.evaluate(({ app }) => [
            app.getPath("userData"),
            app.getPath("temp"),
            app.getPath("home"),
            app.getPath("exe"),
          ])
        ).map((x) => fs.realpathSync(x)),
        [profile, root + "/tmp", root, exe],
      );
      const status = await w.evaluate(() => window.desktop.request("start"));
      assert(!status.error && !status.data?.root);
      await app.close();
      app = null;
      assert.equal(child.exitCode, 0);
      assert.deepEqual(original(), before);
      assert.deepEqual(facts(), pre);
      event("cold", {
        appPid: child.pid,
        code: child.exitCode,
        i,
        active: false,
        disk: digest(pre),
      });
    }
    child = null;
  }
  event("verified", { state, snapshot, actual });
}
let timedOut = false;
const limit = setTimeout(() => {
  timedOut = true;
  process.exitCode = 124;
  event("test-timeout", { limit: 180000 });
  // 只对本次 Playwright 返回的子进程句柄兜底。超时永远不计为产品主动拒绝。
  if (child && child.exitCode === null && child.signalCode === null)
    child.kill("SIGTERM");
  setTimeout(() => {
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    process.exit(124);
  }, 5000);
}, 180000);
exercise()
  .then(() => {
    if (!timedOut) event("observed");
  })
  .catch((e) => {
    event("failure", { message: e.message });
    console.error(e);
    process.exitCode = timedOut ? 124 : 1;
  })
  .finally(async () => {
    if (app && child.exitCode === null && child.signalCode === null)
      await app.close();
    if (child) {
      event("appExit", { code: child.exitCode, signal: child.signalCode });
      assert.equal(child.exitCode, 0);
    }
    clearTimeout(limit);
  });
