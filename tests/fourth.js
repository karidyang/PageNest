const { pkg, modules } = require("./package-bound"),
  { offline } = require("./offline"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  cp = require("node:child_process");
const { Library } = require(join(modules(process.argv[2], false), "library")),
  { inspect, upgrade } = require(join(pkg, "protection")),
  { envelope, read } = require(join(pkg, "library"));
const root = () => fs.mkdtemp(resolve(".r4-"));
async function create() {
  const dir = await root(),
    lib = await Library.create(join(dir, "old")),
    backup = join(dir, "backup"),
    dest = join(dir, "dest"),
    p = join(dir, "profile");
  for (const d of [dest, p]) await fs.mkdir(d, { mode: 0o700 });
  const files = [];
  for (const n of ["a", "b", "c"]) {
    const f = join(dir, n + ".txt");
    await fs.writeFile(f, "同内容");
    files.push(await lib.describe(f));
  }
  const { id } = await lib.save({
    title: "三件",
    text: "",
    note: "",
    p: -1,
    dir: 0,
    src: "",
    transfer: "copy",
    files,
  });
  await lib.split(id, lib.db.rev);
  await lib.save({
    ...lib.db.items.find((r) => r.id === id),
    transfer: "copy",
    rename: "冲突.txt",
  });
  await lib.backup(backup);
  return { dir, lib, backup, dest, p };
}
async function test(name, fn) {
  const ctx = await create();
  try {
    await fn(ctx);
    console.log("PASS", name, ctx.dir);
  } catch (e) {
    console.error("FAIL", name, e.message, ctx.dir);
    process.exitCode = 1;
  }
}
(async () => {
  await test("拒绝空闲写者及可写来源", async ({ lib, backup, dest, p }) => {
    await assert.rejects(
      upgrade(backup, dest, p, async () => true, lib.root),
      /封存|离线|静态/,
    );
    for (const d of [dest, p]) assert.deepEqual(await fs.readdir(d), []);
  });
  await test("改名冲突不可掩盖另一成员坏历史", async ({ backup }) => {
    const db = (await inspect(backup)).db;
    db.splitHistory[0].original.files[1].hash = "0".repeat(64);
    await fs.writeFile(
      join(backup, "backup.json"),
      JSON.stringify(envelope(db)),
    );
    await assert.rejects(inspect(backup), /历史|拆分/);
  });
  for (const missing of [true, false])
    await test(
      "合法改名并存另一成员" + (missing ? "真缺件" : "同长损坏"),
      async ({ backup, dest, p, lib }) => {
        const { db } = await inspect(backup),
          other = db.splitHistory[0].original.files[1],
          file = join(backup, "files", other.key, other.name);
        if (missing) await fs.unlink(file);
        else await fs.writeFile(file, "已损坏");
        await assert.rejects(
          upgrade(backup, dest, p, async () => true, lib.root),
          /附件目录|附件内容/,
        );
        for (const dir of [dest, p])
          assert.deepEqual(await fs.readdir(dir), []);
      },
    );
  await test("清单同字节换入", async ({ backup }) => {
    const f = join(backup, "backup.json"),
      o = fs.open,
      r = fs.readFile;
    async function replace() {
      await fs.copyFile(f, f + ".new");
      await fs.rename(f + ".new", f);
    }
    fs.readFile = async (path, ...rest) => {
      if (path === f) await replace();
      return r(path, ...rest);
    };
    fs.open = async (path, ...rest) => {
      const h = await o(path, ...rest);
      if (path === f) await replace();
      return h;
    };
    try {
      await assert.rejects(read(backup, "backup.json"), /身份|变化/);
    } finally {
      fs.open = o;
      fs.readFile = r;
    }
  });
  await test("清单 ABA 句柄", async ({ backup }) => {
    const f = join(backup, "backup.json"),
      o = fs.open,
      r = fs.readFile;
    const db = (await inspect(backup)).db;
    db.rev++;
    await fs.writeFile(backup + ".other", JSON.stringify(envelope(db)));
    // 模拟路径在 open 系统调用的一瞬间指向 B，读取前已恢复 A。
    fs.readFile = async (path, ...rest) =>
      r(path === f ? backup + ".other" : path, ...rest);
    fs.open = async (path, ...rest) =>
      o(path === f ? backup + ".other" : path, ...rest);
    try {
      await assert.rejects(inspect(backup), /身份|变化/);
    } finally {
      fs.open = o;
      fs.readFile = r;
    }
  });
  await test("改名不能掩盖同组合法长度错误摘要", async ({ backup }) => {
    const db = (await inspect(backup)).db;
    db.splitHistory[0].digests[1] = "0".repeat(64);
    await fs.writeFile(
      join(backup, "backup.json"),
      JSON.stringify(envelope(db)),
    );
    await assert.rejects(inspect(backup), /历史|拆分/);
  });
  await test("锁助手在终检后死亡", async ({ lib, backup, dest, p }) => {
    delete require.cache[require.resolve(join(pkg, "migration"))];
    const old = cp.spawn;
    let child,
      dead = false;
    cp.spawn = function (tool, args, ...rest) {
      const c = old(tool, args, ...rest);
      if (args[0] === "hold") {
        child = c;
        const send = c.stdin.write.bind(c.stdin);
        c.stdin.write = (data, ...a) => {
          if (/^save .*\.retired /.test(String(data))) {
            child.kill("SIGKILL");
            dead = true;
            return true;
          }
          return send(data, ...a);
        };
      }
      return c;
    };
    const write = fs.writeFile;
    fs.writeFile = async (path, ...rest) => {
      if (path.endsWith(".retired")) {
        child.kill("SIGKILL");
        await new Promise((r) => child.once("exit", r));
        dead = true;
      }
      return write(path, ...rest);
    };
    // 三版对照只在新建夹具复现旧的可写路径，四版走正式的双封存入口。
    const { source, witness } = process.argv.includes("--r3-compare")
      ? { source: backup, witness: lib.root }
      : await offline(lib.root, backup);
    try {
      await assert.rejects(
        upgrade(source, dest, p, async () => true, witness),
        /失锁/,
      );
      assert(dead);
      assert.equal(child.signalCode, "SIGKILL");
      assert(!(await fs.readdir(p)).some((n) => n.endsWith(".retired")));
    } finally {
      fs.writeFile = write;
      cp.spawn = old;
    }
  });
})();
