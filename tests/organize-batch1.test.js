"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { join } = path;

const { Library, safeName, allFiles } = require("../library");
const protection = require("../protection");
const templates = require("../organize-templates");
const engine = require("../organize-engine");

async function makeTempDir(prefix = "org-b1-") {
  const base = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(join(base, prefix));
  await fs.chmod(dir, 0o700);
  return dir;
}

async function addFileItem(lib, tmpDir, { name, content, p = 0, dir = 0, title = "", note = "", text = "", created }) {
  const sub = join(tmpDir, "in-" + Math.random().toString(16).slice(2));
  await fs.mkdir(sub, { mode: 0o700 });
  const src = join(sub, name);
  await fs.writeFile(src, content);
  const desc = await lib.describe(src);
  const saved = await lib.save({
    transfer: "copy",
    title: title || name,
    text,
    note,
    src: "",
    p,
    dir,
    kind: "文件",
    files: [desc],
  });
  if (created) {
    await lib.commit((db) => {
      const r = db.items.find((x) => x.id === saved.id);
      r.created = created;
    });
  }
  return lib.db.items.find((x) => x.id === saved.id);
}

async function addCompositeItem(lib, tmpDir, { title, files, p = 0, dir = 0, note = "", text = "", created }) {
  const descs = [];
  for (const f of files) {
    const sub = join(tmpDir, "cmp-" + Math.random().toString(16).slice(2));
    await fs.mkdir(sub, { mode: 0o700 });
    const src = join(sub, f.name);
    await fs.writeFile(src, f.content);
    descs.push(await lib.describe(src));
  }
  const saved = await lib.save({
    transfer: "copy",
    title,
    text,
    note,
    src: "",
    p,
    dir,
    kind: "组合资料",
    files: descs,
  });
  if (created) {
    await lib.commit((db) => {
      const r = db.items.find((x) => x.id === saved.id);
      r.created = created;
    });
  }
  return lib.db.items.find((x) => x.id === saved.id);
}

// ============================================================
// 1. APFS 大小写、Unicode NFC/NFD、同名冲突、A↔B 互换与三元轮换、扩展名锁定与字节截断
// ============================================================

test("B1-1：APFS 仅大小写改名、Unicode NFD→NFC 归一化、同名冲突递增、A↔B 互换与三元轮换", async (t) => {
  const root = await makeTempDir("org-apfs-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const lib = await Library.create(join(root, "lib"), "sec-1");
  await lib.commit((db) => {
    db.projects.push({ n: "测试项目", k: 0 });
  });

  // 1) 仅大小写变化：Report.PDF -> report.pdf
  const rCase = await addFileItem(lib, root, { name: "Report.PDF", content: "case-body" });
  const oldKeyCase = rCase.files[0].key;
  const resCase = await lib.applyAutoOrganize({
    projectIndex: 0,
    items: [{
      id: rCase.id,
      moveRev: rCase.moveRev,
      targetP: 0,
      targetDir: 0,
      afterTitle: "report",
      files: [{ key: oldKeyCase, afterName: "report.pdf" }],
    }],
  });
  assert.equal(resCase.renamedCount, 1);
  const updatedCase = lib.db.items.find((x) => x.id === rCase.id);
  assert.equal(updatedCase.files[0].name, "report.pdf");
  assert.notEqual(updatedCase.files[0].key, oldKeyCase);
  assert.equal(updatedCase.files[0].original, "Report.PDF");
  // 验证 nlink === 1n 且旧目录已被清理
  const diskPath = await lib.file(updatedCase.files[0]);
  const st = await fs.lstat(diskPath, { bigint: true });
  assert.equal(st.nlink, 1n);
  assert.equal(fssync.existsSync(join(lib.root, "files", oldKeyCase)), false);
  await protection.inspect(lib.root, "library.json");

  // 2) Unicode NFD -> NFC 归一化与同目录判重
  const nfdName = "Cafe\u0301.txt";
  const nfcName = "Caf\u00e9.txt";
  const rNfd = await addFileItem(lib, root, { name: nfdName, content: "coffee-1" });
  await lib.applyAutoOrganize({
    projectIndex: 0,
    items: [{
      id: rNfd.id,
      moveRev: rNfd.moveRev,
      targetP: 0,
      targetDir: 0,
      afterTitle: "Café",
      files: [{ key: rNfd.files[0].key, afterName: nfcName }],
    }],
  });
  const afterNfd = lib.db.items.find((x) => x.id === rNfd.id);
  assert.equal(afterNfd.files[0].name, nfcName);
  assert.equal(afterNfd.files[0].name.normalize("NFC"), afterNfd.files[0].name);
  await protection.inspect(lib.root, "library.json");

  // 3) 同批 A↔B 互换
  const rA = await addFileItem(lib, root, { name: "alpha.txt", content: "body-A" });
  const rB = await addFileItem(lib, root, { name: "beta.txt", content: "body-B" });
  await lib.applyAutoOrganize({
    projectIndex: 0,
    items: [
      {
        id: rA.id,
        moveRev: rA.moveRev,
        targetP: 0,
        targetDir: 0,
        afterTitle: "beta",
        files: [{ key: rA.files[0].key, afterName: "beta.txt" }],
      },
      {
        id: rB.id,
        moveRev: rB.moveRev,
        targetP: 0,
        targetDir: 0,
        afterTitle: "alpha",
        files: [{ key: rB.files[0].key, afterName: "alpha.txt" }],
      },
    ],
  });
  assert.equal(lib.db.items.find((x) => x.id === rA.id).files[0].name, "beta.txt");
  assert.equal(lib.db.items.find((x) => x.id === rB.id).files[0].name, "alpha.txt");
  // 验证 A↔B 互换一键撤销也能无冲突还原
  const undoSwap = await lib.undoAutoOrganize();
  assert.equal(undoSwap.restoredCount, 2);
  assert.equal(undoSwap.skipped.length, 0);
  assert.equal(lib.db.items.find((x) => x.id === rA.id).files[0].name, "alpha.txt");
  assert.equal(lib.db.items.find((x) => x.id === rB.id).files[0].name, "beta.txt");

  // 4) 三元循环轮换 A->B->C->A
  const rC = await addFileItem(lib, root, { name: "gamma.txt", content: "body-C" });
  const curA = lib.db.items.find((x) => x.id === rA.id);
  const curB = lib.db.items.find((x) => x.id === rB.id);
  await lib.applyAutoOrganize({
    projectIndex: 0,
    items: [
      { id: curA.id, moveRev: curA.moveRev, targetP: 0, targetDir: 0, files: [{ key: curA.files[0].key, afterName: "beta.txt" }] },
      { id: curB.id, moveRev: curB.moveRev, targetP: 0, targetDir: 0, files: [{ key: curB.files[0].key, afterName: "gamma.txt" }] },
      { id: rC.id, moveRev: rC.moveRev, targetP: 0, targetDir: 0, files: [{ key: rC.files[0].key, afterName: "alpha.txt" }] },
    ],
  });
  assert.equal(lib.db.items.find((x) => x.id === rA.id).files[0].name, "beta.txt");
  assert.equal(lib.db.items.find((x) => x.id === rB.id).files[0].name, "gamma.txt");
  assert.equal(lib.db.items.find((x) => x.id === rC.id).files[0].name, "alpha.txt");
  await protection.inspect(lib.root, "library.json");

  // 5) 禁止修改扩展名
  const latestC = lib.db.items.find((x) => x.id === rC.id);
  await assert.rejects(
    lib.applyAutoOrganize({
      projectIndex: 0,
      items: [{
        id: latestC.id,
        moveRev: latestC.moveRev,
        targetP: 0,
        targetDir: 0,
        files: [{ key: latestC.files[0].key, afterName: "alpha.pdf" }],
      }],
    }),
    /禁止修改文件扩展名/,
  );

  // 6) Windows 保留名过滤 + UTF-8 <= 180 字节安全截断（不劈开汉字与 4 字节 emoji）
  const winReserved = engine.buildStandardFileName({
    datePrefix: "",
    categoryLabel: "",
    coreName: "CON",
    version: "",
    ext: ".txt",
  });
  assert.ok(safeName(winReserved));
  assert.doesNotMatch(winReserved, /^con\./i);

  const longEmojiCore = "项目需求说明书🚀".repeat(20);
  const truncated = engine.buildStandardFileName({
    datePrefix: "20261230",
    categoryLabel: "需求原型",
    coreName: longEmojiCore,
    version: "v2",
    ext: ".docx",
  });
  assert.ok(Buffer.byteLength(truncated, "utf8") <= 180);
  assert.ok(safeName(truncated));
  assert.ok(truncated.endsWith(".docx"));
  assert.equal(truncated.includes("\uFFFD"), false);
  // 校验不含孤立 UTF-16 代理半字符
  assert.equal(/[\uD800-\uDFFF]/.test(truncated.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false);
});

// ============================================================
// 2. 单附件、纯笔记、组合资料（Q1 renameCompositeFiles true/false）与 pending 避让
// ============================================================

test("B1-2：纯笔记、单附件、组合资料 renameCompositeFiles true/false 及 f.pending 避让", async (t) => {
  const root = await makeTempDir("org-shapes-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const lib = await Library.create(join(root, "lib"), "sec-shapes");
  await lib.commit((db) => {
    db.projects.push({ n: "客户项目", k: 1 });
  });

  // 1) 纯笔记条目
  const noteSaved = await lib.save({
    transfer: "copy",
    title: "客户会议纪要最终版",
    text: "本次会议纪要确认了上线排期与沟通反馈",
    note: "",
    src: "",
    p: 0,
    dir: 0,
    kind: "笔记",
    files: [],
  });
  const noteRow = lib.db.items.find((x) => x.id === noteSaved.id);

  // 2) 多附件组合条目（含 1 个已移除附件 r.removed）
  const compRow = await addCompositeItem(lib, root, {
    title: "设备采购合同打包最终版",
    files: [
      { name: "WechatIMG001.jpg", content: "fake-jpg-1" },
      { name: "采购合同主协议最终版.pdf", content: "fake-pdf-2" },
      { name: "待移除附件.txt", content: "to-remove" },
    ],
    created: new Date(2026, 2, 10).getTime(),
  });
  // 将第 3 个附件移入 removed[]
  const removedKey = compRow.files[2].key;
  await lib.commit((db) => {
    const r = db.items.find((x) => x.id === compRow.id);
    const rem = r.files.pop();
    r.removed.push(rem);
  });

  // 3) 带 f.pending 的条目（移动导入待核对原件）
  const pendingRow = await addFileItem(lib, root, {
    name: "采购合同待核对.pdf",
    content: "pending-contract",
  });
  await lib.commit((db) => {
    const r = db.items.find((x) => x.id === pendingRow.id);
    const f = r.files[0];
    f.pending = { source: join(root, "fake-src.pdf"), id: "1:2:3:4:5" };
    f.signature = lib.sign(f);
  });
  const pendingSigBefore = lib.db.items.find((x) => x.id === pendingRow.id).files[0].signature;
  const pendingKeyBefore = lib.db.items.find((x) => x.id === pendingRow.id).files[0].key;

  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "trade-ledger");

  // 测试 renameCompositeFiles = false：组合资料仅改标题，不动子附件名
  const previewFalse = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    renameFiles: true,
    renameCompositeFiles: false,
    extractContent: false,
    nowYear: 2026,
  });
  const compPlanFalse = previewFalse.items.find((x) => x.id === compRow.id);
  assert.equal(compPlanFalse.selected, true);
  assert.ok(compPlanFalse.files.every((f) => !f.willRename && f.afterName === f.beforeName));

  // 测试 renameCompositeFiles = true（默认）：组合资料同步规范每个子附件名，pending 条目跳过磁盘改名
  const previewTrue = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    renameFiles: true,
    renameCompositeFiles: true,
    extractContent: false,
    nowYear: 2026,
  });
  const compPlan = previewTrue.items.find((x) => x.id === compRow.id);
  const notePlan = previewTrue.items.find((x) => x.id === noteRow.id);
  const pendPlan = previewTrue.items.find((x) => x.id === pendingRow.id);

  assert.equal(compPlan.selected, true);
  assert.equal(compPlan.files.length, 2);
  assert.ok(compPlan.files.every((f) => f.willRename));
  assert.ok(compPlan.files[0].afterName.endsWith(".jpg"));
  assert.ok(compPlan.files[1].afterName.endsWith(".pdf"));
  assert.notEqual(
    compPlan.files[0].afterName.normalize("NFC").toLowerCase(),
    compPlan.files[1].afterName.normalize("NFC").toLowerCase(),
  );

  assert.equal(notePlan.selected, true);
  assert.equal(notePlan.files.length, 0);

  assert.equal(pendPlan.selected, true);
  assert.equal(pendPlan.files[0].blockedByPending, true);
  assert.equal(pendPlan.files[0].willRename, false);

  // 执行整理提交
  const selectedItems = previewTrue.items.filter((x) => x.selected);
  const applied = await lib.applyAutoOrganize({
    projectIndex: 0,
    templateId: tpl.id,
    templateName: tpl.name,
    foldersToCreate: previewTrue.foldersToCreate,
    items: selectedItems.map((p) => ({
      id: p.id,
      moveRev: p.moveRev,
      targetP: p.targetP,
      targetDir: p.targetDir,
      targetSlotId: p.targetSlotId,
      afterTitle: p.afterTitle,
      files: p.files.map((f) => ({ key: f.key, afterName: f.afterName })),
    })),
  });
  assert.equal(applied.count, 3);
  // 校验 removed[] 原样保留
  const afterComp = lib.db.items.find((x) => x.id === compRow.id);
  assert.equal(afterComp.removed.length, 1);
  assert.equal(afterComp.removed[0].key, removedKey);
  // 校验 pending 条目目录已移动但 f.key 与 HMAC 签名完好不变
  const afterPend = lib.db.items.find((x) => x.id === pendingRow.id);
  assert.ok(afterPend.dir > 0);
  assert.equal(afterPend.files[0].key, pendingKeyBefore);
  assert.equal(afterPend.files[0].signature, pendingSigBefore);
  assert.equal(lib.sign(afterPend.files[0]), pendingSigBefore);
  // 显式尝试对带 pending 附件改名必须被拒绝
  await assert.rejects(
    lib.applyAutoOrganize({
      projectIndex: 0,
      items: [{
        id: afterPend.id,
        moveRev: afterPend.moveRev,
        targetP: 0,
        targetDir: afterPend.dir,
        files: [{ key: pendingKeyBefore, afterName: "forced-rename.pdf" }],
      }],
    }),
    /存在待核对原件/,
  );
});

// ============================================================
// 3. 崩溃恢复：阶段 2 EIO 崩溃 clearStage(true) 零残留；阶段 4 后 sweep 前崩溃恢复
// ============================================================

