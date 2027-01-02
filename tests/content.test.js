"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { resolve, join } = require("node:path");
const { Library } = require("../library");
const { ContentIndex } = require("../content");

test("全文仅关联在用附件，重启、撤销、损坏重建和换库不会串库", async (t) => {
  const root = await fs.mkdtemp(resolve(".test-index-"));
  const profile = join(root, "profile");
  await fs.mkdir(profile, { mode: 0o700 });
  let index;
  t.after(async () => {
    await index?.close();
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

  async function check(expectedHits, source = lib) {
    if (!index) index = new ContentIndex(profile);
    assert.equal(await index.sync(source), true);
    for (let i = 0; i < 200; i++) {
      const r = await index.query("碧海");
      if (!r.failed && r.working === false) {
        const active = source.db.items.filter((x) => !x.deleted).flatMap((x) => x.files);
        const broken = active.filter((x) => x.name === "3.docx").map((x) => x.key);
        const noteCount = source.db.items.filter((x) => !x.deleted && x.text?.trim()).length;
        assert.equal(r.total, active.length + noteCount);
        assert.deepEqual(
          r.errors.map((x) => x.key),
          broken,
        );
        assert.equal(r.done, r.total - broken.length);
        assert.equal(r.hits.length, expectedHits);
        const selected = new Map(
          source.db.items
            .filter((x) => !x.deleted)
            .flatMap((x) => x.files.map((f) => [f.key, x.id])),
        );
        assert(r.hits.every((h) => selected.get(h.key) === h.docId));
        return r;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.fail("队列超时");
  }

  const first = await check(1);
  assert.equal(first.errors.length, 1);
  assert.equal((await index.query("bLue751")).hits[0].key, first.hits[0].key);
  assert.equal((await index.query("751")).hits.length, 1);
  assert.equal((await index.query("峰")).hits.length, 1);

  // 缓存损坏时轻量版自动干净重建，不阻塞也不破坏原件
  await index.close();
  const cache = index.paths(lib).cache;
  await fs.writeFile(cache, "damaged cache");
  index = new ContentIndex(profile);
  await check(1);

  // 合并 / 拆分 / 撤销拆分 / 撤销合并后自动更新 docId 归属
  const id = await lib.merge({
    ids: lib.db.items.slice(1).map((r) => r.id),
    title: "组",
    p: -1,
    dir: 0,
    rev: lib.db.rev,
  });
  await check(1, lib);
  await lib.split(id, lib.db.rev);
  await check(1, lib);
  await lib.undoSplit(lib.db.splitHistory.at(-1).token);
  await check(1, lib);
  await lib.undoMerge(lib.db.mergeHistory.at(-1).token);
  await check(1, lib);

  // 回收与恢复
  await lib.commit((db) => (db.items[1].deleted = Date.now()));
  await check(0);
  await lib.commit((db) => (db.items[1].deleted = 0));
  await check(1);

  // 换库不会串库
  await check(0, await Library.create(join(root, "乙"), "key2"));
  await check(1);

  // 备份与恢复
  const backup = join(root, "备份");
  await lib.backup(backup);
  assert.deepEqual((await fs.readdir(backup)).sort(), ["backup.json", "files"]);
  const restored = await Library.restore(backup, join(root, "恢复"));
  await check(1, restored);

  // 替换附件后立即更新全文命中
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

  await restored.commit((db) => (db.items = db.items.filter((r) => r.id !== item.id)));
  await check(0, restored);
  assert.equal((await index.query("竹林新词")).hits.length, 0);

  // 原件在库外被篡改后，当次查询立刻撤销其命中并报错提示重建
  await check(1);
  await fs.writeFile(await lib.file(lib.db.items[1].files[0]), "不同");
  const tampered = await index.query("碧海");
  assert.equal(tampered.hits.length, 0);
  assert.ok(tampered.errors.some((e) => e.error === "附件已变化，请重建"));
  await index.close();
});
