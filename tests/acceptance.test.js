const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  os = require("node:os"),
  { join, resolve } = require("node:path");
const { Library, exists, read, allFiles } = require("../library");
async function fixture(t, cross = false) {
  const root = await fs.mkdtemp(resolve(".test-accept-"));
  const temp = cross ? await fs.mkdtemp(join(os.tmpdir(), "shiye-")) : root;
  t.after(async () => {
    for (const dir of new Set([root, temp]))
      await fs.rm(dir, { recursive: true, force: true });
  });
  const lib = await Library.create(join(temp, "库"), "key");
  const source = async (name, content = name) => {
    const p = join(root, name);
    await fs.mkdir(require("node:path").dirname(p), { recursive: true });
    await fs.writeFile(p, content);
    return lib.describe(p);
  };
  const save = (files = [], overrides = {}, progress) =>
    lib.save(
      {
        transfer: "move",
        title: "",
        text: "",
        note: "备注",
        src: "测试",
        p: -1,
        dir: 0,
        files,
        ...overrides,
      },
      progress,
    );
  return { root, lib, source, save, open: () => Library.open(lib.root, "key") };
}
function failOnce(t, method, condition) {
  const run = fs[method];
  let injected = false;
  t.mock.method(fs, method, async (...args) => {
    if (!injected && condition(...args)) {
      injected = true;
      throw Object.assign(Error("注入写入失败"), { code: "ENOSPC" });
    }
    return run(...args);
  });
}
const move = (r, tp, th = 0) => ({
  id: r.id,
  fp: r.p,
  fh: r.dir,
  tp,
  th,
  rev: r.moveRev,
});
test("05–07 跨卷同名三附件，第二项落盘失败后原件完整，重试只产生一条", async (t) => {
  const { root, lib, source, save, open } = await fixture(t, true);
  const from = (await fs.stat(root)).dev,
    to = (await fs.stat(lib.root)).dev;
  if (from === to) return t.skip("两个临时位置位于同一卷，不能作为跨卷证据");
  t.diagnostic("源卷 " + from + "，目标卷 " + to);
  const contents = [
    Buffer.alloc(2300001, 3),
    Buffer.from("第二份"),
    Buffer.from("第三份"),
  ];
  const inputs = await Promise.all(
    contents.map((v, i) => source(i + "/同名.xlsx", v)),
  );
  let writes = 0;
  failOnce(
    t,
    "open",
    (p, flags) => flags === "wx" && p.endsWith(".xlsx") && ++writes === 2,
  );
  await assert.rejects(save(inputs), /写入失败/);
  assert.equal(lib.db.items.length, 0);
  assert.deepEqual(await fs.readdir(join(lib.root, "files")), []);
  for (const [i, f] of inputs.entries())
    assert.deepEqual(await fs.readFile(f.source), contents[i]);
  assert.deepEqual((await save(inputs)).errors, []);
  await assert.rejects(save(inputs));
  const reread = await open();
  assert.equal(reread.db.items.length, 1);
  for (const [i, f] of reread.db.items[0].files.entries()) {
    assert.deepEqual(await fs.readFile(await reread.verify(f)), contents[i]);
    assert.equal(await exists(inputs[i].source), false);
  }
});
test("07 最后一份复制时前一目标发生同长度损坏，整组拒绝登记", async (t) => {
  const { lib, save, source } = await fixture(t);
  const inputs = [await source("甲.txt", "123"), await source("乙.txt", "456")];
  await assert.rejects(
    save(inputs, {}, (name, n) => {
      if (name === "乙.txt" && n === 0)
        require("node:fs").writeFileSync(
          join(lib.root, "files", lib.db.stage[0].key, "甲.txt"),
          "321",
        );
    }),
    /校验失败/,
  );
  assert.equal(lib.db.items.length, 0);
  for (const f of inputs) await fs.access(f.source);
});
test("08 移除权限被撤销后重启，重试不删除同名替换件", async (t) => {
  if (process.platform === "win32") return t.skip("Windows 需实机 ACL");
  const { root, lib, source, save, open } = await fixture(t);
  const a = await source("下载/原件.txt", "原文");
  const clean = lib.clean.bind(lib);
  lib.clean = async (key) => {
    await fs.chmod(join(root, "下载"), 0o555);
    return clean(key);
  };
  try {
    assert.equal((await save([a])).errors.length, 1);
    await fs.access(a.source);
  } finally {
    await fs.chmod(join(root, "下载"), 0o755);
  }
  await fs.rename(a.source, a.source + ".old");
  await fs.writeFile(a.source, "原文");
  const reopened = await open(),
    f = reopened.db.items[0].files[0];
  await assert.rejects(reopened.clean(f.key), /变化/);
  await fs.access(a.source);
  await reopened.verify(f);
});
test("12 备份和恢复途中失败可重试，拒绝损坏清单、缺件及嵌套目录", async (t) => {
  const { root, lib, save, source } = await fixture(t);
  await save([await source("一.txt"), await source("二.txt")]);
  await lib.commit((d) => {
    d.items[0].deleted = 1;
    d.items[0].fav = true;
  });
  const backup = join(root, "备份"),
    restore = join(root, "恢复");
  await fs.mkdir(backup);
  await fs.mkdir(restore);
  for (const [dir, run] of [
    [backup, () => lib.backup(backup)],
    [restore, () => Library.restore(backup, restore)],
  ]) {
    failOnce(
      t,
      "open",
      (p, flags) => flags === "wx" && p.startsWith(dir) && p.endsWith("二.txt"),
    );
    await assert.rejects(run(), /注入/);
    assert.deepEqual(await fs.readdir(dir), []);
    assert.deepEqual(await read(lib.root), lib.db);
    for (const f of allFiles(lib.db)) await lib.verify(f);
    await run();
  }
  const nested = join(lib.root, "files", "嵌套");
  await assert.rejects(lib.backup(nested));
  assert.equal(await exists(nested), false);
  const manifest = join(backup, "backup.json"),
    saved = await fs.readFile(manifest);
  await fs.writeFile(manifest, "{}");
  await assert.rejects(Library.restore(backup, join(root, "坏清单")));
  await fs.writeFile(manifest, saved);
  const f = allFiles(lib.db)[0];
  await fs.unlink(join(backup, "files", f.key, f.name));
  await assert.rejects(Library.restore(backup, join(root, "缺件")));
  await fs.rename(lib.root, lib.root + "-断开");
  const restored = await Library.open(restore);
  assert.ok(restored.db.items[0].fav && restored.db.items[0].deleted);
  for (const f of allFiles(restored.db)) await restored.verify(f);
});
test("12 其他库及其备份中的清单与附件不能被当作外部原件移动", async (t) => {
  const { root, lib, save, source } = await fixture(t);
  await save([await source("证明.txt")]);
  const other = await Library.create(join(root, "其他库"));
  const backup = join(root, "副本");
  await lib.backup(backup);
  const f = allFiles(lib.db)[0];
  for (const p of [
    join(lib.root, "library.json"),
    await lib.file(f),
    join(backup, "backup.json"),
    join(backup, "files", f.key, f.name),
  ])
    await assert.rejects(other.describe(p), /资料库|备份/);
});
test("33 同名目录失效，批次不能改投新目录", async (t) => {
  const { lib, save } = await fixture(t);
  await lib.commit((d) => {
    d.projects.push({ n: "项目", k: 0 });
    d.folders.push({ n: "文档", id: 1, p: 0, parent: 0 });
  });
  await save([], { text: "条目" });
  const plan = [move(lib.db.items[0], 0, 1)];
  await lib.commit((d) => {
    d.folders[0].id = 2;
  });
  const result = await lib.organize(plan);
  assert.equal(result.count, 0);
  assert.match(result.errors[0].message, /失效/);
  assert.equal(lib.db.items[0].p, -1);
});
test("34、39 批次第二条写入失败，重放不重复，撤销写失败保留重试记录", async (t) => {
  const { lib, save, open } = await fixture(t);
  await lib.commit((d) =>
    d.projects.push({ n: "甲", k: 0 }, { n: "乙", k: 1 }),
  );
  for (let i = 0; i < 3; i++) await save([], { text: "资料" + i });
  const plan = lib.db.items.map((r) => move(r, 0));
  let count = 0;
  failOnce(
    t,
    "rename",
    (_, dest) => dest.endsWith("library.json") && ++count === 2,
  );
  const partial = await lib.organize(plan);
  assert.equal(partial.count, 2);
  assert.equal(partial.errors[0].id, 2);
  assert.equal(lib.db.undo.count, 2);
  const retry = await lib.organize([plan[1]]);
  assert.equal(retry.count, 1);
  assert.equal(lib.db.undo.count, 1);
  const batch = lib.db.undo.batch;
  assert.equal((await lib.organize(plan)).count, 0);
  const reopened = await open();
  assert.equal(reopened.db.undo.batch, batch);
  failOnce(t, "rename", (_, dest) => dest.endsWith("library.json"));
  const failed = await reopened.organize(reopened.db.undo.moves, true);
  assert.equal(failed.count, 0);
  assert.equal(reopened.db.undo?.batch, batch);
  assert.equal(
    (await reopened.organize(reopened.db.undo.moves, true)).count,
    1,
  );
  assert.equal(reopened.db.undo, null);
});
test("41 只读空目录和非空目录都不能初始化", async (t) => {
  if (process.platform === "win32") return t.skip("Windows 需实机 ACL");
  const { root } = await fixture(t);
  const p = join(root, "只读");
  await fs.mkdir(p, { mode: 0o555 });
  try {
    await assert.rejects(Library.create(p));
    assert.deepEqual(await fs.readdir(p), []);
  } finally {
    await fs.chmod(p, 0o755);
  }
  await fs.writeFile(join(p, "保留"), "数据");
  await assert.rejects(Library.create(p), /空目录/);
  assert.equal(await fs.readFile(join(p, "保留"), "utf8"), "数据");
});
test("43 同步改名冲突或磁盘写失败不覆盖两份原件", async (t) => {
  const { lib, save, source } = await fixture(t);
  await save([await source("第一.txt")]);
  await save([await source("第二.txt")]);
  const before = structuredClone(lib.db),
    f = before.items[0].files[0];
  await assert.rejects(save([f], { id: 2, rename: "第一.txt" }), /同名/);
  failOnce(t, "open", (p) => p.endsWith("第三.txt"));
  await assert.rejects(save([f], { id: 2, rename: "第三.txt" }));
  assert.deepEqual(lib.db.items, before.items);
  for (const f of allFiles(before))
    assert.equal(await fs.readFile(await lib.verify(f), "utf8"), f.name);
});
test("09 暂存后来源失联，保留未登记副本供人工核对", async (t) => {
  const { lib, source, save, open } = await fixture(t);
  const input = await source("暂存.txt", "唯一副本");
  lib.clearStage = async () => {};
  await assert.rejects(
    save([input], {}, (_, n) => {
      if (n) throw Error("中断");
    }),
  );
  await fs.unlink(input.source);
  const restarted = await open();
  const dir = (await fs.readdir(lib.root)).find((d) => d.startsWith("待核对-"));
  assert.equal(
    await fs.readFile(join(lib.root, dir, input.name), "utf8"),
    "唯一副本",
  );
  assert.equal(restarted.db.items.length, 0);
  assert.match(restarted.warnings.join(" "), /可能不完整/);
});

