const { pkg } = require("./package-bound"),
  fs = require("node:fs/promises"),
  assert = require("node:assert/strict"),
  { join, resolve } = require("node:path");
const { Library, identity } = require(join(pkg, "library")),
  { registered, bind } = require(join(pkg, "protection"));
(async () => {
  const root = await fs.mkdtemp(resolve(".registry-")),
    p = join(root, "profile"),
    f = join(p, "location-v2.json");
  await fs.mkdir(p, { mode: 0o700 });
  const A = await Library.create(join(root, "A")),
    unknown = await Library.create(join(root, "unknown"));
  await bind(p, A);
  const initial = await identity(f);
  assert((await registered(p)).bound);
  assert.equal(await identity(f), initial);
  await assert.rejects(registered(p, unknown.root), /未登记/);
  await assert.rejects(
    registered(p, unknown.root, async () => false),
    /已取消/,
  );
  assert.equal(await identity(f), initial);
  await fs.rename(A.root, A.root + ".prior");
  await fs.cp(A.root + ".prior", A.root, { recursive: true });
  await assert.rejects(registered(p), /登记与磁盘冲突/);
  assert.equal(await identity(f), initial);
  await fs.rename(A.root, A.root + ".copy");
  await fs.rename(A.root + ".prior", A.root);
  // 清单复验后在打开期间调换登记，不能仅凭内容相同就把新对象标成已绑定。
  const open = Library.open;
  Library.open = async (...args) => {
    const lib = await open.apply(Library, args);
    await fs.copyFile(f, f + ".other");
    await fs.rename(f + ".other", f);
    return lib;
  };
  await assert.rejects(registered(p), /核验期间登记/);
  Library.open = open;
  assert.notEqual(await identity(f), initial);
  await A.commit((db) => {
    db.prefill = !db.prefill;
  });
  const newer = await registered(p);
  assert(!newer.bound);
  await bind(p, newer);
  assert((await registered(p)).bound);
  console.log(
    JSON.stringify({
      root,
      unknown: "拒绝",
      changedRoot: "拒绝",
      changedDuringOpen: "拒绝",
      newRevision: newer.db.rev,
    }),
  );
})();
