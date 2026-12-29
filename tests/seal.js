const { join, resolve } = require("node:path"),
  fs = require("node:fs/promises"),
  assert = require("node:assert/strict");
const { pkg, modules } = require("./package-bound");
const { upgrade, registered, inspect } = require(join(pkg, "protection"));
async function run(src) {
  const { Library } = require(join(modules(src, false), "library"));
  const root = await fs.mkdtemp(resolve(".seal-")),
    origin = join(root, "old"),
    profile = join(root, "profile"),
    dest = join(root, "dest"),
    backup = join(root, "backup");
  await fs.mkdir(profile, { mode: 0o700 });
  await fs.mkdir(dest, { mode: 0o700 });
  const lib = await Library.create(origin);
  const file = join(root, "test.txt");
  await fs.writeFile(file, "隔离来源");
  await lib.save({
    title: "test",
    p: -1,
    dir: 0,
    note: "",
    text: "",
    src: "",
    transfer: "copy",
    files: [await lib.describe(file)],
  });
  await lib.save({
    title: "回收对照",
    text: "保留删除前内容",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [],
    transfer: "copy",
  });
  await lib.backup(backup);
  const before = (await inspect(backup)).evidence;
  await assert.rejects(
    upgrade(backup, dest, profile, async () => true),
    /独占|静态|来源/,
  );
  assert.deepEqual(await fs.readdir(dest), []);
  const { source, witness } = await require("./offline").offline(
    origin,
    backup,
  );
  const result = await upgrade(
    source,
    dest,
    profile,
    async () => true,
    witness,
  );
  assert.notEqual(result.db.id, lib.db.id);
  assert.equal(result.db.rev, lib.db.rev + 1);
  for (let n = 0; n < 2; n++)
    assert.equal((await registered(profile)).db.id, result.db.id);
  assert.equal((await inspect(backup)).evidence, before);
  console.log(JSON.stringify({ src, root, source, witness, success: true }));
}
(async () => {
  for (const src of process.argv.slice(2)) await run(src);
})();