// 在操作系统接收最后一次来源路径操作前换件，避免依赖计时碰运气。
function replaceAtClaim(t, source, afterClaim = async () => {}) {
  let hit = false;
  for (const method of ["unlink", "rename"]) {
    const run = fs[method];
    t.mock.method(fs, method, async (p, ...args) => {
      if (p !== source || hit) return run(p, ...args);
      hit = true;
      await fs.rename(source, source + ".old");
      await fs.writeFile(source, "新版本", { flag: "wx" });
      await run(p, ...args);
      await afterClaim(args[0]);
    });
  }
  return () => assert.ok(hit, "未进入来源操作");
}
for (const cross of [false, true]) {
  for (const retry of [false, true]) {
    test(
      "08 最终核验后替换来源 · " +
        (cross ? "跨卷" : "同卷") +
        (retry ? "重启重试" : "直接移动"),
      async (t) => {
        const { root, lib, source, save, open } = await fixture(t, cross);
        if (
          cross &&
          (await fs.stat(root)).dev === (await fs.stat(lib.root)).dev
        )
          return t.skip("缺少第二卷");
        const a = await source("原件.txt", "旧版本");
        if (retry) {
          lib.clean = async () => {
            throw Error("占用");
          };
          await save([a]);
        }
        const check = replaceAtClaim(t, a.source);
        let errors;
        if (retry) {
          const next = await open();
          errors = await next.clean(next.db.items[0].files[0].key).then(
            () => [],
            (e) => [e.message],
          );
        } else ({ errors } = await save([a]));
        check();
        const next = await open(),
          f = next.db.items[0].files[0];
        assert.equal(await fs.readFile(await next.verify(f), "utf8"), "旧版本");
        assert.equal(await fs.readFile(a.source, "utf8"), "新版本");
        assert.equal(errors.length, 1);
        assert.equal(next.db.items.length, 1);
        await assert.rejects(next.clean(f.key));
        assert.equal(await fs.readFile(a.source, "utf8"), "新版本");
      },
    );
  }
}
for (const blocked of ["原路径又有新文件", "不支持硬链接"]) {
  test("08 恢复受阻保留可定位副本 · " + blocked, async (t) => {
    const { source, save, open } = await fixture(t);
    const a = await source("并发.txt", "旧版本");
    if (blocked === "不支持硬链接")
      failOnce(t, "link", (_, p) => p === a.source);
    const hit = replaceAtClaim(t, a.source, async () => {
      if (blocked === "原路径又有新文件")
        await fs.writeFile(a.source, "第三版", { flag: "wx" });
    });
    const { errors } = await save([a]);
    hit();
    assert.match(errors[0], /隔离位置/);
    let next = await open();
    const f = next.db.items[0].files[0];
    assert.ok(next.warnings.some((s) => s.includes(f.pending.hold)));
    assert.equal(await fs.readFile(f.pending.hold, "utf8"), "新版本");
    await assert.rejects(next.describe(f.pending.hold), /隔离文件/);
    if (blocked === "原路径又有新文件") {
      await assert.rejects(next.clean(f.key), /隔离位置/);
      assert.equal(await fs.readFile(a.source, "utf8"), "第三版");
      assert.equal(await fs.readFile(f.pending.hold, "utf8"), "新版本");
      await fs.rename(a.source, a.source + ".third");
    }
    await assert.rejects(next.clean(f.key), /恢复至/);
    assert.equal(await fs.readFile(a.source, "utf8"), "新版本");
    assert.equal(await exists(f.pending.hold), false);
    next = await open();
    assert.equal(await fs.readFile(await next.verify(f), "utf8"), "旧版本");
    await assert.rejects(next.clean(f.key), /变化/);
  });
}
test("08 隔离后原路径再创建，完成时只清理已验证对象", async (t) => {
  const { source, save, open } = await fixture(t);
  const a = await source("并发.txt", "旧版本");
  const unlink = fs.unlink;
  t.mock.method(fs, "unlink", async (p) => {
    if (p.endsWith("original"))
      await fs.writeFile(a.source, "新版本", { flag: "wx" });
    return unlink(p);
  });
  assert.deepEqual((await save([a])).errors, []);
  const next = await open();
  assert.equal(await fs.readFile(a.source, "utf8"), "新版本");
  assert.equal(
    await fs.readFile(await next.verify(next.db.items[0].files[0]), "utf8"),
    "旧版本",
  );
});
test("08 暂存清理失败后更改隔离内容，重试只能恢复变更版本", async (t) => {
  const { source, save, open } = await fixture(t);
  const a = await source("手稿.txt", "旧版本");
  failOnce(t, "unlink", (file) => file.endsWith("original"));
  const { errors } = await save([a]);
  assert.match(errors[0], /待重试文件/);
  const next = await open(),
    f = next.db.items[0].files[0];
  await fs.writeFile(f.pending.hold, "新版本");
  await assert.rejects(next.clean(f.key), /恢复至/);
  assert.equal(await fs.readFile(a.source, "utf8"), "新版本");
  assert.equal(await fs.readFile(await next.verify(f), "utf8"), "旧版本");
});
