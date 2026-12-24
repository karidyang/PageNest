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
let profile,
  available,
  prior,
  interrupt,
  net,
  seq = 0,
  scenario;
const sum = (p) =>
  sync
    .readdirSync(p)
    .reduce((n, f) => n + sync.statSync(join(p, f)).blocks * 512, 0);
const wrapper = (...args) => real(...args);
wrapper[promisify.custom] = async (cmd, args, ...rest) => {
  if (cmd === "/bin/df" && args.includes(profile))
    return { stdout: "dev\n/dev/disk991s1 0\n" };
  if (cmd === "/usr/sbin/diskutil" && args.includes("/dev/disk991s1"))
    return {
      stdout: Buffer.from(
        JSON.stringify({
          WritableVolume: true,
          VolumeAllocationBlockSize: 4096,
          FilesystemType: "hfs",
        }),
      ),
    };
  return real(cmd, args, ...rest);
};
cp.execFile = wrapper;
fs.stat = async (p, ...a) => {
  const s = await stat(p, ...a);
  if (p === profile) s.dev += 77;
  return s;
};
fs.statfs = async (p, ...a) => {
  if (p !== profile) return statfs(p, ...a);
  net = sum(profile) - prior;
  return { bavail: (available - net) / 4096, bsize: 4096 };
};
const spawn = cp.spawn;
cp.spawn = function (tool, args, ...rest) {
  const h = spawn(tool, args, ...rest);
  if (args[0] === "hold") {
    const send = h.stdin.write.bind(h.stdin);
    h.stdin.write = (bytes, ...opts) => {
      if (interrupt && /^save .*\.unseal /.test(String(bytes))) {
        interrupt = false;
        console.log(
          JSON.stringify({
            scenario,
            stage: "before-unseal",
            pid: process.pid,
            holder: h.pid,
            net,
          }),
        );
        assert(h.kill("SIGKILL"));
        return true;
      }
      return send(bytes, ...opts);
    };
  }
  return h;
};
const { upgrade, registered, bind } = require(join(pkg, "protection")),
  { plan } = require(join(pkg, "capacity"));
const api = require(join(pkg, "capacity")),
  original = api.capacity;
api.capacity = async (...args) => {
  const result = await original(...args),
    verify = result.verify;
  result.verify = async (...a) => {
    const check = await verify(...a);
    const row = {
      scenario,
      seq: ++seq,
      free: available - net,
      floor: check.floors[1],
      paid: check.paid.logs,
      net,
    };
    console.log(JSON.stringify(row));
    // 此配置卷只放本轮凭据与既有登记，故净增块与每一步可抵扣值应一致。
    assert.equal(row.paid, row.net);
    assert.equal(row.free - row.floor, scenario.offset * 4096);
    return check;
  };
  return result;
};
(async () => {
  const base = await fs.mkdtemp(resolve(".profile-space-")),
    old = await Library.create(join(base, "old")),
    backup = join(base, "backup");
  await old.backup(backup);
  const { source, witness } = await offline(old.root, backup);
  const budget = plan(old.db, 4096, 0);
  for (const type of ["new", "update", "growth"]) {
    for (const [offset, kill] of [
      [-1, false],
      [0, false],
      [1, false],
      [0, true],
      [1, true],
    ]) {
      const root = await fs.mkdtemp(join(base, type)),
        dest = join(root, "dest");
      profile = join(root, "profile");
      for (const dir of [profile, dest]) await fs.mkdir(dir, { mode: 0o700 });
      const reg = join(profile, "location-v2.json");
      if (type !== "new") {
        const { Library } = require(join(pkg, "library"));
        let i = 0;
        do {
          const lib = await Library.create(join(root, "prior-" + i++));
          await bind(profile, lib);
        } while (type === "growth" && sync.statSync(reg).size < 3400);
      }
      prior = sum(profile);
      available = budget.required + offset * 4096;
      interrupt = kill;
      scenario = { type, offset, kill };
      const row = {
        root,
        type,
        offset,
        prior,
        available,
        simulated: true,
        kill,
      };
      try {
        const result = upgrade(
          source,
          dest,
          profile,
          async () => true,
          witness,
        );
        if (offset < 0) {
          await assert.rejects(result, /配额/);
          assert.deepEqual(await fs.readdir(dest), []);
          assert.equal(sum(profile), prior);
        } else {
          if (interrupt) {
            await assert.rejects(result, /失锁/);
            assert(!interrupt);
          } else await result;
          const before = sync.statSync(reg).blocks * 512;
          const lib = await registered(profile);
          assert.equal(lib.db.rev, old.db.rev + 1);
          for (let i = 0; i < 2; i++)
            assert.equal((await registered(profile)).db.id, lib.db.id);
          row.delta = before - prior;
          if (type === "growth") assert(row.delta > 0);
        }
        console.log(JSON.stringify({ ...row, net, pass: true }));
      } catch (e) {
        console.log(
          JSON.stringify({ ...row, net, pass: false, error: e.message }),
        );
        process.exitCode = 1;
      }
    }
  }
})();
