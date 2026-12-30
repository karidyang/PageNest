const { pkg, exe, modules } = require("./package-bound"),
  { offline } = require("./offline"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  cp = require("node:child_process"),
  { createHash, randomUUID } = require("node:crypto");
const { Library } = require(join(modules(process.argv[2], false), "library")),
  { inspect, upgrade, registered } = require(join(pkg, "protection")),
  { envelope, allFiles } = require(join(pkg, "library"));
const hash = (v) => createHash("sha256").update(v).digest("hex");
const make = (p) => {
  fs.mkdirSync(p, { mode: 0o700 });
  return p;
};
const tree = (p) =>
  hash(
    JSON.stringify(
      fs
        .readdirSync(p)
        .sort()
        .map((n) => {
          const f = join(p, n),
            s = fs.lstatSync(f, { bigint: true });
          return [
            n,
            String(s.ino),
            String(s.ctimeNs),
            s.isDirectory() ? tree(f) : hash(fs.readFileSync(f)),
          ];
        }),
    ),
  );
async function test(name, fn) {
  const root = fs.mkdtempSync(resolve(".test-fifth-")),
    p = make(join(root, "profile")),
    dest = make(join(root, "dest")),
    old = await Library.create(join(root, "old")),
    backup = join(root, "backup");
  const files = [];
  for (const n of ["one", "two", "three", "four"]) {
    const f = join(root, n + ".txt");
    fs.writeFileSync(f, "Hello " + n);
    files.push(await old.describe(f));
  }
  const { id } = await old.save({
    title: "拆分",
    text: "",
    note: "",
    p: -1,
    dir: 0,
    src: "",
    files,
    transfer: "copy",
  });
  await old.commit((db) => {
    const row = db.items[0];
    row.removed.push(row.files.pop(), row.files.pop());
  });
  await old.split(id, old.db.rev);
  await old.backup(backup);
  const record = {
    name,
    root,
    keys: allFiles(old.db).map((f) => f.key),
    caller: process.pid,
  };
  const before = [tree(old.root), tree(backup)];
  try {
    await fn({ old, root, p, dest, backup, record });
    assert.deepEqual([tree(old.root), tree(backup)], before);
    console.log(JSON.stringify({ ...record, passed: true }));
  } catch (e) {
    console.log(JSON.stringify({ ...record, passed: false, error: e.stack }));
    process.exitCode = 1;
  }
}
async function history({ old, root, backup, p, dest, record }) {
  for (const mode of ["顺序", "移除顺序", "跨成员", "明细"]) {
    const temp = join(root, mode);
    await old.backup(temp);
    const file = join(temp, "backup.json"),
      db = JSON.parse(fs.readFileSync(file)).db,
      g = db.splitHistory[0],
      row = g.original;
    if (mode === "顺序") row.files.reverse();
    if (mode === "移除顺序") row.removed.reverse();
    if (mode === "跨成员")
      [row.removed[0], row.files[0]] = [row.files[0], row.removed[0]];
    if (mode === "明细") row.fav = !row.fav;
    fs.writeFileSync(file, JSON.stringify(envelope(db)));
    await assert.rejects(inspect(temp), /历史|拆分/, mode);
  }
  const expected = structuredClone(old.db.splitHistory[0].original);

  await old.backup(join(root, "undo"));
  const restored = await Library.restore(
    join(root, "undo"),
    join(root, "restored"),
  );
  await restored.undoSplit(restored.db.splitHistory[0].token);
  assert.deepEqual(restored.db.items[0], expected);
  for (const f of allFiles(restored.db)) await restored.verify(f);
  const { source, witness } = await offline(old.root, backup);
  const lib = await upgrade(source, dest, p, async () => true, witness);
  await lib.undoSplit(lib.db.splitHistory[0].token);
  assert.deepEqual(lib.db.items[0], expected);
  for (const f of allFiles(lib.db)) await lib.verify(f);
  record.original = expected.files.map((f) => f.key);
  record.undo = lib.db.items[0].files.map((f) => f.key);
  record.removed = lib.db.items[0].removed.map((f) => f.key);
  const moved = join(root, "moved"),
    prior = lib.root;
  await require(join(pkg, "protection")).bind(p, lib);
  fs.renameSync(prior, moved);
  const next = await registered(p, moved, async () => true);
  assert.deepEqual(next.db.items[0], expected);
  fs.mkdirSync(prior);
  await assert.rejects(registered(p), /重新出现/);
  fs.rmdirSync(prior);
  for (let i = 0; i < 2; i++) assert.equal((await registered(p)).root, moved);
  record.relocation = moved;
}
async function inject({ p, dest, backup, old, record, root }) {
  const { source, witness } = await offline(old.root, backup);
  const spawn = cp.spawn,
    mkdir = fs.promises.mkdir;
  let holder,
    loss,
    swapped = false,
    attempt;
  const point = record.name;
  function terminate() {
    loss = [tree(dest), tree(p)];
    record.holder = holder.pid;
    assert(holder.kill("SIGKILL"));
  }
  cp.spawn = function (tool, args, ...rest) {
    const h = spawn(tool, args, ...rest);
    if (args[0] !== "hold") return h;
    holder = h;
    const send = h.stdin.write.bind(h.stdin);
    h.stdin.write = (buf, ...opts) => {
      const line = String(buf).split("\n")[0],
        op = line.split(" ")[0];
      if (point === "loss" && op === "clone") {
        terminate();
        return true;
      }
      const result = send(buf, ...opts);
      if (op === "publish" && point !== "loss") {
        const id = line.split(" ")[1],
          stage = join(dest, ".stage-" + id),
          from = point === "parent" ? dest : stage;
        // 在助手读完旧句柄、运行容量查询时注入换名，限定于本例新建目录。
        attempt = new Promise((ok, reject) =>
          setTimeout(() => {
            try {
              if (point === "forced")
                cp.execFileSync("/usr/bin/chflags", ["nouchg", stage]);
              fs.renameSync(from, join(root, "displaced"));
              swapped = true;
              make(from);
              fs.writeFileSync(join(from, "sentinel"), "外部对象");
              ok();
            } catch (e) {
              if (point === "protected" && e.code === "EPERM") ok();
              else reject(e);
            }
          }, 20),
        );
      }
      return result;
    };
    return h;
  };
  fs.promises.mkdir = async (path, ...args) => {
    if (
      point === "loss" &&
      !loss &&
      path.includes("snapshot-") &&
      path.includes("/files/")
    )
      terminate();
    return mkdir(path, ...args);
  };
  delete require.cache[require.resolve(join(pkg, "migration"))];
  try {
    let failure;
    try {
      await upgrade(source, dest, p, async () => true, witness);
    } catch (e) {
      failure = e;
    }
    await attempt;
    record.errorMessage = failure?.message;
    record.swapped = swapped;
    const finals = [dest, join(root, "displaced")]
      .filter(fs.existsSync)
      .flatMap((d) =>
        fs
          .readdirSync(d)
          .filter((n) => n.startsWith("Shiye-"))
          .map((n) => join(d, n)),
      );
    record.finals = finals;
    if (point === "protected") {
      assert(!swapped);
      assert(!failure);
      return;
    }
    assert(failure);
    assert.deepEqual(finals, []);
    assert(!fs.existsSync(join(p, "location-v2.json")));
    if (point === "loss") {
      assert(loss);
      record.signal = holder.signalCode;
      record.before = loss;
      record.after = [tree(dest), tree(p)];
      assert.deepEqual(record.after, loss);
    } else {
      assert(swapped);
      const f = join(
        point === "parent"
          ? dest
          : join(
              dest,
              fs.readdirSync(dest).find((n) => n.startsWith(".stage-")),
            ),
        "sentinel",
      );
      assert.equal(fs.readFileSync(f, "utf8"), "外部对象");
    }
    for (let i = 0; i < 2; i++) assert.equal(await registered(p), null);
  } finally {
    cp.spawn = spawn;
    fs.promises.mkdir = mkdir;
  }
}
async function size({ p, dest, old, backup, record, root }) {
  const { source, witness } = await offline(old.root, backup);
  const legacy = record.name === "legacy";
  if (legacy) {
    const prior = modules(process.env.SHIYE_R4);
    await require(join(prior, "protection")).upgrade(
      source,
      dest,
      p,
      async () => true,
      witness,
    );
  }
  for (const round of legacy ? [3, 4] : [0, 1, 2]) {
    const file = join(p, "location-v2.json");
    if (round === 2) {
      const doc = JSON.parse(fs.readFileSync(file)),
        r = doc.data.roots[doc.data.id].retired;
      for (const k of ["bytes", "usage"]) delete r[k];
      doc.checksum = hash(JSON.stringify(doc.data));
      fs.writeFileSync(file, JSON.stringify(doc));
    }
    const app = await require("playwright-core")._electron.launch({
      executablePath: exe,
      args: ["--user-data-dir=" + p],
      env: { ...process.env, HOME: root, CFFIXED_USER_HOME: root },
    });
    try {
      const actual = await app.evaluate(
        ({ app, dialog }, choices) => {
          dialog.showOpenDialog = async () => ({
            filePaths: [choices.shift()],
          });
          dialog.showMessageBox = async () => ({ response: 1 });
          return [
            app.getPath("home"),
            app.getPath("userData"),
            app.getAppPath(),
            app.getPath("exe"),
          ];
        },
        [source, dest, witness],
      );
      assert.deepEqual(
        [fs.realpathSync(actual[0]), ...actual.slice(1)],
        [root, p, pkg, exe],
      );
      const w = await app.firstWindow();
      if (!round) await w.locator('[data-a="recover"]').first().click();
      await w.waitForSelector('[data-a="go:settings"]', { timeout: 120000 });
      await w.locator('[data-a="go:settings"]').first().click();
      await w.waitForFunction(() =>
        document
          .querySelector("#privacyDetailsBody")
          ?.textContent.includes("升级快照"),
      );
      await w.locator("#privacyDetails > summary").click();
      const display = await w.innerText("#privacyDetailsBody");
      await w.screenshot({ path: join(root, "settings-" + round + ".png") });
      const reg = JSON.parse(fs.readFileSync(file)).data,
        rec = reg.roots[reg.id].retired;
      const snapshot = rec.snapshot,
        proof = await inspect(snapshot);
      let bytes = 0,
        logical = 0,
        total = 0;
      function walk(d) {
        const s = fs.lstatSync(d);
        total += s.blocks * 512;
        if (s.isDirectory())
          for (const n of fs.readdirSync(d)) walk(join(d, n));
      }
      walk(snapshot);
      for (const f of allFiles(proof.db)) {
        const s = fs.statSync(join(snapshot, "files", f.key, f.name));
        bytes += s.blocks * 512;
        logical += s.size;
      }
      console.log(
        JSON.stringify({
          round,
          actual,
          launch_id: randomUUID(),
          pid: app.process().pid,
          bytes,
          logical,
          total,
          rec,
          display,
        }),
      );
      assert.doesNotMatch(display, /undefined|NaN/);
      if (round >= 2) {
        assert.equal(rec.bytes, undefined);
        assert.match(display, /占用未知/);
        assert.doesNotMatch(display, /分配 0 字节/);
      } else {
        assert.equal(rec.bytes, bytes);
        assert.equal(rec.usage.logical, logical);
        assert.equal(rec.usage.total, total);
        for (const text of [
          "附件分配 " + bytes + " 字节",
          "附件逻辑 " + logical + " 字节",
          "快照总分配 " + total + " 字节",
          "共享",
          "可回收",
        ])
          assert(display.includes(text), text);
      }
      if (!round) {
        const before = tree(snapshot);
        const result = await w.evaluate(() =>
          window.desktop.request("clearIndex"),
        );
        assert.equal(result.data, true);
        assert.throws(() => fs.unlinkSync(join(snapshot, "backup.json")), {
          code: "EPERM",
        });
        assert.equal(tree(snapshot), before);
        record.snapshot = before;
      }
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
}
(async () => {
  for (const x of process.argv.slice(3))
    await test(
      x,
      x === "history"
        ? history
        : ["size", "legacy"].includes(x)
          ? size
          : inject,
    );
})();
