const { pkg } = require("./package-bound"),
  fs = require("node:fs/promises"),
  cp = require("node:child_process"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict"),
  { promisify } = require("node:util");
let target, status;
const real = promisify(cp.execFile),
  exec = (...args) => real(...args);
exec[promisify.custom] = async (cmd, args, ...opts) => {
  if (cmd === "/bin/df" && args.includes(target))
    return { stdout: "dev\n/dev/disk991s1 0\n" };
  if (cmd === "/usr/sbin/diskutil" && args.includes("/dev/disk991s1"))
    return {
      stdout: Buffer.from(
        JSON.stringify({
          FilesystemType: "hfs",
          WritableVolume: true,
          VolumeAllocationBlockSize: 4096,
        }),
      ),
    };
  if (
    cmd === join(pkg, "publish") &&
    args[0] === "quota" &&
    args[1] === target
  ) {
    if (status === "EPERM") throw Object.assign(Error("EPERM"), { code: 1 });
    return { stdout: status };
  }
  return real(cmd, args, ...opts);
};
cp.execFile = exec;
const { registered, inspect, upgrade } = require(join(pkg, "protection")),
  { rollbackCopy } = require(join(pkg, "migration")),
  { identity } = require(join(pkg, "library"));
(async () => {
  const { source, witness, root } = JSON.parse(process.argv[2]),
    profile = join(root, "profile"),
    lib = await registered(profile),
    before = (await inspect(lib.root, "library.json")).evidence,
    reg = join(profile, "location-v2.json"),
    initial = await identity(reg);
  const dir = () => fs.mkdtemp(resolve(".quota-"));
  for (const condition of ["EPERM", "0"]) {
    const refusal = condition === "EPERM" ? /无法核实 HFS/ : /空间不足/;
    status = condition;
    target = await dir();
    const p = await dir();
    await assert.rejects(
      upgrade(source, target, p, async () => true, witness),
      refusal,
    );
    assert.deepEqual(await fs.readdir(p), []);
    assert.deepEqual(await fs.readdir(target), []);
    const delta = await dir();
    target = await dir();
    let delivered = false,
      confirmed = false;
    // 在交接确认期间变更模拟读数，旧包交接须重新核算，已导出的新版差异仍应可读。
    status = "off";
    await assert.rejects(
      rollbackCopy(
        profile,
        lib,
        delta,
        target,
        async () => {
          confirmed = true;
          status = condition;
          return true;
        },
        async () => {
          delivered = true;
        },
      ),
      refusal,
    );
    assert(confirmed && !delivered && !lib.frozen);
    assert.deepEqual(await fs.readdir(target), []);
    assert.deepEqual((await inspect(join(delta, "v2-backup"))).db, lib.db);
    await assert.rejects(
      require(join(pkg, "capacity")).capacity(target, profile, lib.db, 1),
      refusal,
    );
    assert.equal(await identity(reg), initial);
    assert.equal((await inspect(lib.root, "library.json")).evidence, before);
    console.log(
      JSON.stringify({
        condition,
        simulated: true,
        target,
        delta,
        confirmed,
        delivered,
        initial,
        before,
      }),
    );
  }
})();
