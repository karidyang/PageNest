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
async function capacity(target, profile, db, count = 2, settled = {}) {
  const query = async () => {
    const [t, l] = await Promise.all([fs.stat(target), fs.stat(profile)]);
    if (t.dev !== l.dev) return Promise.all([volume(target), volume(profile)]);
    // 同卷只取一次配额快照，避免把同一卷前后两个读数当成独立预算。
    const v = await volume(target);
    return [v, v];
  };
  const [v, p] = await query();
  const a = plan(db, v.block, count),
    b = plan(db, p.block, 0);
  const phases = [
    { target: a.M, logs: b.M },
    { target: count * a.F + a.M, logs: b.M },
  ];
  const paid = { target: 0, logs: 0 },
    seen = new Set();
  // 仅扣本次已经刷盘且仍在的元数据分配量，克隆可能分离的块仍全额保留。
  async function account(side, file, baseline = 0) {
    const stat = await fs.lstat(file, { bigint: true }),
      key = [stat.dev, stat.ino].join(":");
    ensure(
      (stat.isFile() && stat.nlink === 1n) || stat.isDirectory(),
      "预算对象不可信",
    );
    if (seen.has(key)) return;
    seen.add(key);
    const used = Number(stat.blocks) * 512;
    ensure(Number.isSafeInteger(used) && used >= 0, "无法核对已分配元数据");
    ensure(Number.isSafeInteger(baseline) && baseline >= 0, "原有分配量异常");
    paid[side] += Math.max(0, used - baseline);
  }
  for (const side of ["target", "logs"])
    for (const file of settled[side] || [])
      await account(side, file.file || file, file.baseline);
  function check(vol, logs, copied) {
    ensure(
      Number.isSafeInteger(copied) && copied >= 0 && copied <= count * a.F,
      "复制记账异常",
    );
    const same = vol.id === logs.id;
    const volumes = { target: vol, logs },
      pools = { [vol.pool]: vol.available, [logs.pool]: logs.available };
    if (vol.pool === logs.pool)
      pools[vol.pool] = Math.min(vol.available, logs.available);
    const remaining = phases.map((step) => ({
      target:
        Math.max(0, step.target - a.M - copied) +
        Math.max(0, a.M - paid.target),
      logs: Math.max(0, step.logs - paid.logs),
    }));
    const floors = { target: 0, logs: 0 };
    for (const step of remaining) {
      for (const [key, need] of Object.entries(step)) {
        const x = volumes[key],
          n = same ? step.target + step.logs : need;
        floors[key] = Math.max(
          floors[key],
          n + Math.max(GiB, Math.ceil((0.05 * n) / x.block) * x.block),
        );
        ensure(
          Math.min(x.free, x.quota) >= floors[key],
          "可用空间不足或已达卷配额",
        );
      }
    }
    require("./protection").checkPools(remaining, volumes, pools);
    const need = remaining.at(-1),
      pool = (key) => {
        const n = vol.pool === logs.pool ? need.target + need.logs : need[key];
        return n + Math.max(GiB, Math.ceil(n * 0.05));
      };
    return {
      remaining,
      paid: { ...paid },
      floors: [floors.target, floors.logs, pool("target"), pool("logs")],
    };
  }
  check(v, p, settled.copied || 0);
  return {
    account,
    record: { target: v, profile: p, ...a, phases },
    async verify(copied = 0) {
      const [vol, logs] = await query();
      ensure(
        v.id === vol.id &&
          v.pool === vol.pool &&
          p.id === logs.id &&
          p.pool === logs.pool,
        "卷已变化",
      );
      return check(vol, logs, copied);
    },
  };
}
module.exports = { capacity, plan, volume };
