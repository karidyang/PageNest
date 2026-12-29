const { metadata, observe, session } = require("./read-session");
const { execFile } = require("node:child_process");
const { ensure, allFiles } = require("./library");
const query = require("node:util").promisify(execFile);
const exec = (tool, args, options) =>
  observe(() =>
    query(tool, args, { ...options, signal: session.getStore()?.signal }),
  );
const GiB = 1024 ** 3;
async function plist(...args) {
  const raw = await exec("/usr/sbin/diskutil", args, { encoding: "buffer" });
  // 同步转换会堵住事件循环，失锁和取消也就无法唤醒正在等待的会话。
  return observe(
    () =>
      new Promise((resolve, reject) => {
        const conversion = require("node:child_process").spawn(
          "/usr/bin/plutil",
          ["-convert", "json", "-o", "-", "-"],
          {
            signal: session.getStore()?.signal,
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        const chunks = [];
        conversion.on("error", reject);
        conversion.stdout.on("error", reject);
        conversion.stdout.on("data", (chunk) => chunks.push(chunk));
        conversion.stdin.on("error", reject);
        conversion.once("close", (code) => {
          if (code !== 0) reject(Error("卷信息无法转换"));
          else resolve(Buffer.concat(chunks));
        });
        conversion.stdin.end(raw.stdout);
      }),
  ).then((bytes) => JSON.parse(bytes));
}
const unknownHfs = "无法核实 HFS+ 用户或组配额，请改用可核实配额的本地 APFS 卷";
async function hfsQuota(path, free) {
  try {
    const s = await metadata.lstat(path, { bigint: true });
    const { stdout } = await exec(
      require("node:path").join(__dirname, "dist", "publish"),
      ["quota", path, String(s.ino)],
    );
    const value = stdout.trim();
    // off 必须有状态查询证据；启用但无上限时保留独立状态，不能把失败或空串解释成零。
    const gid = Number(s.gid);
    if (["off", "unlimited"].includes(value))
      return { quota: free, groupQuota: free, gid, quotaState: value };
    const m = /^(\d+)(?::(\d+):(\d+))?$/.exec(value);
    ensure(
      m && (m[3] === undefined || BigInt(m[3]) === s.gid),
      "配额格式或组不符",
    );
    const clip = (n) => (BigInt(n) < BigInt(free) ? Number(n) : free);
    return {
      quota: clip(m[1]),
      groupQuota: clip(m[2] ?? free),
      gid,
      quotaState: "limited",
    };
  } catch {
    throw Error(unknownHfs);
  }
}
async function volume(path) {
  try {
    const id = (await exec("/bin/df", ["-P", path])).stdout
      .split("\n")[1]
      .split(/\s+/)[0];
    ensure(/^\/dev\/disk[0-9s]+$/.test(id), "非本地卷");
    const info = await plist("info", "-plist", id);
    const block = info.VolumeAllocationBlockSize,
      stat = await metadata.statfs(path);
    ensure(
      info.WritableVolume && block > 0 && Number.isSafeInteger(block),
      "卷不可写",
    );
    const free = stat.bavail * stat.bsize;
    ensure(Number.isSafeInteger(free) && free >= 0, "无法核对可用空间");
    if (info.FilesystemType === "hfs")
      return {
        id,
        block,
        free,
        ...(await hfsQuota(path, free)),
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
  } catch (e) {
    if (e.message === unknownHfs) throw e;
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
    const [t, l] = await Promise.all([
      metadata.stat(target),
      metadata.stat(profile),
    ]);
    if (t.dev !== l.dev) return Promise.all([volume(target), volume(profile)]);
    // APFS 共享卷配额。HFS+ 新建文件可能继承不同目录的组，两个位置都要查。
    const v = await volume(target);
    return [v, v.apfs || target === profile ? v : await volume(profile)];
  };
  const [v, p] = await query();
  const a = plan(db, v.block, count),
    b = plan(db, p.block, 0);
  const phases = [
    { target: a.M, logs: b.M },
    { target: count * a.F + a.M, logs: b.M },
  ];
  const paid = { target: 0, logs: 0 },
    seen = new Map();
  // 新目录会随子项增加而扩展。只更新同一对象的净分配，克隆可能分离的块仍全额保留。
  async function account(side, file, baseline = 0, expected) {
    const stat = await metadata.lstat(file, { bigint: true }),
      key = [stat.dev, stat.ino].join(":");
    ensure(
      (stat.isFile() && stat.nlink === 1n) || stat.isDirectory(),
      "预算对象不可信",
    );
    ensure(
      !expected ||
        [stat.dev, stat.ino, stat.birthtimeNs].join(":") === expected,
      "预算对象身份变化",
    );
    const previous = seen.get(key);
    ensure(
      !previous || (previous.side === side && previous.baseline === baseline),
      "预算对象归属冲突",
    );
    const used = Number(stat.blocks) * 512;
    ensure(Number.isSafeInteger(used) && used >= 0, "无法核对已分配元数据");
    ensure(Number.isSafeInteger(baseline) && baseline >= 0, "原有分配量异常");
    const net = Math.max(0, used - baseline);
    paid[side] += net - (previous?.net ?? 0);
    ensure(Number.isSafeInteger(paid[side]), "分配量溢出");
    seen.set(key, { side, baseline, net });
  }
  for (const side of ["target", "logs"])
    for (const file of settled[side] || [])
      await account(side, file.file || file, file.baseline, file.expected);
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
    const floors = { target: 0, logs: 0 },
      groups = { target: 0, logs: 0 };
    for (const step of remaining) {
      for (const [key, need] of Object.entries(step)) {
        const x = volumes[key],
          n = same ? step.target + step.logs : need;
        const reserve = (bytes) =>
          bytes + Math.max(GiB, Math.ceil((0.05 * bytes) / x.block) * x.block);
        floors[key] = Math.max(floors[key], reserve(n));
        // 同卷由同一用户写入，只有继承组也相同才共同消耗一份组配额。
        if (!x.apfs) {
          groups[key] = Math.max(
            groups[key],
            reserve(vol.gid === logs.gid ? n : need),
          );
          ensure(x.groupQuota >= groups[key], "可用空间不足或已达组配额");
        }
        ensure(
          Math.min(x.free, x.quota) >= floors[key],
          "可用空间不足或已达卷配额",
        );
      }
    }
    require("./protection").checkPools(remaining, volumes, pools);
    const need = remaining.at(-1),
      pool = (key) => {
        if (!volumes[key].apfs) return groups[key];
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
          p.pool === logs.pool &&
          v.gid === vol.gid &&
          p.gid === logs.gid,
        "卷已变化",
      );
      return check(vol, logs, copied);
    },
  };
}
module.exports = { capacity, plan, volume, unknownHfs };
