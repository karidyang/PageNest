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
        transfer: "move",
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

test("默认复制独立文件，取消、重试、重启均没有可清理来源", async (t) => {
  const { lib, source, save, restart } = await fixture(t);
  const files = [
    await source("甲/附件.txt", "甲"),
    await source("乙/附件.txt", "乙"),
  ];
  await assert.rejects(
    save(files, { transfer: "copy" }, (_, n) => {
      if (n) throw Error("取消");
    }),
    /取消/,
  );
  assert.equal(lib.db.items.length, 0);
  await save(files, { transfer: undefined });
  const next = await restart();
  for (const [j, f] of next.db.items[0].files.entries()) {
    assert.equal(f.pending, undefined);
    await assert.rejects(next.clean(f.key));
    assert.equal(await fs.readFile(files[j].source, "utf8"), "甲乙"[j]);
    await fs.writeFile(files[j].source, "新内容");
    assert.equal(await fs.readFile(await next.verify(f), "utf8"), "甲乙"[j]);
  }
});
test("拆分原子复用同名附件，保留历史和共享信息，拦截过期或重复提交", async (t) => {
  const { root, lib, source, save, restart } = await fixture(t);
  const files = await Promise.all(
    ["甲", "乙", "丙", "丁", "旧"].map((n) => source(n + "/同名.txt", n)),
  );
  await save(files, {
    title: "资料标题",
    tags: "标签",
    summary: "摘要",
    transfer: "copy",
  });
  await save(lib.db.items[0].files.slice(0, 4), { id: 1, title: "资料标题" });
  await lib.commit((db) => {
    db.items[0].fav = true;
  });
  const before = structuredClone(lib.db),
    r = before.items[0],
    rev = before.rev;
  await assert.rejects(lib.split(1, rev - 1), /变化/);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (p, q) => {
    if (q.endsWith("library.json")) throw Error("注入写入失败");
    return rename(p, q);
  });
  await assert.rejects(lib.split(1, rev), /注入/);
  t.mock.restoreAll();
  assert.deepEqual((await restart()).db, before);
  await lib.split(1, rev);
  await assert.rejects(lib.split(1, rev));
  await assert.rejects(lib.split(1, lib.db.rev));
  const next = await restart();
  assert.equal(next.db.items.length, 4);
  assert.equal(next.db.items[0].title, r.title);
  assert.equal(next.db.items[0].id, r.id);
  assert.deepEqual(
    next.db.items.flatMap((x) => x.removed),
    r.removed,
  );
  for (const [j, a] of next.db.items.entries()) {
    assert.deepEqual(a.files, [r.files[j]]);
    for (const k of [
      "p",
      "dir",
      "created",
      "text",
      "note",
      "tags",
      "summary",
      "src",
      "fav",
    ])
      assert.equal(a[k], r[k]);
    assert.equal(
      await fs.readFile(await next.verify(a.files[0]), "utf8"),
      "甲乙丙丁"[j],
    );
  }
  const b = join(root, "备份");
  await fs.mkdir(b);
  await next.backup(b);
  const restored = await Library.restore(b, join(root, "还原"));
  assert.deepEqual(restored.db.items, next.db.items);
});
test("待处理移动、回收中或缺失附件拒绝拆分", async (t) => {
  const { lib, source, save } = await fixture(t);
  t.mock.method(lib, "clean", async () => {
    throw Error("待核对");
  });
  await save([await source("a"), await source("b")], { transfer: "move" });
  await assert.rejects(lib.split(1, lib.db.rev), /核对/);
  t.mock.restoreAll();
  for (const f of lib.db.items[0].files) await lib.clean(f.key);
  await lib.commit((db) => (db.items[0].deleted = 1));
  await assert.rejects(lib.split(1, lib.db.rev));
  await lib.commit((db) => (db.items[0].deleted = false));
  await fs.unlink(await lib.file(lib.db.items[0].files[1]));
  await assert.rejects(lib.split(1, lib.db.rev));
  assert.equal(lib.db.items.length, 1);
});