test("B1-3：阶段 2 复制 EIO 崩溃 clearStage(true) 零残留与阶段 4 后 sweep 前崩溃恢复", async (t) => {
  const root = await makeTempDir("org-crash-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const lib = await Library.create(join(root, "lib"), "sec-crash");
  await lib.commit((db) => {
    db.projects.push({ n: "崩溃演练", k: 2 });
  });
  const item = await addFileItem(lib, root, { name: "原始报价单.txt", content: "price=100" });
  const origKey = item.files[0].key;

  // 场景 A：模拟 stage 写盘并写入半成品文件后进程直接崩溃（未执行 clearStage）
  const fakeStageKey = "11111111-1111-4111-8111-111111111111";
  await lib.commit((db) => {
    db.stage = [{
      key: fakeStageKey,
      name: "20261230_单据凭证_报价单.txt",
      copyOf: origKey,
      hash: item.files[0].hash,
    }];
  });
  const stageDir = join(lib.root, "files", fakeStageKey);
  await fs.mkdir(stageDir, { mode: 0o700 });
  await fs.writeFile(join(stageDir, "20261230_单据凭证_报价单.txt"), "partial-bytes");

  // 重新打开库 -> recover() -> clearStage(true) 应核实 origKey 完好并零残留删除暂存副本（不产生 待核对-）
  const reopened1 = await Library.open(lib.root, "sec-crash");
  assert.equal(reopened1.db.stage, undefined);
  assert.equal(fssync.existsSync(stageDir), false);
  const rootEntries = await fs.readdir(reopened1.root);
  assert.ok(!rootEntries.some((n) => n.startsWith("待核对-")), "不应遗留 待核对- 目录");
  assert.equal(reopened1.db.items.find((x) => x.id === item.id).files[0].name, "原始报价单.txt");
  await protection.inspect(reopened1.root, "library.json");

  // 场景 B：applyAutoOrganize 复制阶段注入 EIO 错误自动回滚 stage
  await assert.rejects(
    reopened1.applyAutoOrganize(
      {
        projectIndex: 0,
        items: [{
          id: item.id,
          moveRev: reopened1.db.items.find((x) => x.id === item.id).moveRev,
          targetP: 0,
          targetDir: 0,
          files: [{ key: origKey, afterName: "eio-target.txt" }],
        }],
      },
      {
        copyFileFn: async () => {
          throw Object.assign(Error("disk EIO"), { code: "EIO" });
        },
      },
    ),
    /disk EIO/,
  );
  assert.equal(reopened1.db.stage, undefined);
  await protection.inspect(reopened1.root, "library.json");

  // 场景 C：阶段 4 主提交完成、sweep 执行前崩溃 -> 重开 recover() 自动清理 garbage
  const curItem = reopened1.db.items.find((x) => x.id === item.id);
  const savedSweep = reopened1.sweep.bind(reopened1);
  reopened1.sweep = async () => {
    throw Error("simulated-crash-before-sweep");
  };
  await assert.rejects(
    reopened1.applyAutoOrganize({
      projectIndex: 0,
      items: [{
        id: curItem.id,
        moveRev: curItem.moveRev,
        targetP: 0,
        targetDir: 0,
        afterTitle: "规范报价单",
        files: [{ key: curItem.files[0].key, afterName: "规范报价单.txt" }],
      }],
    }),
    /simulated-crash-before-sweep/,
  );
  reopened1.sweep = savedSweep;
  assert.ok(Array.isArray(reopened1.db.garbage) && reopened1.db.garbage.length === 1);
  assert.equal(fssync.existsSync(join(reopened1.root, "files", origKey)), true);

  const reopened2 = await Library.open(reopened1.root, "sec-crash");
  assert.equal(reopened2.db.garbage, undefined);
  assert.equal(fssync.existsSync(join(reopened2.root, "files", origKey)), false);
  assert.equal(reopened2.db.items.find((x) => x.id === item.id).files[0].name, "规范报价单.txt");
  await protection.inspect(reopened2.root, "library.json");
});

// ============================================================
// 4. 3 套内置模板、按需建目录、已有目录复用、自定义模板 CRUD 与损坏兜底
// ============================================================

test("B1-4：3 套内置模板分类、按需创建、已有目录复用及自定义模板 CRUD 与损坏兜底", async (t) => {
  const root = await makeTempDir("org-tpl-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const userData = join(root, "userData");
  await fs.mkdir(userData, { mode: 0o700 });

  // 1) 内置 3 套模板完整性
  const listed0 = await templates.listTemplates(userData);
  assert.equal(listed0.builtin.length, 3);
  assert.deepEqual(
    listed0.builtin.map((x) => x.id),
    ["general-5", "software-lifecycle", "trade-ledger"],
  );

  // 2) 自定义模板 CRUD 与校验
  const created = await templates.saveCustomTemplate(userData, {
    name: "我的咨询模板",
    description: "客户访谈与交付",
    folders: [
      { name: "01_客户访谈", shortLabel: "客户访谈", keywords: ["访谈", "调研"], exts: [".docx"] },
      { name: "01_01_录音转写", shortLabel: "转写", parentIndex: 0, keywords: ["转写", "录音"], exts: [".txt"] },
    ],
  });
  assert.equal(created.custom.length, 1);
  assert.equal(created.template.folders[1].parentIndex, 0);
  // 校验权限 0600
  const tplStat = await fs.lstat(join(userData, "organize-templates.json"));
  assert.equal(tplStat.mode & 0o777, 0o600);

  // 更新自定义模板
  const updated = await templates.saveCustomTemplate(userData, {
    id: created.template.id,
    name: "我的咨询模板V2",
    folders: [{ name: "01_访谈纪要", keywords: ["访谈"] }],
  });
  assert.equal(updated.custom.length, 1);
  assert.equal(updated.template.name, "我的咨询模板V2");

  // 校验拒绝：与内置重名、超过 2 级、非法扩展名、删除内置模板
  await assert.rejects(
    templates.saveCustomTemplate(userData, {
      name: "通用五段式编号模板",
      folders: [{ name: "01_测试" }],
    }),
    /不能与内置模板重复/,
  );
  await assert.rejects(
    templates.saveCustomTemplate(userData, {
      name: "三级超限",
      folders: [
        { name: "A" },
        { name: "B", parentIndex: 0 },
        { name: "C", parentIndex: 1 },
      ],
    }),
    /最多支持 2 级/,
  );
  await assert.rejects(
    templates.saveCustomTemplate(userData, {
      name: "非法扩展名",
      folders: [{ name: "A", exts: ["pdf"] }],
    }),
    /扩展名格式无效/,
  );
  await assert.rejects(templates.deleteCustomTemplate(userData, "general-5"), /不可删除/);

  // 删除自定义模板
  const afterDel = await templates.deleteCustomTemplate(userData, created.template.id);
  assert.equal(afterDel.custom.length, 0);

  // 损坏文件兜底：只返回警告并回退内置，绝不覆盖用户损坏原文件
  const corruptRaw = "{ broken json !!!";
  await fs.writeFile(join(userData, "organize-templates.json"), corruptRaw, { mode: 0o600 });
  const fallback = await templates.listTemplates(userData);
  assert.equal(fallback.templates.length, 3);
  assert.match(fallback.warning, /已损坏/);
  assert.equal(await fs.readFile(join(userData, "organize-templates.json"), "utf8"), corruptRaw);

  // 3) 按需建目录 + 已有目录复用（精确匹配 + 去编号同语义复用）
  const lib = await Library.create(join(root, "lib"), "sec-tpl");
  await lib.commit((db) => {
    db.projects.push({ n: "研发项目", k: 2 });
    db.folderSeq = 2;
    // 已有无编号同语义目录 "需求与原型" 与精确同名目录 "04_测试与验收"
    db.folders.push({ id: 1, n: "需求与原型", p: 0, parent: 0 });
    db.folders.push({ id: 2, n: "04_测试与验收", p: 0, parent: 0 });
  });
  const rPrd = await addFileItem(lib, root, { name: "支付模块PRD需求文档.docx", content: "prd" });
  const rBug = await addFileItem(lib, root, { name: "回归测试报告.xlsx", content: "test" });
  const rArch = await addFileItem(lib, root, { name: "系统架构技术方案.md", content: "arch" });
  const rLow = await addFileItem(lib, root, { name: "杂项记录.bin", content: "random" });

  const swTpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "software-lifecycle");
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: swTpl.folders,
    extractContent: false,
  });

  const pPrd = plan.items.find((x) => x.id === rPrd.id);
  const pBug = plan.items.find((x) => x.id === rBug.id);
  const pArch = plan.items.find((x) => x.id === rArch.id);
  const pLow = plan.items.find((x) => x.id === rLow.id);

  // 复用了已有 id=1 "需求与原型" 与 id=2 "04_测试与验收"
  assert.equal(pPrd.selected, true);
  assert.equal(pPrd.targetDir, 1);
  assert.equal(pPrd.targetSlotId, null);
  assert.equal(pBug.selected, true);
  assert.equal(pBug.targetDir, 2);
  assert.equal(pBug.targetSlotId, null);
  // 按需创建：仅 "03_设计与技术" 有新文件落入，其余未命中的目录不创建！
  assert.equal(pArch.selected, true);
  assert.equal(pArch.willCreateFolder, true);
  assert.equal(plan.foldersToCreate.length, 1);
  assert.equal(plan.foldersToCreate[0].name, "03_设计与技术");
  // 低置信留原位标待确认
  assert.equal(pLow.level, "none");
  assert.equal(pLow.selected, false);
  assert.match(pLow.why, /待确认/);
});

// ============================================================
// 5. Q2 日期前缀、去噪词、版本归一化、乱码名提炼与会话缓存清理
// ============================================================

test("B1-5：Q2 日期前缀优先级（绝不抓正文日期）、去噪词/版本归一化、乱码提炼与会话缓存零落盘", async (t) => {
  const root = await makeTempDir("org-rename-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const fallbackCreated = new Date(2026, 5, 18).getTime(); // 20260618
  // 原文件名合法日期优先
  assert.equal(engine.extractDatePrefix(["2025-11-08_采购合同.pdf"], fallbackCreated, 2026), "20251108");
  assert.equal(engine.extractDatePrefix(["报价单20250901.xlsx"], fallbackCreated, 2026), "20250901");
  assert.equal(engine.extractDatePrefix(["2026年1月5日会议纪要.docx"], fallbackCreated, 2026), "20260105");
  // 非法日期或越界年份回退 r.created
  assert.equal(engine.extractDatePrefix(["2025-02-30_坏日期.pdf"], fallbackCreated, 2026), "20260618");
  assert.equal(engine.extractDatePrefix(["1998-05-01_过早.pdf"], fallbackCreated, 2026), "20260618");
  assert.equal(engine.extractDatePrefix(["2099-05-01_未来.pdf"], fallbackCreated, 2026), "20260618");

  // 正文含 2021-01-01 但文件名无日期时，必须使用 r.created 20260618（Q2 硬约束）
  const lib = await Library.create(join(root, "lib"), "sec-q2");
  await lib.commit((db) => {
    db.projects.push({ n: "合同库", k: 0 });
  });
  const rBodyDate = await addFileItem(lib, root, {
    name: "WechatIMG402.txt",
    content: "签署日期：2021-01-01\n设备采购框架合同正文条款",
    created: fallbackCreated,
  });
  const rNoisy = await addFileItem(lib, root, {
    name: "华东区销售台账_最终版_副本(2)_第3版.xlsx",
    content: "sheet",
    created: fallbackCreated,
  });
  const rHash = await addFileItem(lib, root, {
    name: "a3f9c8d012e4b5678901abcd.txt",
    content: "年度供应链质检报告\n详细检验数据",
    created: fallbackCreated,
  });
  const rBlankImg = await addFileItem(lib, root, {
    name: "mmexport1712345678901.png",
    content: "not-real-png",
    created: fallbackCreated,
  });

  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "trade-ledger");
  engine.clearSessionCache();
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: true,
    nowYear: 2026,
    readTextFn: async (f) => {
      if (f.name.endsWith(".png")) return { parts: [] };
      return { parts: [{ source: "text", text: "stub" }] };
    },
  });

  // 验证会话内存缓存生效且清场生效
  assert.ok(engine.getSessionCacheSize() >= 2);
  engine.clearSessionCache();
  assert.equal(engine.getSessionCacheSize(), 0);

  // Q2：WechatIMG402.txt 正文有 2021-01-01，日期前缀仍须是 20260618（r.created），且乱码名已从正文提炼可读名
  const pBodyDate = plan.items.find((x) => x.id === rBodyDate.id);
  assert.ok(pBodyDate.files[0].afterName.startsWith("20260618_"));
  assert.doesNotMatch(pBodyDate.files[0].afterName, /WechatIMG|20210101/);

  // 去噪词清洗 + 版本号归一化（第3版 -> _v3）
  const pNoisy = plan.items.find((x) => x.id === rNoisy.id);
  assert.equal(pNoisy.selected, true);
  assert.match(pNoisy.files[0].afterName, /^20260618_汇总报表_华东区销售台账_v3\.xlsx$/);

  // 哈希乱码名从正文提取「年度供应链质检报告」并命中「02_业务单据与凭证」
  const pHash = plan.items.find((x) => x.id === rHash.id);
  assert.equal(pHash.selected, true);
  assert.equal(pHash.targetFolderName, "02_业务单据与凭证");
  assert.match(pHash.files[0].afterName, /^20260618_单据凭证_年度供应链质检报告\.txt$/);

  // 无文字截图安全兜底为「图片」
  assert.equal(engine.isMeaninglessName("mmexport1712345678901"), true);
  const derivedBlank = engine.deriveReadableCoreName({
    origName: rBlankImg.files[0].name,
    title: rBlankImg.title,
    note: "",
    text: "",
    excerpt: { text: "", firstHeading: "" },
    ext: ".png",
    kind: "图片",
  });
  assert.equal(derivedBlank.coreName, "图片");
});

// ============================================================
// 6. 整批撤销：7 类二次修改冲突跳过 + 5 类隐式引用保护空目录回收 + folderSeq 不回退
// ============================================================

