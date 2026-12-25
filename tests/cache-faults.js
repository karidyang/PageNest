const { pkg } = require("./package-bound");
const fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { Library } = require(join(pkg, "library")),
  { ContentIndex } = require(join(pkg, "content"));
const { registered, bind } = require(join(pkg, "protection"));
const { setTimeout: wait } = require("node:timers/promises");
async function interrupted(profile, root, kind) {
  const lib = await registered(profile, root),
    index = new ContentIndex(profile);
  const { dir, cache } = index.paths(lib);
  // 在已登记明文、已移除主库但辅助件尚存两个边界强杀，重启不能靠内存状态恢复。
  if (kind === "excerpt")
    return require(join(pkg, "guard")).staged(
      dir,
      kind,
      "file.txt",
      Buffer.from("模拟摘录"),
      () => process.kill(process.pid, "SIGKILL"),
    );
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (file) => {
    unlink(file);
    if (file === cache) process.kill(process.pid, "SIGKILL");
  };
  await index.stop(lib, true);
}
async function run() {
  const root = fs.mkdtempSync(resolve(".test-cache-")),
    profile = join(root, "profile");
  fs.mkdirSync(profile, { mode: 0o700 });
  let index = new ContentIndex(profile);
  async function make(name) {
    const lib = await Library.create(join(root, name)),
      dir = join(root, name + "-input");
    fs.mkdirSync(dir);
    const file = join(dir, "same.txt");
    fs.writeFileSync(file, "保护标记" + name);
    await lib.save({
      title: name,
      text: "",
      note: "",
      src: "",
      dir: 0,
      p: -1,
      files: [await lib.describe(file)],
      transfer: "copy",
    });
    await bind(profile, lib);
    return lib;
  }
  async function ready(lib, marker, action) {
    index.sync(lib, action);
    for (let i = 0; i < 200; i++) {
      const result = await index.query(marker);
      if (result.done === 1) {
        assert.equal(result.hits.length, 1);
        return;
      }
      await wait(20);
    }
    assert.fail("未完成索引");
  }
  try {
    const a = await make("A"),
      b = await make("B"),
      f = a.db.items[0].files[0];
    const backup = join(root, "backup");
    await a.backup(backup);
    const before = (await require(join(pkg, "protection")).inspect(backup))
      .evidence;
    await ready(a, "保护标记A");
    const old = index.paths(a);
    assert.equal(fs.statSync(old.dir).mode & 511, 0o700);
    assert.equal(fs.statSync(old.cache).mode & 511, 0o600);
    const late = index.query("保护标记A");
    index.sync(b);
    assert.deepEqual((await late).hits, []);
    await ready(b, "保护标记B");
    assert.equal(await index.validate(f.key), false);
    assert(
      (await index.excerpt(f.key, 500, new AbortController().signal)).error,
    );
    const bdata = fs.readFileSync(index.paths(b).cache);
    await index.close();
    const next = join(root, "relocated");
    fs.renameSync(a.root, next);
    const lib = await registered(profile, next, async () => true);
    fs.mkdirSync(a.root);
    await assert.rejects(registered(profile, next), /重新出现/);
    fs.rmdirSync(a.root);
    await ready(lib, "保护标记A");
    await index.close();
    const { dir, cache, legacy, stop } = index.paths(lib);
    function kill(kind) {
      const result = spawnSync(
        process.execPath,
        [__filename, profile, next, kind],
        { encoding: "utf8" },
      );
      assert.equal(result.signal, "SIGKILL", result.stderr);
    }
    kill("excerpt");
    const pending = join(dir, "excerpt.pending"),
      tmp = join(dir, JSON.parse(fs.readFileSync(pending)).name);
    assert.equal(fs.readFileSync(tmp, "utf8"), "模拟摘录");
    for (const file of [pending, tmp])
      assert.equal(fs.statSync(file).mode & 511, 0o600);
    const unknown = legacy + "-other";
    fs.writeFileSync(unknown, "未知");
    for (const base of [old.legacy, old.cache, cache, legacy])
      for (const s of ["", "-wal", "-journal", "-shm"]) {
        if (!fs.existsSync(base + s))
          fs.writeFileSync(base + s, "辅助件", { mode: 0o600 });
      }
    kill("clear");
    assert.equal(fs.readFileSync(stop, "utf8"), "clearing");
    assert(!fs.existsSync(cache) && fs.existsSync(cache + "-wal"));
    assert(!fs.existsSync(tmp) && !fs.existsSync(pending));
    // 模拟权限异常，先观察自动续清首态，禁止先手动清理掩盖缺口。
    fs.chmodSync(legacy + "-wal", 0o644);
    index = new ContentIndex(profile);
    await assert.rejects(
      index.resume(await registered(profile, next)),
      /残留.*-wal/,
    );
    const status = await index.query("保护标记A");
    console.log(
      JSON.stringify({ first: status, stop: fs.readFileSync(stop, "utf8") }),
    );
    assert(
      status.paused &&
        status.residual.includes(legacy + "-wal") &&
        !index.worker,
    );
    assert.throws(() => index.sync(lib, "rebuild"), /清理/);
    assert.equal((await index.query("保护标记A")).hits.length, 0);
    fs.chmodSync(legacy + "-wal", 0o600);
    index = new ContentIndex(profile);
    await index.resume(await registered(profile, next));
    assert.equal(fs.readFileSync(stop, "utf8"), "paused");
    for (const base of [old.legacy, old.cache, cache, legacy])
      for (const s of ["", "-wal", "-journal", "-shm"])
        assert(!fs.existsSync(base + s));
    assert.equal(fs.readFileSync(unknown, "utf8"), "未知");
    assert.deepEqual(fs.readFileSync(index.paths(b).cache), bdata);
    for (let i = 0; i < 2; i++) {
      const again = new ContentIndex(profile);
      const reopened = await registered(profile, next);
      await again.resume(reopened);
      again.sync(reopened);
      assert.equal((await again.query("保护标记A")).hits.length, 0);
      assert(!fs.existsSync(cache));
      await again.close();
    }
    await ready(lib, "保护标记A", "rebuild");
    await lib.verify(f);
    assert.equal(
      (await require(join(pkg, "protection")).inspect(backup)).evidence,
      before,
    );
    const path = await lib.file(f);
    fs.renameSync(path, path + ".old");
    fs.copyFileSync(path + ".old", path);
    assert.equal((await index.query("保护标记A")).hits.length, 0);
    assert.equal(await index.validate(f.key), false);
    await lib.verify(f);
    await index.close();
    for (const state of ["paused", "clearing", "enabled"]) {
      const source = await make(state),
        word = "保护标记" + state,
        dest = join(root, "new-" + state);
      await ready(source, word);
      if (state === "paused") await index.stop(source, true);
      await index.close();
      if (state === "clearing") {
        const cut = spawnSync(
          process.execPath,
          [__filename, profile, source.root, "clear"],
          { encoding: "utf8" },
        );
        assert.equal(cut.signal, "SIGKILL", cut.stderr);
      }
      fs.renameSync(source.root, dest);
      const registry = join(profile, "location-v2.json"),
        prior = fs.readFileSync(registry);
      await assert.rejects(
        registered(profile, dest, async () => false),
        /已取消/,
      );
      assert(fs.readFileSync(registry).equals(prior));
      const approved = await registered(profile, dest, async () => true);
      assert.notEqual(approved.secret, source.secret);
      const part = index.paths(approved);
      assert(!fs.existsSync(part.dir));
      if (state !== "enabled")
        assert.equal(fs.readFileSync(part.stop, "utf8"), state);
      // 独立进程冷启由实窗专项另验；此处每轮重读登记并创建新索引对象。
      for (let n = 0; n < 3; n++) {
        index = new ContentIndex(profile);
        const opened = n ? await registered(profile) : approved;
        assert.equal(opened.root, dest);
        await index.resume(opened);
        index.sync(opened);
        if (state === "enabled") await ready(opened, word);
        else {
          assert(!index.worker && !fs.existsSync(part.dir));
          assert.equal(fs.readFileSync(part.stop, "utf8"), "paused");
          assert.equal((await index.query(word)).hits.length, 0);
        }
        console.log(
          JSON.stringify({
            state,
            n,
            worker: !!index.worker,
            cache: fs.existsSync(part.cache),
          }),
        );
        await index.close();
      }
      await ready(approved, word, "rebuild");
      await index.close();
      const third = join(root, "again-" + state);
      fs.renameSync(dest, third);
      const movedAgain = await registered(profile, third, async () => true);
      await index.resume(movedAgain);
      await ready(movedAgain, word);
      await index.close();
      await movedAgain.verify(source.db.items[0].files[0]);
      assert.deepEqual(fs.readFileSync(index.paths(b).cache), bdata);
    }
    console.log(
      JSON.stringify({
        late: "拒绝",
        relocation: "旧根复现拒绝",
        excerpt: "强杀后续清",
        clear: "强杀后拒绝重建并续清",
        sidecars: "0残留",
        unrelated: "未改",
        backup: "未改",
        pausedStarts: 2,
        rebuild: true,
        replacement: "同值换件拒绝",
      }),
    );
  } finally {
    await index.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (process.argv.length > 2) interrupted(...process.argv.slice(2));
else run();
