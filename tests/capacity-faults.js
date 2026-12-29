const { pkg, modules } = require("./package-bound"),
  assert = require("node:assert/strict");
const { join, resolve } = require("node:path"),
  fs = require("node:fs/promises");
const cp = require("node:child_process"),
  { promisify } = require("node:util");
const { inspect, upgrade, checkPools } = require(join(pkg, "protection"));
const { Library } = require(join(modules(process.argv[2], false), "library"));
const block = 4096,
  reserve = 1024 ** 3;
let failure = "",
  quota = 0;
// 限定在本测试进程，用磁盘工具的返回边界验证准入，不改宿主配额或可用空间。
const real = promisify(cp.execFile);
const wrapper = (...args) => real(...args);
wrapper[promisify.custom] = async (cmd, args, ...rest) => {
  if (cmd !== "/usr/sbin/diskutil") return real(cmd, args, ...rest);
  if (failure === "unknown") throw Error("容量不可读");
  if (args[0] === "info")
    return {
      stdout: Buffer.from(
        JSON.stringify({
          WritableVolume: true,
          DeviceIdentifier: "mock",
          VolumeAllocationBlockSize: block,
          FilesystemType: "apfs",
          APFSContainerReference: "disk99",
        }),
      ),
    };
  return {
    stdout: Buffer.from(
      JSON.stringify({
        Containers: [
          {
            ContainerReference: "disk99",
            CapacityFree: 4 * reserve,
            Volumes: [
              {
                DeviceIdentifier: "mock",
                CapacityQuota: quota,
                CapacityInUse: 0,
              },
            ],
          },
        ],
      }),
    ),
  };
};
cp.execFile = wrapper;
const { capacity, plan } = require(join(pkg, "capacity"));
(async () => {
  const root = await fs.mkdtemp(resolve(".capacity-"));
  const old = await Library.create(join(root, "old")),
    profile = join(root, "profile"),
    backup = join(root, "backup"),
    target = join(root, "target");
  for (const d of [profile, target]) await fs.mkdir(d, { mode: 0o700 });
  const f = join(root, "test.txt");
  await fs.writeFile(f, "预算");
  await old.save({
    title: "text",
    text: "",
    note: "",
    p: -1,
    dir: 0,
    src: "",
    files: [await old.describe(f)],
    transfer: "copy",
  });
  await old.backup(backup);
  const { source, witness } = await require("./offline").offline(
    old.root,
    backup,
  );
  const before = (await inspect(backup)).evidence;
  const { F, M } = plan(old.db, block);
  for (const delta of [-1, 0, 1]) {
    quota = 2 * F + 2 * M + reserve + delta * block;
    const v = { free: quota, pool: "a", quota };
    const shared = () =>
      checkPools([{ a: F + M, b: F + M }], { a: v, b: v }, { a: quota });
    if (delta < 0) {
      assert.throws(shared, /共享/);
      await assert.rejects(
        upgrade(source, target, profile, async () => true, witness),
        /配额/,
      );
    } else {
      shared();
      await capacity(target, profile, old.db);
    }
    console.log(
      JSON.stringify({
        simulated: true,
        delta,
        quota,
        F,
        M,
        admit: delta >= 0,
      }),
    );
  }
  const session = await capacity(target, profile, old.db);
  // 已刷盘且仍存活的元数据不应在下一阶段被再次预留。
  const paid = join(root, "metadata");
  await fs.writeFile(paid, Buffer.alloc(block));
  await session.account("logs", paid);
  quota = 2 * F + 2 * M + reserve - block;
  await session.verify();
  quota -= block;
  await assert.rejects(session.verify(), /配额/);
  quota = block;
  await assert.rejects(session.verify(), /配额/);
  failure = "unknown";
  await assert.rejects(
    upgrade(source, target, profile, async () => true, witness),
    /空间池/,
  );
  assert.deepEqual(await fs.readdir(profile), []);
  assert.deepEqual(await fs.readdir(target), []);
  assert.equal((await inspect(backup)).evidence, before);
  console.log("模拟容量查询失败、预检后配额耗尽均拒绝，源与配置保持不变");
  await fs.rm(root, { recursive: true, force: true });
})();
