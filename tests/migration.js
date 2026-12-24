const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { pkg: target, modules } = require("./package-bound");
const { upgrade, registered, inspect } = require(join(target, "protection"));
const { allFiles } = require(join(target, "library"));
const digest = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
async function test(path) {
  const { Library } = require(resolve(modules(path, false), "library"));
  const root = await fs.mkdtemp(resolve(".test-migrate-"));
  try {
    const old = await Library.create(join(root, "old")),
      profile = join(root, "profile"),
      backup = join(root, "backup");
    await fs.mkdir(profile, { mode: 0o700 });
    const add = async (...names) => {
      const files = [];
      for (const name of names) {
        const file = join(root, name + ".txt");
        await fs.writeFile(file, "同内容");
        files.push(await old.describe(file));
      }
      return (
        await old.save({
          title: names[0],
          text: "",
          note: "",
          src: "",
          dir: 0,
          p: -1,
          files,
          transfer: "copy",
        })
      ).id;
    };
    const a = await add("a"),
      b = await add("b");
    await old.merge({
      ids: [a, b],
      title: "组合",
      p: -1,
      dir: 0,
      rev: old.db.rev,
    });
    const valid = await add("c", "d");
    await old.split(valid, old.db.rev);
    const changed = await add("e", "f");
    await old.split(changed, old.db.rev);
    const edit = old.db.items.find((r) => r.id === changed);
    const oldKey = edit.files[0].key;
    await old.save({ ...edit, transfer: "copy", rename: "新版.txt" });
    const trash = await add("trash"),
      removed = await add("r1", "r2");
    await old.commit((db) => {
      db.items.find((r) => r.id === trash).deleted = Date.now();
      const r = db.items.find((r) => r.id === removed);
      r.removed.push(r.files.pop());
    });
    const [good, bad] = old.db.splitHistory,
      merge = old.db.mergeHistory[0];
    await assert.rejects(old.undoSplit(bad.token));
    await old.backup(backup);
    const before = await inspect(backup),
      keySet = allFiles(old.db)
        .map((f) => f.key)
        .sort();
    // 校验和正确也不能让坏历史进入撤销路径。
    const corrupt = join(root, "corrupt");
    await old.backup(corrupt);
    const manifest = join(corrupt, "backup.json"),
      original = await fs.readFile(manifest);
    const malformed = JSON.parse(original);
    malformed.db.mergeHistory[0].digest = "broken";
    malformed.checksum = digest(malformed.db);
    await fs.writeFile(manifest, JSON.stringify(malformed));
    await assert.rejects(inspect(corrupt), /历史/);
    const dest = join(root, "empty");
    await fs.mkdir(dest, { mode: 0o700 });
    await assert.rejects(upgrade(backup, dest, profile), /静态|独占/);
    assert.deepEqual(await fs.readdir(dest), []);
    const { source, witness } = await require("./offline").offline(
      old.root,
      backup,
    );
    const lib = await upgrade(source, dest, profile, async () => true, witness);
    console.log(
      JSON.stringify({
        snapshot: (await fs.readdir(dest)).find((n) =>
          n.startsWith("snapshot-"),
        ),
        target: lib.root,
      }),
    );
    const id = lib.db.migration.id,
      retired = join(profile, id + ".retired"),
      intent = join(profile, id + ".intent");
    const raw = await fs.readFile(retired);
    const doc = JSON.parse(raw);
    for (const [stage, seq] of [
      ["complete", 2],
      ["complete", 4],
      ["rollback", 3],
    ]) {
      doc.data.stage = stage;
      doc.data.seq = seq;
      doc.checksum = digest(doc.data);
      await fs.writeFile(retired, JSON.stringify(doc));
      await assert.rejects(registered(profile), /退役/);
    }
    await fs.writeFile(retired, raw);
    await fs.writeFile(intent, JSON.stringify(doc), { mode: 0o600 });
    await assert.rejects(registered(profile), /退役中断/);
    await fs.unlink(intent);
    console.log(
      JSON.stringify({
        badHistory: "拒绝",
        sequenceConflict: "拒绝",
        rollback: "拒绝",
        active: "拒绝",
      }),
    );
    assert.equal(lib.db.rev, old.db.rev + 1);
    assert.deepEqual(Object.keys(lib.db.mapping).sort(), keySet);
    assert(!lib.db.mapping[oldKey]);
    assert.deepEqual(lib.db.splitHistory, old.db.splitHistory);
    assert.deepEqual(lib.db.mergeHistory, old.db.mergeHistory);
    for (let n = 0; n < 2; n++)
      assert.equal((await registered(profile)).db.rev, lib.db.rev);
    await lib.undoMerge(merge.token);
    await lib.undoSplit(good.token);
    await assert.rejects(lib.undoSplit(bad.token));
    await lib.commit((db) => {
      const r = db.items.find((r) => r.id === removed);
      r.files.push(r.removed.pop());
      db.items.find((r) => r.id === trash).deleted = false;
    });
    for (const f of allFiles(lib.db)) await lib.verify(f);
    for (let n = 0; n < 2; n++)
      assert.equal((await registered(profile)).db.rev, lib.db.rev);
    assert.equal((await inspect(backup)).evidence, before.evidence);
    const restore = await Library.restore(backup, join(root, "restore"));
    assert.notEqual(restore.db.id, old.db.id);
    for (const f of allFiles(restore.db)) await restore.verify(f);
    const f = old.db.items.find((r) => r.id === removed).removed[0];
    await fs.writeFile(join(backup, "files", f.key, f.name), "错内容");
    await assert.rejects(inspect(backup));
    console.log(
      JSON.stringify({
        path,
        keys: keySet.length,
        sourceRev: old.db.rev,
        afterEdit: lib.db.rev,
        old: digest(old.db),
        history: digest([merge, good, bad]),
        restore: restore.db.id !== old.db.id,
      }),
    );
  } finally {
    console.log("保留合成夹具", root);
  }
}
(async () => {
  assert.equal(process.argv.length, 4);
  for (const p of process.argv.slice(2)) await test(p);
})();