test("B1-6：撤销全链路（7 类冲突单条跳过、5 类引用保护目录回收、folderSeq 绝不回退）", async (t) => {
  const root = await makeTempDir("org-undo-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const lib = await Library.create(join(root, "lib"), "sec-undo");
  await lib.commit((db) => {
    db.projects.push({ n: "撤销测试项目", k: 3 });
  });

  // 创建 9 条散放资料覆盖 1 条干净回退 + 7 类冲突 + 1 条用于合并/拆分快照引用目录
  const items = [];
  for (let i = 1; i <= 9; i++) {
    items.push(
      await addFileItem(lib, root, {
        name: `采购合同_${i}.txt`,
        content: `contract-body-${i}`,
      }),
    );
  }

  // 构造 2 个新建子目录（含 1 个父子两级目录测试叶先父后回收）
  const applyRes = await lib.applyAutoOrganize({
    projectIndex: 0,
    templateId: "trade-ledger",
    templateName: "贸易台账",
    foldersToCreate: [
      { slotId: "tpl:0", name: "01_合同与协议", parentSlotId: null, parentExistingFolderId: 0 },
      { slotId: "tpl:1", name: "01_01_子合同", parentSlotId: "tpl:0", parentExistingFolderId: null },
      { slotId: "tpl:2", name: "02_空回收测试", parentSlotId: null, parentExistingFolderId: 0 },
    ],
    items: [
      // item[0]: 干净回退（落入 tpl:2，撤销后 tpl:2 应被安全回收）
      {
        id: items[0].id,
        moveRev: items[0].moveRev,
        targetP: 0,
        targetSlotId: "tpl:2",
        afterTitle: "规范合同0",
        files: [{ key: items[0].files[0].key, afterName: "20261230_合同_0.txt" }],
      },
      // item[1]..[8] 落入 tpl:1（子目录），构造全部 7 类冲突
      ...items.slice(1).map((r, idx) => ({
        id: r.id,
        moveRev: r.moveRev,
        targetP: 0,
        targetSlotId: "tpl:1",
        afterTitle: `规范合同${idx + 1}`,
        files: [{ key: r.files[0].key, afterName: `20261230_合同_${idx + 1}.txt` }],
      })),
    ],
  });
  assert.equal(applyRes.createdFolders.length, 3);
  const folderSeqAfterApply = lib.db.folderSeq;
  const fParentId = applyRes.createdFolders[0].id;
  const fChildId = applyRes.createdFolders[1].id;
  const fCleanId = applyRes.createdFolders[2].id;

  // 制造 7 类二次修改冲突：
  // 冲突 1a: items[1] 移入回收站
  await lib.commit((db) => {
    const r = db.items.find((x) => x.id === items[1].id);
    r.deleted = Date.now();
    r.moveRev++;
  });
  // 冲突 2: items[2] 整理后移动位置
  await lib.commit((db) => {
    const r = db.items.find((x) => x.id === items[2].id);
    r.dir = fParentId;
    r.moveRev++;
  });
  // 冲突 3: items[3] 整理后编辑标题
  await lib.commit((db) => {
    const r = db.items.find((x) => x.id === items[3].id);
    r.title = "人工已修改标题";
    r.updated = Date.now() + 1000;
  });
  // 冲突 4: items[4] 与 items[5] 被合并（导致原条目消失/附件合并）
  await lib.merge({
    ids: [items[4].id, items[5].id],
    title: "合并后组合",
    p: 0,
    dir: fChildId,
    rev: lib.db.rev,
  });
  // 冲突 5: items[6] 新增 f.pending
  await lib.commit((db) => {
    const r = db.items.find((x) => x.id === items[6].id);
    r.files[0].pending = { source: join(root, "p.txt"), id: "1:2:3:4:5" };
    r.files[0].signature = lib.sign(r.files[0]);
  });
  // 冲突 6: items[7] 的原目录设为无效（将 log.beforeDir 指向已不存在目录模拟原目录失效）
  await lib.commit((db) => {
    const log7 = db.undo.organize.items.find((x) => x.id === items[7].id);
    log7.beforeDir = 99999;
  });
  // 冲突 7: 在项目根目录放入与 items[8] 原名同名的全新文件（采购合同_9.txt）
  await addFileItem(lib, root, { name: "采购合同_9.txt", content: "new-blocker" });

  // 执行整批撤销
  const undoRes = await lib.undoAutoOrganize(applyRes.batch);
  // 只有 items[0] 无冲突成功恢复；其余 8 条全部按精确原因跳过
  assert.equal(undoRes.restoredCount, 1);
  const restored0 = lib.db.items.find((x) => x.id === items[0].id);
  assert.equal(restored0.dir, 0);
  assert.equal(restored0.title, "采购合同_1.txt");
  assert.equal(restored0.files[0].name, "采购合同_1.txt");

  const reasonById = new Map(undoRes.skipped.map((s) => [s.id, s.reason]));
  assert.equal(reasonById.get(items[1].id), "资料已移入回收站");
  assert.equal(reasonById.get(items[2].id), "整理后已移动位置");
  assert.equal(reasonById.get(items[3].id), "整理后已被编辑");
  assert.equal(reasonById.get(items[4].id), "资料已永久删除");
  assert.equal(reasonById.get(items[6].id), "存在待核对原件");
  assert.equal(reasonById.get(items[7].id), "原目录已不可用");
  assert.equal(reasonById.get(items[8].id), "原目录已存在同名新文件");

  // 目录回收验证：fCleanId（tpl:2）已空并被安全回收；fChildId 与 fParentId 仍有条目/子目录/mergeHistory 引用被保留
  assert.ok(undoRes.removedFolders.some((f) => f.id === fCleanId));
  assert.ok(!lib.db.folders.some((f) => f.id === fCleanId));
  assert.ok(undoRes.keptFolders.some((f) => f.id === fChildId));
  assert.ok(undoRes.keptFolders.some((f) => f.id === fParentId));
  // folderSeq 绝不回退！
  assert.equal(lib.db.folderSeq, folderSeqAfterApply);

  // 再验证 mergeHistory/splitHistory 单独引用空目录时也绝不误删该目录
  const rSolo = await addFileItem(lib, root, { name: "协议测试.txt", content: "solo" });
  const rSolo2 = await addFileItem(lib, root, { name: "协议测试2.txt", content: "solo2" });
  const batch2 = await lib.applyAutoOrganize({
    projectIndex: 0,
    foldersToCreate: [{ slotId: "tpl:m", name: "90_快照保护", parentSlotId: null, parentExistingFolderId: 0 }],
    items: [
      { id: rSolo.id, moveRev: rSolo.moveRev, targetP: 0, targetSlotId: "tpl:m" },
      { id: rSolo2.id, moveRev: rSolo2.moveRev, targetP: 0, targetSlotId: "tpl:m" },
    ],
  });
  const snapFolderId = batch2.createdFolders[0].id;
  // 注入一条仅存在于 splitHistory.original.dir 的引用，同时将两条资料正常撤销离位
  await lib.commit((db) => {
    db.splitHistory ??= [];
    db.splitHistory.push({
      token: "22222222-2222-4222-8222-222222222222",
      ids: [9001, 9002],
      original: {
        id: 9001,
        p: 0,
        dir: snapFolderId,
        files: [
          { key: "33333333-3333-4333-8333-333333333333", name: "a.txt", original: "a.txt", hash: "a".repeat(64), size: 1 },
          { key: "44444444-4444-4444-8444-444444444444", name: "b.txt", original: "b.txt", hash: "b".repeat(64), size: 1 },
        ],
        removed: [],
      },
      digests: ["c".repeat(64), "d".repeat(64)],
    });
  });
  const undo2 = await lib.undoAutoOrganize(batch2.batch);
  assert.equal(undo2.restoredCount, 2);
  const keptSnap = undo2.keptFolders.find((f) => f.id === snapFolderId);
  assert.ok(keptSnap, "splitHistory 引用的目录必须被保留");
  assert.match(keptSnap.reason, /拆分撤销快照/);
});

// ============================================================
// 7. 既有 P2 修复：设置页 refreshSettingsStatus 自动轮询收敛、退避与定时器清理
// ============================================================

test("B1-7：设置页 P2 修复——working=true 自动 500ms 轮询收敛至已开启、10 次后退避 1000ms、view.clear 清理定时器", async () => {
  const rendererSrc = fssync.readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const sliceBetween = (src, a, b) => {
    const s = src.indexOf(a);
    const e = src.indexOf(b, s);
    assert(s >= 0 && e > s, `slice failed: ${a} .. ${b}`);
    return src.slice(s, e);
  };

  let nextTimerId = 1;
  const timers = new Map();
  const scheduledDelays = [];
  const clearedIds = [];
  let bindRebuildCount = 0;
  let statusCalls = 0;
  const responses = [
    { paused: false, failed: false, working: true, done: 0, total: 3, errors: [], cache: "/tmp/c.sqlite", size: 1024 },
    { paused: false, failed: false, working: true, done: 2, total: 3, errors: [], cache: "/tmp/c.sqlite", size: 2048 },
    { paused: false, failed: false, working: false, done: 3, total: 3, errors: [], cache: "/tmp/c.sqlite", size: 4096 },
  ];

  let actionsWrites = 0;
  let actionsHtmlVal = "";
  const badgeEl = { textContent: "", className: "" };
  const statusEl = {
    textContent: "",
    isConnected: true,
    hasAttribute: () => false,
  };
  const actionsEl = {
    get innerHTML() { return actionsHtmlVal; },
    set innerHTML(v) { actionsWrites++; actionsHtmlVal = v; },
  };
  const detailsBody = { innerHTML: "" };
  const rollbackSlot = { innerHTML: "", hidden: true, querySelector: () => null };
  const snapshotNote = { textContent: "", hidden: true };

  const ctx = {
    $: (id) => ({
      privacyStatus: statusEl,
      privacyBadge: badgeEl,
      privacyActions: actionsEl,
      privacyDetailsBody: detailsBody,
      rollbackButton: rollbackSlot,
      snapshotTime: snapshotNote,
    })[id],
    esc: (s) => String(s ?? ""),
    btn: (cmd, label) => `<button data-a="${cmd}">${label}</button>`,
    validProgress: (r) => Number.isSafeInteger(r?.done) && Number.isSafeInteger(r?.total) && Array.isArray(r?.errors),
    indexIssues: () => ({ summary: "" }),
    updatingIndex: () => false,
    queryWorking: (r) => !!(r && r.reason === undefined && !r.failed && !r.paused && !r.awaiting && !r.residual && r.working === true),
    bindRebuildControl: () => { bindRebuildCount++; },
    settingsForeground: () => true,
    focusSettingsStatus: () => {},
    revealRebuild: () => {},
    document: { activeElement: null },
    stoppingHere: new Map(),
    retryingHere: new Map(),
    settingsView: undefined,
    page: "settings",
    modal: "",
    switching: false,
    accessToken: "tok-p2",
    indexGeneration: 1,
    settings: { id: "lib-1", rev: 5, migration: null },
    device: { lib: { path: "/tmp/lib-1" } },
    checkingRollback: "核对中…",
    pendingLibErrorScroll: false,
    call: async (cmd) => {
      assert.equal(cmd, "indexStatus");
      const r = responses[Math.min(statusCalls, responses.length - 1)];
      statusCalls++;
      return r;
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      scheduledDelays.push(ms);
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      clearedIds.push(id);
      timers.delete(id);
    },
  };

  vm.runInNewContext(
    sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus;",
    ctx,
  );

  const runNextTimer = async () => {
    const entry = timers.entries().next().value;
    assert.ok(entry, "应存在待执行的轮询定时器");
    const [id, fn] = entry;
    timers.delete(id);
    await fn();
  };

  // 初始调用 -> 0/3 建立中，调度 500ms 轮询
  await ctx.refreshSettingsStatus();
  assert.equal(badgeEl.textContent, "建立中");
  assert.match(statusEl.textContent, /0\/3/);
  assert.equal(scheduledDelays[0], 500);
  const actionsWritesAfterFirst = actionsWrites;
  const bindCountAfterFirst = bindRebuildCount;

  // 触发第 1 次轮询 -> 2/3 建立中（静默原地更新，不闪回核对中，不重绘未变化的按钮区）
  await runNextTimer();
  assert.equal(badgeEl.textContent, "建立中");
  assert.match(statusEl.textContent, /2\/3/);
  assert.equal(actionsWrites, actionsWritesAfterFirst, "按钮 HTML 未变化时不得重绘 #privacyActions");
  assert.equal(bindRebuildCount, bindCountAfterFirst, "按钮未变化时不得重复 bindRebuildControl");
  assert.equal(scheduledDelays[1], 500);

  // 触发第 2 次轮询 -> 3/3 已开启，重绘按钮区并重绑，停止轮询
  await runNextTimer();
  assert.equal(badgeEl.textContent, "已开启");
  assert.match(statusEl.textContent, /3\/3/);
  assert.ok(actionsWrites > actionsWritesAfterFirst);
  assert.ok(bindRebuildCount > bindCountAfterFirst);
  assert.equal(timers.size, 0, "完成后必须停止轮询");

  // 验证连续 10 次 working 后退避到 1000ms，且 view.clear() 立即清理定时器
  statusCalls = 0;
  responses.length = 0;
  responses.push({ paused: false, failed: false, working: true, done: 1, total: 10, errors: [], cache: "/tmp/c.sqlite", size: 512 });
  scheduledDelays.length = 0;
  await ctx.refreshSettingsStatus();
  for (let i = 0; i < 11; i++) {
    await runNextTimer();
  }
  assert.equal(scheduledDelays[0], 500);
  assert.equal(scheduledDelays[9], 500);
  assert.equal(scheduledDelays[10], 1000, "连续 10 次后应退避至 1000ms");

  const activeTimerCountBeforeClear = timers.size;
  assert.equal(activeTimerCountBeforeClear, 1);
  ctx.settingsView.clear();
  assert.equal(timers.size, 0, "view.clear() 必须彻底 clearTimeout");
});

// ============================================================
// 8. 真实 managed 模式下磁盘改名与撤销后的 index-worker 全闭环集成回归
// ============================================================

test("B1-8：真实 managed 模式下 applyAutoOrganize 磁盘改名与撤销零「索引待核对 / 附件已变化」误报", async (t) => {
  const root = await makeTempDir("org-managed-");
  let index;
  t.after(async () => {
    await index?.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(join(root, "lib"), "sec-managed");
  await lib.commit((db) => {
    db.projects.push({ n: "真实索引项目", k: 0 });
  });

  const r1 = await addFileItem(lib, root, {
    name: "采购合同最终版.txt",
    content: "蓝鲸工业设备采购框架合同条款 Alpha991",
    created: new Date(2026, 3, 15).getTime(),
  });
  const r2 = await addFileItem(lib, root, {
    name: "季度财务汇总台账_v1.md",
    content: "星海季度利润汇总报表 Beta882",
    created: new Date(2026, 3, 16).getTime(),
  });

  const phase2 = require("./phase2.cjs");
  let host = phase2.sessionIndex(root, lib);
  index = host.index;
  await host.clear();
  host.approve();
  assert.equal(await index.sync(lib), true);

  async function waitIndexConverged(queryWord) {
    for (let i = 0; i < 200; i++) {
      const res = await index.query(queryWord);
      if (!res.failed && res.working === false) return res;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail("等待 managed 索引收敛超时");
  }

  // 整理前全文检索正常
  const beforeHit = await waitIndexConverged("Alpha991");
  assert.equal(beforeHit.errors.length, 0);
  assert.equal(beforeHit.done, 2);
  assert.equal(beforeHit.total, 2);
  assert.equal(beforeHit.hits.length, 1);
  assert.equal(beforeHit.hits[0].key, r1.files[0].key);

  // 执行离线规划 + CoW 新 UUID 磁盘改名提交
  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "trade-ledger");
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: true,
    nowYear: 2026,
  });
  assert.equal(plan.summary.selected, 2);

  await index.close();
  const applied = await lib.applyAutoOrganize({
    projectIndex: 0,
    templateId: tpl.id,
    templateName: tpl.name,
    foldersToCreate: plan.foldersToCreate,
    items: plan.items.map((p) => ({
      id: p.id,
      moveRev: p.moveRev,
      targetP: p.targetP,
      targetDir: p.targetDir,
      targetSlotId: p.targetSlotId,
      afterTitle: p.afterTitle,
      files: p.files.map((f) => ({ key: f.key, afterName: f.afterName })),
    })),
  });
  assert.equal(applied.renamedCount, 2);
  assert.equal(applied.createdFolders.length, 2);

  // 以新 rev 重新挂载 managed 会话并同步索引（模拟 main.js update() + content.sync()）
  host = phase2.sessionIndex(root, lib);
  index = host.index;
  assert.equal(await index.sync(lib), true);

  const afterHit1 = await waitIndexConverged("Alpha991");
  assert.equal(afterHit1.errors.length, 0, "整理后绝不可出现索引待核对或附件已变化误报");
  assert.equal(afterHit1.done, 2);
  assert.equal(afterHit1.total, 2);
  assert.equal(afterHit1.hits.length, 1);
  const newKey1 = lib.db.items.find((x) => x.id === r1.id).files[0].key;
  assert.notEqual(newKey1, r1.files[0].key);
  assert.equal(afterHit1.hits[0].key, newKey1);

  const afterHit2 = await waitIndexConverged("Beta882");
  assert.equal(afterHit2.errors.length, 0);
  assert.equal(afterHit2.hits.length, 1);
  await protection.inspect(lib.root, "library.json");

  // 整批撤销后再次在 managed 模式下验证索引零误报与空目录回收
  await index.close();
  const undone = await lib.undoAutoOrganize(applied.batch);
  assert.equal(undone.restoredCount, 2);
  assert.equal(undone.removedFolders.length, 2);
  assert.equal(lib.db.folders.length, 0);

  host = phase2.sessionIndex(root, lib);
  index = host.index;
  assert.equal(await index.sync(lib), true);
  const undoHit = await waitIndexConverged("Alpha991");
  assert.equal(undoHit.errors.length, 0);
  assert.equal(undoHit.done, 2);
  assert.equal(undoHit.total, 2);
  assert.equal(undoHit.hits.length, 1);
  assert.equal(lib.db.items.find((x) => x.id === r1.id).files[0].name, "采购合同最终版.txt");
  await protection.inspect(lib.root, "library.json");
});

// ============================================================
// 9. main.js 6 个新增 IPC 路由的 fail-closed 会话保护与缓存清理校验
// ============================================================

test("B1-9：main.js 新增 6 个整理 IPC 路由 fail-closed（无会话/错会话/切库中均拒绝）", async () => {
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  for (const cmd of [
    "organizeTemplatesList",
    "organizeTemplatesSave",
    "organizeTemplatesDelete",
    "organizePreviewOffline",
    "autoOrganizeApply",
    "autoOrganizeUndo",
  ]) {
    assert.ok(mainSrc.includes(`case "${cmd}"`), `main.js 必须注册 IPC 命令 ${cmd}`);
  }
  assert.match(mainSrc, /"autoOrganizeApply",\s*"autoOrganizeUndo"/);
  assert.ok(
    (mainSrc.match(/organizeEngine\.clearSessionCache\(\)/g) || []).length >= 4,
    "切库、停建/清理、整理提交与退出均须清空会话内存摘录缓存",
  );
  // 确认 6 个新命令均不在 transition 或 choose 免会话白名单内
  const transitionLine = mainSrc.match(/const transition = \[([^\]]+)\]/);
  assert.ok(transitionLine);
  for (const cmd of [
    "organizeTemplatesList",
    "organizeTemplatesSave",
    "organizeTemplatesDelete",
    "organizePreviewOffline",
    "autoOrganizeApply",
    "autoOrganizeUndo",
  ]) {
    assert.ok(!transitionLine[1].includes(cmd), `${cmd} 绝不可进入免会话 transition 白名单`);
  }
});

