const { pkg, modules } = require("./package-bound"),
  { offline } = require("./offline"),
  assert = require("node:assert/strict"),
  { join, resolve } = require("node:path"),
  fs = require("node:fs/promises"),
  sync = require("node:fs"),
  cp = require("node:child_process"),
  { promisify } = require("node:util");
const { Library } = require(join(modules(process.argv[2], false), "library"));
const real = promisify(cp.execFile),
  statfs = fs.statfs,
  stat = fs.stat;
let target, available, mode;
const block = 4096;
const simulated = (...a) => real(...a);
// 只在本测试进程模拟另一块 HFS+ 目标卷，按夹具已分配块扣量，原生持锁方仍会检查真实宿主余量。
simulated[promisify.custom] = async (cmd, args, ...rest) => {
  if (cmd === "/bin/df" && args.includes(target))
    return { stdout: "dev\n/dev/disk990s1 0\n" };
  if (cmd === "/usr/sbin/diskutil" && args.includes("/dev/disk990s1"))
    return {
      stdout: Buffer.from(
        JSON.stringify({
          WritableVolume: true,
          VolumeAllocationBlockSize: block,
          FilesystemType: "hfs",
        }),
      ),
    };
  return real(cmd, args, ...rest);
};
cp.execFile = simulated;
const used = (dir) =>
  sync.readdirSync(dir).reduce((total, n) => {
    const f = join(dir, n),
      s = sync.lstatSync(f);
    return total + s.blocks * 512 + (s.isDirectory() ? used(f) : 0);
  }, 0);
fs.stat = async (p, ...a) => {
  const s = await stat(p, ...a);
  if (p === target) s.dev += 27;
  return s;
};
fs.statfs = async (p, ...a) => {
  if (p !== target) return statfs(p, ...a);
  const free = available - used(target);
  console.log(
    JSON.stringify({ mode, free, used: available - free, simulated: true }),
  );
  return { bavail: free / block, bsize: block };
};
const spawn = cp.spawn;
cp.spawn = function (tool, args, ...rest) {
  const h = spawn(tool, args, ...rest);
  if (args[0] === "hold" && mode === "late") {
    const send = h.stdin.write.bind(h.stdin);
    h.stdin.write = (b, ...a) => {
      if (String(b).startsWith("publish ")) {
        const parts = String(b).trim().split(" ");
        parts[4] = String(Number.MAX_SAFE_INTEGER);
        return send(Buffer.from(parts.join(" ") + "\n"), ...a);
      }
      return send(b, ...a);
    };
  }
  return h;
};
const { upgrade, inspect, registered } = require(join(pkg, "protection")),
  { plan } = require(join(pkg, "capacity"));
(async () => {
  const root = await fs.mkdtemp(resolve(".space-phases-")),
    old = await Library.create(join(root, "old")),
    backup = join(root, "backup"),
    file = join(root, "a.bin");
  await fs.writeFile(file, Buffer.alloc(24 * 1024 * 1024, 65));
  await old.save({
    title: "24MiB",
    text: "",
    src: "",
    p: -1,
    dir: 0,
    note: "",
    files: [await old.describe(file)],
    transfer: "copy",
  });
  await old.backup(backup);
  const { source, witness } = await offline(old.root, backup),
    proof = (await inspect(source)).evidence;
  const budget = plan(old.db, block);
  console.log(JSON.stringify({ budget, proof, root }));
  for (const [name, offset] of [
    ["minus", -1],
    ["equal", 0],
    ["plus", 1],
    ["late", 0],
  ]) {
    mode = name;
    available = budget.required + offset * block;
    target = join(root, name);
    const p = join(root, name + "-profile");
    for (const d of [target, p]) await fs.mkdir(d, { mode: 0o700 });
    const op = upgrade(source, target, p, async () => true, witness);
    if (name === "minus" || name === "late") {
      await assert.rejects(op, name === "late" ? /临发布/ : /配额/);
      assert(!sync.readdirSync(target).some((x) => x.startsWith("Shiye-")));
      if (name === "minus") assert.deepEqual(sync.readdirSync(target), []);
      if (name === "late")
        assert(sync.readdirSync(p).some((x) => x.endsWith(".intent")));
      for (let i = 0; i < 2; i++) assert.equal(await registered(p), null);
    } else {
      const lib = await op;
      assert.equal(lib.db.rev, old.db.rev + 1);
      for (let i = 0; i < 2; i++)
        assert.equal((await registered(p)).db.rev, lib.db.rev);
    }
    assert.equal((await inspect(source)).evidence, proof);
    console.log(
      JSON.stringify({ mode, available, passed: true, bytes: used(target) }),
    );
  }
})();
