const test = require("node:test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  { join, resolve } = require("node:path");
const { Library, exists, read } = require("../library");
async function fixture(t) {
  const root = await fs.mkdtemp(resolve(".test-library-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lib = await Library.create(join(root, "拾页"), "test-key");
  const source = async (name, text = "资料") => {
    const p = join(root, name);
    await fs.mkdir(require("node:path").dirname(p), { recursive: true });
    await fs.writeFile(p, text);
    return lib.describe(p);
  };
  const save = (files = [], props = {}, progress) =>
    lib.save(
      {
        text: "按料抵扣\n正文",
        title: "",
        files,
        p: -1,
        dir: 0,
        src: "未知",
        note: "测试",
        kind: "聊天",
        ...props,
      },
      progress,
    );
  const restart = () => Library.open(lib.root, "test-key");
  return { root, lib, save, source, restart };
}
test("建库拒绝非空位置，两个独立库不共享数据", async (t) => {
  const { root, lib, save } = await fixture(t);
  await assert.rejects(Library.create(root), /空目录/);
  await save();
  const other = await Library.create(join(root, "新库"));
  assert.notEqual(other.db.id, lib.db.id);
  assert.equal(other.db.items.length, 0);
});
test("组合资料同名附件不覆盖，剪贴板新建副本，重启保留内容", async (t) => {
  const { lib, source, save, restart } = await fixture(t);
  const a = await source("a/附件.txt", "甲"),
    b = await source("b/附件.txt", "乙");
  await assert.rejects(save([a, a]), /重复/);
  await save([a, b, { name: "图.png", size: 2, bytes: Buffer.from("01") }]);
  for (const f of [a, b]) assert.equal(await exists(f.source), false);
  const next = await restart(),
    r = next.db.items[0];
  assert.equal(r.kind, "组合资料");
  assert.equal(r.title, "按料抵扣");
  assert.equal(r.text, "按料抵扣\n正文");
  assert.equal(await fs.readFile(await next.verify(r.files[1]), "utf8"), "乙");
  assert.equal((await lib.describe(await next.file(r.files[0]))).owner, r.id);
});
test("组合写入第二项失败及中途取消，未清理任何来源，重试只登记一条", async (t) => {
  const { source, save, lib } = await fixture(t);
  const files = [await source("a"), await source("b")];
  await assert.rejects(
    save(files, {}, (n) => {
      if (n === "b") throw Error("空间不足");
    }),
    /b · 空间不足/,
  );
  await assert.rejects(
    save(files, {}, () => {
      throw Error("已取消");
    }),
    /已取消/,
  );
  for (const f of files) await fs.access(f.source);
  assert.equal(lib.db.items.length, 0);
  await save(files);
  assert.equal(lib.db.items.length, 1);
});
test("来源身份改变后拒绝清理和重试，重启仍可读取已入库版本", async (t) => {
  const { source, save, lib, restart } = await fixture(t);
  const a = await source("旧.txt", "原版本"),
    clean = lib.clean.bind(lib);
  lib.clean = async (key) => {
    await fs.writeFile(a.source, "新版本");
    return clean(key);
  };
  assert.equal((await save([a])).errors.length, 1);
  const next = await restart(),
    f = next.db.items[0].files[0];
  await assert.rejects(next.clean(f.key), /变化/);
  assert.equal(await fs.readFile(a.source, "utf8"), "新版本");
  assert.equal(await fs.readFile(await next.verify(f), "utf8"), "原版本");
});
test("目标已提交、部分来源清理失败后重启，按待核对项重试", async (t) => {
  const { lib, save, source, restart } = await fixture(t);
  const a = await source("一"),
    b = await source("二");
  const clean = lib.clean.bind(lib);
  let count = 0;
  lib.clean = (k) => (++count === 2 ? Promise.reject(Error("占用")) : clean(k));
  await save([a, b]);
  const next = await restart();
  assert.equal(await exists(a.source), false);
  await fs.access(b.source);
  await next.clean(next.db.items[0].files[1].key);
  assert.equal(await exists(b.source), false);
  assert.equal(next.db.items.length, 1);
});
test("暂存后崩溃，启动清理未登记文件且保留原件", async (t) => {
  const { lib, source, save, restart } = await fixture(t);
  const a = await source("一");
  lib.clearStage = async () => {};
  await assert.rejects(
    save([a], {}, (_, x) => {
      if (x) throw Error("中断");
    }),
  );
  assert.ok(lib.db.stage);
  const next = await restart();
  assert.equal(next.db.stage, undefined);
  await fs.access(a.source);
  assert.equal(next.db.items.length, 0);
});
test("AI 部分失败，仅记录成功项，重启撤销跳过再次移动与回收项", async (t) => {
  const { lib, save, restart } = await fixture(t);
  await lib.commit((db) => db.projects.push({ n: "产品", k: 0 }));
  for (let j = 0; j < 4; j++) await save();
  const moves = lib.db.items.map((r) => ({
    id: r.id,
    rev: r.moveRev,
    fp: -1,
    fh: 0,
    tp: 0,
    th: r.id === 4 ? 99 : 0,
  }));
  const res = await lib.organize(moves);
  assert.equal(res.count, 3);
  assert.equal(res.errors.length, 1);
  await lib.organize(moves);
  assert.equal(lib.db.undo.count, 3);
  await lib.commit((db) => {
    db.items[1].deleted = Date.now();
    db.items[2].moveRev += 2;
  });
  const next = await restart();
  const undo = await next.organize(next.db.undo.moves, true);
  assert.equal(undo.count, 1);
  assert.equal(undo.errors.length, 2);
  assert.equal(next.db.undo, null);
});
test("标题默认不改文件名，同步改名保留原名与内容，移除后文件保留", async (t) => {
  const { lib, save, source } = await fixture(t);
  await save([await source("旧.md", "正文")], { text: "" });
  const f = lib.db.items[0].files[0],
    p = await lib.file(f);
  await save([f], { id: 1, text: "", title: "新" });
  await fs.access(p);
  await save([f], { id: 1, text: "", title: "新", rename: "新.md" });
  const renamed = lib.db.items[0].files[0];
  assert.equal(renamed.original, "旧.md");
  assert.equal(renamed.name, "新.md");
  assert.equal(await exists(p), false);
  await save([], { id: 1 });
  await lib.verify(lib.db.items[0].removed[0]);
});
test("回收站与收藏完整备份，损坏包拒绝恢复，原库独立可用", async (t) => {
  const { lib, root, save, source } = await fixture(t);
  await save([await source("文档")]);
  await lib.commit((db) => {
    db.items[0].fav = true;
    db.items[0].deleted = 1;
  });
  const b = join(root, "备份");
  await lib.backup(b);
  const restored = await Library.restore(b, join(root, "恢复"));
  assert.equal(restored.db.items[0].deleted, 1);
  assert.ok(restored.db.items[0].fav);
  const f = restored.db.items[0].files[0];
  await fs.writeFile(join(b, "files", f.key, f.name), "损坏");
  await assert.rejects(Library.restore(b, join(root, "异常")), /校验/);
  await lib.verify(f);
  await restored.verify(f);
  await fs.writeFile(join(b, "backup.json"), "{}");
  await assert.rejects(read(b, "backup.json"));
});
test("拒绝软链接、越界名称、过期目标和无内容的条目", async (t) => {
  const { lib, root, source, save } = await fixture(t);
  const f = await source("文档");
  if (process.platform !== "win32") {
    await fs.symlink(f.source, join(root, "链接"));
    await assert.rejects(lib.describe(join(root, "链接")));
  }
  await assert.rejects(save([{ ...f, name: "../越界" }]));
  await assert.rejects(save([f], { p: 2 }));
  await assert.rejects(save([], { title: "无内容", text: "  " }));
  await fs.access(f.source);
});
