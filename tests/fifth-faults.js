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
const sync = require("node:fs"),
  cp = require("node:child_process"),
  digest = (b) =>
    require("node:crypto").createHash("sha256").update(b).digest("hex");
function locked(dir) {
  const out = spawnSync("python3", [
    "-c",
    "import fcntl,os,sys\nfd=os.open(sys.argv[1],os.O_RDONLY)\ntry: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(2)",
    dir,
  ]);
  assert([0, 2].includes(out.status), String(out.stderr));
  return out.status === 2;
}
function proof(profile, dest) {
  const changes = [];
  function walk(dir) {
    for (const name of sync.readdirSync(dir).sort()) {
      const f = join(dir, name),
        st = sync.lstatSync(f, { bigint: true });
      changes.push([
        name,
        String(st.ino),
        String(st.ctimeNs),
        st.isDirectory() ? null : digest(sync.readFileSync(f)),
      ]);
      if (st.isDirectory()) walk(f);
    }
  }
  walk(profile);
  walk(dest);
  return digest(JSON.stringify(changes));
}
async function crash(root, point, kind, source, witness) {
  const { profile, old, backup, dest } = paths(root);
  const fail = () => {
    if (kind === "kill") process.kill(process.pid, "SIGKILL");
    throw Object.assign(Error("合成满盘"), { code: "ENOSPC" });
  };
  // 只在隔离驱动选择完整复制分支，生产包仍按实际容量检查并逐次授权。
  if (point === "copy") {
    const api = require(join(pkg, "capacity")),
      original = api.capacity;
    api.capacity = async (...args) => {
      const s = await original(...args);
      s.record.target.apfs = false;
      return s;
    };
  }
  const open = fs.open;
  fs.open = async (p, ...a) => {
    if (
      point === "published" &&
      sync.readdirSync(dest).some((n) => n.startsWith("Shiye-"))
    )
      fail();
    return open(p, ...a);
  };
  let child,
    atLoss,
    seq = 0,
    trace = [];
  const spawn = cp.spawn;
  cp.spawn = function (tool, args, ...rest) {
    const h = spawn(tool, args, ...rest);
    if (args[0] !== "hold") return h;
    child = h;
    const send = h.stdin.write.bind(h.stdin);
    h.stdin.write = (bytes, ...opts) => {
      const line = String(bytes).split("\n")[0],
        op = line.split(" ")[0];
      const step =
        op === "save"
          ? line.split(" ")[1].split(".").at(-1)
          : op === "release"
            ? "release" + ++seq
            : op;
      const meta = [
        "clone",
        "copy",
        "flush",
        "manifest",
        "mkdir",
        "seal",
      ].includes(op)
        ? JSON.parse(String(bytes).slice(line.length + 1))
        : null;
      const boundary =
        point === "sync"
          ? op === "flush" &&
            meta.path.startsWith(".stage-") &&
            meta.path.endsWith("/files")
          : point === "stage"
            ? op === "manifest" && meta.path.startsWith(".stage-")
            : point === step;
      trace.push({ step, path: meta?.path });
      sync.appendFileSync(
        join(root, "trace.jsonl"),
        JSON.stringify({
          step,
          point,
          kind,
          pid: process.pid,
          holder: h.pid,
          path: meta?.path,
        }) + "\n",
      );
      if (boundary && kind !== "holder" && ["kill", "space"].includes(kind))
        fail();
      if (
        kind === "holder" &&
        (boundary || (point === "third" && step === "activate"))
      ) {
        assert(locked(dest) && locked(profile));
        atLoss = proof(profile, dest);
        assert(h.kill("SIGKILL"));
        return true;
      }
      if (
        (point === "intent" && step === "intent") ||
        (point === "retire" && step === "json") ||
        (point === "before" && step === "publish")
      )
        fail();
      if (step === "publish") {
        const id = line.split(" ")[1],
          r = JSON.parse(sync.readFileSync(join(profile, id + ".intent"))).data;
        if (point === "race") sync.mkdirSync(join(dest, "Shiye-" + id));
        if (point === "late") {
          // 只提高测试报文要求的余量，迫使持锁进程实查失败，不消耗宿主空间。
          const parts = line.split(" ");
          parts[4] = String(Number.MAX_SAFE_INTEGER);
          return send(Buffer.from(parts.join(" ") + "\n"), ...opts);
        }
        if (point === "sealed") {
          const f = allFiles(
            JSON.parse(sync.readFileSync(join(source, "backup.json"))).db,
          )[0];
          for (const base of [
            r.snapshot,
            join(dest, ".stage-" + id, "library"),
          ])
            assert.throws(
              () =>
                sync.writeFileSync(
                  join(base, "files", f.key, f.name),
                  "外部写入",
                ),
              { code: "EPERM" },
            );
          fail();
        }
      }
      if (step === "intent" && point === "replace") {
        const f = allFiles(
            JSON.parse(sync.readFileSync(join(source, "backup.json"))).db,
          )[0],
          dir = join(source, "files", f.key),
          file = join(dir, f.name);
        cp.execFileSync("/usr/bin/chflags", ["nouchg", dir, file]);
        sync.copyFileSync(file, file + ".swap");
        sync.renameSync(file + ".swap", file);
        cp.execFileSync("/usr/bin/chflags", ["uchg", file, dir]);
      }
      return send(bytes, ...opts);
    };
    return h;
  };
  try {
    await upgrade(source, dest, profile, async () => true, witness);
    assert.fail("未触发故障");
  } catch (e) {
    if (kind === "holder") {
      assert.match(e.message, /失锁/);
      assert.equal(child.signalCode, "SIGKILL");
      assert(!locked(dest) && !locked(profile));
      assert.equal(proof(profile, dest), atLoss);
      console.log(
        JSON.stringify({
          caller: process.pid,
          holder: child.pid,
          signal: child.signalCode,
          lockedBefore: true,
          lockedAfter: false,
          atLoss,
          after: proof(profile, dest),
          trace,
        }),
      );
    } else if (point === "late") assert.match(e.message, /临发布/);
    else if (kind === "race") assert.match(e.message, /占用|发布失败/);
    else if (kind === "replace") assert.match(e.message, /发生变化/);
    else assert.equal(e.code, "ENOSPC", String(e));
    process.exitCode = 77;
  }
}
async function cold(root, target, round, rev, edit = false, blocked = null) {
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
    const automatic = sync.existsSync(join(profile, "location-v2.json"));
    if (blocked) {
      await w.waitForSelector('[data-a="createLib"]');
      await app.evaluate(({ dialog }, t) => {
        dialog.showOpenDialog = async () => ({ filePaths: [t] });
      }, target);
      const result = await w.evaluate(() => window.desktop.request("open"));
      assert.match(
        result.error,
        blocked === "missing"
          ? /退役/
          : blocked === "rollback"
            ? /回滚/
            : /意图/,
      );
      assert.equal(await w.locator(".tiles").count(), 0);
      console.log(
        JSON.stringify({
          root,
          round,
          blocked,
          error: result.error,
          launch_id,
          pid: app.process().pid,
          state,
        }),
      );
      return;
    }
    if (!target || (round === 1 && !automatic))
      await w.waitForSelector('[data-a="createLib"]');
    if (target) {
      if (round === 1 && !automatic) {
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
      assert.equal(lib.db.rev, rev + 1 + Number(edit && round === 2));
      if (edit && round === 1) {
        const answer = await w.evaluate(() =>
          window.desktop.request("project", { n: "恢复后新项目", k: 1 }),
        );
        assert(!answer.error, answer.error);
      }
      if (edit && round === 2)
        assert(lib.db.projects.some((x) => x.n === "恢复后新项目"));
      assert.equal(
        sync.readdirSync(profile).filter((n) => n.endsWith(".activated"))
          .length,
        1,
      );
      assert(!sync.readdirSync(profile).some((n) => n.endsWith(".intent")));
      for (const f of allFiles(lib.db)) await lib.verify(f);
    } else assert.equal(await registered(profile), null);
    console.log(
      JSON.stringify({
        launch_id,
        stage: "restart" + round,
        root,
        disk: target ? "N" : "O",
        pid: app.process().pid,
        edit,
        manifest: target
          ? digest(sync.readFileSync(join(target, "library.json")))
          : null,
        actual: state,
      }),
    );
  } finally {
    const child = app.process();
    await app.close();
    console.log(
      JSON.stringify({
        root,
        launch_id,
        exit: child.exitCode,
        signal: child.signalCode,
      }),
    );
    assert.equal(child.exitCode, 0);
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
  const files = [await lib.describe(file)];
  if (point === "release4" || point === "release2") {
    for (let i = 1; i < 5; i++) {
      const f = join(root, i + ".txt");
      await fs.writeFile(f, "多件" + i);
      files.push(await lib.describe(f));
    }
  }
  await lib.save({
    title: "a",
    text: "",
    note: "",
    src: "",
    transfer: "copy",
    p: -1,
    dir: 0,
    files,
  });
  await lib.backup(backup);
  const { source, witness } = await require("./offline").offline(old, backup);
  const oldProof = (await inspect(old, "library.json")).evidence,
    before = (await inspect(backup)).evidence;
  const result = spawnSync(
    process.execPath,
    [__filename, "child", root, point, kind, source, witness],
    { encoding: "utf8" },
  );
  assert.equal(
    result.signal || result.status,
    kind === "kill" ? "SIGKILL" : 77,
    result.stderr,
  );
  const published = [
    "published",
    "retire",
    "retired",
    "json",
    "unseal",
    "release1",
    "release2",
    "release4",
    "activate",
    "third",
  ].includes(point);
  if (kind === "holder") console.log(result.stdout.trim());
  const names = (await fs.readdir(dest)).filter((n) => n.startsWith("Shiye-"));
  assert.equal(names.length, published || point === "race" ? 1 : 0);
  if (point === "race")
    assert.deepEqual(await fs.readdir(join(dest, names[0])), []);
  if (!sync.existsSync(join(profile, "location-v2.json")))
    assert.equal(await registered(profile), null);
  const target = published ? join(dest, names[0], "library") : null;
  console.log(
    JSON.stringify({
      src,
      keys: files.length,
      keyList: allFiles(lib.db).map((f) => f.key),
      caller: result.pid,
      run_id: process.env.RUN_ID,
      trace: digest(sync.readFileSync(join(root, "trace.jsonl"))),
      root,
      point,
      kind,
      exit: result.signal || result.status,
      oldProof,
      before,
      disk: target ? "N" : "O",
    }),
  );
  const disk = () =>
    digest(
      JSON.stringify([
        proof(dest, dest),
        sync
          .readdirSync(profile)
          .filter((n) => /^(location-v2|[a-f0-9-]{36}\.)/.test(n))
          .sort()
          .map((n) => [n, digest(sync.readFileSync(join(profile, n)))]),
      ]),
    );
  const blocked = async (mode) => {
    const initial = disk();
    for (const round of [1, 2]) {
      await cold(root, target, round, lib.db.rev, false, mode);
      assert.equal(disk(), initial);
      console.log(
        JSON.stringify({ mode, root, round, before: initial, after: disk() }),
      );
    }
  };
  if (point === "published" && kind === "space") {
    const intent = join(
      profile,
      sync.readdirSync(profile).find((n) => n.endsWith(".intent")),
    );
    const saved = sync.readFileSync(intent),
      record = JSON.parse(saved);
    await fs.rename(intent, intent + ".isolated");
    await assert.rejects(registered(profile, target), /退役/);
    await blocked("missing");
    record.data.stage = "rollback";
    record.checksum = digest(JSON.stringify(record.data));
    await fs.writeFile(intent, JSON.stringify(record), {
      flag: "wx",
      mode: 0o600,
    });
    await assert.rejects(registered(profile, target), /回滚/);
    assert(!sync.existsSync(join(profile, "location-v2.json")));
    await blocked("rollback");
    await fs.unlink(intent);
    await fs.rename(intent + ".isolated", intent);
    console.log(
      JSON.stringify({
        root,
        missing: "拒绝",
        rollback: "拒绝",
        unchanged: digest(saved),
      }),
    );
  }
  if (point === "third") {
    const path = join(target, "library.json"),
      data = JSON.parse(await fs.readFile(path));
    data.db.rev++;
    data.db.prefill = !data.db.prefill;
    data.checksum = digest(JSON.stringify(data.db));
    await fs.writeFile(path, JSON.stringify(data));
    const third = proof(profile, dest);
    for (let i = 0; i < 2; i++)
      await assert.rejects(registered(profile), /意图/);
    assert.equal(proof(profile, dest), third);
    await blocked("third");
    console.log(JSON.stringify({ root, third, refused: 2 }));
  } else {
    const initial = disk();
    for (const round of [1, 2]) {
      await cold(
        root,
        target,
        round,
        lib.db.rev,
        point === "published" && kind === "space",
      );
      if (!published) assert.equal(disk(), initial);
      console.log(
        JSON.stringify({
          root,
          point,
          kind,
          round,
          before: initial,
          after: disk(),
        }),
      );
    }
  }
  assert.equal((await inspect(old, "library.json")).evidence, oldProof);
  assert.equal((await inspect(backup)).evidence, before);
  if (!published)
    await assert.rejects(fs.stat(join(profile, "location-v2.json")), {
      code: "ENOENT",
    });
}
(async () => {
  if (process.argv[2] === "child") return crash(...process.argv.slice(3));
  assert(process.argv.length >= 3);
  const multi = process.argv.includes("--multi");
  for (const src of process.argv.slice(2).filter((x) => x !== "--multi")) {
    if (process.env.CASES) {
      for (const item of process.env.CASES.split(","))
        await test(src, ...item.split(":"));
      continue;
    }
    if (multi) {
      for (const point of ["release2", "release4"])
        await test(src, point, "holder");
      continue;
    }
    for (const point of [
      "mkdir",
      "clone",
      "copy",
      "flush",
      "seal",
      "manifest",
      "stage",
      "sync",
      "intent",
      "publish",
      "retired",
      "json",
      "unseal",
      "release1",
      "release2",
      "release4",
      "activate",
      "third",
    ])
      await test(src, point, "holder");
    await test(src, "late", "late");
    for (const point of [
      "before",
      "published",
      "retire",
      "clone",
      "copy",
      "flush",
      "seal",
      "stage",
      "sync",
      "intent",
    ])
      for (const kind of ["kill", "space"]) await test(src, point, kind);
    for (const point of ["race", "replace", "sealed"])
      await test(src, point, point === "sealed" ? "space" : point);
  }
})();