// ============================================================
// 10. 盲审 P2-1 / P2-2 / P2-3 与真实 protection.update() + O_NOFOLLOW 回归
// ============================================================

test("B1-10（P2-1）：设置页打开弹窗期间延后重排 1000ms，不丢弃轮询；关闭弹窗后立即收敛至已开启且 view.clear 零泄漏", async () => {
  const rendererSrc = fssync.readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const startFn = rendererSrc.indexOf("function fmtCacheSize(");
  const endFn = rendererSrc.indexOf("function settingsPage(");
  const startBuild = rendererSrc.indexOf("function buildPrivacyState(");
  const endClose = rendererSrc.indexOf("function options(");
  assert.ok(startFn > 0 && endFn > startFn && startBuild > 0 && endClose > startBuild);

  const timers = new Map();
  let nextTimerId = 1;
  const scheduledDelays = [];
  const replies = [
    { working: true, done: 1, total: 3, paused: false, failed: false, awaiting: false, errors: [], cache: "/c", size: 1024 },
    { working: false, done: 3, total: 3, paused: false, failed: false, awaiting: false, errors: [], cache: "/c", size: 4096 },
  ];
  let callIdx = 0;

  const nodes = {
    privacyStatus: { isConnected: true, textContent: "", hasAttribute: () => false },
    privacyBadge: { textContent: "", className: "" },
    privacyActions: { innerHTML: "" },
    privacyDetailsBody: { innerHTML: "" },
    rollbackButton: { innerHTML: "", hidden: true, querySelector: () => null },
    snapshotTime: { textContent: "", hidden: true },
    overlay: { innerHTML: "", inert: false, querySelector: () => null },
    guard: { innerHTML: "" },
    body: { parentNode: { inert: false } },
    toast: { inert: false },
    side: { inert: false },
    head: { inert: false },
  };

  const ctx = {
    $: (id) => nodes[id] || { innerHTML: "", textContent: "", inert: false },
    esc: (s) => String(s ?? ""),
    ic: () => "",
    btn: () => "",
    settingsView: undefined,
    accessToken: "s-p2-modal",
    indexGeneration: 1,
    settings: { id: "lib-p2-modal", rev: 1 },
    device: { lib: { path: "/tmp/lib" } },
    page: "settings",
    switching: false,
    modal: "",
    picks: null,
    working: 0,
    draft: [],
    perFile: [],
    draftModel: null,
    rec: null,
    initialForm: "",
    plan: [],
    discarding: false,
    purgeIds: null,
    lookupTimer: null,
    searchOpener: null,
    rollbackSearch: null,
    document: { activeElement: null },
    checkingRollback: "核对中",
    updatingIndex: () => false,
    stoppingHere: new Map(),
    retryingHere: new Map(),
    validProgress: (r) => Number.isInteger(r?.done) && Number.isInteger(r?.total),
    indexIssues: () => ({ summary: "" }),
    bindRebuildControl: () => {},
    settingsForeground: () => false,
    focusSettingsStatus: () => {},
    revealRebuild: () => {},
    clearRebuildMessage: () => {},
    clearNotice: () => {},
    stopAnalysis: () => {},
    stopProbe: () => {},
    desktop: { dirty: () => {} },
    URL: { revokeObjectURL: () => {} },
    call: async (cmd) => {
      if (cmd !== "indexStatus") return {};
      const r = replies[Math.min(callIdx, replies.length - 1)];
      callIdx++;
      return r;
    },
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      scheduledDelays.push(delay);
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  vm.runInNewContext(
    rendererSrc.slice(startFn, endFn) +
      "\n" +
      rendererSrc.slice(startBuild, endClose) +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus;\nthis.closeDialog = closeDialog;",
    ctx,
  );

  // 1) 首次返回 working=true，调度 500ms 轮询
  await ctx.refreshSettingsStatus();
  assert.equal(nodes.privacyBadge.textContent, "建立中");
  assert.equal(timers.size, 1);
  assert.equal(scheduledDelays[0], 500);

  // 2) 打开模型配置弹窗（modal="models"），触发定时器：绝不能永久丢弃轮询，应以 1000ms 延后重排
  ctx.modal = "models";
  const firstTimer = [...timers.values()][0];
  timers.clear();
  await firstTimer.fn();
  assert.equal(callIdx, 1, "弹窗开启期间不发额外 indexStatus 查询");
  assert.equal(timers.size, 1, "弹窗开启期间必须保留 1000ms 延后轮询定时器");
  assert.equal(scheduledDelays[1], 1000);

  // 3) 路径 A：仅清空 modal（不经 closeDialog），触发延后定时器仍能自动收敛至「已开启」
  ctx.modal = "";
  const deferredTimer = [...timers.values()][0];
  timers.clear();
  await deferredTimer.fn();
  assert.equal(callIdx, 2);
  assert.equal(nodes.privacyBadge.textContent, "已开启");
  assert.equal(timers.size, 0, "收敛后自动停止轮询");

  // 4) 路径 B：验证 closeDialog() 关闭弹窗时立即触发静默查询并收敛，且 view.clear() 无残留定时器
  callIdx = 0;
  await ctx.refreshSettingsStatus();
  assert.equal(nodes.privacyBadge.textContent, "建立中");
  assert.equal(timers.size, 1);
  ctx.modal = "models";
  ctx.closeDialog();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nodes.privacyBadge.textContent, "已开启");
  assert.equal(timers.size, 0);

  // view.clear() 在 working 状态下彻底清理定时器
  callIdx = 0;
  await ctx.refreshSettingsStatus();
  assert.equal(timers.size, 1);
  ctx.settingsView.clear();
  assert.equal(timers.size, 0);
});

test("B1-11（P2-2）：超长扩展名（. + 180 个 a）自动跳过规范改名并保留原文件名，绝不生成 >180B 名称", async (t) => {
  const longExt = "." + "a".repeat(180);
  assert.equal(engine.canFitStandardFileName(longExt), false);
  const built = engine.buildStandardFileName({
    datePrefix: "20260415",
    categoryLabel: "立项商务",
    coreName: "测试合同",
    version: "",
    ext: longExt,
  });
  assert.equal(built, "", "超长扩展名无法在 180B 内生成规范名时应返回空串由上层跳过");

  // 边界可容纳扩展名仍严格 <= 180 UTF-8 字节
  const fitExt = "." + "a".repeat(160);
  const fitName = engine.buildStandardFileName({
    datePrefix: "20260415",
    categoryLabel: "立项商务",
    coreName: "非常长的中文核心名称测试截断效果",
    version: "v2",
    ext: fitExt,
  });
  assert.ok(fitName.endsWith(fitExt));
  assert.ok(Buffer.byteLength(fitName, "utf8") <= engine.MAX_FILENAME_UTF8_BYTES);

  // 在完整 planOfflineOrganize 中验证跳过改名并输出清晰中文依据
  const root = await makeTempDir("org-longext-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lib = await Library.create(join(root, "lib"), "sec-longext");
  await lib.commit((db) => {
    db.projects.push({ n: "超长扩展名项目", k: 0 });
  });
  const longName = "采购合同" + longExt;
  await addFileItem(lib, root, {
    name: longName,
    content: "合同条款正文",
    created: new Date(2026, 3, 15).getTime(),
  });
  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "general-5");
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: false,
    nowYear: 2026,
  });
  assert.equal(plan.items.length, 1);
  const fp = plan.items[0].files[0];
  assert.equal(fp.blockedByLongExt, true);
  assert.equal(fp.willRename, false);
  assert.equal(fp.afterName, longName);
  assert.equal(fp.skipReason, "扩展名过长，已保留原文件名");
});

test("B1-12（P2-3）：异步摘录挂起期间调用 clearSessionCache() 后，迟到结果绝不回填缓存", async (t) => {
  const root = await makeTempDir("org-cachegen-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const txtPath = join(root, "memo.txt");
  await fs.writeFile(txtPath, "迟到异步摘录绝不能污染清空后的会话缓存", "utf8");

  engine.clearSessionCache();
  assert.equal(engine.getSessionCacheSize(), 0);

  let releaseVerify;
  const verifyGate = new Promise((resolve) => {
    releaseVerify = resolve;
  });
  const fakeLib = {
    verify: async () => {
      await verifyGate;
      return txtPath;
    },
  };
  const fakeFile = {
    key: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    hash: "b".repeat(64),
    name: "memo.txt",
    size: 128,
  };

  // 启动异步提取（挂起在 lib.verify）
  const pending = engine.extractReadOnlySnippet(fakeLib, fakeFile);
  // 提取未完成时切库/停建触发 clearSessionCache()
  engine.clearSessionCache();
  // 放行 verify
  releaseVerify();
  const res = await pending;
  assert.equal(res.source, "stale");
  assert.equal(engine.getSessionCacheSize(), 0, "迟到回执绝不可回填已清空的会话缓存");
});

test("B1-13：真实冻结件 protection.update() 集成测试（正常整理、冷启撤销、中途 EIO 回滚）及 O_NOFOLLOW 拒软链", async (t) => {
  const root = await makeTempDir("org-prot-update-");
  const profile = join(root, "profile");
  await fs.mkdir(profile, { mode: 0o700 });
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 构造包装真实冻结件 protection.js 的本地守卫环境（复用原 protection.js 全量源码，不改动任何冻结件）
  const { hash: chunkHash } = require("../chunks");
  const protPath = require.resolve("../protection");
  const load = require("node:module").createRequire(protPath);
  const regFile = join(profile, "location-v2.json");
  const readStamp = () => {
    const s = fssync.lstatSync(regFile, { bigint: true, throwIfNoEntry: false });
    if (!s) return null;
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
  };
  let held = null;
  let pending = false;
  let currentStamp = null;
  const mockGuard = {
    bindingScope(p) {
      assert.equal(p, regFile);
      return { path: p };
    },
    requireOrder(p) {
      assert.equal(p, profile);
      assert.equal(pending, false);
      assert.equal(currentStamp, readStamp());
    },
    bindingFailed() {},
    async beforeBinding(p) {
      assert.equal(p, regFile);
      assert.equal(held, null);
      return () => assert.equal(held, null);
    },
    publicationOrder(p) {
      this.requireOrder(p);
      assert.equal(held, null);
      const leave = () => {
        assert.equal(held, leave);
        held = null;
      };
      return (held = leave);
    },
    registrationStamp(p) {
      assert.equal(p, profile);
      assert.ok(held);
      return readStamp();
    },
    registration(p, owner) {
      assert.equal(p, profile);
      const raw = JSON.parse(fssync.readFileSync(regFile, "utf8"));
      const row = raw.data.roots[owner.db.id];
      return {
        rev: row.rev,
        digest: row.checksum,
        stamp: readStamp(),
        row: chunkHash([owner.db.id, row]),
        root: row.root,
        identity: row.identity,
      };
    },
    local: {
      history() {
        throw Error("untracked-local-update");
      },
      untracked() {
        return true;
      },
    },
    registrationTransition(p, leave, before, record) {
      this.requireOrder(p);
      assert.equal(held, leave);
      assert.equal(record.checksum, chunkHash(record.data));
      const prev = currentStamp ? JSON.parse(fssync.readFileSync(regFile, "utf8")) : null;
      assert.equal(before, prev && chunkHash(prev.data));
      const digest = chunkHash(record);
      pending = true;
      return (next) => {
        assert.equal(held, leave);
        assert.equal(pending, true);
        assert.equal(next, readStamp());
        assert.equal(chunkHash(JSON.parse(fssync.readFileSync(regFile, "utf8"))), digest);
        currentStamp = next;
        pending = false;
      };
    },
  };
  const isolatedProt = { exports: {} };
  vm.compileFunction(fssync.readFileSync(protPath, "utf8"), ["module", "require"], {
    filename: protPath,
  })(isolatedProt, (name) => (name === "./guard" ? mockGuard : load(name)));
  const realProtection = isolatedProt.exports;

  // 创建资料库并完成真实 protection.bind()
  const lib = await Library.create(join(root, "lib"), "sec-prot-upd");
  await realProtection.bind(profile, lib);

  const makeIndexStub = (owner) => {
    const sess = (x) => x === owner;
    return {
      profile,
      lib: owner,
      publicationSession: sess,
      live: null,
      stopState: () => null,
      localScope: (x) => ({
        profile,
        root: x.root,
        library: x.db.id,
        digest: chunkHash(x.db),
        session: sess,
      }),
    };
  };

  // 先用真实 protection.update() 提交新增项目与样本文件
  const idx0 = makeIndexStub(lib);
  let upd = realProtection.update(idx0, lib, () => true);
  await lib.commit((db) => {
    db.projects.push({ n: "真实登记测试项目", k: 0 });
  });
  await upd();

  const r1 = await (async () => {
    const u = realProtection.update(idx0, lib, () => true);
    const rec = await addFileItem(lib, root, {
      name: "采购合同最终版.txt",
      content: "真实 protection.update 合同测试",
      created: new Date(2026, 3, 15).getTime(),
    });
    await u();
    return rec;
  })();

  // 1) 正常整理（CoW 新 UUID 磁盘改名 + 单次 protection.update() + 双次消费拒止）
  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "general-5");
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: false,
    nowYear: 2026,
  });
  const updApply = realProtection.update(idx0, lib, () => true);
  const applied = await lib.applyAutoOrganize({
    projectIndex: 0,
    templateId: tpl.id,
    templateName: tpl.name,
    foldersToCreate: plan.foldersToCreate,
    items: plan.items.map((p) => ({
      id: p.id,
      moveRev: p.moveRev,
      targetP: p.targetP,
      targetDir: p.targetDir,
      targetSlotId: p.targetSlotId,
      afterTitle: p.afterTitle,
      files: p.files.map((f) => ({ key: f.key, afterName: f.afterName })),
    })),
  });
  assert.equal(lib.db.stage, undefined);
  assert.equal(lib.db.garbage, undefined);
  await updApply();
  assert.throws(() => updApply(), /登记沿革已消费/);
  assert.equal(mockGuard.registration(profile, lib).rev, lib.db.rev);
  await realProtection.inspect(lib.root, "library.json");

  // 2) 冷重启后执行 undoAutoOrganize + 真实 protection.update()
  const reopened = await Library.open(lib.root);
  reopened.secret = lib.secret;
  const idxReopen = makeIndexStub(reopened);
  const updUndo = realProtection.update(idxReopen, reopened, () => true);
  const undone = await reopened.undoAutoOrganize(applied.batch);
  assert.equal(undone.restoredCount, 1);
  assert.equal(reopened.db.stage, undefined);
  assert.equal(reopened.db.garbage, undefined);
  await updUndo();
  assert.equal(mockGuard.registration(profile, reopened).rev, reopened.db.rev);
  await realProtection.inspect(reopened.root, "library.json");

  // 3) 中途复制 EIO 失败 -> clearStage() 归零 stage/garbage + 真实 protection.update() 登记回补
  const plan2 = await engine.planOfflineOrganize(reopened, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: false,
    nowYear: 2026,
  });
  const revBeforeEio = reopened.db.rev;
  const updEio = realProtection.update(idxReopen, reopened, () => true);
  await assert.rejects(
    reopened.applyAutoOrganize(
      {
        projectIndex: 0,
        templateId: tpl.id,
        templateName: tpl.name,
        foldersToCreate: plan2.foldersToCreate,
        items: plan2.items.map((p) => ({
          id: p.id,
          moveRev: p.moveRev,
          targetP: p.targetP,
          targetDir: p.targetDir,
          targetSlotId: p.targetSlotId,
          afterTitle: p.afterTitle,
          files: p.files.map((f) => ({ key: f.key, afterName: f.afterName })),
        })),
      },
      {
        copyFileFn: async () => {
          throw Object.assign(Error("模拟磁盘 EIO"), { code: "EIO" });
        },
      },
    ),
    /模拟磁盘 EIO/,
  );
  assert.equal(reopened.db.stage, undefined, "EIO 回滚后 stage 必须归零");
  assert.equal(reopened.db.garbage, undefined, "EIO 回滚后 garbage 必须归零");
  assert.ok(reopened.db.rev > revBeforeEio);
  await updEio();
  assert.equal(mockGuard.registration(profile, reopened).rev, reopened.db.rev);
  await realProtection.inspect(reopened.root, "library.json");

  // 4) copyIndependent 显式 O_NOFOLLOW：拒绝符号链接源
  const realSrc = join(root, "real-src.txt");
  const symSrc = join(root, "sym-src.txt");
  const destCopy = join(root, "dest-copy.txt");
  await fs.writeFile(realSrc, "hello");
  await fs.symlink(realSrc, symSrc);
  await assert.rejects(
    reopened.copyIndependent(symSrc, destCopy, "a".repeat(64)),
    (err) => err && (err.code === "ELOOP" || /链接|符号/.test(err.message)),
  );
  assert.equal(fssync.existsSync(destCopy), false);
});

