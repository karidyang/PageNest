const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  { resolve, join } = require("node:path");
const { Library } = require("../library");
const { ContentIndex } = require("../content");
test("全文仅关联在用附件，重启、撤销和换库不会串库", async (t) => {
  const root = await fs.mkdtemp(resolve(".test-index-"));
  let index, disputed;
  t.after(async () => {
    if(!disputed)await index?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const lib = await Library.create(join(root, "甲"), "key");
  let host;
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
  let selected;
  async function check(n, source = lib, moved=false) {
    if(index)await index.close();
    host=require("./phase2.cjs").sessionIndex(root,source);
    index=host.index;
    if(!index.stopState(source)) {
      await host.clear();
      host.approve();
    }
    assert(await index.sync(source));
    if(moved){
      // 同键换资料 ID 后旧选择失效。先证明不可借旧行命中，再让本库作出新一轮决定。
      const old=await index.query("碧海");
      const owners=source.db.items.filter(x=>!x.deleted);
      const movedKeys=owners.flatMap(x=>x.files.filter(f=>selected.get(f.key)!==x.id).map(f=>f.key));
      assert(!old.failed && movedKeys.length && movedKeys.every(k=>old.errors.some(e=>e.key===k)));
      assert.equal(old.hits.length,movedKeys.includes(first.hits[0].key)?0:1);
      assert(old.hits.every(h=>h.docId===selected.get(h.key)));
      await index.close();
      await host.clear();
      host.approve();
      assert(await index.sync(source));
    }
    for (let i = 0; i < 250; i++) {
      const r = await index.query("碧海");
      if (r.working === false) {
        const active=source.db.items.filter(x=>!x.deleted).flatMap(x=>x.files);
        const broken=active.filter(x=>x.name==="3.docx").map(x=>x.key);
        assert.equal(r.total,active.length + source.db.items.filter(x=>!x.deleted && x.text?.trim()).length);
        assert.deepEqual(r.errors.map(x=>x.key),broken);
        assert.equal(r.done,r.total-broken.length);
        assert.ok(!r.failed);
        assert.equal(r.hits.length, n);
        selected=new Map(source.db.items.filter(x=>!x.deleted).flatMap(x=>x.files.map(f=>[f.key,x.id])));
        assert(r.hits.every(h=>selected.get(h.key)===h.docId));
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
  const cache = index.paths(lib).cache;
  await fs.writeFile(cache, "damaged cache");
  host=require("./phase2.cjs").sessionIndex(root,lib);
  index=host.index;
  assert.equal(index.sync(lib,"rebuild"),false);
  assert.equal(await fs.readFile(cache,"utf8"),"damaged cache");
  await host.clear();
  host.approve();
  await check(1);
  const id = await lib.merge({
    ids: lib.db.items.slice(1).map((r) => r.id),
    title: "组",
    p: -1,
    dir: 0,
    rev: lib.db.rev,
  });
  await check(1,lib,true);
  await lib.split(id, lib.db.rev);
  await check(1,lib,true);
  await lib.undoSplit(lib.db.splitHistory.at(-1).token);
  await check(1,lib,true);
  await lib.undoMerge(lib.db.mergeHistory.at(-1).token);
  await check(1,lib,true);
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
  const last=await index.query("碧海");
  assert.equal(last.hits.length,0);
  assert(last.failed && last.paused && !index.publishing);
  assert.match(last.residual,/隔离/);
  await assert.rejects(index.close(),/异常退出/);
  await index.live.done.promise;
  assert(index.closeFailure && index.live.exited && index.live.exitCode===0 && index.live.retire[1]===-1);
  disputed=true;
});
