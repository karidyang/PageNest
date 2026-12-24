const { modules } = require("./package-bound");
const { _electron } = require("playwright-core");
const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
async function test(arg) {
  const pkg = modules(arg, false),
    exe = resolve(pkg, "../../MacOS/拾页");
  const { Library } = require(join(pkg, "library"));
  const root = await fs.mkdtemp(resolve(".test-downgrade-"));
  const name =
      "ShiyeFixture-" + require("node:crypto").randomUUID().slice(0, 12),
    volume = join("/Volumes", name),
    image = join(root, "fixture.dmg");
  const disk = (...args) =>
    require("node:child_process").execFileSync("/usr/bin/hdiutil", args, {
      encoding: "utf8",
    });
  let app,
    mounted = false;
  try {
    const home = join(root, "home"),
      profile = join(root, "profile"),
      backup = join(volume, "backup"),
      dest = join(root, "restore");
    for (const p of [home, profile, dest]) await fs.mkdir(p, { mode: 0o700 });
    const lib = await Library.create(join(root, "old"));
    const file = join(root, "test.txt");
    await fs.writeFile(file, "独立恢复检查");
    await lib.save({
      title: "降级",
      text: "",
      note: "",
      src: "",
      dir: 0,
      p: -1,
      files: [await lib.describe(file)],
      transfer: "copy",
    });
    const src = join(root, "snapshot");
    await fs.mkdir(src);
    await lib.backup(join(src, "backup"));
    // 仅挂载本次合成夹具的只读副本，避免把可写目录误当作静态输入。
    disk(
      "create",
      "-srcfolder",
      src,
      "-fs",
      "HFS+",
      "-format",
      "UDRO",
      "-volname",
      name,
      image,
    );
    assert(disk("attach", "-readonly", "-nobrowse", image).includes(volume));
    mounted = true;
    const info = require("node:child_process").execFileSync(
      "/usr/sbin/diskutil",
      ["info", volume],
      { encoding: "utf8" },
    );
    console.log(
      info
        .split("\n")
        .filter((s) => /Read-Only|Mount Point/.test(s))
        .join("\n"),
    );
    assert.match(info, /Volume Read-Only:\s+Yes/);
    await assert.rejects(
      fs.writeFile(join(volume, "probe"), "", { flag: "wx" }),
      { code: "EROFS" },
    );
    await assert.rejects(
      require(require("./package-bound").pkg + "/protection").upgrade(
        backup,
        dest,
        profile,
      ),
      /静态|独占/,
    );
    assert.deepEqual(await fs.readdir(dest), []);
    assert.deepEqual(await fs.readdir(profile), []);
    const bytes = await fs.readFile(join(backup, "backup.json"));
    // macOS 的系统主目录与 HOME 可分别解析，两者必须都落入隔离目录。
    for (let round = 0; round < 2; round++) {
      app = await _electron.launch({
        executablePath: exe,
        args: ["--user-data-dir=" + profile],
        env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
      });
      const actual = await app.evaluate(({ app }) => ({
        home: app.getPath("home"),
        profile: app.getPath("userData"),
        exe: app.getPath("exe"),
        pkg: app.getAppPath(),
      }));
      console.log(JSON.stringify({ actual, round }));
      assert.deepEqual(actual, { home, profile, exe, pkg });
      const w = await app.firstWindow();
      if (!round) {
        await w.waitForSelector('[data-a="createLib"]');
        await assert.rejects(fs.stat(join(profile, "location.json")), {
          code: "ENOENT",
        });
        await app.evaluate(
          ({ dialog }, paths) => {
            dialog.showOpenDialog = async () => ({
              filePaths: [paths.shift()],
            });
            dialog.showMessageBox = async () => ({ response: 1 });
          },
          [backup, dest],
        );
        const result = await w.evaluate(() =>
          window.desktop.request("recover"),
        );
        assert(!result.error, result.error);
      } else await w.waitForSelector("#head button");
      const location = JSON.parse(
        await fs.readFile(join(profile, "location.json")),
      );
      assert.equal(location.root, dest);
      assert(location.secret && location.secret !== lib.secret);
      assert.notEqual(location.id, lib.db.id);
      const restored = await Library.open(dest, location.secret, location.id);
      await restored.verify(restored.db.items[0].files[0]);
      assert.deepEqual(await fs.readFile(join(backup, "backup.json")), bytes);
      console.log(
        JSON.stringify({
          round,
          noAutoOpen: !round,
          opened: location.root,
          newId: true,
          newSecret: true,
          backupIntact: true,
        }),
      );
      await app.close();
      app = null;
    }
  } finally {
    await app?.close();
    if (mounted) disk("detach", volume);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
(async () => {
  assert.equal(process.argv.length, 4);
  for (const p of process.argv.slice(2)) await test(p);
})();