// ============================================================
// 11. 阶段 2 召回与体验优化回归：5×3 真实样本全命中、零语义归 0%、受限并发摘录与乱码标题同步
// ============================================================

test("B1-14：5 份真实样本在 3 套内置模板下均 5/5 清晰归类为 good、零语义命中归 0% 且模板推荐准确", () => {
  const realSamples = [
    {
      label: "E 签宝应用",
      item: {
        id: 1, p: 0, dir: 0, kind: "组合资料", title: "E 签宝应用", text: "", note: "", tags: "", summary: "", src: "",
        files: [
          { key: "k1", name: "aes.txt", original: "aes.txt", size: 64, content: "AES_KEY=xxxx" },
          { key: "k2", name: "rsa.txt", original: "rsa.txt", size: 256, content: "-----BEGIN PUBLIC KEY-----" },
        ],
      },
      excerpt: "AES_KEY=xxxx\n-----BEGIN PUBLIC KEY-----",
    },
    {
      label: "营业执照哈希图",
      item: {
        id: 2, p: 0, dir: 0, kind: "图片", title: "172a82f3361e88af77492b6edab9f855.jpg", text: "", note: "", tags: "", summary: "", src: "",
        files: [{ key: "k3", name: "172a82f3361e88af77492b6edab9f855.jpg", original: "172a82f3361e88af77492b6edab9f855.jpg", size: 120000 }],
      },
      excerpt: "霍尔果斯华信大唐国际资本管理有限公司\n营业执照\n统一社会信用代码 91654004MA78XXXXXX\n法定代表人 张三",
    },
    {
      label: "中标通知书",
      item: {
        id: 3, p: 0, dir: 0, kind: "文件", title: "中标通知书(1)(1).pdf", text: "", note: "", tags: "", summary: "", src: "",
        files: [{ key: "k4", name: "中标通知书(1)(1).pdf", original: "中标通知书(1)(1).pdf", size: 200000 }],
      },
      excerpt: "",
    },
    {
      label: "采购合同模版",
      item: {
        id: 4, p: 0, dir: 0, kind: "文件", title: "毛棉籽采购（到场）合同模版1.xlsx", text: "", note: "", tags: "", summary: "", src: "",
        files: [{ key: "k5", name: "毛棉籽采购（到场）合同模版1.xlsx", original: "毛棉籽采购（到场）合同模版1.xlsx", size: 30000 }],
      },
      excerpt: "",
    },
    {
      label: "短信消息模板",
      item: {
        id: 5, p: 0, dir: 0, kind: "文件", title: "籽籽通短信消息模板.docx", text: "", note: "", tags: "", summary: "", src: "",
        files: [{ key: "k6", name: "籽籽通短信消息模板.docx", original: "籽籽通短信消息模板.docx", size: 20000 }],
      },
      excerpt: "",
    },
  ];

  // 5 真实样本 × 3 内置模板全部 5/5 good，零打平、零 17% 假分
  for (const tpl of templates.BUILTIN_TEMPLATES) {
    const slots = templates.resolveTemplateFolders(tpl.folders, [], 0);
    for (const sample of realSamples) {
      const cls = engine.classifySingleItem(sample.item, slots, null, sample.excerpt);
      assert.equal(cls.level, "good", `${tpl.id} 下「${sample.label}」应归类为 good，实际 ${cls.level} (${cls.why})`);
      assert.ok(cls.targetSlot, `${tpl.id} 下「${sample.label}」应有目标槽位`);
      assert.ok(cls.confidence >= 0.72, `${tpl.id} 下「${sample.label}」置信度应 >=0.72`);
    }

    // 零语义命中仅靠扩展名/图片先验必须归 none + confidence === 0（彻底消除 17% 假分）
    for (const zeroItem of [
      { id: 91, p: 0, dir: 0, kind: "文件", title: "未知文档xyz.pdf", files: [{ key: "z1", name: "未知文档xyz.pdf" }] },
      { id: 92, p: 0, dir: 0, kind: "图片", title: "abcdef1234567890.jpg", files: [{ key: "z2", name: "abcdef1234567890.jpg" }] },
      { id: 93, p: 0, dir: 0, kind: "文件", title: "foo.txt", files: [{ key: "z3", name: "foo.txt" }] },
    ]) {
      const zCls = engine.classifySingleItem(zeroItem, slots, null, "");
      assert.equal(zCls.level, "none");
      assert.equal(zCls.confidence, 0, `${tpl.id} 下无语义命中的 ${zeroItem.title} 必须归 0%，不得虚标 17%`);
      assert.match(zCls.why, /未命中关键词/);
    }
  }

  // recommendTemplates：纯软件产研项目推荐 software-lifecycle；全零命中回退 general-5
  const swDb = {
    projects: [{ n: "研发" }],
    folders: [],
    items: [
      { id: 1, p: 0, dir: 0, deleted: false, kind: "文件", title: "支付PRD需求.docx", files: [{ name: "支付PRD需求.docx" }] },
      { id: 2, p: 0, dir: 0, deleted: false, kind: "文件", title: "系统架构接口文档.md", files: [{ name: "系统架构接口文档.md" }] },
      { id: 3, p: 0, dir: 0, deleted: false, kind: "文件", title: "回归缺陷测试用例.xlsx", files: [{ name: "回归缺陷测试用例.xlsx" }] },
    ],
  };
  const swRec = engine.recommendTemplates(swDb, 0, templates.BUILTIN_TEMPLATES);
  assert.equal(swRec.recommendedId, "software-lifecycle");
  assert.equal(swRec.estimates.find((x) => x.id === "software-lifecycle").matched, 3);

  const emptyDb = {
    projects: [{ n: "杂项" }],
    folders: [],
    items: [
      { id: 1, p: 0, dir: 0, deleted: false, kind: "文件", title: "qwerty.bin", files: [{ name: "qwerty.bin" }] },
    ],
  };
  const fallbackRec = engine.recommendTemplates(emptyDb, 0, templates.BUILTIN_TEMPLATES);
  assert.equal(fallbackRec.recommendedId, "general-5");
});

test("B1-15：只读摘录上限 1500 字/12s 超时、受限并发=3 及乱码文件待确认态同步 OCR 可读标题", async (t) => {
  assert.equal(engine.MAX_EXCERPT_CHARS, 1500);
  assert.equal(engine.EXCERPT_TIMEOUT_MS, 12000);
  assert.equal(engine.EXTRACT_CONCURRENCY, 3);

  const root = await makeTempDir("org-conc-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lib = await Library.create(join(root, "lib"), "sec-conc");
  await lib.commit((db) => {
    db.projects.push({ n: "并发与乱码测试", k: 0 });
  });

  // 1) 6 份 PDF 文件验证只读摘录并发峰值 <= 3 且 > 1（真实并发提速）
  const createdTs = new Date(2026, 11, 28).getTime();
  for (let i = 0; i < 6; i++) {
    await addFileItem(lib, root, {
      name: `未知扫描件${i}.pdf`,
      content: `pdf-${i}`,
      created: createdTs,
    });
  }
  // 2) 乱码哈希图，OCR 提取出无关键词的纯地名标题（保持待确认态），验证「新展示标题」已同步为可读核心名（不含 .jpg）
  const hashImg = await addFileItem(lib, root, {
    name: "172a82f3361e88af77492b6edab9f855.jpg",
    content: "fake-jpg",
    created: createdTs,
  });

  let active = 0;
  let maxActive = 0;
  engine.clearSessionCache();
  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "software-lifecycle");
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: true,
    nowYear: 2026,
    readTextFn: async (f) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 35));
      active--;
      if (f.name.startsWith("172a82f3")) {
        return {
          parts: [{ source: "ocr", text: "新疆霍尔果斯园区现场实拍\n无特定业务词" }],
        };
      }
      return { parts: [{ source: "pdf", text: "普通正文".repeat(300) }] };
    },
  });

  assert.ok(maxActive >= 2 && maxActive <= 3, `受限并发峰值应在 [2, 3]，实际 ${maxActive}`);
  const hashPlan = plan.items.find((x) => x.id === hashImg.id);
  assert.equal(hashPlan.selected, false);
  assert.equal(hashPlan.level, "none");
  assert.equal(hashPlan.confidence, 0);
  assert.equal(hashPlan.afterTitle, "20261228_新疆霍尔果斯园区现场实拍");
  assert.equal(hashPlan.files[0].afterName, "20261228_新疆霍尔果斯园区现场实拍.jpg");
  assert.ok(hashPlan.renameParts && hashPlan.renameParts.fromContent === true);
});

test("B1-16（P1-2）：并发=3 摘录首批 3 个 verify 挂起期间 clearSessionCache/Abort 后，后 3 件零 verify 且缓存严格为 0", async (t) => {
  const root = await makeTempDir("org-p12-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lib = await Library.create(join(root, "lib"), "sec-p12");
  await lib.commit((db) => {
    db.projects.push({ n: "并发失效测试", k: 0 });
  });
  for (let i = 0; i < 6; i++) {
    await addFileItem(lib, root, { name: `doc_${i}.txt`, content: `内容_${i}` });
  }
  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "general-5");

  // 场景 A：挂起首批 3 个 verify，调用 clearSessionCache() 后放行 -> 后 3 件零 verify、缓存严格为 0
  engine.clearSessionCache();
  const origVerify = lib.verify.bind(lib);
  let verifyCallsA = 0;
  const gatesA = [];
  lib.verify = async (f) => {
    verifyCallsA++;
    if (verifyCallsA <= 3) {
      await new Promise((r) => gatesA.push(r));
    }
    return origVerify(f);
  };
  const planPromiseA = engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: true,
    extractConcurrency: 3,
  });
  for (let i = 0; i < 50 && gatesA.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(gatesA.length, 3, "首批应正好启动 3 个并发 verify");
  engine.clearSessionCache();
  while (gatesA.length) gatesA.shift()();
  await planPromiseA;
  assert.equal(verifyCallsA, 3, "clearSessionCache 后剩余 3 件绝不得继续 verify");
  assert.equal(engine.getSessionCacheSize(), 0, "clearSessionCache 后绝不得有任何陈旧回填写入缓存");

  // 场景 B：同挂起点触发 AbortController.abort() 后放行 -> 后 3 件零 verify、缓存严格为 0
  engine.clearSessionCache();
  let verifyCallsB = 0;
  const gatesB = [];
  lib.verify = async (f) => {
    verifyCallsB++;
    if (verifyCallsB <= 3) {
      await new Promise((r) => gatesB.push(r));
    }
    return origVerify(f);
  };
  const ctl = new AbortController();
  const planPromiseB = engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: true,
    extractConcurrency: 3,
    signal: ctl.signal,
  });
  for (let i = 0; i < 50 && gatesB.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(gatesB.length, 3);
  ctl.abort();
  while (gatesB.length) gatesB.shift()();
  await planPromiseB;
  assert.equal(verifyCallsB, 3, "abort 后剩余 3 件绝不得继续 verify");
  assert.equal(engine.getSessionCacheSize(), 0, "abort 后绝不得写入缓存");
  lib.verify = origVerify;

  // 静态核验 main.js organizePreviewOffline 传入可取消 signal 且生命周期清理调用 abort
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  assert.match(mainSrc, /signal:\s*planCtl\.signal/);
  assert.match(mainSrc, /abortOrganizePlan\(\)/);
});

