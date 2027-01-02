"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const organizeUi = require("../organize-ui");
const organizeEngine = require("../organize-engine");
const organizeTemplates = require("../organize-templates");
const { Library } = require("../library");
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

test("B3-6（复审 P2）：长扩展名（12/13位/多点/首点/尾点）与 path.extname 拆分锁定统一及实库执行", async () => {
  // 1) splitLockedExt 边界断言：严格对齐 POSIX path.extname 规则（dot > 0 && dot < len - 1）
  assert.deepEqual(organizeUi.splitLockedExt("报告.aaaaaaaaaaaa"), {
    stem: "报告",
    ext: ".aaaaaaaaaaaa",
  });
  assert.deepEqual(organizeUi.splitLockedExt("销售合同.aaaaaaaaaaaaa"), {
    stem: "销售合同",
    ext: ".aaaaaaaaaaaaa",
  });
  assert.deepEqual(organizeUi.splitLockedExt("a.b.customlongext"), {
    stem: "a.b",
    ext: ".customlongext",
  });
  assert.deepEqual(organizeUi.splitLockedExt(".env"), {
    stem: ".env",
    ext: "",
  });
  assert.deepEqual(organizeUi.splitLockedExt("foo."), {
    stem: "foo.",
    ext: "",
  });

  // 2) UI 审核页渲染 + 改主名流程：销售合同.aaaaaaaaaaaaa 拆为主名 + 只读锁定后缀，改主名为 说明 -> 说明.aaaaaaaaaaaaa
  const { sandbox, dialogs, nodes, calls } = loadBrowserWizard({
    items: [
      {
        id: 1,
        p: 1,
        dir: 0,
        deleted: false,
        title: "销售合同",
        created: Date.UTC(2025, 5, 15),
        files: [
          {
            key: "k-ext13",
            name: "销售合同.aaaaaaaaaaaaa",
            original: "销售合同.aaaaaaaaaaaaa",
            size: 64,
          },
        ],
      },
    ],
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
          custom: [],
          warning: "",
        };
      }
      if (cmd === "organizePreviewOffline") {
        return {
          projectIndex: 1,
          slots: [
            {
              slotId: "tpl:0",
              name: "01_立项与商务",
              shortLabel: "立项商务",
              existingFolderId: null,
              willCreate: true,
            },
          ],
          foldersToCreate: [
            { slotId: "tpl:0", name: "01_立项与商务", parentSlotId: null, parentExistingFolderId: 0 },
          ],
          items: [
            {
              id: 1,
              moveRev: 0,
              kind: "文件",
              isComposite: false,
              selected: true,
              level: "good",
              confidence: 0.9,
              why: "离线规则 · 文件名含「合同」",
              candidates: [],
              beforeP: 1,
              beforeDir: 0,
              targetP: 1,
              targetDir: 0,
              targetSlotId: "tpl:0",
              targetFolderName: "01_立项与商务",
              willCreateFolder: true,
              beforeTitle: "销售合同",
              afterTitle: "说明",
              files: [
                {
                  key: "k-ext13",
                  beforeName: "销售合同.aaaaaaaaaaaaa",
                  afterName: "销售合同.aaaaaaaaaaaaa",
                  willRename: false,
                  blockedByPending: false,
                  blockedByLongExt: false,
                },
              ],
            },
          ],
        };
      }
      if (cmd === "autoOrganizeApply") {
        return {
          batch: "b-ext13",
          movedCount: 1,
          renamedCount: 1,
          createdFolders: [{ id: 20, name: "01_立项与商务" }],
          db: { id: "lib-ui", rev: 2, items: sandbox.items, folders: sandbox.folders, undo: null },
        };
      }
      return {};
    },
  });

  await sandbox.organizeAction("openAutoOrganize");
  await sandbox.organizeAction("orgToStep2");
  const step2Html = dialogs.at(-1).html;
  assert.match(step2Html, /value="销售合同"[^>]*data-org-row="file:1:0"/);
  assert.match(step2Html, /class="org-ext-lock"[^>]*>\.aaaaaaaaaaaaa<\/span>/);

  // 模拟用户输入新主名「说明」，自动拼接锁定后缀并提交
  nodes.overlay.oninput({
    target: { dataset: { orgRow: "file:1:0" }, value: "说明" },
  });
  await sandbox.organizeAction("orgApply");
  const applyReq = calls.find((c) => c.cmd === "autoOrganizeApply");
  assert.ok(applyReq, "修改 13 位扩展名文件主名后应通过校验并提交");
  assert.equal(applyReq.arg.items[0].files[0].afterName, "说明.aaaaaaaaaaaaa");

  // 3) validateReviewPlan 拦截篡改/删除 13 位及多点长扩展名，以及无扩展名新增后缀
  const dbItems = [
    { id: 1, p: 1, dir: 0, deleted: false, title: "A", files: [{ key: "k1", name: "销售合同.aaaaaaaaaaaaa" }] },
    { id: 2, p: 1, dir: 0, deleted: false, title: "B", files: [{ key: "k2", name: "a.b.customlongext" }] },
    { id: 3, p: 1, dir: 0, deleted: false, title: "C", files: [{ key: "k3", name: ".env" }] },
  ];

  const badDelete13 = organizeUi.validateReviewPlan(
    [
      {
        id: 1,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "说明",
        files: [{ key: "k1", beforeName: "销售合同.aaaaaaaaaaaaa", afterName: "说明", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(badDelete13.valid, false, "删除 13 位扩展名必须被拦截");
  assert.match(badDelete13.rowErrors.get(1)[0], /扩展名 \.aaaaaaaaaaaaa 已锁定/);

  const badMutate13 = organizeUi.validateReviewPlan(
    [
      {
        id: 1,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "说明",
        files: [{ key: "k1", beforeName: "销售合同.aaaaaaaaaaaaa", afterName: "说明.pdf", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(badMutate13.valid, false, "改写 13 位扩展名必须被拦截");
  assert.match(badMutate13.rowErrors.get(1)[0], /扩展名 \.aaaaaaaaaaaaa 已锁定/);

  const badLeadDotOnly = organizeUi.validateReviewPlan(
    [
      {
        id: 1,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "说明",
        files: [{ key: "k1", beforeName: "销售合同.aaaaaaaaaaaaa", afterName: ".aaaaaaaaaaaaa", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(badLeadDotOnly.valid, false, "清掉主名仅留 .aaaaaaaaaaaaa 必须被拦截");
  assert.match(badLeadDotOnly.rowErrors.get(1)[0], /扩展名 \.aaaaaaaaaaaaa 已锁定/);

  const badMultiDot = organizeUi.validateReviewPlan(
    [
      {
        id: 2,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "多点",
        files: [{ key: "k2", beforeName: "a.b.customlongext", afterName: "a.b", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(badMultiDot.valid, false, "删除多点长扩展名必须被拦截");
  assert.match(badMultiDot.rowErrors.get(2)[0], /扩展名 \.customlongext 已锁定/);

  const badAddExtOnDotfile = organizeUi.validateReviewPlan(
    [
      {
        id: 3,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "环境变量",
        files: [{ key: "k3", beforeName: ".env", afterName: "env.txt", willRename: true }],
      },
    ],
    dbItems,
    1,
  );
  assert.equal(badAddExtOnDotfile.valid, false, "首点无扩展名文件新增扩展名必须被拦截");
  assert.match(badAddExtOnDotfile.rowErrors.get(3)[0], /原文件无扩展名，不可新增扩展名/);

  // 4) 真实 Library.applyAutoOrganize 端到端验证：12位/13位/多点长扩展名/首点 .env 均可执行，且 . + 180 个 a 仍自动跳过不退化
  const baseTmp = await fsp.realpath(os.tmpdir());
  const tmpDir = await fsp.mkdtemp(path.join(baseTmp, "shiyepage-b3-6-"));
  await fsp.chmod(tmpDir, 0o700);
  try {
    const libRoot = path.join(tmpDir, "lib");
    const inbox = path.join(tmpDir, "inbox");
    await fsp.mkdir(inbox, { recursive: true, mode: 0o700 });
    const lib = await Library.create(libRoot, "sec-b3-6");
    await lib.commit((db) => {
      db.projects.push({ n: "长扩展名测试", k: 0 });
    });
    const pIdx = 0;

    const long180Name = "doc." + "a".repeat(180);
    const seedNames = [
      "报告.aaaaaaaaaaaa",
      "销售合同.aaaaaaaaaaaaa",
      "a.b.customlongext",
      ".env",
      long180Name,
    ];
    const added = new Map();
    for (const name of seedNames) {
      const sub = path.join(inbox, "in-" + Math.random().toString(16).slice(2));
      await fsp.mkdir(sub, { mode: 0o700 });
      const src = path.join(sub, name);
      await fsp.writeFile(src, `content:${name}\n`, "utf8");
      const desc = await lib.describe(src);
      const saved = await lib.save({
        transfer: "copy",
        title: name.length > 50 ? "超长扩展文档" : name,
        text: "",
        note: "",
        src: "",
        p: pIdx,
        dir: 0,
        kind: "文件",
        files: [desc],
      });
      added.set(name, lib.db.items.find((x) => x.id === saved.id));
    }

    // 4a) 验证 planOfflineOrganize 对 . + 180 个 a 自动跳过改名，且对 .env 即使含点核心名也不产生非法扩展名
    const tpl = organizeTemplates.BUILTIN_TEMPLATES.find((t) => t.id === "general-5");
    const plan = await organizeEngine.planOfflineOrganize(lib, {
      projectIndex: pIdx,
      templateFolders: tpl.folders,
      extractContent: false,
    });
    const longRow = plan.items.find((x) => x.id === added.get(long180Name).id);
    assert.equal(longRow.files[0].blockedByLongExt, true);
    assert.equal(longRow.files[0].willRename, false);
    assert.equal(longRow.files[0].afterName, long180Name);
    assert.equal(longRow.files[0].skipReason, "扩展名过长，已保留原文件名");
    assert.equal(
      organizeUi.validateReviewPlan([{ ...longRow, selected: true, targetSlotId: "tpl:0" }], lib.db.items, pIdx).valid,
      true,
    );

    const envStd = organizeEngine.buildStandardFileName({
      datePrefix: "20260415",
      categoryLabel: "设计技术",
      coreName: "config.prod",
      version: "v1.2",
      ext: "",
    });
    assert.equal(path.extname(envStd), "", "无扩展名文件生成的规范名绝不能带出伪扩展名");

    // 4b) 通过 UI 校验并由真实 library.js 执行 12位/13位/多点长扩展名/首点 .env 改名 + 180a 原名移动
    const reviewRows = [
      {
        id: added.get("报告.aaaaaaaaaaaa").id,
        moveRev: added.get("报告.aaaaaaaaaaaa").moveRev || 0,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "摘要",
        files: [
          {
            key: added.get("报告.aaaaaaaaaaaa").files[0].key,
            beforeName: "报告.aaaaaaaaaaaa",
            afterName: "摘要.aaaaaaaaaaaa",
            willRename: true,
          },
        ],
      },
      {
        id: added.get("销售合同.aaaaaaaaaaaaa").id,
        moveRev: added.get("销售合同.aaaaaaaaaaaaa").moveRev || 0,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "说明",
        files: [
          {
            key: added.get("销售合同.aaaaaaaaaaaaa").files[0].key,
            beforeName: "销售合同.aaaaaaaaaaaaa",
            afterName: "说明.aaaaaaaaaaaaa",
            willRename: true,
          },
        ],
      },
      {
        id: added.get("a.b.customlongext").id,
        moveRev: added.get("a.b.customlongext").moveRev || 0,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "多点说明",
        files: [
          {
            key: added.get("a.b.customlongext").files[0].key,
            beforeName: "a.b.customlongext",
            afterName: "x.y.customlongext",
            willRename: true,
          },
        ],
      },
      {
        id: added.get(".env").id,
        moveRev: added.get(".env").moveRev || 0,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "环境配置",
        files: [
          {
            key: added.get(".env").files[0].key,
            beforeName: ".env",
            afterName: ".env_prod",
            willRename: true,
          },
        ],
      },
      {
        id: added.get(long180Name).id,
        moveRev: added.get(long180Name).moveRev || 0,
        selected: true,
        targetDir: 0,
        targetSlotId: "tpl:0",
        afterTitle: "超长扩展保留原名",
        files: [
          {
            key: added.get(long180Name).files[0].key,
            beforeName: long180Name,
            afterName: long180Name,
            willRename: false,
            blockedByLongExt: true,
          },
        ],
      },
    ];

    const vRes = organizeUi.validateReviewPlan(reviewRows, lib.db.items, pIdx);
    assert.equal(vRes.valid, true, "全部边界用例改名应通过 UI validateReviewPlan");

    const applyRes = await lib.applyAutoOrganize({
      projectIndex: pIdx,
      templateId: "general-5",
      templateName: "通用五段式编号模板",
      foldersToCreate: [
        { slotId: "tpl:0", name: "01_立项与商务", parentSlotId: null, parentExistingFolderId: 0 },
      ],
      items: reviewRows.map((r) => ({
        id: r.id,
        moveRev: r.moveRev,
        targetDir: r.targetDir,
        targetSlotId: r.targetSlotId,
        afterTitle: r.afterTitle,
        files: r.files.filter((f) => f.willRename).map((f) => ({ key: f.key, afterName: f.afterName })),
      })),
    });

    assert.equal(applyRes.movedCount, 5);
    assert.equal(applyRes.renamedCount, 4);
    assert.equal(lib.db.items.find((x) => x.id === added.get("报告.aaaaaaaaaaaa").id).files[0].name, "摘要.aaaaaaaaaaaa");
    assert.equal(lib.db.items.find((x) => x.id === added.get("销售合同.aaaaaaaaaaaaa").id).files[0].name, "说明.aaaaaaaaaaaaa");
    assert.equal(lib.db.items.find((x) => x.id === added.get("a.b.customlongext").id).files[0].name, "x.y.customlongext");
    assert.equal(lib.db.items.find((x) => x.id === added.get(".env").id).files[0].name, ".env_prod");
    assert.equal(lib.db.items.find((x) => x.id === added.get(long180Name).id).files[0].name, long180Name);
    for (const item of lib.db.items) {
      for (const f of item.files) await lib.verify(f);
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("B3-7：Step 1 模板智能推荐（预计可匹配角标、自动预选推荐模板、用户手选优先及切范围刷新）", async () => {
  const { sandbox, dialogs, nodes } = loadBrowserWizard({
    items: [
      { id: 1, p: 1, dir: 0, deleted: false, kind: "文件", title: "支付模块PRD需求.docx", created: Date.UTC(2026, 0, 10), files: [{ key: "k1", name: "支付模块PRD需求.docx" }] },
      { id: 2, p: 1, dir: 0, deleted: false, kind: "文件", title: "系统架构接口文档.md", created: Date.UTC(2026, 0, 11), files: [{ key: "k2", name: "系统架构接口文档.md" }] },
      { id: 3, p: 1, dir: 0, deleted: false, kind: "文件", title: "回归缺陷测试用例.xlsx", created: Date.UTC(2026, 0, 12), files: [{ key: "k3", name: "回归缺陷测试用例.xlsx" }] },
    ],
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") {
        return {
          builtin: organizeTemplates.BUILTIN_TEMPLATES,
          custom: [],
          warning: "",
        };
      }
      return {};
    },
  });

  await sandbox.organizeAction("openAutoOrganize");
  const html1 = dialogs.at(-1).html;
  // 应展示预计可匹配角标与推荐徽章，并自动预选 software-lifecycle
  assert.match(html1, /预计可匹配 3\/3/);
  assert.match(html1, /org-badge-rec[^>]*>推荐<\/span>/);
  assert.match(html1, /org-tpl-card sel" data-a="orgPickTpl:software-lifecycle"/);

  // 用户手动切换为 general-5 后，切换范围不应被自动推荐覆盖
  await sandbox.organizeAction("orgPickTpl", "general-5");
  nodes.overlay.onchange({ target: { dataset: { orgChange: "scope" }, value: "all" } });
  const html2 = dialogs.at(-1).html;
  assert.match(html2, /org-tpl-card sel" data-a="orgPickTpl:general-5"/);
});

test("B3-8：Step 2 低命中率 AI 引导横幅（走脱敏预览不绕过确认）、胶囊零重叠与 0% 渲染为未命中", async () => {
  const mkPlan = () => ({
    projectIndex: 1,
    slots: [
      { slotId: "tpl:0", name: "01_项目管理", shortLabel: "项目管理", existingFolderId: null, willCreate: true },
    ],
    foldersToCreate: [],
    items: [
      {
        id: 1, moveRev: 0, kind: "文件", isComposite: false, selected: true, level: "good", confidence: 0.85,
        why: "离线规则 · 文件名含「中标」", candidates: [], beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
        targetSlotId: "tpl:0", targetFolderName: "01_项目管理", willCreateFolder: true,
        beforeTitle: "中标通知书.pdf", afterTitle: "20261230_项目管理_中标通知书",
        files: [{ key: "k1", beforeName: "中标通知书.pdf", afterName: "20261230_项目管理_中标通知书.pdf", willRename: true }],
      },
      {
        id: 2, moveRev: 0, kind: "文件", isComposite: false, selected: false, level: "none", confidence: 0,
        why: "离线规则 · 未命中关键词（待确认），建议用 AI 复判或手动指定", candidates: [], beforeP: 1, beforeDir: 0,
        targetP: 1, targetDir: 0, targetSlotId: null, targetFolderName: "", willCreateFolder: false,
        beforeTitle: "杂项A.pdf", afterTitle: "杂项A.pdf",
        files: [{ key: "k2", beforeName: "杂项A.pdf", afterName: "杂项A.pdf", willRename: false }],
      },
      {
        id: 3, moveRev: 0, kind: "文件", isComposite: false, selected: false, level: "none", confidence: 0,
        why: "离线规则 · 未命中关键词（待确认），建议用 AI 复判或手动指定", candidates: [], beforeP: 1, beforeDir: 0,
        targetP: 1, targetDir: 0, targetSlotId: null, targetFolderName: "", willCreateFolder: false,
        beforeTitle: "杂项B.pdf", afterTitle: "杂项B.pdf",
        files: [{ key: "k3", beforeName: "杂项B.pdf", afterName: "杂项B.pdf", willRename: false }],
      },
    ],
  });

  // 1) 已配模型：显示低命中引导横幅，点击快捷按钮只触发脱敏预览（0 Run）
  const env1 = loadBrowserWizard({
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
      if (cmd === "organizePreviewOffline") return mkPlan();
      return {};
    },
    modelCall: async (cmd) => {
      if (cmd === "organizeAiClassifyPreview") {
        return { itemCount: 2, batchCount: 1, excerptCount: 0, batches: [{ payloadJson: "{}" }], confirmToken: "t1", payloadDigest: "d".repeat(64) };
      }
      throw Error("unexpected run without confirm: " + cmd);
    },
  });
  await env1.sandbox.organizeAction("openAutoOrganize");
  await env1.sandbox.organizeAction("orgToStep2");
  const html = env1.dialogs.at(-1).html;
  assert.match(html, /id="orgLowHitBanner"/);
  assert.match(html, /id="orgLowHitAiBtn"[^>]*>用 AI 复判未命中项 \(2\)</);
  // 胶囊零重叠：无「已跳过」，无「已手动取消」
  assert.doesNotMatch(html, /已跳过/);
  assert.doesNotMatch(html, /已手动取消/);
  assert.match(html, /全部 \(3\)/);
  assert.match(html, /已归类 \(1\)/);
  assert.match(html, /待确认 \(2\)/);
  // 零语义命中渲染「待确认 · 未命中」，无 17%
  assert.match(html, /待确认 · 未命中/);
  assert.doesNotMatch(html, /17%/);

  // 手动取消勾选已归类项 #1 -> 出现「已手动取消 (1)」
  env1.nodes.overlay.onchange({ target: { dataset: { orgRow: "select:1" }, checked: false } });
  const afterUncheck = env1.dialogs.at(-1).html;
  assert.match(afterUncheck, /已手动取消 \(1\)/);

  // 点击引导横幅 AI 复判按钮 -> 仅打开脱敏预览卡片
  await env1.sandbox.organizeAction("orgAiClassifyPreview");
  assert.match(env1.dialogs.at(-1).html, /id="orgAiClassifyPreviewCard"/);

  // 2) 未配模型：引导横幅给出前往设置配置模型按钮
  const env2 = loadBrowserWizard({
    modelSettings: { mode: "off" },
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
      if (cmd === "organizePreviewOffline") return mkPlan();
      return {};
    },
  });
  await env2.sandbox.organizeAction("openAutoOrganize");
  await env2.sandbox.organizeAction("orgToStep2");
  const htmlOff = env2.dialogs.at(-1).html;
  assert.match(htmlOff, /id="orgLowHitBanner"/);
  assert.match(htmlOff, /前往设置配置模型/);
});

test("B3-9：手选目标目录与快捷芯片联动重算标题与磁盘名（锁定后缀），且尊重用户手改不覆盖", async () => {
  const slots = [
    { slotId: "tpl:0", name: "01_项目管理", shortLabel: "项目管理", existingFolderId: null, willCreate: true },
    { slotId: "tpl:2", name: "03_设计与技术", shortLabel: "设计技术", existingFolderId: null, willCreate: true },
  ];
  const row = {
    id: 10,
    isComposite: false,
    selected: false,
    beforeDir: 0,
    targetDir: 0,
    targetSlotId: null,
    beforeTitle: "172a82f3361e88af77492b6edab9f855.jpg",
    afterTitle: "20261228_霍尔果斯华信大唐国际资本管理有限公司",
    userEditedTitle: false,
    renameParts: {
      datePrefix: "20261228",
      categoryLabel: "",
      coreName: "霍尔果斯华信大唐国际资本管理有限公司",
      version: "",
    },
    files: [
      {
        key: "k10",
        beforeName: "172a82f3361e88af77492b6edab9f855.jpg",
        afterName: "20261228_霍尔果斯华信大唐国际资本管理有限公司.jpg",
        willRename: true,
        blockedByPending: false,
        blockedByLongExt: false,
        userEdited: false,
        renameParts: {
          datePrefix: "20261228",
          categoryLabel: "",
          coreName: "霍尔果斯华信大唐国际资本管理有限公司",
          version: "",
          baseSeq: "",
        },
      },
    ],
  };

  // 1) 选择 01_项目管理 -> 标题与磁盘名均自动注入「项目管理」，扩展名锁定 .jpg
  organizeUi.applyTargetSelectionToRow(row, "slot:tpl:0", slots, [], { renameFiles: true, renameCompositeFiles: true });
  assert.equal(row.selected, true);
  assert.equal(row.afterTitle, "20261228_项目管理_霍尔果斯华信大唐国际资本管理有限公司");
  assert.equal(row.files[0].afterName, "20261228_项目管理_霍尔果斯华信大唐国际资本管理有限公司.jpg");

  // 2) 用户手改标题后再切换到 03_设计与技术 -> 手改标题被保留，未手改的磁盘名自动更新为「设计技术」
  row.afterTitle = "我手改的证照标题";
  row.userEditedTitle = true;
  organizeUi.applyTargetSelectionToRow(row, "slot:tpl:2", slots, [], { renameFiles: true, renameCompositeFiles: true });
  assert.equal(row.afterTitle, "我手改的证照标题");
  assert.equal(row.files[0].afterName, "20261228_设计技术_霍尔果斯华信大唐国际资本管理有限公司.jpg");

  // 3) 用户手改磁盘名后再切回 01_项目管理 -> 磁盘名也被保留不被覆盖
  row.files[0].afterName = "手改磁盘名.jpg";
  row.files[0].userEdited = true;
  organizeUi.applyTargetSelectionToRow(row, "slot:tpl:0", slots, [], { renameFiles: true, renameCompositeFiles: true });
  assert.equal(row.files[0].afterName, "手改磁盘名.jpg");
});

test("B3-10：全局入口自动预选散放最多项目、Step 1 项目下拉切换实时刷新、空项目库友好提示与静态契约", async () => {
  const renderer = fs.readFileSync(path.join(root, "renderer.js"), "utf8");
  assert.match(renderer, /id="sideAutoOrganizeBtn" data-a="openAutoOrganizeGlobal"/);
  assert.match(renderer, /id="allAutoOrganizeBtn" data-a="openAutoOrganizeGlobal"/);
  assert.match(renderer, /id="autoOrganizeBtn" data-a="openAutoOrganize"/);

  // 1) 全局入口：项目 0 有 1 份散放，项目 1 有 3 份散放 -> 自动预选项目 1
  const { sandbox, dialogs, nodes } = loadBrowserWizard({
    projectId: () => -1, // 模拟在「全部资料」或左侧栏全局打开
    projects: [{ n: "少量项目" }, { n: "棉籽交易系统<script>x</script>" }],
    items: [
      { id: 1, p: 0, dir: 0, deleted: false, kind: "文件", title: "合同.pdf", files: [{ key: "a", name: "合同.pdf" }] },
      { id: 2, p: 1, dir: 0, deleted: false, kind: "文件", title: "支付PRD需求.docx", files: [{ key: "b", name: "支付PRD需求.docx" }] },
      { id: 3, p: 1, dir: 0, deleted: false, kind: "文件", title: "回归测试用例.xlsx", files: [{ key: "c", name: "回归测试用例.xlsx" }] },
      { id: 4, p: 1, dir: 0, deleted: false, kind: "文件", title: "中标通知书.pdf", files: [{ key: "d", name: "中标通知书.pdf" }] },
    ],
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
      return {};
    },
  });

  await sandbox.organizeAction("openAutoOrganizeGlobal");
  const html1 = dialogs.at(-1).html;
  assert.match(html1, /id="orgProjectSelect"/);
  assert.match(html1, /<option value="1" selected>棉籽交易系统&lt;script&gt;x&lt;\/script&gt;（3 份散放）<\/option>/);
  assert.doesNotMatch(html1, /<script>x<\/script>/);
  assert.match(html1, /仅项目根目录散放文件（3 份）/);

  // 在下拉框切换到项目 0 -> 范围计数与模板推荐实时刷新为 1 份
  nodes.overlay.onchange({ target: { dataset: { orgChange: "project" }, value: "0" } });
  const html2 = dialogs.at(-1).html;
  assert.match(html2, /<option value="0" selected>少量项目（1 份散放）<\/option>/);
  assert.match(html2, /仅项目根目录散放文件（1 份）/);

  // 2) 空项目库打开全局入口：给出清晰中文引导提示，不弹窗报错
  const emptyEnv = loadBrowserWizard({
    projectId: () => -1,
    projects: [],
    items: [],
  });
  await emptyEnv.sandbox.organizeAction("openAutoOrganizeGlobal");
  assert.equal(emptyEnv.dialogs.length, 0);
  assert.match(emptyEnv.toasts[0]?.text || "", /暂无项目.*新建项目/);
});

test("B3-11（P1-1 + P2-3）：手动取消已归类项绝不进入 AI 复判计数/外发预览，且筛选胶囊计数严格互斥求和等于全部", async () => {
  // 场景 A：全 5 条已归类，取消勾选 1 条 -> 全部(5)=已归类(4)+候选接近(0)+待确认(0)+已手动取消(1)，且 AI 复判计数为 0 不可发起预览
  const mkAllGoodPlan = () => ({
    projectIndex: 1,
    slots: [{ slotId: "tpl:0", name: "01_项目管理", shortLabel: "项目管理", existingFolderId: null, willCreate: true }],
    foldersToCreate: [],
    items: [1, 2, 3, 4, 5].map((id) => ({
      id, moveRev: 0, kind: "文件", isComposite: false, selected: true, level: "good", confidence: 0.85,
      why: "离线规则命中", candidates: [], beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
      targetSlotId: "tpl:0", targetFolderName: "01_项目管理", willCreateFolder: true,
      beforeTitle: `文件${id}.pdf`, afterTitle: `20261231_项目管理_文件${id}`,
      files: [{ key: `k${id}`, beforeName: `文件${id}.pdf`, afterName: `20261231_项目管理_文件${id}.pdf`, willRename: true }],
    })),
  });

  const envA = loadBrowserWizard({
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
      if (cmd === "organizePreviewOffline") return mkAllGoodPlan();
      return {};
    },
  });
  await envA.sandbox.organizeAction("openAutoOrganize");
  await envA.sandbox.organizeAction("orgToStep2");
  // 手动取消勾选第 1 条已归类项
  envA.nodes.overlay.onchange({ target: { dataset: { orgRow: "select:1" }, checked: false } });
  const htmlA = envA.dialogs.at(-1).html;
  assert.match(htmlA, /全部 \(5\)/);
  assert.match(htmlA, /已归类 \(4\)/);
  assert.match(htmlA, /候选接近 \(0\)/);
  assert.match(htmlA, /待确认 \(0\)/);
  assert.match(htmlA, /已手动取消 \(1\)/);
  assert.match(htmlA, /仅对未命中项用 AI 复判 \(0\)/);
  assert.match(htmlA, /id="orgAiClassifyPreviewBtn"[^>]*disabled/);
  // 显式尝试触发预览必须拦截且 0 modelCall
  await envA.sandbox.organizeAction("orgAiClassifyPreview");
  assert.equal(envA.modelCalls.length, 0, "手动取消已归类项后不得发起 AI 外发预览");

  // 场景 B：混合批次（1 条 good 取消 + 1 条 none 手选再取消 + 1 条 none 未命中）-> 胶囊严格互斥且仅未排除的 none 进入 AI 预览
  const mkMixedPlan = () => ({
    projectIndex: 1,
    slots: [{ slotId: "tpl:0", name: "01_项目管理", shortLabel: "项目管理", existingFolderId: null, willCreate: true }],
    foldersToCreate: [],
    items: [
      {
        id: 11, moveRev: 0, kind: "文件", isComposite: false, selected: true, level: "good", confidence: 0.9,
        why: "命中", candidates: [], beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
        targetSlotId: "tpl:0", targetFolderName: "01_项目管理", willCreateFolder: true,
        beforeTitle: "中标通知书.pdf", afterTitle: "20261231_项目管理_中标通知书",
        files: [{ key: "k11", beforeName: "中标通知书.pdf", afterName: "20261231_项目管理_中标通知书.pdf", willRename: true }],
      },
      {
        id: 12, moveRev: 0, kind: "文件", isComposite: false, selected: false, level: "none", confidence: 0,
        why: "未命中", candidates: [], beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
        targetSlotId: null, targetFolderName: "", willCreateFolder: false,
        beforeTitle: "xqyzwv.pdf", afterTitle: "xqyzwv.pdf",
        files: [{ key: "k12", beforeName: "xqyzwv.pdf", afterName: "xqyzwv.pdf", willRename: false }],
      },
      {
        id: 13, moveRev: 0, kind: "文件", isComposite: false, selected: false, level: "none", confidence: 0,
        why: "未命中", candidates: [], beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
        targetSlotId: null, targetFolderName: "", willCreateFolder: false,
        beforeTitle: "未命中B.pdf", afterTitle: "未命中B.pdf",
        files: [{ key: "k13", beforeName: "未命中B.pdf", afterName: "未命中B.pdf", willRename: false }],
      },
    ],
  });

  const envB = loadBrowserWizard({
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
      if (cmd === "organizePreviewOffline") return mkMixedPlan();
      return {};
    },
    modelCall: async (cmd, arg) => {
      envB.modelCalls.push({ cmd, arg });
      return { itemCount: arg.targetItemIds.length, batchCount: 1, excerptCount: 0, batches: [{ payloadJson: "{}" }], confirmToken: "t-mix", payloadDigest: "a".repeat(64) };
    },
  });
  await envB.sandbox.organizeAction("openAutoOrganize");
  await envB.sandbox.organizeAction("orgToStep2");
  // 取消已归类的 #11；对 #12 手选目录后再取消勾选
  envB.nodes.overlay.onchange({ target: { dataset: { orgRow: "select:11" }, checked: false } });
  envB.nodes.overlay.onchange({ target: { dataset: { orgRow: "target:12" }, value: "slot:tpl:0" } });
  envB.nodes.overlay.onchange({ target: { dataset: { orgRow: "select:12" }, checked: false } });

  const htmlB = envB.dialogs.at(-1).html;
  // 严格互斥：全部(3) = 已归类(0) + 候选接近(0) + 待确认(1) + 已手动取消(2)
  assert.match(htmlB, /全部 \(3\)/);
  assert.match(htmlB, /已归类 \(0\)/);
  assert.match(htmlB, /候选接近 \(0\)/);
  assert.match(htmlB, /待确认 \(1\)/);
  assert.match(htmlB, /已手动取消 \(2\)/);
  assert.match(htmlB, /仅对未命中项用 AI 复判 \(1\)/);

  // 触发 AI 预览：targetItemIds 只能包含未命中且未排除的 #13，绝不含 #11 或 #12
  await envB.sandbox.organizeAction("orgAiClassifyPreview");
  const pvReq = envB.modelCalls.find((c) => c.cmd === "organizeAiClassifyPreview");
  assert.ok(pvReq);
  assert.deepEqual(pvReq.arg.targetItemIds, [13]);
});

test("B3-12（复审 P1）：AI 复判与建议结构预览在途变更实时丢弃旧响应，确认前强校验代次与清单", async () => {
  const mkRacePlan = () => ({
    projectIndex: 1,
    slots: [{ slotId: "tpl:0", name: "01_项目管理", shortLabel: "项目管理", existingFolderId: null, willCreate: true }],
    foldersToCreate: [],
    items: [
      {
        id: 21, moveRev: 0, kind: "文件", isComposite: false, selected: true, level: "close", confidence: 0.45,
        why: "候选接近", candidates: [{ slotId: "tpl:0", folderName: "01_项目管理", confidence: 0.45 }],
        beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
        targetSlotId: "tpl:0", targetFolderName: "01_项目管理", willCreateFolder: true,
        beforeTitle: "xqyzwv.pdf", afterTitle: "xqyzwv",
        files: [{ key: "k21", beforeName: "xqyzwv.pdf", afterName: "xqyzwv.pdf", willRename: false }],
      },
      {
        id: 22, moveRev: 0, kind: "文件", isComposite: false, selected: false, level: "none", confidence: 0,
        why: "未命中", candidates: [], beforeP: 1, beforeDir: 0, targetP: 1, targetDir: 0,
        targetSlotId: null, targetFolderName: "", willCreateFolder: false,
        beforeTitle: "vzzzyq.pdf", afterTitle: "vzzzyq.pdf",
        files: [{ key: "k22", beforeName: "vzzzyq.pdf", afterName: "vzzzyq.pdf", willRename: false }],
      },
    ],
  });

  // 1) Step 2：挂起 AI 复判预览（2 条：[21, 22]）-> 在途取消勾选 #21(xqyzwv) -> 放行旧响应
  let resolveStaleClassify;
  let classifyPreviewCount = 0;
  const runCalls = [];
  const previewArgs = [];
  const env1 = loadBrowserWizard({
    call: async (cmd) => {
      if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
      if (cmd === "organizePreviewOffline") return mkRacePlan();
      return {};
    },
    modelCall: async (cmd, arg) => {
      if (cmd === "organizeAiClassifyPreview") {
        classifyPreviewCount++;
        previewArgs.push(arg);
        if (classifyPreviewCount === 1) {
          return await new Promise((resolve) => {
            resolveStaleClassify = () => resolve({
              itemCount: 2,
              batchCount: 1,
              excerptCount: 0,
              batches: [{ payloadJson: JSON.stringify({ items: [{ id: 21 }, { id: 22 }] }) }],
              confirmToken: "tok-stale-2",
              payloadDigest: "1".repeat(64),
            });
          });
        }
        return {
          itemCount: arg.targetItemIds.length,
          batchCount: 1,
          excerptCount: 0,
          batches: [{ payloadJson: JSON.stringify({ items: arg.targetItemIds.map((id) => ({ id })) }) }],
          confirmToken: "tok-fresh-1",
          payloadDigest: "2".repeat(64),
        };
      }
      if (cmd === "organizeAiClassifyRun") {
        runCalls.push(arg);
        return { completedBatches: 1, batchCount: 1, failedBatches: 0, items: [], warnings: [] };
      }
      return {};
    },
  });

  await env1.sandbox.organizeAction("openAutoOrganize");
  await env1.sandbox.organizeAction("orgToStep2");

  // 发起第 1 次预览（挂起，此时目标是 [21, 22]）
  const pStale = env1.sandbox.organizeAction("orgAiClassifyPreview");
  await Promise.resolve();
  assert.equal(classifyPreviewCount, 1);
  assert.deepEqual(Array.from(previewArgs[0].targetItemIds), [21, 22]);

  // 在预览尚未返回前，用户立刻取消勾选 xqyzwv (#21)
  env1.nodes.overlay.onchange({ target: { dataset: { orgRow: "select:21" }, checked: false } });

  // 放行迟到的旧预览响应（含 2 条及旧令牌 tok-stale-2）
  resolveStaleClassify();
  await pStale;

  const htmlAfterStale = env1.dialogs.at(-1).html;
  assert.doesNotMatch(htmlAfterStale, /id="orgAiClassifyPreviewCard"/, "迟到的旧预览绝不能回填到 UI");
  assert.match(htmlAfterStale, /仅对未命中项用 AI 复判 \(1\)/, "按钮计数必须实时更新为 1");
  assert.doesNotMatch(htmlAfterStale, /id="orgAiClassifyPreviewBtn"[^>]*disabled/, "丢弃旧预览后按钮应可立即重新生成预览");

  // 尝试确认发送绝不能用旧令牌发起 organizeAiClassifyRun
  await env1.sandbox.organizeAction("orgAiClassifyRun");
  assert.equal(runCalls.length, 0, "旧令牌 tok-stale-2 绝不能进入 organizeAiClassifyRun");

  // 重新发起预览并确认：仅包含剩余 1 条 (#22 vzzzyq) 与新令牌 tok-fresh-1
  await env1.sandbox.organizeAction("orgAiClassifyPreview");
  assert.equal(classifyPreviewCount, 2);
  assert.deepEqual(Array.from(previewArgs[1].targetItemIds), [22]);
  assert.match(env1.dialogs.at(-1).html, /id="orgAiClassifyPreviewCard"/);
  await env1.sandbox.organizeAction("orgAiClassifyRun");
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].confirmToken, "tok-fresh-1");

  // 2) Step 1 同形竞态：挂起 aiTreePreview -> 在途切换项目/范围/摘录开关 -> 迟到旧响应必须丢弃且绝不发送旧令牌
  for (const mutation of ["project", "scope", "aiTreeContent", "mode"]) {
    let resolveStaleTree;
    let treePreviewCount = 0;
    const treeRunCalls = [];
    const envT = loadBrowserWizard({
      projects: [{ n: "项目A" }, { n: "项目B" }],
      items: [
        { id: 1, p: 0, dir: 0, deleted: false, kind: "文件", title: "A.pdf", files: [{ key: "ka", name: "A.pdf" }] },
        { id: 2, p: 1, dir: 0, deleted: false, kind: "文件", title: "B.pdf", files: [{ key: "kb", name: "B.pdf" }] },
      ],
      call: async (cmd) => {
        if (cmd === "organizeTemplatesList") return { builtin: organizeTemplates.BUILTIN_TEMPLATES, custom: [], warning: "" };
        return {};
      },
      modelCall: async (cmd, arg) => {
        if (cmd === "organizeAiTreePreview") {
          treePreviewCount++;
          if (treePreviewCount === 1) {
            return await new Promise((resolve) => {
              resolveStaleTree = () => resolve({
                itemCount: 1,
                excerptCount: 0,
                payloadJson: JSON.stringify({ stale: mutation }),
                confirmToken: `tok-tree-stale-${mutation}`,
                payloadDigest: "3".repeat(64),
              });
            });
          }
          return {
            itemCount: 1,
            excerptCount: arg.includeContent ? 1 : 0,
            payloadJson: JSON.stringify({ fresh: mutation }),
            confirmToken: `tok-tree-fresh-${mutation}`,
            payloadDigest: "4".repeat(64),
          };
        }
        if (cmd === "organizeAiTreeRun") {
          treeRunCalls.push(arg);
          return { folders: [{ name: "01_资料", shortLabel: "资料", reuseFolderId: null, reason: "" }] };
        }
        return {};
      },
    });

    await envT.sandbox.organizeAction("openAutoOrganize");
    await envT.sandbox.organizeAction("orgMode", "ai");
    const pTreeStale = envT.sandbox.organizeAction("orgAiTreePreview");
    await Promise.resolve();
    assert.equal(treePreviewCount, 1);

    if (mutation === "project") {
      envT.nodes.overlay.onchange({ target: { dataset: { orgChange: "project" }, value: "0" } });
    } else if (mutation === "scope") {
      envT.nodes.overlay.onchange({ target: { dataset: { orgChange: "scope" }, value: "all" } });
    } else if (mutation === "aiTreeContent") {
      envT.nodes.overlay.onchange({ target: { dataset: { orgChange: "aiTreeContent" }, checked: true } });
    } else if (mutation === "mode") {
      await envT.sandbox.organizeAction("orgMode", "builtin");
      await envT.sandbox.organizeAction("orgMode", "ai");
    }

    resolveStaleTree();
    await pTreeStale;

    assert.doesNotMatch(envT.dialogs.at(-1).html, /id="orgAiTreePreviewCard"/, `Step 1(${mutation}) 迟到旧预览绝不能回填`);
    await envT.sandbox.organizeAction("orgAiTreeRun");
    assert.equal(treeRunCalls.length, 0, `Step 1(${mutation}) 旧令牌绝不能进入 organizeAiTreeRun`);

    // 重新生成并确认，使用新令牌成功
    await envT.sandbox.organizeAction("orgAiTreePreview");
    assert.match(envT.dialogs.at(-1).html, /id="orgAiTreePreviewCard"/);
    await envT.sandbox.organizeAction("orgAiTreeRun");
    assert.equal(treeRunCalls.length, 1);
    assert.equal(treeRunCalls[0].confirmToken, `tok-tree-fresh-${mutation}`);
  }
});
