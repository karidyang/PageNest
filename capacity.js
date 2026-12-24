const fs = require("node:fs/promises"),
  { execFile } = require("node:child_process");
const { ensure, allFiles } = require("./library");
const exec = require("node:util").promisify(execFile);
const GiB = 1024 ** 3;
async function plist(...args) {
  const raw = await exec("/usr/sbin/diskutil", args, { encoding: "buffer" });
  return JSON.parse(
    require("node:child_process").execFileSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { input: raw.stdout },
    ),
  );
}
async function volume(path) {
  try {
    const id = (await exec("/bin/df", ["-P", path])).stdout
      .split("\n")[1]
      .split(/\s+/)[0];
    ensure(/^\/dev\/disk[0-9s]+$/.test(id), "非本地卷");
    const info = await plist("info", "-plist", id);
    const block = info.VolumeAllocationBlockSize,
      stat = await fs.statfs(path);
    ensure(
      info.WritableVolume && block > 0 && Number.isSafeInteger(block),
      "卷不可写",
    );
    const free = stat.bavail * stat.bsize;
    if (info.FilesystemType === "hfs")
      return {
        id,
        block,
        free,
        quota: free,
        pool: id,
        available: free,
        apfs: false,
      };
    const name = info.APFSContainerReference;
    ensure(name && info.FilesystemType === "apfs", "无法核对配额");
    const container = (
      await plist("apfs", "list", "-plist", name)
    ).Containers.find((c) => c.ContainerReference === name);
    const v = container.Volumes.find(
      (v) => v.DeviceIdentifier === info.DeviceIdentifier,
    );
    ensure(
      Number.isSafeInteger(v.CapacityQuota) &&
        v.CapacityQuota >= 0 &&
        Number.isSafeInteger(v.CapacityInUse),
      "配额未知",
    );
    const quota = v.CapacityQuota
      ? Math.max(0, v.CapacityQuota - v.CapacityInUse)
      : free;
    return {
      id,
      block,
      free,
      quota,
      pool: name,
      available: container.CapacityFree,
      apfs: true,
    };
  } catch {
    throw Error("无法核实卷配额与空间池，已停止");
  }
}
function plan(db, block, count = 2) {
  const round = (n) => Math.ceil(n / block) * block;
  const files = allFiles(db),
    F = files.reduce((a, f) => a + round(f.size), 0);
  const M = round(
    16 * 1024 ** 2 +
      Buffer.byteLength(JSON.stringify(db)) * 12 +
      (files.length + 1) * block * 12,
  );
  const sum = count * F + M;
  const S = Math.max(GiB, round(sum * 0.05));
  return { F, M, S, required: sum + S };
}
async function capacity(target, profile, db, count = 2) {
  const [v, p] = await Promise.all([volume(target), volume(profile)]);
  const a = plan(db, v.block, count),
    b = plan(db, p.block, 0);
  const phases = [
    { target: a.M, logs: b.M },
    { target: count * a.F + a.M, logs: b.M },
  ];
  function check(vol, logs, copied) {
    const same = vol.id === logs.id;
    const volumes = { target: vol, logs },
      pools = { [vol.pool]: vol.available, [logs.pool]: logs.available };
    if (vol.pool === logs.pool)
      pools[vol.pool] = Math.min(vol.available, logs.available);
    // 同卷的日志也消耗该卷配额，不能只在容器层合计。
    const remaining = phases.map(({ target, logs }) => ({
      target: Math.max(a.M, target - copied),
      logs,
    }));
    for (const step of remaining) {
      for (const [key, need] of Object.entries(step)) {
        const x = volumes[key],
          n = same ? step.target + step.logs : need;
        ensure(
          Math.min(x.free, x.quota) >=
            n + Math.max(GiB, Math.ceil((0.05 * n) / x.block) * x.block),
          "可用空间不足或已达卷配额",
        );
      }
    }
    require("./protection").checkPools(remaining, volumes, pools);
  }
  check(v, p, 0);
  return {
    record: { target: v, profile: p, ...a, phases },
    async verify(copied = 0) {
      const [vol, logs] = await Promise.all([volume(target), volume(profile)]);
      ensure(
        v.id === vol.id &&
          v.pool === vol.pool &&
          p.id === logs.id &&
          p.pool === logs.pool,
        "卷已变化",
      );
      check(vol, logs, copied);
    },
  };
}
module.exports = { capacity, plan, volume };
