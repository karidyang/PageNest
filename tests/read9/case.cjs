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
  assert(/^\/private\/tmp\/shiye-wait9-[A-Za-z_0-9-]+$/.test(root));
  assert.equal(root, fs.realpathSync(root));
  assert.equal(root, process.env.HOME);
  assert.equal(root, process.env.CFFIXED_USER_HOME);
  assert.equal(root + "/tmp", process.env.TMPDIR);
  assert.equal(root + "/tmp", process.env.MAC_CHROMIUM_TMPDIR);
  assert.equal(process.execPath, read(join(root, "binding.json")).node);
  assert.equal(process.version, "v24.12.0");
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
  assert.equal(surface, "window");
  c.other = join(root, "second");
  fs.mkdirSync(c.other, { mode: 0o700 });
  event("fixture", { mode, round, O: before.sealed.sum });
  const { _electron } = require(join(code, "node_modules/playwright-core"));
  const seen = new Set();
  async function launch(turn) {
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
    assert(!seen.has(child.pid));
    seen.add(child.pid);
    const identity = await app.evaluate(({ app }, tmp) => {
      return {
        pid: process.pid,
        ppid: process.ppid,
        paths: [
          app.getAppPath(),
          app.getPath("exe"),
          app.getPath("home"),
          app.getPath("userData"),
          app.getPath("temp"),
          process.env.HOME,
          process.env.CFFIXED_USER_HOME,
          process.env.TMPDIR,
          process.env.MAC_CHROMIUM_TMPDIR,
        ],
      };
    }, root + "/tmp");
    const paths = identity.paths.map((x) => fs.realpathSync(x));
    assert.deepEqual(paths, [
      pkg,
      exe,
      root,
      profile,
      root + "/tmp",
      root,
      root,
      root + "/tmp",
      root + "/tmp",
    ]);
    assert.equal(identity.pid, child.pid);
    assert.equal(identity.ppid, process.pid);
    event("app", { appPid: child.pid, turn, identity, paths });
    return await app.firstWindow();
  }

  const w = await launch(0);
  await w.waitForSelector('[data-a="createLib"]', { timeout: 20000 });
  await app.evaluate(probe, c);
  const observing = mode === "preDelay" || mode === "copyLong";
  if (observing)
    await app.evaluate(require(join(code, "tests/read8/observe.cjs")), {
      ...c,
      operation_id: mode,
      launch_id: child.pid,
      keys: before.sealed.inputs.map((x) => x[0]),
      volumes: { [fs.statSync(dest).dev]: "synthetic" },
      output: join(root, "observe.jsonl"),
    });
  const ctl = (cmd) => app.evaluate((_, k) => globalThis.__wait9(k), cmd);
  const request = (k) => w.evaluate((x) => window.desktop.request(x), k);
  const wait = (n) => new Promise((r) => setTimeout(r, n));
  const trace = () => file(log).toString().trim().split("\n").map(JSON.parse);
  const link = (kind, data) => event(kind, data);
  const facts = (base) => {
    assert.deepEqual(original(), before);
    const names = fs.readdirSync(base),
      snaps = names.filter((x) => x.startsWith("snapshot-"));
    assert.equal(snaps.length, 1);
    const id = snaps[0].slice(9);
    assert.match(id, /^[a-f0-9-]{36}$/);
    const has = (s) => exists(join(profile, id + "." + s));
    const record = (s) => {
      const a = read(join(profile, id + "." + s));
      assert.equal(a.checksum, digest(a.data));
      assert.equal(a.data.id, id);
      return a.data;
    };
    const intent = has("intent"),
      activated = has("activated"),
      r = record(intent ? "intent" : "activated");
    const prep = record("prepared");
    assert.equal(prep.seq, 1);
    assert.equal(r.seq, 2);
    assert.equal(r.previous, digest(prep));
    assert.equal(r.raw, before.sealed.manifest);
    assert.equal(sha(file(join(profile, id + ".source"))), r.raw);
    const dst = join(base, "Shiye-" + id, "library");
    assert.equal(dst, r.target);
    const st = join(base, ".stage-" + id, "library");
    const snap = tree(join(base, snaps[0]), "backup.json");
    const current = (p) => (exists(p) ? tree(p, "library.json") : null);
    const a = current(st),
      b = current(dst);
    const reg = join(profile, "location-v2.json");
    let registered = false;
    if (exists(reg)) {
      const e = read(reg);
      assert.equal(e.checksum, digest(e.data));
      registered = e.data.roots[e.data.id].root === dst;
      if (registered) assert.equal(e.data.roots[e.data.id].checksum, r.N);
    }
    const disk = verdict.disk({
      source: before.sealed.sum,
      snapshot: snap.sum,
      stage: a?.sum,
      published: b?.sum,
      O: r.O,
      N: r.N,
      intent,
      activated,
      registered,
    });
    assert.notEqual(disk, "stop");
    assert.equal(has("retired"), registered);
    assert.equal(has("unseal"), registered);
    if (registered) {
      const done = record("retired");
      assert.equal(done.N, r.N);
      assert.equal(record("unseal").previous, digest(done));
    }
    const evidence = fs
      .readdirSync(profile)
      .filter((x) => x.startsWith(id + "."))
      .sort()
      .map((x) => [x, sha(file(join(profile, x)))]);
    const identity = (path) => {
      const s = fs.lstatSync(path, { bigint: true });
      return [s.dev, s.ino, s.birthtimeNs].join(":");
    };
    assert.equal(identity(base), r.parentId);
    assert.equal(identity(a ? st : dst), r.root);
    assert.equal(
      identity(join(base, (a ? ".stage-" : "Shiye-") + id)),
      r.wrapper,
    );
    const K = digest(
      (a || b).inputs.map(([key, dev, ino, , hash]) => [key, dev, ino, hash]),
    );
    return {
      disk,
      O: r.O,
      N: r.N,
      id,
      K,
      root: r.root,
      parent: r.parentId,
      wrapper: r.wrapper,
      logs: evidence,
      registered,
      proof: digest([a, b, snap, names.sort(), evidence]),
    };
  };
  let finished = false,
    returned;
  const start = Date.now();
  const pending = request("recover").then((res) => {
    finished = true;
    returned = Number(process.hrtime.bigint() / 1000n);
    event("result", {
      error: !!res.error,
      reason: res.error,
      lock: /失锁/.test(res.error || ""),
      success: !!res.data?.root,
    });
    return res;
  });
  while (!(await ctl()).point && !finished && Date.now() - start < 90000)
    await wait(60);
  const peak = await ctl();
  assert(peak.point, "未命中门控");
  const fail = !mode.endsWith("Delay") && mode !== "copyLong";
  const cross =
    mode === "readLate" || mode === "ackLost" || mode.endsWith("Error");
  const secondDest = cross && mode !== "ackLost";
  const pipe = [
    "ackLost",
    "unsent",
    "ackCold",
    "preStall",
    "postStall",
  ].includes(mode);
  const sample = async () => {
    const info = await ctl();
    const status = await request("start");
    const busy = status.error === "请等待当前任务结束";
    link("ipc", { ...info, busy, finished, active: !!status.data?.root });
    return busy;
  };
  if (mode.endsWith("Cancel")) {
    await w.locator("#stopMigration").click({ timeout: 3000 });
    event("cancelSent");
  }
  if (mode === "exitLag") {
    await wait(1000);
    assert(await sample());
    const retained = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.close();
      return !win.isDestroyed();
    });
    assert(retained);
    event("normalCloseAttempt", { retained });
  }
  if (pipe) {
    await wait(18500);
    const mid = await ctl();
    assert(mid.connected && (await sample()));
    const atGate = facts(dest);
    event("atGate", atGate);
    assert.equal(
      atGate.disk,
      mode.startsWith("ack") ? "publishedPending" : "unpublished",
    );
  }
  if (!fail) {
    await wait(18400);
    assert(!finished && (await sample()));
    event("driverRelease");
    await ctl("release");
  }
  const cutoff = Date.now() + (pipe ? 52000 : fail ? 7500 : 75000);
  while (!finished && Date.now() < cutoff) await wait(80);
  const busy = await sample(),
    snap = await ctl();
  event("beforeRescue", { ...snap, busy, finished });
  if (!finished) {
    if (snap.held) {
      event("rescue");
      await ctl("release");
    }
    if (snap.alive) {
      event("driverStop");
      await ctl("stop");
    }
    throw Error("业务未独立完成");
  }
  assert(!busy);
  const result = await pending;
  assert.equal(!!result.error, fail, result.error);
  if (pipe) assert.match(result.error, /持续无响应/);
  if (mode.endsWith("Cancel")) assert.match(result.error, /取消/);
  if (
    mode.endsWith("Loss") ||
    mode.endsWith("Pipe") ||
    mode.endsWith("Error") ||
    mode === "readLate"
  )
    assert.match(result.error, /失锁/);
  assert.equal((await ctl()).fd, null);
  if (observing) {
    const status = await app.evaluate(() => globalThis.__shiyeObservation());
    event("observation", { status });
    assert(status.valid && status.closed && status.firstError === null);
    const rows = file(join(root, "observe.jsonl"))
      .toString()
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(status.seq, rows.length);
    const matching = (e) => rows.filter((r) => r.event === e);
    assert.deepEqual(
      matching("begin").map((x) => x.round),
      [1, 2],
    );
    assert.equal(matching("file_end").length, 6);
    for (const turn of [1, 2])
      assert.equal(
        matching("read")
          .filter((x) => x.round === turn)
          .reduce((n, x) => n + x.bytes_read, 0),
        4096 + 8192 + 2097165,
      );
    for (const cmd of matching("command"))
      assert.equal(
        matching("reply").filter(
          (x) => x.serial === cmd.serial && x.op === cmd.op,
        ).length,
        1,
      );
    const op = mode === "copyLong" ? "copy" : "clone";
    for (const phase of ["pre_" + op, "post_" + op, "final"])
      assert(matching("allocation").some((x) => x.phase === phase));
  }
  const prior = facts(dest);
  event("prior", prior);
  assert.equal(
    prior.disk,
    !fail
      ? "committed"
      : mode.startsWith("ack")
        ? "publishedPending"
        : "unpublished",
  );
  if (fail) {
    assert(!exists(join(profile, "location-v2.json")));
    const state = await request("start");
    assert(!state.error && !state.data?.root);
    event("idle", { active: false });
  }
  if (cross) {
    // 同进程立刻开始新的显式操作。只在新的助手获得独占后交回旧操作的结果。
    const open = mode === "ackLost";
    await ctl(open ? "open" : "again");
    const second = await request(open ? "open" : "recover");
    assert(!second.error && second.data?.root);
    const next = facts(open ? dest : c.other);
    assert.equal(next.disk, "committed");
    if (open) {
      assert.equal(next.K, prior.K);
      assert.equal(next.id, prior.id);
      assert.equal(next.N, prior.N);
    } else {
      assert.notEqual(next.id, prior.id);
      assert.deepEqual(facts(dest), prior);
    }
    event("reopened", next);
  } else if ((await ctl()).held) await ctl("release");
  await wait(300);
  const observed = facts(dest);
  if (mode !== "ackLost") assert.deepEqual(observed, prior);
  if (fail && !cross) assert(!exists(join(profile, "location-v2.json")));
  const p = trace();
  assert(p.some((x) => x.event === "consent" && x.kind === "new"));
  if (mode.endsWith("Cancel")) assert(p.some((x) => x.event === "cancel"));
  if (mode.endsWith("Loss"))
    assert(
      !p.some(
        (x) =>
          x.event === "open" && x.us > p.find((v) => v.event === "gate").us,
      ),
    );
  assert(!p.some((x) => x.event === "send" && x.gen === 1 && x.us > returned));
  verdict.check(mode, round, p);
  const when = (k) => p.find((x) => x.event === k)?.us;
  const restored = p.find(
    (x) => x.event === "indexSync" && x.us > when("gate"),
  );
  assert(restored && when("exit") <= restored.us && restored.us <= returned);
  event("indexOrder", { exit: when("exit"), sync: restored.us, returned });
  const gen2 = p.find((x) => x.event === "holder" && x.gen === 2);
  if (cross) {
    assert(gen2 && returned < gen2.us && gen2.us < when("late"));
    assert.notEqual(gen2.child, p.find((x) => x.event === "holder").child);
    assert.equal(
      p.filter((x) => x.event === "consent" && x.kind === "new").length,
      secondDest ? 2 : 1,
    );
    assert(
      !p.some((x) => x.gen === 2 && x.op === "publish" && mode === "ackLost"),
    );
  }
  if (fail) {
    assert(when("exit") <= returned && returned <= when("release"));
    if (pipe) assert(returned - when("gate") >= 59000000);
    if (mode === "exitLag")
      assert(
        when("exitDeferred") < when("exitDelivered") &&
          when("exitDelivered") <= returned,
      );
  }
  const classification = verdict.classify({
    busy,
    loss: when("signal"),
    returned,
    release: when("release"),
    stop: pipe && when("signal"),
    late: when("late"),
    second: gen2?.us,
  });
  assert.equal((await ctl()).fd, null);
  const stable = secondDest ? facts(c.other) : null;
  if (mode === "exitLag") {
    const closed = new Promise((resolve) => child.once("exit", resolve));
    await app.evaluate(({ BrowserWindow }) => {
      setTimeout(() => BrowserWindow.getAllWindows()[0].close(), 100);
    });
    await closed;
    event("closeAllowed", { code: child.exitCode });
  } else await app.close();
  assert.equal(child.exitCode, 0);
  app = null;
  assert.deepEqual(facts(dest), observed);
  if (stable) assert.deepEqual(facts(c.other), stable);
  event("exitMain", { code: child.exitCode, appPid: child.pid });
  let active = stable || observed;
  let final = observed;
  for (const phase of mode === "ackCold"
    ? ["pending", "resume", "after"]
    : ["normal"]) {
    if (phase === "resume") {
      const reopened = await launch(3);
      await reopened.waitForSelector('[data-a="createLib"]');
      const root = join(dest, "Shiye-" + prior.id, "library");
      await app.evaluate(({ dialog }, root) => {
        dialog.showOpenDialog = async () => ({ filePaths: [root] });
      }, root);
      const opened = await reopened.evaluate(() =>
        window.desktop.request("open"),
      );
      assert(!opened.error && opened.data.root === root);
      await app.close();
      assert.equal(child.exitCode, 0);
      app = null;
      active = final = facts(dest);
      assert.equal(active.disk, "committed");
      assert.equal(active.K, prior.K);
      assert.equal(active.N, prior.N);
      event("explicitResume", { appPid: child.pid, active });
      continue;
    }
    const expected = active.registered
      ? join(stable ? c.other : dest, "Shiye-" + active.id, "library")
      : null;
    const registry = () =>
      exists(join(profile, "location-v2.json"))
        ? sha(file(join(profile, "location-v2.json")))
        : null;
    const reg = registry();
    for (const turn of [1, 2]) {
      const cold = await launch(turn);
      await cold.waitForSelector(expected ? ".tiles" : '[data-a="createLib"]', {
        timeout: 25000,
      });
      const state = await cold.evaluate(() => window.desktop.request("start"));
      if (mode === "unsent") {
        await app.evaluate(
          ({ dialog }, target) => {
            dialog.showOpenDialog = async () => ({ filePaths: [target] });
          },
          join(dest, ".stage-" + prior.id, "library"),
        );
        const refused = await cold.evaluate(() =>
          window.desktop.request("open"),
        );
        assert(refused.error && !refused.data?.root);
        event("refusedStage", { turn, error: refused.error });
      }
      assert(!state.error && !state.data?.error);
      assert.equal(state.data?.root || null, expected);
      await app.close();
      assert.equal(child.exitCode, 0);
      app = null;
      assert.deepEqual(facts(dest), final);
      if (stable) assert.deepEqual(facts(c.other), stable);
      assert.equal(registry(), reg);
      event("cold", {
        phase,
        turn,
        appPid: child.pid,
        code: child.exitCode,
        active: !!expected,
        reg,
        prior: final,
        second: stable,
      });
    }
  }
  event("classification", {
    classification,
    gateToReturnMs: (returned - when("gate")) / 1000,
    lateAfterReopen: !!gen2,
    normalExit: true,
  });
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
