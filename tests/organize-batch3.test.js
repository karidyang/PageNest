"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const organizeUi = require("../organize-ui");
const root = path.resolve(__dirname, "..");

function loadBrowserWizard(overrides = {}) {
  const src = fs.readFileSync(path.join(root, "organize-ui.js"), "utf8");
  const dialogs = [];
  const toasts = [];
  const calls = [];
  const modelCalls = [];
  const nodes = {
    overlay: { innerHTML: "", inert: false, querySelector: () => null, querySelectorAll: () => [] },
    guard: { innerHTML: "" },
    orgScroll: { scrollTop: 0 },
  };
  const sandbox = {
    window: null,
    console,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    JSON,
    TextEncoder,
    $: (id) => nodes[id] || null,
    esc: (v) =>
      String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;"),
    i: (n) => `<i data-i="${n}"></i>`,
    openDialog: (kind, title, html, wide) => {
      dialogs.push({ kind, title, html, wide });
      nodes.overlay.innerHTML = html;
      sandbox.modal = kind;
    },
    closeDialog: () => {
      sandbox.modal = "";
      nodes.overlay.innerHTML = "";
    },
    msg: (text, cmd, fn) => toasts.push({ text, cmd, fn }),
    render: () => {},
    go: () => {},
    sync: (db) => {
      sandbox.settings = db;
      sandbox.items = db.items || sandbox.items;
      sandbox.folders = db.folders || sandbox.folders;
    },
    lookup: () => {},
    pathName: (p, d) => (d ? `项目${p} / 目录${d}` : `项目${p}`),
    providerLabel: () => "Ollama · demo",
    projectId: () => 1,
    projects: [{ n: "默认" }, { n: "测试项目<script>alert(1)</script>" }],
    folders: [{ id: 10, p: 1, parent: 0, n: "01_合同" }],
    items: [
      {
        id: 1,
        p: 1,
        dir: 0,
        deleted: false,
        title: '合同<img src=x onerror="alert(1)">',
        created: Date.UTC(2025, 5, 15),
        files: [
          { key: "k1", name: "20250615_合同.pdf", original: "20250615_合同.pdf", size: 100 },
        ],
      },
      {
        id: 2,
        p: 1,
        dir: 0,
        deleted: false,
        title: "组合申报包",
        created: Date.UTC(2025, 5, 16),
        files: [
          { key: "k2a", name: "主稿.docx", original: "主稿.docx", size: 100 },
          { key: "k2b", name: "附图.jpg", original: "附图.jpg", size: 200 },
        ],
      },
    ],
    settings: { id: "lib-ui", rev: 1, undo: null },
    modelSettings: { mode: "ollama", ollama: { url: "http://127.0.0.1:11434", model: "demo" } },
    accessToken: "sess-1",
    here: 0,
    modal: "",
    call: async (cmd, arg) => {
      calls.push({ cmd, arg });
      if (cmd === "organizeTemplatesList") {
        return {
          builtin: [
            {
              id: "general-5",
              name: "通用五段式编号模板",
              description: "通用",
              folders: [{ name: "01_立项与商务", shortLabel: "立项商务" }],
            },
          ],
          custom: [
            {
              id: "custom-1",
              name: '自定义<svg onload=alert(1)>',
              description: "desc",
              folders: [{ name: "01_目录A", shortLabel: "目录A" }],
            },
          ],
          warning: "",
        };
      }
      if (cmd === "organizePreviewOffline") {
        return {
          projectIndex: 1,
          slots: [
            { slotId: "tpl:0", name: "01_立项与商务", shortLabel: "立项商务", existingFolderId: null, willCreate: true },
          ],
          foldersToCreate: [{ slotId: "tpl:0", name: "01_立项与商务", parentSlotId: null, parentExistingFolderId: 0 }],
          items: [
            {
              id: 1,
              moveRev: 0,
              kind: "文件",
              isComposite: false,
              selected: true,
              level: "good",
              confidence: 0.9,
              why: '离线规则 · 文件名含「合同<script>」',
              candidates: [],
              beforeP: 1,
              beforeDir: 0,
              targetP: 1,
              targetDir: 0,
              targetSlotId: "tpl:0",
              targetFolderName: "01_立项与商务",
              willCreateFolder: true,
              beforeTitle: '合同<img src=x onerror="alert(1)">',
              afterTitle: "20250615_立项商务_合同",
              files: [
                {
                  key: "k1",
                  beforeName: "20250615_合同.pdf",
                  afterName: "20250615_立项商务_合同.pdf",
                  willRename: true,
                  blockedByPending: false,
                },
              ],
            },
            {
              id: 2,
              moveRev: 0,
              kind: "组合资料",
              isComposite: true,
              selected: false,
              level: "none",
              confidence: 0.2,
              why: "离线规则 · 线索不足",
              candidates: [],
              beforeP: 1,
              beforeDir: 0,
              targetP: 1,
              targetDir: 0,
              targetSlotId: null,
              targetFolderName: "",
              willCreateFolder: false,
              beforeTitle: "组合申报包",
              afterTitle: "组合申报包",
              files: [
                { key: "k2a", beforeName: "主稿.docx", afterName: "主稿.docx", willRename: false, blockedByPending: false },
                { key: "k2b", beforeName: "附图.jpg", afterName: "附图.jpg", willRename: false, blockedByPending: false },
              ],
            },
          ],
        };
      }
      if (cmd === "autoOrganizeApply") {
        return {
          batch: "b-1",
          movedCount: 1,
          renamedCount: 1,
          createdFolders: [{ id: 20, name: "01_立项与商务" }],
          db: {
            id: "lib-ui",
            rev: 2,
            items: sandbox.items,
            folders: [...sandbox.folders, { id: 20, p: 1, parent: 0, n: "01_立项与商务" }],
            undo: {
              kind: "auto-organize",
              batch: "b-1",
              at: Date.now(),
              count: 1,
              organize: { templateName: "通用五段式编号模板", createdFolders: [{ id: 20, name: "01_立项与商务" }] },
            },
          },
        };
      }
      if (cmd === "autoOrganizeUndo") {
        return {
          restoredCount: 1,
          skipped: [{ id: 2, title: "<b>已改</b>", reason: "资料正文/标题已被二次编辑" }],
          removedFolders: [{ id: 20, name: "01_立项与商务" }],
          keptFolders: [{ id: 21, name: "02_非空<script>", reason: "目录内仍有 1 条资料" }],
          db: { id: "lib-ui", rev: 3, items: sandbox.items, folders: sandbox.folders, undo: null },
        };
      }
      return {};
    },
    modelCall: async (cmd, arg) => {
      modelCalls.push({ cmd, arg });
      if (cmd === "organizeAiTreePreview") {
        return {
          itemCount: 2,
          excerptCount: 0,
          excerptChars: 0,
          payloadJson: '{"projectName":"测试<script>"}',
          payloadDigest: "a".repeat(64),
          confirmToken: "tok-tree-1",
          existingFolders: [{ id: 10, name: "01_合同" }],
        };
      }
      if (cmd === "organizeAiTreeRun") {
        return {
          folders: [
            { name: "01_合同", shortLabel: "合同", reuseFolderId: 10, reason: "复用" },
            { name: "02_申报", shortLabel: "申报", reuseFolderId: null, reason: "新建" },
          ],
        };
      }
      return {};
    },
    ...overrides,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox);
  return { sandbox, dialogs, toasts, calls, modelCalls, nodes };
}