test("B1-17（P2-1）：可读组合标题优先保留不被首附件密钥正文覆盖，且乱码首行提炼跳过敏感配置行", async (t) => {
  const root = await makeTempDir("org-p21-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lib = await Library.create(join(root, "lib"), "sec-p21");
  await lib.commit((db) => {
    db.projects.push({ n: "棉籽交易系统", k: 0 });
  });
  const createdTs = new Date(2026, 11, 30).getTime();

  // 1) 组合资料「E 签宝应用」含 aes.txt (AES-KEY=xxxx) 与 rsa.txt (-----BEGIN PUBLIC KEY-----)
  const comp = await addCompositeItem(lib, root, {
    title: "E 签宝应用",
    files: [
      { name: "aes.txt", content: "AES-KEY=super-secret-xxxx-9999\nAPP_SECRET=abcd1234" },
      { name: "rsa.txt", content: "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A" },
    ],
    created: createdTs,
  });

  // 2) 乱码哈希图，OCR 首行为敏感配置行、次行为可读公司名 -> 必须跳过密钥行取可读公司名
  const hashSecret = await addFileItem(lib, root, {
    name: "a1b2c3d4e5f6a7b8c9d0.jpg",
    content: "fake-jpg",
    created: createdTs,
  });

  const tpl = templates.BUILTIN_TEMPLATES.find((x) => x.id === "software-lifecycle");
  engine.clearSessionCache();
  const plan = await engine.planOfflineOrganize(lib, {
    projectIndex: 0,
    templateFolders: tpl.folders,
    extractContent: true,
    nowYear: 2026,
    readTextFn: async (f) => {
      if (f.name.endsWith(".jpg")) {
        return {
          parts: [
            {
              source: "ocr",
              text: "API_KEY=sk-1234567890abcdef\n-----BEGIN PRIVATE KEY-----\n霍尔果斯华信大唐国际资本管理有限公司\n营业执照",
            },
          ],
        };
      }
      return { parts: [] };
    },
  });

  const compPlan = plan.items.find((x) => x.id === comp.id);
  assert.equal(compPlan.selected, true);
  assert.match(compPlan.afterTitle, /E签宝应用/);
  assert.doesNotMatch(compPlan.afterTitle, /AES|KEY|xxxx|SECRET/i, "组合标题绝不得泄露首附件密钥正文");

  const hashPlan = plan.items.find((x) => x.id === hashSecret.id);
  assert.match(hashPlan.afterTitle, /霍尔果斯华信大唐国际资本管理有限公司/);
  assert.doesNotMatch(hashPlan.afterTitle, /API_KEY|sk-|PRIVATE/i, "乱码提炼绝不得采用密钥/配置行");

  // 直接校验 extractFirstHeading 跳过各类配置/密钥/PEM/随机串行
  assert.equal(
    engine.extractFirstHeading("TOKEN=abcdef1234567890\nPASSWORD: mysecret\n9f8e7d6c5b4a321098765432\n项目交付验收清单"),
    "项目交付验收清单",
  );
});

test("B1-18（P2-2）：OCR/提取暂时超时或报错绝不缓存为空，下次重试可立即成功识别并写入缓存", async (t) => {
  const root = await makeTempDir("org-p22-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const lib = await Library.create(join(root, "lib"), "sec-p22");
  await lib.commit((db) => {
    db.projects.push({ n: "超时重试", k: 0 });
  });
  const pdfItem = await addFileItem(lib, root, { name: "scan_01.pdf", content: "%PDF-1.4\n" });
  const f = pdfItem.files[0];

  // 1) 第一次模拟 15ms 超时（readText 返回 error）-> 不得缓存为空，缓存计数仍为 0
  engine.clearSessionCache();
  let calls = 0;
  const r1 = await engine.extractReadOnlySnippet(lib, f, {
    timeoutMs: 15,
    readTextFn: async (_f, _res, signal) => {
      calls++;
      await new Promise((resolve) => {
        const tm = setTimeout(resolve, 200);
        signal.addEventListener("abort", () => { clearTimeout(tm); resolve(); }, { once: true });
      });
      return { error: "识别已取消或超时" };
    },
  });
  assert.equal(calls, 1);
  assert.equal(r1.text, "");
  assert.equal(r1.transientError, true);
  assert.equal(engine.getSessionCacheSize(), 0, "超时失败绝不得缓存为空");

  // 2) 再测一次直接返回 error 对象 -> 依然不得写缓存
  const r2 = await engine.extractReadOnlySnippet(lib, f, {
    readTextFn: async () => {
      calls++;
      return { error: "系统文字识别失败" };
    },
  });
  assert.equal(calls, 2);
  assert.equal(r2.transientError, true);
  assert.equal(engine.getSessionCacheSize(), 0, "报错失败绝不得缓存为空");

  // 3) 第三次换正常读取器 -> 必须实际调用第 3 次，返回正文并写入缓存（size === 1）
  const r3 = await engine.extractReadOnlySnippet(lib, f, {
    readTextFn: async () => {
      calls++;
      return { parts: [{ source: "ocr", text: "中标通知书\n正式签署版" }] };
    },
  });
  assert.equal(calls, 3);
  assert.match(r3.text, /中标通知书/);
  assert.equal(r3.transientError, undefined);
  assert.equal(engine.getSessionCacheSize(), 1, "成功识别后应写入会话缓存");
});

test("B1-19（索引恢复 1）：refreshSettingsStatus 首载瞬态 2x450ms 重试、轮询态 3x600ms 连续退避防停刷与 clear 零泄漏", async () => {
  const rendererSrc = fssync.readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const sliceBetween = (src, a, b) => {
    const i = src.indexOf(a);
    const j = src.indexOf(b, i);
    assert(i >= 0 && j > i, `slice missing ${a}..${b}`);
    return src.slice(i, j);
  };
  const makeEnv = (responses) => {
    let idx = 0;
    const calls = [];
    const timers = new Map();
    let tid = 0;
    const scheduledDelays = [];
    const mkEl = (extra = {}) => ({
      textContent: "",
      innerHTML: "",
      className: "",
      hidden: false,
      isConnected: true,
      hasAttribute: () => false,
      querySelector: () => null,
      ...extra,
    });
    const els = {
      privacyStatus: mkEl(),
      privacyBadge: mkEl(),
      privacyActions: mkEl(),
      privacyDetailsBody: mkEl(),
      rollbackButton: mkEl({ hidden: true }),
      snapshotTime: mkEl({ hidden: true }),
    };
    const ctx = {
      $: (id) => els[id] || null,
      esc: (s) => String(s ?? ""),
      btn: (a, t) => `<button data-a="${a}">${t}</button>`,
      indexIssues: () => ({ summary: "" }),
      validProgress: (r) => Number.isSafeInteger(r.done) && r.done >= 0 && Number.isSafeInteger(r.total) && r.total >= r.done && Array.isArray(r.errors),
      updatingIndex: (r) => r?.reason === "index-updating",
      bindRebuildControl() {},
      revealRebuild() {},
      focusSettingsStatus() {},
      settingsForeground: () => true,
      document: { activeElement: null },
      checkingRollback: "正在核对",
      settingsView: null,
      accessToken: "tok-1",
      indexGeneration: 1,
      settings: { id: "lib-1", rev: 1, migration: null },
      device: { lib: { path: "/lib" } },
      page: "settings",
      switching: false,
      modal: "",
      stoppingHere: new Set(),
      retryingHere: new Set(),
      setTimeout: (fn, delay) => {
        const id = ++tid;
        scheduledDelays.push(delay);
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: (id) => { timers.delete(id); },
      call: async (cmd, arg) => {
        calls.push({ cmd, arg });
        const next = responses[Math.min(idx++, responses.length - 1)];
        return typeof next === "function" ? next() : next;
      },
    };
    vm.runInNewContext(
      sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
        "\n" +
        sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
        "\nthis.refreshSettingsStatus = refreshSettingsStatus;\nthis.getView = () => settingsView;\nthis.isTransientUnavailable = typeof isTransientUnavailable === 'function' ? isTransientUnavailable : null;",
      ctx,
    );
    const flushNextTimer = async () => {
      const first = timers.entries().next();
      assert(!first.done, "expected pending timer");
      const [id, entry] = first.value;
      timers.delete(id);
      await entry.fn();
    };
    return { ctx, els, calls, timers, scheduledDelays, flushNextTimer };
  };

  const transient = { awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 790528 };
  const working1 = { awaiting: false, failed: false, working: true, done: 1, total: 5, errors: [], paused: false, cache: "/tmp/c.sqlite", size: 790528 };
  const working2 = { awaiting: false, failed: false, working: true, done: 2, total: 5, errors: [], paused: false, cache: "/tmp/c.sqlite", size: 790528 };

  // 1) 首载 2 次瞬态失败后第 3 次恢复 -> 450ms 短退避，直接进入建立中不闪「暂不可用」
  const e1 = makeEnv([transient, transient, working1]);
  assert.equal(typeof e1.ctx.isTransientUnavailable, "function", "必须定义 isTransientUnavailable");
  assert.equal(e1.ctx.isTransientUnavailable(transient), true);
  assert.equal(e1.ctx.isTransientUnavailable({ ...transient, paused: true }), false);
  assert.equal(e1.ctx.isTransientUnavailable({ ...transient, residual: "err" }), false);
  const p1 = e1.ctx.refreshSettingsStatus();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(e1.scheduledDelays[0], 450);
  await e1.flushNextTimer();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(e1.scheduledDelays[1], 450);
  await e1.flushNextTimer();
  await p1;
  assert.equal(e1.els.privacyBadge.textContent, "建立中");
  assert.match(e1.els.privacyStatus.textContent, /1\/5/);
  e1.ctx.getView().clear();
  assert.equal(e1.timers.size, 0, "view.clear 必须彻底清理定时器");

  // 2) 轮询态（working=true）偶发 2 次瞬态 600ms 退避不掉回暂不可用，恢复即归零；随后连续 3 次瞬态才落回暂不可用并停轮询
  const e2 = makeEnv([working1, transient, transient, working2, transient, transient, transient]);
  await e2.ctx.refreshSettingsStatus();
  assert.equal(e2.els.privacyBadge.textContent, "建立中");
  assert.equal(e2.scheduledDelays.at(-1), 500);

  // 连续 2 次瞬态 -> 均保留「建立中」，间隔 600ms
  await e2.flushNextTimer();
  assert.equal(e2.els.privacyBadge.textContent, "建立中", "第 1 次瞬态绝不误切暂不可用");
  assert.equal(e2.scheduledDelays.at(-1), 600);
  await e2.flushNextTimer();
  assert.equal(e2.els.privacyBadge.textContent, "建立中", "第 2 次瞬态绝不误切暂不可用");
  assert.equal(e2.scheduledDelays.at(-1), 600);

  // 恢复 working2 -> 归零计数，进度推进至 2/5
  await e2.flushNextTimer();
  assert.equal(e2.els.privacyBadge.textContent, "建立中");
  assert.match(e2.els.privacyStatus.textContent, /2\/5/);

  // 随后连续 3 次瞬态 -> 前 2 次保持建立中(600ms)，第 3 次落回暂不可用且停止轮询
  await e2.flushNextTimer();
  assert.equal(e2.els.privacyBadge.textContent, "建立中");
  await e2.flushNextTimer();
  assert.equal(e2.els.privacyBadge.textContent, "建立中");
  await e2.flushNextTimer();
  assert.equal(e2.els.privacyBadge.textContent, "暂不可用");
  assert.match(e2.els.privacyDetailsBody.innerHTML, /772 KB/);
  assert.equal(e2.timers.size, 0, "连续 3 次瞬态失败后应停止轮询");
});

test("B1-20（索引恢复 2）：main.js 分离只读 organizePreviewOffline 与写锁 busy，并发 indexStatus 绝不误降级为 offline", async () => {
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const startIdx = mainSrc.indexOf("let queryPage = Symbol();");
  const endIdx = mainSrc.indexOf("/* BOOT_ERROR_HELPERS_START */");
  assert(startIdx > 0 && endIdx > startIdx);

  let releasePreview;
  const updatingReply = { reason: "index-updating", working: true, requestGeneration: 1, currentGeneration: 2, hits: [], errors: [] };
  const offlineFallback = { awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 790528 };
  const frame = { detached: false, frameToken: "ft-1", processId: 1, url: "file:///index.html" };
  const sender = { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false };
  const fakeEvent = { type: "frame", processId: 1, sender, senderFrame: frame };
  const owner = { root: "/lib", secret: "s", db: { id: "lib-1", rev: 1, items: [] } };

  const ctx = {
    win: { webContents: sender, isDestroyed: () => false },
    queryPage: Symbol("qp"),
    shellURL: "file:///index.html",
    inShell: () => true,
    currentSession: (s) => s === "sess-1",
    currentSender: () => true,
    ensure: (ok, m) => { if (!ok) throw Error(m || "err"); },
    message: (e) => e.message,
    sessionError: "session-err",
    config: "/cfg",
    lib: owner,
    dirty: false,
    busy: false,
    cancelled: false,
    closing: false,
    switchingLibrary: false,
    accessToken: "sess-1",
    handoffs: new Map(),
    randomUUID: () => "uuid-1",
    hash: () => "h",
    guard: { orderTurn: async () => {}, requireOrder() {}, registration: () => ({ rev: 1, digest: "h" }) },
    protection: { update: () => async () => {} },
    models: { cancel() {} },
    content: {
      lib: owner,
      publishing: true,
      publicationSession: () => true,
      starting: null,
      worker: { alive: true },
      live: null,
      closing: false,
      interruptedRetry: null,
      paths: () => ({ id: "p1", stop: "/cfg/paused-p1", cache: "/tmp/c.sqlite" }),
      blocked: () => false,
      queryScope: () => ({ id: "scope-1" }),
      sameQuery: () => true,
      query: async () => updatingReply,
      consumeQuery: (d) => d,
      queryStatus: () => offlineFallback,
      coldReady: () => true,
      localMode: () => "managed",
      sync: async () => true,
      close: async () => {},
    },
    snapshotBinding: async () => null,
    snapshotInfo: () => null,
    snapshotWarning: "",
    dispatch: async (cmd) => {
      if (cmd === "organizePreviewOffline") {
        await new Promise((r) => { releasePreview = r; });
        return { items: [] };
      }
      return { ok: true };
    },
    ipcMain: { handle() {} },
    require: (id) => require(id.startsWith("./") ? join("..", id) : id),
    process,
    console,
    Symbol,
    Map,
    Set,
    Promise,
    Error,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    BigInt,
  };
  vm.runInNewContext(
    mainSrc.slice(mainSrc.indexOf("let organizePlanBusy") >= 0 ? mainSrc.indexOf("let organizePlanBusy") : mainSrc.indexOf("async function libraryRequest("), endIdx) +
      "\nthis.libraryRequest = libraryRequest;\nthis.getBusy = () => busy;",
    ctx,
  );

  // 1) 启动挂起的只读 organizePreviewOffline
  const pPreview = ctx.libraryRequest(fakeEvent, "organizePreviewOffline", { projectIndex: 0 }, "sess-1");
  await Promise.resolve(); await Promise.resolve();
  assert.equal(ctx.getBusy(), false, "只读 organizePreviewOffline 不应占用库写锁 busy");

  // 2) 并发只读 indexStatus 遇 index-updating 不得因 organizePreviewOffline 误降级成 offlineFallback
  const idxRes = await ctx.libraryRequest(fakeEvent, "indexStatus", undefined, "sess-1");
  assert.equal(idxRes.data?.reason, "index-updating", "并发 indexStatus 应保留 index-updating 而非降级成 offline");

  // 3) 并发写命令与重叠 organizePreviewOffline 仍保持互斥
  const writeRes = await ctx.libraryRequest(fakeEvent, "fav", { id: 1 }, "sess-1");
  assert.match(writeRes.error || "", /请等待当前任务结束/);
  const dupPlan = await ctx.libraryRequest(fakeEvent, "organizePreviewOffline", { projectIndex: 0 }, "sess-1");
  assert.match(dupPlan.error || "", /请等待当前任务结束/);

  releasePreview();
  const prevRes = await pPreview;
  assert.deepEqual(prevRes.data, { items: [] });
});

test("B1-21（索引恢复 3）：显式「重新核对」传 {recover:true} 按需安全自愈（全门禁放行/任一门禁阻断均不绕过）与非静默同步诊断", async () => {
  const rendererSrc = fssync.readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  assert.match(rendererSrc, /case "refreshIndexStatus":[\s\S]{0,120}refreshSettingsStatus\(\{\s*recover:\s*true\s*\}\)/, "refreshIndexStatus 必须向 refreshSettingsStatus 传递 { recover: true }");

  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const endIdx = mainSrc.indexOf("/* BOOT_ERROR_HELPERS_START */");
  const sliceStart = mainSrc.indexOf("let organizePlanBusy") >= 0 ? mainSrc.indexOf("let organizePlanBusy") : mainSrc.indexOf("async function libraryRequest(");

  const runRecoverCase = async ({ blocked = false, coldReady = true, localMode = "managed", requireOrderFail = false, busyVal = false, workerInit = null }) => {
    let syncCalls = 0;
    let worker = workerInit;
    const frame = { detached: false, frameToken: "ft-1", processId: 1, url: "file:///index.html" };
    const sender = { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false };
    const fakeEvent = { type: "frame", processId: 1, sender, senderFrame: frame };
    const owner = { root: "/lib", secret: "s", db: { id: "lib-1", rev: 1, items: [] } };
    const ctx = {
      win: { webContents: sender, isDestroyed: () => false },
      queryPage: Symbol("qp"),
      inShell: () => true,
      currentSession: (s) => s === "sess-1",
      currentSender: () => true,
      ensure: (ok, m) => { if (!ok) throw Error(m || "err"); },
      message: (e) => e.message,
      sessionError: "session-err",
      config: "/cfg",
      lib: owner,
      dirty: false,
      busy: busyVal,
      cancelled: false,
      closing: false,
      switchingLibrary: false,
      accessToken: "sess-1",
      handoffs: new Map(),
      guard: {
        orderTurn: async () => {},
        requireOrder() { if (requireOrderFail) throw Error("no-order"); },
      },
      content: {
        lib: owner,
        publishing: true,
        publicationSession: () => true,
        starting: null,
        get worker() { return worker; },
        live: null,
        closing: false,
        interruptedRetry: null,
        paths: () => ({ id: "p1", stop: "/cfg/paused-p1", cache: "/tmp/c.sqlite" }),
        blocked: () => blocked,
        coldReady: () => coldReady,
        localMode: () => localMode,
        sync: async () => { syncCalls++; worker = { alive: true }; return true; },
        close: async () => { worker = null; },
        queryScope: () => ({ w: worker }),
        sameQuery: (sc) => sc.w === worker,
        query: async () => worker
          ? { awaiting: false, failed: false, working: false, done: 5, total: 5, errors: [], paused: false, cache: "/tmp/c.sqlite", size: 790528 }
          : { awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 790528 },
        consumeQuery: (d) => d,
        queryStatus: () => ({ awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: blocked, cache: "/tmp/c.sqlite", size: 790528 }),
      },
      snapshotBinding: async () => null,
      snapshotInfo: () => null,
      snapshotWarning: "",
      sanitizeBootReason: (e) => String(e?.message || ""),
      process,
      Symbol, Map, Set, Promise, Error, Object, Array, Number, String, Boolean, JSON, BigInt,
    };
    vm.runInNewContext(mainSrc.slice(sliceStart, endIdx) + "\nthis.libraryRequest = libraryRequest;", ctx);
    const res = await ctx.libraryRequest(fakeEvent, "indexStatus", { recover: true }, "sess-1");
    return { syncCalls, res };
  };

  // 全门禁满足 + 无 worker -> 按需安全补拉一次 content.sync 并返回已就绪状态
  const ok = await runRecoverCase({});
  assert.equal(ok.syncCalls, 1, "满足全部冻结门禁时显式 recover 应补拉 1 次 content.sync");
  assert.equal(ok.res.data.failed, false);
  assert.equal(ok.res.data.done, 5);

  // 任一安全门禁不满足（paused/blocked、coldReady=false、ordinary、untracked、requireOrder 失败、busy=true）均严禁调用 sync
  for (const [label, opts] of [
    ["blocked/paused", { blocked: true }],
    ["coldReady=false", { coldReady: false }],
    ["ordinary", { localMode: "ordinary" }],
    ["untracked", { localMode: "untracked" }],
    ["requireOrderFail", { requireOrderFail: true }],
    ["busy", { busyVal: true }],
  ]) {
    const r = await runRecoverCase(opts);
    assert.equal(r.syncCalls, 0, `门禁 ${label} 不满足时严禁触发 content.sync`);
  }
});

test("B1-22（索引恢复 4）：closeWithIntent 收尾失败弹窗提供双按钮（默认保留窗口，显式选择次按钮保留隔离现场后退出）", async () => {
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const startIdx = mainSrc.indexOf("let closing = false,");
  const endIdx = mainSrc.indexOf("const userRebuild =");
  assert(startIdx > 0 && endIdx > startIdx);

  const runCloseCase = async (responseVal) => {
    let exits = 0;
    let shownOpts = null;
    const done = Promise.withResolvers();
    const ctx = {
      content: { closeFailure: false, live: { active: true }, closing: false, temporaryJobs: new Set() },
      handoffs: new Map([["k", {}]]),
      busy: false,
      models: { cancel() {} },
      abortOrganizePlan() {},
      organizeEngine: { clearSessionCache() {} },
      finishClears: async () => { throw Error("卷已断开"); },
      win: { isDestroyed: () => false, close: () => { exits++; done.resolve(); } },
      app: { quit: () => { exits++; done.resolve(); } },
      dialog: {
        showMessageBox: async (opts) => {
          shownOpts = opts;
          queueMicrotask(() => { if (responseVal !== 1) done.resolve(); });
          return { response: responseVal };
        },
      },
      Promise, Error,
    };
    vm.runInNewContext(mainSrc.slice(startIdx, endIdx) + "\nthis.closeWithIntent = closeWithIntent;\nthis.getAllowClose = () => allowClose;", ctx);
    ctx.closeWithIntent({ preventDefault() {} });
    await done.promise;
    await new Promise((r) => setTimeout(r, 10));
    return { exits, shownOpts, allowClose: ctx.getAllowClose(), handoffsSize: ctx.handoffs.size };
  };

  // 默认按钮 0（保留窗口）：不关闭窗口
  const c0 = await runCloseCase(0);
  assert.deepEqual(Array.from(c0.shownOpts.buttons), ["保留窗口", "仍要退出（保留隔离现场）"]);
  assert.equal(c0.shownOpts.defaultId, 0);
  assert.equal(c0.shownOpts.cancelId, 0);
  assert.equal(c0.exits, 0);
  assert.equal(c0.allowClose, false);
  assert.equal(c0.handoffsSize, 1);

  // 次按钮 1（仍要退出，保留隔离现场）：允许关窗且不清空隔离现场
  const c1 = await runCloseCase(1);
  assert.equal(c1.exits, 1);
  assert.equal(c1.allowClose, true);
  assert.equal(c1.handoffsSize, 1);
});

// ============================================================
// 13. R2 盲审闭环：P1-1 严格白名单诊断日志 / P1-2 退出决策锁与代次 / P2-1 单飞轮询与全量定时器清理
// ============================================================

test("B1-23（R2 P1-1）：两处同步失败 stderr 日志严格走白名单分类与安全错误码，绝不泄露空格路径或 token 键值", async () => {
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const endIdx = mainSrc.indexOf("/* BOOT_ERROR_HELPERS_START */");
  const sliceStart = mainSrc.indexOf("let organizePlanBusy");
  assert(sliceStart > 0 && endIdx > sliceStart);

  // 断言两处新增同步失败 stderr 路径严禁调用 sanitizeBootReason
  const reqSlice = mainSrc.slice(sliceStart, endIdx);
  assert.equal(
    reqSlice.includes("sanitizeBootReason"),
    false,
    "libraryRequest 两处同步失败诊断日志严禁复用 sanitizeBootReason",
  );

  const syntheticMsg = "EIO: open /Example/Local Folder/Research Notes.txt token=DEMO_ONLY";
  const makeErrWithCode = () => {
    const e = new Error(syntheticMsg);
    e.code = "EIO";
    e.path = "/Example/Local Folder/Research Notes.txt";
    return e;
  };
  const makeErrNoCode = () => new Error(syntheticMsg);
  const makeErrBadCode = () => {
    const e = new Error(syntheticMsg);
    e.code = "TOKEN_DEMO_ONLY";
    return e;
  };

  const runSite = async (site, errFactory) => {
    const stderrChunks = [];
    const frame = { detached: false, frameToken: "ft-p11", processId: 1, url: "file:///index.html" };
    const sender = { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false };
    const fakeEvent = { type: "frame", processId: 1, sender, senderFrame: frame };
    const owner = { root: "/lib", secret: "s", db: { id: "lib-1", rev: 1, items: [] } };
    let closeCalls = 0;
    const ctx = {
      win: { webContents: sender, isDestroyed: () => false },
      queryPage: Symbol("qp"),
      inShell: () => true,
      currentSession: (s) => s === "sess-p11",
      currentSender: () => true,
      ensure: (ok, m) => { if (!ok) throw Error(m || "err"); },
      message: (e) => e.message,
      sessionError: "session-err",
      config: "/cfg",
      lib: owner,
      dirty: false,
      busy: false,
      cancelled: false,
      closing: false,
      switchingLibrary: false,
      accessToken: "sess-p11",
      handoffs: new Map(),
      randomUUID: () => "uuid-p11",
      hash: () => "h",
      guard: {
        orderTurn: async () => {},
        requireOrder() {},
        registration: () => ({ rev: 1, digest: "h" }),
      },
      protection: {
        update: () => () => {},
      },
      models: { cancel() {} },
      content: {
        lib: owner,
        publishing: true,
        publicationSession: () => true,
        starting: null,
        worker: null,
        live: null,
        closing: false,
        interruptedRetry: null,
        paths: () => ({ id: "p1", stop: "/cfg/paused-p1", cache: "/tmp/c.sqlite" }),
        blocked: () => false,
        coldReady: () => true,
        localMode: () => "managed",
        sync: async () => { throw errFactory(); },
        close: async () => { closeCalls++; },
        queryScope: () => ({ s: 1 }),
        sameQuery: () => true,
        query: async () => ({ awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 0 }),
        consumeQuery: (d) => d,
        queryStatus: () => ({ awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 0 }),
      },
      dispatch: async () => ({ ok: true, id: 1, rev: 2, items: [] }),
      snapshotBinding: async () => null,
      snapshotInfo: () => null,
      snapshotWarning: "",
      process: {
        hrtime: process.hrtime,
        stderr: { write: (s) => { stderrChunks.push(String(s)); return true; } },
      },
      Symbol, Map, Set, Promise, Error, Object, Array, Number, String, Boolean, JSON, BigInt, RegExp,
    };
    vm.runInNewContext(reqSlice + "\nthis.libraryRequest = libraryRequest;", ctx);
    if (site === "recover") {
      await ctx.libraryRequest(fakeEvent, "indexStatus", { recover: true }, "sess-p11");
    } else {
      await ctx.libraryRequest(fakeEvent, "fav", { id: 1 }, "sess-p11");
    }
    return { stderr: stderrChunks.join(""), closeCalls };
  };

  for (const site of ["recover", "finally"]) {
    const withCode = await runSite(site, makeErrWithCode);
    assert.ok(withCode.stderr.includes("[拾页索引]"), `${site}(withCode) 必须输出诊断行`);
    assert.ok(withCode.stderr.includes("EIO"), `${site}(withCode) 应包含白名单错误码 EIO`);
    assert.equal(withCode.closeCalls, 1, `${site}(withCode) 同步失败后必须保持 fail-closed 关闭`);
    for (const forbidden of ["Folder", "Notes", "token", "DEMO_ONLY", "Example", "Research", "/"]) {
      assert.equal(withCode.stderr.includes(forbidden), false, `${site}(withCode) stderr 绝不可泄露 ${forbidden}: ${withCode.stderr}`);
    }

    const noCode = await runSite(site, makeErrNoCode);
    assert.ok(noCode.stderr.includes("[拾页索引]"), `${site}(noCode) 必须输出诊断行`);
    assert.equal(noCode.stderr.includes("EIO"), false, `${site}(noCode) 无有效 err.code 时绝不可从自由文本解析错误码`);
    assert.equal(noCode.closeCalls, 1, `${site}(noCode) 同步失败后必须保持 fail-closed 关闭`);
    for (const forbidden of ["Folder", "Notes", "token", "DEMO_ONLY", "Example", "Research", "/"]) {
      assert.equal(noCode.stderr.includes(forbidden), false, `${site}(noCode) stderr 绝不可泄露 ${forbidden}: ${noCode.stderr}`);
    }

    const badCode = await runSite(site, makeErrBadCode);
    assert.ok(badCode.stderr.includes("[拾页索引]"), `${site}(badCode) 必须输出诊断行`);
    for (const forbidden of ["TOKEN_DEMO_ONLY", "DEMO_ONLY", "Folder", "Notes", "token", "/"]) {
      assert.equal(badCode.stderr.includes(forbidden), false, `${site}(badCode) 非白名单 err.code 绝不可进入 stderr: ${badCode.stderr}`);
    }
  }
});

test("B1-24（R2 P1-2）：隔离退出确认单一决策锁与状态代次绑定——状态漂移废弃旧确认、新活动库走正常退租、未变时正常退出", async () => {
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const startIdx = mainSrc.indexOf("let closing = false,");
  const endIdx = mainSrc.indexOf("const userRebuild =");
  assert(startIdx > 0 && endIdx > startIdx);

  const makeHarness = ({ finishClearsImpl }) => {
    let exits = 0;
    let dialogCalls = 0;
    let dirtyPrompts = 0;
    const pendingDialogs = [];
    const liveA = { id: "live-A" };
    const ctx = {
      content: { closeFailure: true, live: liveA, closing: false, temporaryJobs: new Set() },
      handoffs: new Map([["stop-A", {}]]),
      lib: { root: "/lib-A", db: { id: "A", rev: 1 } },
      accessToken: "sess-A",
      busy: false,
      dirty: false,
      models: { cancel() {} },
      abortOrganizePlan() {},
      organizeEngine: { clearSessionCache() {} },
      finishClears: finishClearsImpl,
      win: { isDestroyed: () => false, close: () => { exits++; } },
      app: { quit: () => { exits++; } },
      dialog: {
        showMessageBox: () => {
          dialogCalls++;
          const d = Promise.withResolvers();
          pendingDialogs.push(d);
          return d.promise;
        },
        showMessageBoxSync: () => {
          dirtyPrompts++;
          return 0;
        },
      },
      Promise, Error,
    };
    vm.runInNewContext(
      mainSrc.slice(startIdx, endIdx) +
        "\nthis.closeWithIntent = closeWithIntent;" +
        "\nthis.getAllowClose = () => allowClose;" +
        "\nthis.getClosing = () => closing;" +
        "\nthis.bumpQuitDecision = typeof bumpQuitDecision === 'function' ? bumpQuitDecision : null;",
      ctx,
    );
    return {
      ctx,
      pendingDialogs,
      getExits: () => exits,
      getDialogCalls: () => dialogCalls,
      getDirtyPrompts: () => dirtyPrompts,
    };
  };

  // ① 挂起对话框期间环境变为 busy=true、dirty=true 并切换 live 后返回 response === 1 -> allowClose=false 且不得强关
  {
    let finishCalls = 0;
    const h = makeHarness({
      finishClearsImpl: async () => { finishCalls++; throw Error("卷已断开"); },
    });
    h.ctx.closeWithIntent({ preventDefault() {} });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.getDialogCalls(), 1);
    assert.equal(finishCalls, 1);

    // 对话框挂起期间，再次触发 closeWithIntent 必须被单一决策锁拦截，不得并发弹出第二个框
    h.ctx.closeWithIntent({ preventDefault() {} });
    await Promise.resolve();
    assert.equal(h.getDialogCalls(), 1, "单一退出决策锁应阻止并发弹出第二个隔离退出确认框");

    // 环境漂移：进入写入 busy=true、标脏 dirty=true、切换为新活动 liveB
    h.ctx.busy = true;
    h.ctx.dirty = true;
    h.ctx.content.live = { id: "live-B" };
    h.ctx.lib = { root: "/lib-B", db: { id: "B", rev: 1 } };
    h.ctx.accessToken = "sess-B";
    if (h.ctx.bumpQuitDecision) h.ctx.bumpQuitDecision();

    h.pendingDialogs[0].resolve({ response: 1 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.ctx.getAllowClose(), false, "环境变为 busy+dirty+新 live 后绝不可将 allowClose 置为 true");
    assert.equal(h.getExits(), 0, "不得绕过当前 busy/dirty/退租保护强关窗口");
    assert.equal(finishCalls, 1, "busy=true 时不得打断正在进行的工作重新调用 finishClears");
  }

  // ② 挂起对话框期间 busy=false 但切换 live 后返回 response === 1 -> 废弃旧确认并触发新 live 正常退租（finishClears 递增）
  {
    let finishCalls = 0;
    const h = makeHarness({
      finishClearsImpl: async () => {
        finishCalls++;
        if (finishCalls === 1) throw Error("旧库卷已断开");
        // 第二次针对新活动库正常退租并清理完成
        h.ctx.content.closeFailure = false;
        h.ctx.content.live = null;
        h.ctx.handoffs.clear();
      },
    });
    h.ctx.closeWithIntent({ preventDefault() {} });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.getDialogCalls(), 1);
    assert.equal(finishCalls, 1);

    // 切换为新活动 liveB，保持 busy=false、dirty=false
    h.ctx.content.live = { id: "live-B" };
    h.ctx.lib = { root: "/lib-B", db: { id: "B", rev: 1 } };
    h.ctx.accessToken = "sess-B";
    h.pendingDialogs[0].resolve({ response: 1 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(finishCalls, 2, "live 切换且 !busy 时必须废弃旧确认并对新活动库执行正常 finishClears 退租");
    assert.equal(h.ctx.getAllowClose(), true, "新活动库正常退租完成后方允许关闭");
    assert.equal(h.getExits(), 1);
  }

  // ③ 状态未变且仍隔离时返回 response === 1 -> 正常退出且零清理隔离标记/handoffs
  {
    const h = makeHarness({
      finishClearsImpl: async () => { throw Error("卷已断开"); },
    });
    h.ctx.closeWithIntent({ preventDefault() {} });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.getDialogCalls(), 1);
    h.pendingDialogs[0].resolve({ response: 1 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.ctx.getAllowClose(), true);
    assert.equal(h.getExits(), 1);
    assert.equal(h.ctx.handoffs.size, 1, "次按钮退出绝不可清理隔离标记或 handoffs");
    assert.equal(h.ctx.content.closeFailure, true);
  }

  // ④ response === 0 保持窗口打开
  {
    const h = makeHarness({
      finishClearsImpl: async () => { throw Error("卷已断开"); },
    });
    h.ctx.closeWithIntent({ preventDefault() {} });
    await Promise.resolve(); await Promise.resolve();
    h.pendingDialogs[0].resolve({ response: 0 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.ctx.getAllowClose(), false);
    assert.equal(h.getExits(), 0);
    assert.equal(h.ctx.handoffs.size, 1);
  }
});

test("B1-25（R2 P2-1）：设置页单飞轮询、全量计时器清理与每次等待后复查弹窗", async () => {
  const rendererSrc = fssync.readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const startFn = rendererSrc.indexOf("function fmtCacheSize(");
  const endFn = rendererSrc.indexOf("function settingsPage(");
  const startBuild = rendererSrc.indexOf("function buildPrivacyState(");
  const endClose = rendererSrc.indexOf("function options(");
  assert(startFn > 0 && endFn > startFn && startBuild > 0 && endClose > startBuild);

  const makeVirtualClockEnv = (responses) => {
    let now = 0;
    let tid = 0;
    let callIdx = 0;
    const calls = [];
    const timers = new Map();
    const mkEl = (extra = {}) => ({
      textContent: "",
      innerHTML: "",
      className: "",
      hidden: false,
      inert: false,
      isConnected: true,
      hasAttribute: () => false,
      querySelector: () => null,
      ...extra,
    });
    const nodes = {
      privacyStatus: mkEl(),
      privacyBadge: mkEl(),
      privacyActions: mkEl(),
      privacyDetailsBody: mkEl(),
      rollbackButton: mkEl({ hidden: true }),
      snapshotTime: mkEl({ hidden: true }),
      overlay: mkEl(),
      guard: mkEl(),
      body: { parentNode: { inert: false } },
      toast: mkEl(),
      side: mkEl(),
      head: mkEl(),
    };
    const ctx = {
      $: (id) => nodes[id] || mkEl(),
      esc: (s) => String(s ?? ""),
      ic: () => "",
      btn: (a, t) => `<button data-a="${a}">${t}</button>`,
      settingsView: undefined,
      accessToken: "tok-p21",
      indexGeneration: 1,
      settings: { id: "lib-p21", rev: 1, migration: null },
      device: { lib: { path: "/tmp/lib-p21" } },
      page: "settings",
      switching: false,
      modal: "",
      working: 0,
      draft: [],
      perFile: [],
      draftModel: null,
      rec: null,
      initialForm: "",
      plan: [],
      discarding: false,
      purgeIds: null,
      lookupTimer: null,
      searchOpener: null,
      rollbackSearch: null,
      document: { activeElement: null },
      checkingRollback: "正在核对",
      updatingIndex: (r) => r?.reason === "index-updating",
      stoppingHere: new Map(),
      retryingHere: new Map(),
      validProgress: (r) => Number.isSafeInteger(r?.done) && r.done >= 0 && Number.isSafeInteger(r?.total) && r.total >= r.done && Array.isArray(r?.errors),
      indexIssues: () => ({ summary: "" }),
      bindRebuildControl: () => {},
      settingsForeground: () => false,
      focusSettingsStatus: () => {},
      revealRebuild: () => {},
      clearRebuildMessage: () => {},
      stopAnalysis: () => {},
      stopProbe: () => {},
      desktop: { dirty: () => {} },
      URL: { revokeObjectURL: () => {} },
      call: async (cmd, arg) => {
        calls.push({ cmd, arg, at: now, modal: ctx.modal });
        if (cmd !== "indexStatus") return {};
        const next = responses[Math.min(callIdx++, responses.length - 1)];
        return typeof next === "function" ? next() : next;
      },
      setTimeout: (fn, delay) => {
        const id = ++tid;
        timers.set(id, { id, fn, delay, due: now + delay });
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      },
    };
    vm.runInNewContext(
      rendererSrc.slice(startFn, endFn) +
        "\n" +
        rendererSrc.slice(startBuild, endClose) +
        "\nthis.refreshSettingsStatus = refreshSettingsStatus;\nthis.closeDialog = closeDialog;",
      ctx,
    );
    const flushMicrotasks = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    const advanceBy = async (ms) => {
      const target = now + ms;
      while (true) {
        let nextEntry = null;
        for (const entry of timers.values()) {
          if (entry.due <= target && (!nextEntry || entry.due < nextEntry.due)) {
            nextEntry = entry;
          }
        }
        if (!nextEntry) break;
        now = nextEntry.due;
        timers.delete(nextEntry.id);
        nextEntry.fn();
        await flushMicrotasks();
      }
      now = target;
      await flushMicrotasks();
    };
    return { ctx, nodes, calls, timers, advanceBy, flushMicrotasks };
  };

  const working1 = { awaiting: false, failed: false, working: true, done: 1, total: 5, errors: [], paused: false, cache: "/c", size: 1024 };
  const updating = { reason: "index-updating", working: true, hits: [], errors: [] };
  const transient = { awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/c", size: 1024 };
  const ready = { awaiting: false, failed: false, working: false, done: 5, total: 5, errors: [], paused: false, cache: "/c", size: 4096 };

  // 路径 ①：working -> 500ms 收到 index-updating 进入 450ms 等待 -> 打开再关闭 models 触发 resumePoll
  // 断言：不重入叠加第二轮轮询，活跃计时器不重叠（<=1），view.clear() 后待执行计时器严格等于 0
  {
    const e = makeVirtualClockEnv([working1, updating, updating, ready]);
    await e.ctx.refreshSettingsStatus();
    assert.equal(e.nodes.privacyBadge.textContent, "建立中");
    assert.equal(e.timers.size, 1);

    // 推进 500ms 触发 poll -> 收到 index-updating 进入 450ms 等待
    await e.advanceBy(500);
    assert.equal(e.calls.length, 2);
    assert.equal(e.timers.size, 1, "进入 450ms index-updating 等待时应仅有 1 个待执行计时器");

    // 450ms 等待期间打开并立即关闭 models 弹窗，触发 closeDialog -> resumePoll
    e.ctx.modal = "models";
    e.ctx.closeDialog();
    await e.flushMicrotasks();
    assert.equal(e.calls.length, 2, "已有在途轮询等待时 resumePoll 绝不可重入叠加第二轮 indexStatus");
    assert.equal(e.timers.size, 1, "resumePoll 不得叠加出第二个活跃计时器");

    // view.clear() 必须彻底清零全部待执行计时器
    e.ctx.settingsView.clear();
    assert.equal(e.timers.size, 0, "view.clear() 后待执行计时器必须严格等于 0");
  }

  // 路径 ②：首载瞬态进入 450ms 等待期间打开 models -> 推进时钟过 450ms
  // 断言：弹窗开启期间绝不发第 2 次 indexStatus，关闭弹窗后单飞恢复并收敛至已开启
  {
    const e = makeVirtualClockEnv([transient, ready]);
    const pInit = e.ctx.refreshSettingsStatus();
    await e.flushMicrotasks();
    assert.equal(e.calls.length, 1);
    assert.equal(e.timers.size, 1);

    // 等待期间打开 models 弹窗
    e.ctx.modal = "models";
    await e.advanceBy(500);
    await pInit;
    assert.equal(e.calls.length, 1, "首载 450ms 等待期间弹窗打开时，计时结束后绝不可发出第 2 次 indexStatus");
    assert.equal(e.timers.size, 0, "首载等待因弹窗挂起后不应遗留无用计时器");

    // 关闭弹窗后单飞恢复并完成收敛
    e.ctx.closeDialog();
    await e.flushMicrotasks();
    assert.equal(e.calls.length, 2, "关闭 models 弹窗后应单飞恢复第 2 次 indexStatus");
    assert.equal(e.nodes.privacyBadge.textContent, "已开启");
    assert.equal(e.timers.size, 0);
  }
});

test("B1-26（R3 P1-1 收口）：formatIndexSyncDiagnostic 仅放行固定已知错误码精确集合，严禁放行 EXAMPLE/ERR_DEMO_ONLY/SQLITE_DEMO_ONLY/带空格 EIO", async () => {
  const mainSrc = fssync.readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const endIdx = mainSrc.indexOf("/* BOOT_ERROR_HELPERS_START */");
  const sliceStart = mainSrc.indexOf("let organizePlanBusy");
  assert(sliceStart > 0 && endIdx > sliceStart);
  const reqSlice = mainSrc.slice(sliceStart, endIdx);

  const runSite = async (site, errFactory) => {
    const stderrChunks = [];
    const frame = { detached: false, frameToken: "ft-r3", processId: 1, url: "file:///index.html" };
    const sender = { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false };
    const fakeEvent = { type: "frame", processId: 1, sender, senderFrame: frame };
    const owner = { root: "/lib", secret: "s", db: { id: "lib-1", rev: 1, items: [] } };
    let closeCalls = 0;
    const ctx = {
      win: { webContents: sender, isDestroyed: () => false },
      queryPage: Symbol("qp"),
      inShell: () => true,
      currentSession: (s) => s === "sess-r3",
      currentSender: () => true,
      ensure: (ok, m) => { if (!ok) throw Error(m || "err"); },
      message: (e) => e.message,
      sessionError: "session-err",
      config: "/cfg",
      lib: owner,
      dirty: false,
      busy: false,
      cancelled: false,
      closing: false,
      switchingLibrary: false,
      accessToken: "sess-r3",
      handoffs: new Map(),
      randomUUID: () => "uuid-r3",
      hash: () => "h",
      guard: {
        orderTurn: async () => {},
        requireOrder() {},
        registration: () => ({ rev: 1, digest: "h" }),
      },
      protection: {
        update: () => () => {},
      },
      models: { cancel() {} },
      content: {
        lib: owner,
        publishing: true,
        publicationSession: () => true,
        starting: null,
        worker: null,
        live: null,
        closing: false,
        interruptedRetry: null,
        paths: () => ({ id: "p1", stop: "/cfg/paused-p1", cache: "/tmp/c.sqlite" }),
        blocked: () => false,
        coldReady: () => true,
        localMode: () => "managed",
        sync: async () => { throw errFactory(); },
        close: async () => { closeCalls++; },
        queryScope: () => ({ s: 1 }),
        sameQuery: () => true,
        query: async () => ({ awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 0 }),
        consumeQuery: (d) => d,
        queryStatus: () => ({ awaiting: false, failed: true, done: 0, total: 0, errors: [], hits: [], paused: false, cache: "/tmp/c.sqlite", size: 0 }),
      },
      dispatch: async () => ({ ok: true, id: 1, rev: 2, items: [] }),
      snapshotBinding: async () => null,
      snapshotInfo: () => null,
      snapshotWarning: "",
      process: {
        hrtime: process.hrtime,
        stderr: { write: (s) => { stderrChunks.push(String(s)); return true; } },
      },
      Symbol, Map, Set, Promise, Error, Object, Array, Number, String, Boolean, JSON, BigInt, RegExp,
    };
    vm.runInNewContext(reqSlice + "\nthis.libraryRequest = libraryRequest;", ctx);
    if (site === "recover") {
      await ctx.libraryRequest(fakeEvent, "indexStatus", { recover: true }, "sess-r3");
    } else {
      await ctx.libraryRequest(fakeEvent, "fav", { id: 1 }, "sess-r3");
    }
    return { stderr: stderrChunks.join(""), closeCalls };
  };

  const unknownCodes = ["EXAMPLE", "ERR_DEMO_ONLY", "SQLITE_DEMO_ONLY", " EIO ", "TOKEN_DEMO_ONLY", 123];
  for (const site of ["recover", "finally"]) {
    const prefix = site === "recover" ? "[拾页索引] 核对续建未完成：" : "[拾页索引] 后台同步未完成：";
    for (const badCode of unknownCodes) {
      const r = await runSite(site, () => {
        const e = new Error("synthetic failure");
        e.code = badCode;
        return e;
      });
      assert.equal(r.closeCalls, 1);
      assert.equal(r.stderr, `${prefix}索引同步失败\n`, `${site} 对未知码 ${JSON.stringify(badCode)} 必须仅输出固定分类，实际: ${r.stderr}`);
      for (const forbidden of ["EXAMPLE", "ERR_DEMO_ONLY", "SQLITE_DEMO_ONLY", "TOKEN_DEMO_ONLY", "EIO", "（", "）", "文件系统读写异常"]) {
        assert.equal(r.stderr.includes(forbidden), false, `${site} 对未知码 ${JSON.stringify(badCode)} 绝不可输出 ${forbidden}: ${r.stderr}`);
      }
    }

    // 未知码叠加内部守卫分类时仅输出内部守卫分类，绝不带括号未知码
    const guardCase = await runSite(site, () => {
      const e = new Error("清理登记未确认");
      e.code = "EXAMPLE";
      return e;
    });
    assert.equal(guardCase.stderr, `${prefix}索引交接待核对\n`);
    assert.equal(guardCase.stderr.includes("EXAMPLE"), false);

    // 合法 POSIX 错误码 EIO
    const validPosix = await runSite(site, () => {
      const e = new Error("open /Users/Secret Folder/doc.txt");
      e.code = "EIO";
      return e;
    });
    assert.equal(validPosix.stderr, `${prefix}文件系统读写异常（EIO）\n`);

    // 合法 SQLite 错误码 SQLITE_BUSY
    const validSqlite = await runSite(site, () => {
      const e = new Error("database is locked /Users/Secret Folder/content.sqlite");
      e.code = "SQLITE_BUSY";
      return e;
    });
    assert.ok(validSqlite.stderr.includes("SQLITE_BUSY"), `${site} 合法 SQLITE_BUSY 必须输出`);
    assert.equal(validSqlite.stderr.includes("Secret"), false);
    assert.equal(validSqlite.stderr.includes("/"), false);

    // 合法 Node 错误码 ERR_OPERATION_ABORTED
    const validNode = await runSite(site, () => {
      const e = new Error("aborted");
      e.code = "ERR_OPERATION_ABORTED";
      return e;
    });
    assert.ok(validNode.stderr.includes("ERR_OPERATION_ABORTED"));
  }
});
