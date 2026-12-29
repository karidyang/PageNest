const { pkg } = require("./package-bound"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  cp = require("node:child_process"),
  { join } = require("node:path"),
  { promisify } = require("node:util");
let status,
  calls = 0;
const free = 1425969152,
  raw = promisify(cp.execFile),
  exec = (...args) => raw(...args);
exec[promisify.custom] = async (cmd, args, ...opts) => {
  if (cmd === "/usr/sbin/diskutil" && args[0] === "info")
    return {
      stdout: Buffer.from(
        JSON.stringify({
          FilesystemType: "hfs",
          WritableVolume: true,
          VolumeAllocationBlockSize: 4096,
        }),
      ),
    };
  if (cmd === join(pkg, "publish") && args[0] === "quota") {
    calls++;
    if (status === "EPERM") throw Object.assign(Error("EPERM"), { code: 1 });
    return { stdout: status };
  }
  return raw(cmd, args, ...opts);
};
cp.execFile = exec;
fs.statfs = async () => ({
  bavail: free / 4096,
  bfree: free / 4096,
  bsize: 4096,
});
const { capacity, plan } = require(join(pkg, "capacity"));
(async () => {
  const dir = process.cwd(),
    db = { items: [] };
  for (const count of [2, 1]) {
    const need = plan(db, 4096, count).required + plan(db, 4096, 0).M;
    for (const [value, reject] of [
      ["EPERM", /无法核实.*配额/],
      ["", /无法核实.*配额/],
      ["off", null],
      ["unlimited", null],
      ["0", /空间不足/],
      [String(need - 1), /空间不足/],
      [String(need), null],
      [String(need + 1), null],
    ]) {
      status = value;
      calls = 0;
      try {
        const op = capacity(dir, dir, db, count);
        if (reject) await assert.rejects(op, reject);
        else {
          const entry = await op;
          assert.equal(entry.record.target.apfs, false);
          await entry.verify();
          status = "EPERM";
          await assert.rejects(entry.verify(), /无法核实.*配额/);
          status = String(need - 1);
          await assert.rejects(entry.verify(), /空间不足/);
        }
        assert(calls > 0);
        console.log(
          JSON.stringify({
            count,
            value,
            need,
            free,
            calls,
            pass: true,
            simulated: true,
          }),
        );
      } catch (e) {
        console.log(
          JSON.stringify({
            count,
            value,
            need,
            free,
            calls,
            pass: false,
            error: e.message,
          }),
        );
        process.exitCode = 1;
      }
    }
  }
})();
