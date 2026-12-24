const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  { resolve, join } = require("node:path");
const { Library } = require("../library");
const { ContentIndex } = require("../content");
test("全文仅关联在用附件，重启、撤销和换库不会串库", async (t) => {
  const root = await fs.mkdtemp(resolve(".test-index-"));
  let index = new ContentIndex(root);
  t.after(async () => {
    await index.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const lib = await Library.create(join(root, "甲"), "key");
  for (const [name, text] of [
    ["1.txt", "天山雪峰"],
    ["2.md", "<script>碧海帆船 Blue751</script>"],
    ["3.docx", "broken"],
  ]) {
    const p = join(root, name);
    await fs.writeFile(p, text);
    await lib.save({
      transfer: "copy",
      title: name,
      text: "",
      note: "",
      src: "",
      p: -1,
      dir: 0,
      files: [await lib.describe(p)],
    });
  }
  async function check(n, source = lib) {
    index.sync(source);
    for (let i = 0; i < 250; i++) {
      const r = await index.query("碧海");
      if (r.done === r.total) {
        assert.ok(!r.failed);
        assert.equal(r.hits.length, n);
        return r;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail("队列超时");
  }
  const first = await check(1);
  assert.equal(first.errors.length, 1);
  assert.equal((await index.query("bLue751")).hits[0].key, first.hits[0].key);
  assert.equal((await index.query("751")).hits.length, 1);
  assert.equal((await index.query("峰")).hits.length, 1);
  await index.close();
  const cache = join(
    root,
    (await fs.readdir(root)).find((n) => n.endsWith(".sqlite")),
  );
  await fs.writeFile(cache, "damaged cache");
  index = new ContentIndex(root);
  await check(1);
  const id = await lib.merge({
    ids: lib.db.items.slice(1).map((r) => r.id),
    title: "组",
    p: -1,
    dir: 0,
    rev: lib.db.rev,
  });
  await check(1);
  await lib.split(id, lib.db.rev);
  await check(1);
  await lib.undoSplit(lib.db.splitHistory.at(-1).token);
  await check(1);
  await lib.undoMerge(lib.db.mergeHistory.at(-1).token);
  await check(1);
  await lib.commit((db) => (db.items[1].deleted = Date.now()));
  await check(0);
  await lib.commit((db) => (db.items[1].deleted = 0));
  await check(1);
  await check(0, await Library.create(join(root, "乙"), "key2"));
  await check(1);
  const backup = join(root, "备份");
  await lib.backup(backup);
  assert.deepEqual((await fs.readdir(backup)).sort(), ["backup.json", "files"]);
  const restored = await Library.restore(backup, join(root, "恢复"));
  await check(1, restored);
  const item = restored.db.items[1];
  const replacement = join(root, "换件.txt");
  await fs.writeFile(replacement, "竹林新词");
  await restored.save({
    ...item,
    files: [await restored.describe(replacement)],
    transfer: "copy",
  });
  await check(0, restored);
  assert.equal((await index.query("竹林新词")).hits.length, 1);
  await restored.commit(
    (db) => (db.items = db.items.filter((r) => r.id !== item.id)),
  );
  await check(0, restored);
  assert.equal((await index.query("竹林新词")).hits.length, 0);
  await check(1);
  await fs.writeFile(await lib.file(lib.db.items[1].files[0]), "不同");
  assert.equal((await index.query("碧海")).hits.length, 0);
});
