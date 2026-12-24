const { pkg } = require("./package-bound"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  sync = require("node:fs"),
  cp = require("node:child_process"),
  { promisify } = require("node:util"),
  { join, resolve } = require("node:path");
const block = 4096,
  GiB = 1024 ** 3,
  real = promisify(cp.execFile),
  wrap = (...a) => real(...a),
  lstat = fs.lstat;
let target, profile, mode, volume, user, t, g;
const grouped = sync
  .readFileSync(join(pkg, "capacity.js"), "utf8")
  .includes("groupQuota");
const gid = (d) => (d === target || mode.startsWith("same") ? 501 : 502);
fs.lstat = async (d, ...a) => {
  const s = await lstat(d, ...a);
  if (d === target || d === profile) s.gid = BigInt(gid(d));
  return s;
};
fs.statfs = async () => ({ bavail: volume / block, bsize: block });
wrap[promisify.custom] = async (cmd, args, ...a) => {
  if (cmd === "/usr/sbin/diskutil" && args[0] === "info")
    return {
      stdout: Buffer.from(
        JSON.stringify({
          WritableVolume: true,
          VolumeAllocationBlockSize: block,
          FilesystemType: "hfs",
        }),
      ),
    };
  if (cmd === join(pkg, "publish") && args[0] === "quota") {
    const d = args[1],
      group = d === target ? t : g;
    if (mode === "unknown" && d === profile) throw Error("EPERM");
    // 六版助手只回传较小值，七版保留两种额度和继承组。
    return {
      stdout: grouped
        ? [user, group, gid(d)].join(":")
        : String(Math.min(user, group)),
    };
  }
  return real(cmd, args, ...a);
};
cp.execFile = wrap;
const { capacity, plan } = require(join(pkg, "capacity"));
(async () => {
  target = await fs.mkdtemp(resolve(".target-"));
  profile = await fs.mkdtemp(resolve(".profile-"));
  const db = { items: [{ files: [{ size: 4097 }], removed: [] }] };
  for (const count of [1, 2]) {
    const a = plan(db, block, count),
      b = plan(db, block, 0),
      total = a.required + b.M;
    for (mode of [
      "equal",
      "plus",
      "target-minus",
      "logs-minus",
      "same-minus",
      "same-equal",
      "user-minus",
      "volume-minus",
      "unknown",
    ]) {
      volume = total - (mode === "volume-minus" ? block : 0);
      user = total - (mode === "user-minus" ? block : 0);
      t =
        a.required +
        (mode === "plus" ? block : mode === "target-minus" ? -block : 0);
      g =
        b.required +
        (mode === "plus" ? block : mode === "logs-minus" ? -block : 0);
      if (mode.startsWith("same"))
        t = g = total - (mode === "same-minus" ? block : 0);
      const row = { mode, count, user, volume, t, g, grouped, simulated: true };
      try {
        const op = capacity(target, profile, db, count);
        if (["equal", "plus", "same-equal"].includes(mode)) {
          const entry = await op,
            first = await entry.verify();
          row.floors = first.floors;
          assert.deepEqual(first.floors, [
            total,
            total,
            mode === "same-equal" ? total : a.required,
            mode === "same-equal" ? total : b.required,
          ]);
          const next = await entry.verify(block);
          assert.equal(next.floors[0], total - block);
          assert.equal(next.floors[2], first.floors[2] - block);
          assert.equal(
            next.floors[3],
            first.floors[3] - (mode === "same-equal" ? block : 0),
          );
          g = 0;
          await assert.rejects(entry.verify(), /配额/);
        } else
          await assert.rejects(op, mode === "unknown" ? /无法核实/ : /配额/);
        console.log(JSON.stringify({ ...row, pass: true }));
      } catch (e) {
        console.log(JSON.stringify({ ...row, pass: false, error: e.message }));
        process.exitCode = 1;
      }
    }
  }
})();
