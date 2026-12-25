const fs = require("node:fs"),
  { join, resolve, dirname } = require("node:path");
const assert = require("node:assert/strict"),
  { randomUUID, createHash } = require("node:crypto");
const { _electron } = require("playwright-core");
const { pkg, modules } = require("./package-bound");
const { inspect } = require(join(pkg, "protection"));
const { allFiles } = require(join(pkg, "library"));
const digest = (v) => createHash("sha256").update(v).digest("hex");
const archive = process.env.SHIYE_ARCHIVE;
const signed_build_sha256 = digest(fs.readFileSync(archive));
const bundle = dirname(archive);
assert.equal(
  signed_build_sha256,
  fs.readFileSync(join(bundle, "archive.sha"), "utf8").split(" ")[0],
);
for (const line of fs
  .readFileSync(join(bundle, "modules.sha"), "utf8")
  .trim()
  .split("\n")) {
  const [sha, name] = line.split("  ");
  assert.equal(
    digest(fs.readFileSync(join(pkg, require("node:path").basename(name)))),
    sha,
  );
}
// 观察器只包裹隔离实窗进程的原调用，不改返回、文件、参数或准入结果。
function observe({ app, dialog }, cfg) {
  const req = process
    .getBuiltinModule("module")
    .createRequire(app.getAppPath() + "/main.js");
  const fs = req("node:fs"),
    fsp = req("node:fs/promises"),
    path = req("node:path");
  const state = { ...cfg.base };
  const { choices, output, dest, old } = cfg;
  let sequence = 0;
  function emit(stage, more = {}) {
    const sequenceId = process.pid + "-" + ++sequence;
    const pause = (process.env.SHIYE_TEST_PAUSE || "")
      .split(",")
      .includes(stage);
    fs.appendFileSync(
      output,
      JSON.stringify({
        ...state,
        stage,
        ...more,
        sequenceId,
        pause,
        observedAt: Date.now(),
      }) + "\n",
      { mode: 0o600 },
    );
    // 仅测试观察器可等待外部采样。超时终止，不改变应用的准入或校验结果。
    if (pause) {
      const until = Date.now() + 120000,
        gate = output + "." + sequenceId + ".continue";
      while (!fs.existsSync(gate)) {
        if (Date.now() > until) throw Error("外部取证超时");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  }
  dialog.showOpenDialog = async () => ({ filePaths: [choices.shift()] });
  dialog.showMessageBox = async (_w, options) => {
    if (options.message.includes("完整复制")) state.copy_authorization = true;
    emit("preflight", { prompt: options.message });
    if (options.message.includes("新版写入已冻结")) {
      emit("handoff", { detail: options.detail });
      fs.writeFileSync(output + ".ready", options.detail, {
        flag: "wx",
        mode: 0o600,
      });
      const until = Date.now() + 180000;
      while (!fs.existsSync(output + ".done")) {
        if (Date.now() > until) throw Error("交接观察超时");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    return { response: 1 };
  };
  if (!old) {
    const api = req("./capacity"),
      original = api.capacity;
    api.capacity = async (...args) => {
      try {
        const answer = await original(...args),
          r = answer.record;
        const v = r.target,
          l = r.profile;
        Object.assign(state, {
          volumes: [v.id, l.id],
          pool: [v.pool, l.pool],
          F: r.F,
          M: r.M,
          W: v.apfs ? r.phases.at(-1).target - r.M : 0,
          S: r.S,
          volume_margin: r.S,
          remaining_peak: r.phases,
          observed_free: [v.free, l.free],
          decision: "admit",
        });
        emit("preflight", { record: r });
        const verify = answer.verify;
        answer.verify = async (...a) => {
          try {
            const result = await verify(...a);
            emit("preflight", {
              copied: a[0] || 0,
              paid: result.paid,
              remaining_peak: result.remaining,
              floors: result.floors,
            });
            return result;
          } catch (e) {
            emit("preflight", {
              decision: "reject",
              errno: e.code || e.message,
            });
            throw e;
          }
        };
        return answer;
      } catch (e) {
        emit("preflight", { decision: "reject", errno: e.code || e.message });
        throw e;
      }
    };
  }
  const { open } = fsp;
  fsp.open = async (file, ...a) => {
    const h = await open(file, ...a);
    if (
      typeof file !== "string" ||
      (!file.startsWith(dest + "/") && file !== dest)
    )
      return h;
    const sync = h.sync.bind(h);
    h.sync = async () => {
      const stat = await h.stat(),
        name = path.relative(dest, file);
      if (stat.isFile() && name.includes("files/"))
        emit("each_copy", { name, inode: stat.ino, blocks: stat.blocks });
      try {
        const r = await sync();
        emit(stat.isDirectory() ? "directory_flush" : "file_flush", { name });
        return r;
      } catch (e) {
        emit("file_flush", { name, errno: e.code });
        throw e;
      }
    };
    return h;
  };
  if (!old) {
    const cp = req("node:child_process"),
      spawn = cp.spawn;
    cp.spawn = function (tool, args, ...rest) {
      const child = spawn.call(this, tool, args, ...rest);
      if (args?.[0] === "hold") {
        const write = child.stdin.write.bind(child.stdin);
        let event;
        child.stdin.write = (...a) => {
          const bytes = String(a[0]),
            header = bytes.split("\n")[0],
            [op, name] = header.split(" ");
          event = { op, holder: child.pid };
          if (
            ["manifest", "mkdir", "flush", "seal", "copy", "clone"].includes(op)
          ) {
            event.name = JSON.parse(bytes.slice(header.length + 1)).path;
            emit("before_" + op, event);
          }
          if (op === "save") {
            event.file = name;
            if (name === "location-v2.json") emit("before_retirement", event);
            else if (!name.endsWith(".source")) {
              const r = JSON.parse(bytes.slice(header.length + 1)).data;
              Object.assign(state, {
                migration_id: r.id,
                log_sequence: r.seq,
                O: r.O || state.O,
                N: r.N,
                snapshot_digest: r.S || state.snapshot_digest,
              });
              event.operations = r.operations;
            }
          } else if (op === "publish")
            emit("before_publish", {
              ...event,
              floors: header.split("\t")[0].split(" ").slice(-4).map(Number),
            });
          else if (op === "release")
            emit("before_release", {
              ...event,
              relative: header.split("\t")[0].split(" ").slice(3).join(" "),
            });
          else if (op === "activate") emit("before_activation", event);
          return write(...a);
        };
        child.stdout.on("data", (data) => {
          const value = String(data)
            .trim()
            .replace(/^[a-f0-9-]{36}:\d+ /, "");
          if (value === "done") {
            const s = fs.lstatSync(path.join(dest, event.name));
            const key =
              event.op === "flush"
                ? s.isDirectory()
                  ? "directory_flush"
                  : "file_flush"
                : ["copy", "clone"].includes(event.op)
                  ? "each_copy"
                  : event.op;
            emit(key, { ...event, inode: s.ino, blocks: s.blocks });
          }
          if (value === "published") {
            state.published = true;
            emit("after_publish", event);
          }
          if (value === "insufficient")
            emit("preflight", {
              decision: "reject",
              errno: "insufficient",
              ...event,
            });
          if (value === "saved")
            emit(
              event.file.endsWith(".intent")
                ? "intent"
                : event.file === "location-v2.json"
                  ? "registered"
                  : "log",
              event,
            );
          if (value === "activated") emit("activated", event);
        });
      }
      return child;
    };
  }
  emit(old ? "restore" : "preflight");
}
async function launch(root, profile, appPath, fn) {
  const executablePath = resolve(appPath, "../../MacOS/拾页");
  const app = await _electron.launch({
    executablePath,
    args: ["--user-data-dir=" + profile],
    env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root },
  });
  try {
    const actual = await app.evaluate(({ app }) => ({
      exe: app.getPath("exe"),
      profile: app.getPath("userData"),
      home: app.getPath("home"),
      app: app.getAppPath(),
    }));
    assert.deepEqual(
      { ...actual, home: fs.realpathSync(actual.home) },
      { exe: executablePath, profile, home: root, app: appPath },
    );
    const id = randomUUID();
    console.log(
      JSON.stringify({ launch_id: id, pid: app.process().pid, actual }),
    );
    await fn(app, await app.firstWindow(), id);
  } finally {
    const child = app.process();
    await app.close();
    console.log(
      JSON.stringify({
        pid: child.pid,
        exit: child.exitCode,
        signal: child.signalCode,
      }),
    );
    assert.equal(child.exitCode, 0);
  }
}
(async () => {
  const [generation, oldPkg, origin, backup, dest, delta, restore] =
    process.argv.slice(2);
  assert(["ac6162a", "5bfa434"].includes(generation));
  modules(oldPkg, false);
  for (const dir of [dest, delta, restore])
    assert.deepEqual(fs.readdirSync(dir), []);
  const root = fs.mkdtempSync(resolve(".test-entry-")),
    operation_id = randomUUID(),
    profile = join(root, "profile"),
    output = join(root, "events.jsonl");
  fs.mkdirSync(profile, { mode: 0o700 });
  const { db } = await inspect(backup);
  const O = digest(JSON.stringify(db));
  const K = allFiles(db).map((f) => ({
    path: join("files", f.key, f.name),
    size: f.size,
    sha256: f.hash,
  }));
  fs.writeFileSync(join(root, "K.json"), JSON.stringify(K), {
    mode: 0o600,
    flag: "wx",
  });
  const base = {
    signed_build_sha256,
    package_version: require(join(pkg, "package.json")).version,
    source_generation: generation,
    operation_id,
    user_entry: "recover",
    volumes: null,
    pool: null,
    K:
      K.length <= 32
        ? K
        : {
            path: "K.json",
            count: K.length,
            sha256: digest(JSON.stringify(K)),
          },
    M: null,
    W: null,
    F: null,
    S: null,
    volume_margin: null,
    remaining_peak: null,
    observed_free: null,
    decision: null,
    clone_primitive: null,
    errno: null,
    copy_authorization: false,
    published: false,
    O,
    N: null,
    log_sequence: 0,
    snapshot_digest: null,
    outcome: "running",
  };
  console.log(
    JSON.stringify({ root, output, operation_id, signed_build_sha256 }),
  );
  const deltaCase = process.argv.includes("--delta");
  let next, added, now;
  await launch(root, profile, pkg, async (app, w, id) => {
    await w.waitForSelector('[data-a="createLib"]');
    await app.evaluate(observe, {
      choices: [backup, dest, origin, delta, restore],
      base: { ...base, launch_id: id },
      output,
      dest,
      old: false,
    });
    // 通过实窗相同的 IPC 入口获取明确错误，拒绝时无需等待界面超时。
    const migrated = await w.evaluate(() => window.desktop.request("recover"));
    assert(!migrated.error, migrated.error);
    assert.equal(migrated.data.db.version, 2);
    const data = JSON.parse(
      fs.readFileSync(join(profile, "location-v2.json")),
    ).data;
    next = data.roots[data.id];
    assert.equal(next.rev, db.rev + 1);
    const done = JSON.parse(
      fs.readFileSync(join(profile, next.retired.id + ".retired")),
    ).data;
    assert.equal(done.O, O);
    const v = done.plan.target,
      l = done.plan.profile;
    Object.assign(base, {
      volumes: [v.id, l.id],
      pool: [v.pool, l.pool],
      F: done.plan.F,
      M: done.plan.M,
      S: done.plan.S,
      W: done.operations
        .filter((o) => o.method === "clonefile" && !o.errno)
        .reduce(
          (sum, o) =>
            sum +
            Math.ceil(
              K.find((f) => f.path.split("/")[1] === o.key).size / v.block,
            ) *
              v.block,
          0,
        ),
      decision: "admit",
      volume_margin: done.plan.S,
      remaining_peak: done.plan.phases,
      observed_free: [v.free, l.free],
      copy_authorization: done.operations.some((o) => o.method === "copy"),
      published: true,
      N: done.N,
      log_sequence: 3,
      snapshot_digest: done.S,
      outcome: "published",
      clone_primitive: [...new Set(done.operations.map((o) => o.method))],
    });
    const call = async (cmd, arg) => {
      const answer = await w.evaluate(
        ([cmd, arg]) => {
          if (cmd === "save")
            arg[0].files[0].bytes = Uint8Array.from(arg[0].files[0].bytes);
          return window.desktop.request(cmd, arg);
        },
        [cmd, arg],
      );
      assert(!answer.error, answer.error);
      assert(!answer.data?.errors?.length, JSON.stringify(answer.data?.errors));
      return answer.data;
    };
    if (deltaCase) {
      assert(db.items.length >= 2);
      await call("fav", { id: db.items[0].id });
      await call("del", { id: db.items[1].id });
      await call("project", { n: "新关系", k: 1 });
      const result = await call("save", [
        {
          text: "交接增量",
          note: "",
          title: "新资料",
          src: "",
          p: -1,
          dir: 0,
          files: [{ name: "delta.txt", bytes: [65, 66, 67] }],
          transfer: "copy",
        },
      ]);
      added = result.result[0].id;
      const first = join(root, "first"),
        unused = join(root, "unused");
      for (const d of [first, unused]) fs.mkdirSync(d, { mode: 0o700 });
      await frozen(app, w, first, unused, async () => {});
      await call("fav", { id: added });
      assert.notEqual(
        (await inspect(join(first, "v2-backup"))).db.rev,
        (await inspect(next.root, "library.json")).db.rev,
      );
      fs.unlinkSync(output + ".ready");
      fs.unlinkSync(output + ".done");
    }
    await frozen(app, w, delta, restore, restoreOld);
    now = digest(JSON.stringify((await inspect(next.root, "library.json")).db));
    if (!deltaCase) assert.equal(now, base.N);
  });
  for (let n = 1; n <= 2; n++)
    await launch(root, profile, pkg, async (app, w, id) => {
      await w.waitForSelector(".tiles", { timeout: 120000 });
      const result = await inspect(next.root, "library.json");
      assert.equal(digest(JSON.stringify(result.db)), now);
      if (deltaCase) assert(result.db.items.find((x) => x.id === added).fav);
      fs.appendFileSync(
        output,
        JSON.stringify({
          ...base,
          current: now,
          stage: "restart" + n,
          launch_id: id,
        }) + "\n",
      );
    });
  async function frozen(app, w, dir, restoreTo, body) {
    await app.evaluate(
      ({ dialog }, paths) => {
        dialog.showOpenDialog = async () => ({ filePaths: [paths.shift()] });
      },
      [dir, restoreTo],
    );
    const pending = w.evaluate(() => window.desktop.request("rollbackCopy"));
    let answered;
    pending.then(
      (r) => (answered = r),
      () => {},
    );
    const until = Date.now() + 180000;
    while (!fs.existsSync(output + ".ready")) {
      assert(!answered, JSON.stringify(answered));
      assert(Date.now() < until, "交接未到达");
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      const busy = await w.evaluate(() =>
        window.desktop.request("project", { n: "冻结期编辑", k: 1 }),
      );
      assert.match(busy.error, /等待/);
      const saved = await inspect(join(dir, "v2-backup")),
        current = await inspect(next.root, "library.json");
      assert.deepEqual(saved.db, current.db);
      const { data, checksum } = JSON.parse(
        fs.readFileSync(join(dir, "changes.json")),
      );
      assert.equal(digest(JSON.stringify(data)), checksum);
      assert.equal(data.current, digest(JSON.stringify(saved.db)));
      if (deltaCase) {
        assert.deepEqual(data.added, [added]);
        assert.deepEqual(data.changed, [db.items[0].id]);
        assert.deepEqual(data.deleted, [db.items[1].id]);
        assert(data.relations);
        const row = saved.db.items.find((x) => x.id === added);
        assert.equal(row.files[0].hash, digest("ABC"));
        assert.equal(row.fav, dir === delta);
      }
      console.log(
        JSON.stringify({
          stage: "frozen",
          dir,
          rev: saved.db.rev,
          data,
          blocked: busy.error,
        }),
      );
      await body();
      assert.equal(
        (await inspect(join(dir, "v2-backup"))).evidence,
        saved.evidence,
      );
    } finally {
      fs.writeFileSync(output + ".done", "", { flag: "wx", mode: 0o600 });
    }
    const answer = await pending;
    assert(!answer.error, answer.error);
  }
  async function restoreOld() {
    const oldHome = join(root, "oldHOME"),
      oldProfile = join(oldHome, "profile");
    fs.mkdirSync(oldHome, { mode: 0o700 });
    fs.mkdirSync(oldProfile, { mode: 0o700 });
    if (deltaCase) {
      // 另一个全新恢复位置模拟旧版首件刷盘后退出，绝不续用未完成目录。
      const partial = join(root, "partial"),
        isolated = join(root, "interrupted"),
        settings = join(isolated, "profile");
      for (const dir of [partial, isolated, settings])
        fs.mkdirSync(dir, { mode: 0o700 });
      const before = (await inspect(next.retired.snapshot)).evidence;
      assert.throws(
        () => fs.unlinkSync(join(next.retired.snapshot, "backup.json")),
        { code: "EPERM" },
      );
      const program = resolve(oldPkg, "../../MacOS/拾页");
      const instance = await _electron.launch({
        executablePath: program,
        args: ["--user-data-dir=" + settings],
        env: { ...process.env, HOME: isolated, CFFIXED_USER_HOME: isolated },
      });
      const child = instance.process(),
        launch_id = randomUUID();
      try {
        const win = await instance.firstWindow();
        await win.waitForSelector('[data-a="createLib"]');
        const actual = await instance.evaluate(
          ({ app, dialog }, [src, dest]) => {
            const req = process
                .getBuiltinModule("module")
                .createRequire(app.getAppPath() + "/main.js"),
              fs = req("node:fs/promises"),
              open = fs.open,
              choices = [src, dest];
            dialog.showOpenDialog = async () => ({
              filePaths: [choices.shift()],
            });
            dialog.showMessageBox = async () => ({ response: 1 });
            fs.open = async (file, ...a) => {
              const h = await open(file, ...a);
              if (file.startsWith(dest + "/files/") && a[0] === "wx") {
                const sync = h.sync.bind(h);
                h.sync = async () => {
                  await sync();
                  process.kill(process.pid, "SIGKILL");
                };
              }
              return h;
            };
            return [
              app.getPath("exe"),
              app.getPath("home"),
              app.getPath("userData"),
            ];
          },
          [next.retired.snapshot, partial],
        );
        assert.deepEqual(
          [actual[0], fs.realpathSync(actual[1]), actual[2]],
          [program, isolated, settings],
        );
        const stopped = instance.waitForEvent("close", { timeout: 30000 });
        await win
          .evaluate(() => window.desktop.request("recover"))
          .catch(() => {});
        await stopped;
        assert.equal(child.signalCode, "SIGKILL");
        assert(
          !fs.existsSync(join(settings, "location.json")) &&
            !fs.existsSync(join(partial, "library.json")),
        );
        assert(fs.readdirSync(join(partial, "files")).length);
        assert.equal((await inspect(next.retired.snapshot)).evidence, before);
        console.log(
          JSON.stringify({
            stage: "restore-crash",
            launch_id,
            actual,
            pid: child.pid,
            signal: child.signalCode,
            partial,
            before,
            protected: true,
          }),
        );
      } finally {
        if (!child.signalCode) await instance.close();
      }
    }
    await launch(oldHome, oldProfile, oldPkg, async (app, w, id) => {
      await w.waitForSelector('[data-a="createLib"]');
      assert(!fs.existsSync(join(oldProfile, "location.json")));
      await app.evaluate(observe, {
        choices: [next.retired.snapshot, restore],
        base: { ...base, user_entry: "old.recover", launch_id: id },
        output,
        dest: restore,
        old: true,
      });
      if (deltaCase) {
        const blocker = join(restore, "占用");
        fs.writeFileSync(blocker, "不覆盖", { flag: "wx" });
        const failed = await w.evaluate(() =>
          window.desktop.request("recover"),
        );
        assert(failed.error);
        assert.equal(fs.readFileSync(blocker, "utf8"), "不覆盖");
        console.log(
          JSON.stringify({ stage: "restore-rejected", error: failed.error }),
        );
        fs.unlinkSync(blocker);
        await app.evaluate(
          ({ dialog }, choices) => {
            dialog.showOpenDialog = async () => ({
              filePaths: [choices.shift()],
            });
          },
          [next.retired.snapshot, restore],
        );
      }
      const answer = await w.evaluate(() => window.desktop.request("recover"));
      assert(!answer.error, answer.error);
      const after = await inspect(restore, "library.json");
      assert.notEqual(after.db.id, db.id);
      assert.deepEqual(after.db.items, db.items);
      console.log(
        JSON.stringify({
          stage: "restore",
          outcome: "success",
          restore,
          source: next.retired.snapshot,
          operation_id,
        }),
      );
    });
  }
})();
