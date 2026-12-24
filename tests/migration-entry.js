const fs = require("node:fs"),
  { join, resolve, dirname } = require("node:path");
const assert = require("node:assert/strict"),
  { randomUUID, createHash } = require("node:crypto");
const { _electron } = require("playwright-core");
const { pkg, exe, modules } = require("./package-bound");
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
            emit("preflight", { copied: a[0] || 0 });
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
  const { writeFile, open, rename } = fsp;
  fsp.writeFile = async (file, data, ...a) => {
    const result = await writeFile(file, data, ...a);
    if (typeof file === "string" && /\.(prepared|intent|retired)$/.test(file)) {
      const r = JSON.parse(data).data;
      Object.assign(state, {
        migration_id: r.id,
        log_sequence: r.seq,
        O: r.O,
        N: r.N,
        snapshot_digest: r.S,
      });
      emit(r.seq === 2 ? "intent" : "log", {
        file: path.basename(file),
        operations: r.operations,
      });
    }
    return result;
  };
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
  fsp.rename = async (a, b) => {
    if (b.endsWith("location-v2.json")) emit("before_retirement");
    return rename(a, b);
  };
  if (!old) {
    const cp = req("node:child_process"),
      spawn = cp.spawn;
    cp.spawn = function (tool, args, ...rest) {
      const child = spawn.call(this, tool, args, ...rest);
      if (args?.[0] === "hold") {
        const write = child.stdin.write.bind(child.stdin);
        child.stdin.write = (...a) => {
          emit("before_publish");
          return write(...a);
        };
        child.stdout.on("data", (data) => {
          if (String(data).includes("published")) {
            state.published = true;
            emit("after_publish");
          }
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
    await app.close();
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
  let next;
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
    const answer = await w.evaluate(() =>
      window.desktop.request("rollbackCopy"),
    );
    assert(!answer.error, answer.error);
    assert(fs.existsSync(join(delta, "changes.json")));
  });
  for (let n = 1; n <= 2; n++)
    await launch(root, profile, pkg, async (app, w, id) => {
      await w.waitForSelector(".tiles", { timeout: 120000 });
      const result = await inspect(next.root, "library.json");
      assert.equal(digest(JSON.stringify(result.db)), base.N);
      fs.appendFileSync(
        output,
        JSON.stringify({ ...base, stage: "restart" + n, launch_id: id }) + "\n",
      );
    });
  const oldHome = join(root, "oldHOME"),
    oldProfile = join(oldHome, "profile");
  fs.mkdirSync(oldHome, { mode: 0o700 });
  fs.mkdirSync(oldProfile, { mode: 0o700 });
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
})();