async function splitFixture(t) {
  const setup = await fixture(t);
  const { source, save, lib } = setup;
  const files = await Promise.all(
    ["甲", "乙", "丙", "丁", "旧"].map((n) => source(n + "/资料.txt", n)),
  );
  await save(files, {
    title: "旅行清单",
    tags: "出行",
    summary: "行程",
    transfer: "copy",
  });
  await save(lib.db.items[0].files.slice(0, 4), { id: 1, title: "旅行清单" });
  await lib.commit((db) => {
    db.items[0].fav = true;
  });
  const original = structuredClone(lib.db.items[0]);
  const ids = await lib.split(1, lib.db.rev);
  return { ...setup, original, ids, token: lib.db.splitHistory?.[0]?.token };
}
test("撤销拆分精确恢复组合与移除历史，重启、备份恢复、再次拆分和过期点击", async (t) => {
  const { root, lib, restart, original, ids, token } = await splitFixture(t);
  assert.ok(token);
  const backup = join(root, "备份");
  await lib.backup(backup);
  const restored = await Library.restore(backup, join(root, "还原"));
  const next = await restart();
  for (const db of [next, restored]) {
    await db.undoSplit(token);
    assert.deepEqual(db.db.items, [original]);
    assert.equal(db.db.splitHistory.length, 0);
    assert.equal(db.db.seq, Math.max(...ids));
    await assert.rejects(db.undoSplit(token), /失效/);
    const second = await db.split(1, db.db.rev);
    assert.ok(second[1] > ids.at(-1));
    await assert.rejects(db.undoSplit(token), /失效/);
    await db.undoSplit(db.db.splitHistory[0].token);
    assert.deepEqual((await Library.open(db.root)).db.items, [original]);
  }
});
test("不同拆分组独立，冲突组不能覆盖后续改动", async (t) => {
  const { lib, save, source, ids, token } = await splitFixture(t);
  await save([await source("a"), await source("b")], { title: "第二组" });
  const second = structuredClone(lib.db.items[0]);
  await lib.split(second.id, lib.db.rev);
  const other = lib.db.splitHistory.find((g) => g.token !== token);
  await lib.commit((db) => {
    db.items.find((r) => r.id === ids[2]).note = "后来修改";
  });
  await lib.undoSplit(other.token);
  assert.deepEqual(lib.db.items[0], second);
  await assert.rejects(lib.undoSplit(token), /编辑|修改/);
  assert.equal(lib.db.items.find((r) => r.id === ids[2]).note, "后来修改");
});
for (const [name, edit, why] of [
  ["收藏", (r) => (r.fav = false), /收藏/],
  ["移动", (r) => r.moveRev++, /移动/],
  ["回收", (r) => (r.deleted = 1), /回收/],
  ["附件变化", (r) => r.removed.push(r.files.pop()), /附件/],
  ["永久删除", (_, db) => db.items.splice(1, 1), /删除/],
  ["标签", (r) => (r.tags = "新标签"), /编辑|修改/],
]) {
  test("撤销拆分拒绝覆盖" + name, async (t) => {
    const { lib, token, restart } = await splitFixture(t);
    await lib.commit((db) => edit(db.items[1], db));
    const before = structuredClone(lib.db);
    await assert.rejects(lib.undoSplit(token), why);
    assert.deepEqual((await restart()).db, before);
    if (name === "永久删除")
      assert.equal(lib.db.splitHistory[0].original, undefined);
  });
}
test("撤销拆分遇到附件损坏、写入失败或旧版无快照均保留拆分结果", async (t) => {
  const { lib, token, restart } = await splitFixture(t);
  const before = structuredClone(lib.db);
  const path = await lib.file(lib.db.items[1].files[0]);
  await fs.writeFile(path, "改");
  await assert.rejects(lib.undoSplit(token), /附件/);
  await fs.writeFile(path, "乙");
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (p, q) => {
    if (q.endsWith("library.json")) throw Error("注入失败");
    return rename(p, q);
  });
  await assert.rejects(lib.undoSplit(token), /注入失败/);
  t.mock.restoreAll();
  assert.deepEqual((await restart()).db, before);
  await lib.commit((db) => delete db.splitHistory);
  const legacy = await restart();
  await assert.rejects(legacy.undoSplit(token), /失效/);
  assert.deepEqual(legacy.db.items, before.items);
});

test("撤销拆分可恢复原归档撤销项，不能复活被新批次替代的旧归档", async (t) => {
  const { lib, save, source } = await fixture(t);
  await lib.commit((db) => db.projects.push({ n: "出行", k: 0 }));
  await save([await source("一"), await source("二")]);
  await save();
  const move = (id) => ({
    id,
    fp: -1,
    fh: 0,
    tp: 0,
    th: 0,
    rev: lib.db.items.find((r) => r.id === id).moveRev,
  });
  await lib.organize([move(1)]);
  const first = structuredClone(lib.db.undo);
  assert.equal(first.moves.length, 1);
  await lib.split(1, lib.db.rev);
  assert.equal(lib.db.undo, null);
  await lib.undoSplit(lib.db.splitHistory[0].token);
  assert.deepEqual(lib.db.undo, first);
  await lib.split(1, lib.db.rev);
  await lib.organize([move(2)]);
  const second = structuredClone(lib.db.undo);
  await lib.undoSplit(lib.db.splitHistory[0].token);
  assert.deepEqual(lib.db.undo, second);
});