test("B3-1：扩展名锁定编辑、safeName 拦截、UTF-8 180B 上限及 A↔B 互换无误报校验", () => {
  assert.deepEqual(organizeUi.splitLockedExt("Report.PDF"), { stem: "Report", ext: ".pdf" });
  assert.deepEqual(organizeUi.splitLockedExt("无扩展名文件"), { stem: "无扩展名文件", ext: "" });
  assert.equal(organizeUi.composeLockedFileName("20250615_合同_报价", ".pdf"), "20250615_合同_报价.pdf");
  assert.equal(organizeUi.composeLockedFileName("   ", ".pdf"), "");

  assert.equal(organizeUi.safeFileNameCheck("正常文件名.pdf").ok, true);
  assert.equal(organizeUi.safeFileNameCheck("bad/name.pdf").ok, false);
  assert.equal(organizeUi.safeFileNameCheck("CON.txt").ok, false);
  assert.equal(organizeUi.safeFileNameCheck("trail.").ok, false);
  assert.equal(organizeUi.safeFileNameCheck("中".repeat(61) + ".pdf").ok, false); // >180B

  // 目标目录冲突检测 + 同批 A↔B 互换允许通过
  const dbItems = [
    { id: 1, p: 1, dir: 10, deleted: false, title: "A", files: [{ key: "ka", name: "a.txt" }] },
    { id: 2, p: 1, dir: 10, deleted: false, title: "B", files: [{ key: "kb", name: "b.txt" }] },
    { id: 3, p: 1, dir: 10, deleted: false, title: "C", files: [{ key: "kc", name: "fixed.txt" }] },
  ];
  const swapOk = organizeUi.validateReviewPlan(
    [
      {
        id: 1, selected: true, targetDir: 10, targetSlotId: null, afterTitle: "B",
        files: [{ key: "ka", beforeName: "a.txt", afterName: "b.txt", willRename: true }],
      },
      {
        id: 2, selected: true, targetDir: 10, targetSlotId: null, afterTitle: "A",
        files: [{ key: "kb", beforeName: "b.txt", afterName: "a.txt", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(swapOk.valid, true, "A↔B 互换不得误报冲突");

  const collideStatic = organizeUi.validateReviewPlan(
    [
      {
        id: 1, selected: true, targetDir: 10, targetSlotId: null, afterTitle: "冲突",
        files: [{ key: "ka", beforeName: "a.txt", afterName: "fixed.txt", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(collideStatic.valid, false);
  assert.match(collideStatic.rowErrors.get(1)[0], /目标目录已有同名文件/);

  const badExtChange = organizeUi.validateReviewPlan(
    [
      {
        id: 1, selected: true, targetDir: 10, targetSlotId: null, afterTitle: "篡改扩展名",
        files: [{ key: "ka", beforeName: "a.txt", afterName: "a.exe", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(badExtChange.valid, false);
  assert.match(badExtChange.rowErrors.get(1)[0], /扩展名 \.txt 已锁定/);
});

test("B3-2：三段向导状态流转、XSS 严密转义、Q1 组合开关与撤销冲突原因完整呈现", async () => {
  const { sandbox, dialogs, calls, modelCalls, nodes } = loadBrowserWizard();

  // 打开向导 Step 1
  await sandbox.organizeAction("openAutoOrganize");
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].kind, "organize");
  assert.equal(dialogs[0].wide, true);
  // 确认项目名 XSS 被转义
  assert.doesNotMatch(dialogs[0].html, /<script>alert/);
  assert.match(dialogs[0].html, /&lt;script&gt;alert/);
  // Q1 开关默认不勾选（即 renameCompositeFiles=true）
  assert.match(dialogs[0].html, /id="orgKeepComposite"[^>]*>组合资料仅改标题、保留子附件原名/);
  assert.doesNotMatch(dialogs[0].html, /id="orgKeepComposite"[^>]*checked/);

  // 切换到自定义模板页，验证自定义模板名 XSS 转义
  await sandbox.organizeAction("orgMode", "custom");
  const customHtml = dialogs.at(-1).html;
  assert.doesNotMatch(customHtml, /<svg onload=/);
  assert.match(customHtml, /&lt;svg onload=/);

  // 切换回内置模板并勾选 Q1「组合资料仅改标题、保留子附件原名」
  await sandbox.organizeAction("orgMode", "builtin");
  nodes.overlay.onchange({ target: { dataset: { orgChange: "keepComposite" }, checked: true } });

  // 进入 Step 2：校验传入 renameCompositeFiles: false 与 XSS 转义
  await sandbox.organizeAction("orgToStep2");
  const previewCall = calls.find((c) => c.cmd === "organizePreviewOffline");
  assert.equal(previewCall.arg.renameCompositeFiles, false);
  const step2Html = dialogs.at(-1).html;
  assert.doesNotMatch(step2Html, /<img src=x onerror=/);
  assert.match(step2Html, /&lt;img src=x onerror=/);
  assert.match(step2Html, /org-ext-lock[^>]*>\.pdf</);
  assert.match(step2Html, /保持原磁盘名/);

  // 返回 Step 1 走 AI 建议结构两步流：预览前 0 模型 run，预览后展示脱敏 JSON，确认才调 Run
  await sandbox.organizeAction("orgBackStep1");
  await sandbox.organizeAction("orgMode", "ai");
  await sandbox.organizeAction("orgAiTreePreview");
  assert.equal(modelCalls.filter((c) => c.cmd === "organizeAiTreeRun").length, 0);
  assert.match(dialogs.at(-1).html, /orgAiTreePreviewCard/);
  assert.doesNotMatch(dialogs.at(-1).html, /"测试<script>"/);

  await sandbox.organizeAction("orgAiTreeRun");
  assert.equal(modelCalls.filter((c) => c.cmd === "organizeAiTreeRun").length, 1);
  assert.match(dialogs.at(-1).html, /orgAiTreeEditor/);

  // 执行整理 Step 3
  await sandbox.organizeAction("orgMode", "builtin");
  await sandbox.organizeAction("orgToStep2");
  await sandbox.organizeAction("orgApply");
  const applyCall = calls.find((c) => c.cmd === "autoOrganizeApply");
  assert.ok(applyCall);
  assert.equal(applyCall.arg.items.length, 1);

  // 执行撤销并验证冲突原因与保留目录详情呈现 + XSS 转义
  await sandbox.organizeAction("autoOrganizeUndo");
  const undoDialog = dialogs.find((d) => d.kind === "undoReport");
  assert.ok(undoDialog, "存在跳过条目或保留目录时应展示撤销结果详情");
  assert.match(undoDialog.html, /资料正文\/标题已被二次编辑/);
  assert.match(undoDialog.html, /目录内仍有 1 条资料/);
  assert.doesNotMatch(undoDialog.html, /<b>已改<\/b>|02_非空<script>/);
  assert.match(undoDialog.html, /&lt;b&gt;已改&lt;\/b&gt;/);
});

test("B3-3：入口按钮、持久化撤销条、脚本加载与双视口响应式样式契约完整", () => {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const renderer = fs.readFileSync(path.join(root, "renderer.js"), "utf8");
  const actions = fs.readFileSync(path.join(root, "actions.js"), "utf8");
  const css = fs.readFileSync(path.join(root, "style.css"), "utf8");

  assert.match(html, /<script src="organize-ui\.js"><\/script>/);
  assert.match(renderer, /id="autoOrganizeBtn" data-a="openAutoOrganize"/);
  assert.match(renderer, /u\.kind === "auto-organize"/);
  assert.match(renderer, /data-a="autoOrganizeUndo"/);
  assert.match(renderer, /cleanupOrganizeWizard/);
  assert.match(actions, /organizeAction\(cmd, x, fullAction\)/);
  assert.match(actions, /updateOrganizeProgress/);
  assert.match(css, /\.dialog\.wide\.form-organize/);
  assert.match(css, /@media \(max-width: 740px\)/);
});

test("B3-4（P2-2）：超长扩展名（. + 180 个 a）保留原名时不误拦，手改 >180B 新名照常拦截", () => {
  const longName = "doc." + "a".repeat(180);
  const dbItems = [
    { id: 1, p: 1, dir: 0, deleted: false, title: "长扩展文档", files: [{ key: "k1", name: longName }] },
    { id: 2, p: 1, dir: 0, deleted: false, title: "普通文档", files: [{ key: "k2", name: "a.txt" }] },
  ];

  // 未改名（blockedByLongExt, willRename: false）必须安全通过 UI 校验
  const kept = organizeUi.validateReviewPlan(
    [
      {
        id: 1,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "20260415_立项商务_长扩展文档",
        files: [
          {
            key: "k1",
            beforeName: longName,
            afterName: longName,
            willRename: false,
            blockedByLongExt: true,
            skipReason: "扩展名过长，已保留原文件名",
          },
        ],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(kept.valid, true, "未改名保留原超长扩展文件名时 UI 不得误拦");

  // 若用户手工改名为 >180 字节的新名，则照常红字拦截
  const editedTooLong = organizeUi.validateReviewPlan(
    [
      {
        id: 2,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "普通文档",
        files: [
          {
            key: "k2",
            beforeName: "a.txt",
            afterName: "字".repeat(65) + ".txt",
            willRename: true,
          },
        ],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(editedTooLong.valid, false);
  assert.match(editedTooLong.rowErrors.get(2)[0], /超出 180 字节上限/);
});

test("B3-5（P2-3）：关闭旧向导并重开新向导后，旧向导迟到异步响应被彻底忽略不污染新状态", async () => {
  let resolveFirstList;
  let listCount = 0;
  const { sandbox, dialogs } = loadBrowserWizard({
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") {
        listCount++;
        if (listCount === 1) {
          return new Promise((resolve) => {
            resolveFirstList = resolve;
          });
        }
        return {
          builtin: [
            {
              id: "fresh-tpl",
              name: "新向导模板_FRESH",
              description: "fresh",
              folders: [{ name: "01_新目录", shortLabel: "新目录" }],
            },
          ],
          custom: [],
          warning: "",
        };
      }
      return {};
    },
  });

  // 1) 启动向导 #1（挂起在 organizeTemplatesList）
  const p1 = sandbox.organizeAction("openAutoOrganize");
  // 2) 关闭向导 #1 并立即重开向导 #2
  sandbox.cleanupOrganizeWizard();
  const p2 = sandbox.organizeAction("openAutoOrganize");
  await p2;
  const countAfterSecond = dialogs.length;
  assert.match(dialogs.at(-1).html, /新向导模板_FRESH/);

  // 3) 放行旧向导 #1 的迟到响应（带污染模板名），验证完全被丢弃且不重绘覆盖新向导
  resolveFirstList({
    builtin: [
      {
        id: "stale-tpl",
        name: "旧向导迟到模板_STALE",
        description: "stale",
        folders: [{ name: "01_旧目录", shortLabel: "旧目录" }],
      },
    ],
    custom: [],
    warning: "",
  });
  await p1;
  assert.equal(dialogs.length, countAfterSecond, "旧向导迟到响应绝不能触发重绘");
  assert.doesNotMatch(dialogs.at(-1).html, /旧向导迟到模板_STALE/);
  assert.match(dialogs.at(-1).html, /新向导模板_FRESH/);
});
