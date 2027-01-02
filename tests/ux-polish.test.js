"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const readSrc = (name) => fs.readFileSync(path.join(ROOT, name), "utf8");

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function makeFakeElement(tag = "button", text = "") {
  const classes = new Set();
  const attrs = new Map();
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    textContent: text,
    innerHTML: "",
    children: [],
    disabled: false,
    hidden: false,
    isConnected: true,
    open: false,
    scrollTop: 0,
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    querySelector: () => null,
    closest: () => null,
  };
}

// ============================================================
// 修复 1：撤销条严格按项目隔离、projectName 持久化与历史兼容、XSS 防护
// ============================================================

test("UX1-1：library.js 写入 db.undo.organize.projectName 且校验向后兼容历史记录", async () => {
  const { Library } = require(path.join(ROOT, "library"));
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "ux1-lib-"));
  try {
    const lib = await Library.create(dir, "secret-ux1");
    await lib.commit((db) => {
      db.projects.push({ n: "合同档案A", k: 0 });
      db.projects.push({ n: "财务归档B", k: 1 });
    });
    await lib.save({
      transfer: "copy",
      title: "年度服务合同",
      text: "正文",
      kind: "合同",
      note: "",
      src: "",
      p: 0,
      dir: 0,
      files: [],
    });
    const r1 = lib.db.items[0];
    const res = await lib.applyAutoOrganize({
      projectIndex: 0,
      templateId: "tpl-biz",
      templateName: "商务项目模板",
      foldersToCreate: [
        { slotId: "s1", name: "01-合同", parentSlotId: null, parentExistingFolderId: 0 },
      ],
      items: [
        {
          id: r1.id,
          moveRev: r1.moveRev || 0,
          targetSlotId: "s1",
          afterTitle: "年度服务合同",
          files: [],
        },
      ],
    });
    assert.equal(res.db.undo.kind, "auto-organize");
    assert.equal(res.db.undo.organize.projectIndex, 0);
    assert.equal(
      res.db.undo.organize.projectName,
      "合同档案A",
      "applyAutoOrganize 必须持久化 projectName",
    );

    // 历史兼容（P1-2）：undefined / null / 12345 / {} / [] 均可正常打开且保持清单校验一致，不阻断整库加载
    const fsRaw = require("node:fs");
    const { createHash } = require("node:crypto");
    const sha256 = (s) => createHash("sha256").update(s).digest("hex");
    for (const badVal of [undefined, null, 12345, {}, []]) {
      const libJsonPath = path.join(dir, "library.json");
      const raw = JSON.parse(fsRaw.readFileSync(libJsonPath, "utf8"));
      if (badVal === undefined) delete raw.db.undo.organize.projectName;
      else raw.db.undo.organize.projectName = badVal;
      raw.checksum = sha256(JSON.stringify(raw.db));
      fsRaw.writeFileSync(libJsonPath, JSON.stringify(raw));

      const reopened = await Library.open(dir, "secret-ux1");
      assert.equal(reopened.db.undo.organize.projectIndex, 0);
      assert.equal(
        sha256(JSON.stringify(reopened.db)),
        raw.checksum,
        "读取时不得破坏与磁盘 checksum 的一致性",
      );
      // 下一次正常提交时自动归一化为 ""
      if (badVal !== undefined) {
        await reopened.commit(() => {});
        assert.equal(reopened.db.undo.organize.projectName, "");
      }
    }

    // 非法 projectIndex（越界/非整数）或损坏的 createdFolders / items 实体仍必须被严格拒绝（R3 P1）
    const reopenedStrict = await Library.open(dir, "secret-ux1");
    const badUndoMutations = [
      ["projectIndex=-1", (db) => { db.undo.organize.projectIndex = -1; }],
      ["projectIndex=999", (db) => { db.undo.organize.projectIndex = 999; }],
      ["projectIndex='bad'", (db) => { db.undo.organize.projectIndex = "bad"; }],
      ["createdFolders=[null]", (db) => { db.undo.organize.createdFolders = [null]; }],
      ["createdFolders=[{}]", (db) => { db.undo.organize.createdFolders = [{}]; }],
      ["items=null", (db) => { db.undo.organize.items = null; }],
      ["items=[null]", (db) => { db.undo.organize.items = [null]; }],
      ["items=[{}]", (db) => { db.undo.organize.items = [{}]; }],
      ["items[0].files=[null]", (db) => { db.undo.organize.items[0].files = [null]; }],
    ];
    for (const [label, mutate] of badUndoMutations) {
      await assert.rejects(
        () => reopenedStrict.commit(mutate),
        /智能整理撤销记录错误/,
        `必须严格拒绝损坏撤销记录: ${label}`,
      );
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("UX1-3（R4 P1）：validFileLog 严格复用 validId、64位小写十六进制 hash 与 safeName，篡改库 Library.open 必拒且磁盘原样不变，合法库可正常打开并撤销", async () => {
  const { Library } = require(path.join(ROOT, "library"));
  const { createHash } = require("node:crypto");
  const sha256 = (s) => createHash("sha256").update(s).digest("hex");
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "ux1-r4-lib-"));
  const srcDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ux1-r4-src-"));
  try {
    const lib = await Library.create(dir, "secret-ux1-r4");
    await lib.commit((db) => {
      db.projects.push({ n: "合同档案A", k: 0 });
    });
    const sampleFile = path.join(srcDir, "采购合同.txt");
    await fsp.writeFile(sampleFile, "年度设备采购合同正文");
    const desc = await lib.describe(sampleFile);
    await lib.save({
      transfer: "copy",
      title: "采购合同",
      text: "",
      kind: "文档",
      note: "",
      src: "",
      p: 0,
      dir: 0,
      files: [desc],
    });
    const r1 = lib.db.items[0];
    const applied = await lib.applyAutoOrganize({
      projectIndex: 0,
      templateId: "tpl-biz",
      templateName: "商务项目模板",
      foldersToCreate: [
        { slotId: "s1", name: "01-合同", parentSlotId: null, parentExistingFolderId: 0 },
      ],
      items: [
        {
          id: r1.id,
          moveRev: r1.moveRev || 0,
          targetSlotId: "s1",
          afterTitle: "采购合同",
          files: [{ key: r1.files[0].key, afterName: "2026-采购合同.txt" }],
        },
      ],
    });
    assert.equal(applied.db.undo.organize.items[0].files.length, 1);

    const libJsonPath = path.join(dir, "library.json");
    const validDiskBytes = fs.readFileSync(libJsonPath, "utf8");

    const tamperCases = [
      ['beforeKey="bad"', (fl) => { fl.beforeKey = "bad"; }],
      ['afterKey="bad"', (fl) => { fl.afterKey = "bad"; }],
      ['hash="x"', (fl) => { fl.hash = "x"; }],
      ['hash="A".repeat(64)', (fl) => { fl.hash = "A".repeat(64); }],
      ['beforeName="../escape.txt"', (fl) => { fl.beforeName = "../escape.txt"; }],
      ['afterName="bad/name.txt"', (fl) => { fl.afterName = "bad/name.txt"; }],
    ];

    for (const [label, mutateFl] of tamperCases) {
      const raw = JSON.parse(validDiskBytes);
      mutateFl(raw.db.undo.organize.items[0].files[0]);
      raw.checksum = sha256(JSON.stringify(raw.db));
      const tamperedStr = JSON.stringify(raw);
      fs.writeFileSync(libJsonPath, tamperedStr);

      await assert.rejects(
        () => Library.open(dir, "secret-ux1-r4"),
        /智能整理撤销记录错误/,
        `篡改 ${label} 时 Library.open 必须严格拒绝`,
      );
      assert.equal(
        fs.readFileSync(libJsonPath, "utf8"),
        tamperedStr,
        `拒绝加载 ${label} 后磁盘 library.json 必须保持原样不变`,
      );
    }

    // 恢复合法库夹具 -> 正常打开并成功执行撤销
    fs.writeFileSync(libJsonPath, validDiskBytes);
    const healthy = await Library.open(dir, "secret-ux1-r4");
    const undone = await healthy.undoAutoOrganize(applied.batch);
    assert.equal(undone.restoredCount, 1);
    assert.equal(undone.db.undo, null);
    assert.equal(undone.db.items[0].files[0].name, "采购合同.txt");
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.rm(srcDir, { recursive: true, force: true });
  }
});

test("UX1-2：撤销条仅在对应项目页与设置页显示，其他项目/首页/全部/收集箱/星标零串台，且全程 XSS 转义", () => {
  const rendererSrc = readSrc("renderer.js");
  assert.match(
    rendererSrc,
    /function isAutoOrganizeUndoForProject\(/,
    "renderer.js 必须导出/定义 isAutoOrganizeUndoForProject",
  );
  assert.match(
    rendererSrc,
    /function undoOrganizeProjectName\(/,
    "renderer.js 必须导出/定义 undoOrganizeProjectName",
  );

  const xssProject = '项目A<img src=x onerror="alert(1)">';
  const xssTemplate = '模板<script>evil()</script>';
  let currentPid = 0;
  const currentUndo = {
    kind: "auto-organize",
    batch: "b-1",
    at: Date.UTC(2026, 11, 31, 9, 0),
    count: 5,
    moves: [],
    organize: {
      projectIndex: 0,
      projectName: "持久化旧名",
      templateName: xssTemplate,
      createdFolders: [{ id: 1, n: "01-合同" }],
      items: [],
    },
  };

  const ctx = {
    esc: escHtml,
    i: (name) => `<svg data-i="${name}"></svg>`,
    fmtTime: () => "2026-12-31 17:00",
    machine: () => ({ label: "Mac", lib: { path: "/tmp/lib" }, undo: currentUndo }),
    projects: [{ n: xssProject, k: 0 }, { n: "项目B", k: 1 }],
    settings: {
      prefill: true,
      projects: [{ n: xssProject, k: 0 }, { n: "项目B", k: 1 }],
    },
    projectId: () => currentPid,
    here: 0,
    pc: false,
    suggestions: () => [],
    tileIcon: () => "",
    modelCard: () => "",
    fm: () => "访达",
    indexAuthNotice: "说明",
    libraryActionError: "",
    dot: () => "",
    folders: [],
    items: [],
    themes: [{ bg: "#fff", fg: "#111" }],
    children: () => [],
    ancestors: () => [],
    proj: (n) => (n === 0 ? xssProject : "项目B"),
    directory: () => ({ n: "", p: 0, parent: 0 }),
    kindBar: () => "",
    legend: () => "",
    listed: () => [],
    subfolders: () => [],
    countIn: () => 0,
    pathName: () => "项目",
    breadcrumb: () => "",
  };

  const undoSlice = sliceBetween(
    rendererSrc,
    "function isAutoOrganizeUndoForProject(",
    "function formState(",
  );
  const barSlice = sliceBetween(
    rendererSrc,
    "function projectTop(",
    "function stats(",
  );
  const settingsSlice = sliceBetween(
    rendererSrc,
    "function settingsPage(",
    "function mkdir(",
  );
  vm.runInNewContext(
    undoSlice +
      "\n" +
      barSlice +
      "\n" +
      settingsSlice +
      "\nthis.isAutoOrganizeUndoForProject = isAutoOrganizeUndoForProject;" +
      "\nthis.undoOrganizeProjectName = undoOrganizeProjectName;" +
      "\nthis.undoBar = undoBar;" +
      "\nthis.projectTop = projectTop;" +
      "\nthis.sourceBar = sourceBar;" +
      "\nthis.settingsPage = settingsPage;",
    ctx,
  );

  // 1) 项目 A（pid=0）匹配并显示项目名且 XSS 转义
  assert.equal(ctx.isAutoOrganizeUndoForProject(currentUndo, 0), true);
  assert.equal(ctx.isAutoOrganizeUndoForProject(currentUndo, 1), false);
  assert.equal(ctx.isAutoOrganizeUndoForProject(currentUndo, -1), false);
  assert.equal(ctx.undoOrganizeProjectName(currentUndo), xssProject);

  currentPid = 0;
  const barA = ctx.projectTop(0, []);
  assert.match(barA, /id="undoBar"/, "项目 A 必须显示撤销条");
  assert.match(barA, /项目「项目A&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;」/);
  assert.doesNotMatch(barA, /<img src=x|<script>/);

  // 2) 项目 B（pid=1）彻底隐藏
  currentPid = 1;
  const barB = ctx.projectTop(1, []);
  assert.doesNotMatch(barB, /id="undoBar"/, "项目 B 绝不能显示项目 A 的智能整理撤销条");

  // 3) 首页 / 全部 / 收集箱 / 星标（sourceBar, pid=-1）彻底隐藏 auto-organize 撤销条
  currentPid = -1;
  const srcBarAuto = ctx.sourceBar();
  assert.doesNotMatch(srcBarAuto, /id="undoBar"/, "非项目页绝不能显示 auto-organize 撤销条");

  // 4) 设置页保留撤销卡片并标注项目名 + XSS 转义
  const setHtml = ctx.settingsPage();
  assert.match(setHtml, /id="settingsAutoOrganizeUndoBtn"/);
  assert.match(setHtml, /项目「项目A&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;」/);
  assert.doesNotMatch(setHtml, /<img src=x|<script>/);

  // 5) 非 auto-organize（传统 AI 归档）撤销条在 sourceBar 仍保持原行为
  const archiveUndo = { kind: "archive", at: Date.UTC(2026, 11, 31, 9, 0), count: 2, moves: [] };
  ctx.machine = () => ({ label: "Mac", lib: { path: "/tmp/lib" }, undo: archiveUndo });
  const srcBarArchive = ctx.sourceBar();
  assert.match(srcBarArchive, /id="undoBar"/, "非 auto-organize 撤销条在 sourceBar 应维持既有行为");
  assert.match(srcBarArchive, /撤销本次归档/);

  // 6) 历史兼容：无 live projects 名时回退到 persisted projectName，异常非字符串（null/12345/{}/[]）回退到 "原项目"
  ctx.projects = [];
  ctx.settings.projects = [];
  assert.equal(ctx.undoOrganizeProjectName(currentUndo), "持久化旧名");
  for (const badName of [undefined, null, 12345, {}, []]) {
    assert.equal(
      ctx.undoOrganizeProjectName({
        kind: "auto-organize",
        organize: { projectIndex: 9, projectName: badName },
      }),
      "原项目",
    );
  }
});

// ============================================================
// 修复 2：三层分流 + 设置页可展开明细跨 500ms 轮询不折叠 + 快捷操作 + XSS
// ============================================================

test("UX2-1：indexIssues 四分组精准分类（仅按文件名/超出上限/部分完成/需核对）与 fail-safe 未知异常归类", () => {
  const actionsSrc = readSrc("actions.js");
  const items = [
    {
      id: 101,
      deleted: 0,
      p: 0,
      dir: 0,
      title: '合同资料<script>1</script>',
      files: [
        { key: "k-doc", name: "旧合同<1>.doc" },
        { key: "k-zip", name: "附件包.zip" },
        { key: "k-img", name: "纯图标.png" },
      ],
    },
    {
      id: 102,
      deleted: 0,
      p: 1,
      dir: 2,
      title: "财务汇总",
      files: [
        { key: "k-big", name: "超大报告.pdf" },
        { key: "k-part", name: "扫描件.pdf" },
        { key: "k-enc", name: "加密合同.pdf" },
        { key: "k-unk", name: "神秘文件.txt" },
      ],
    },
  ];
  const box = {
    items,
    projects: [{ n: "法务<部>" }, { n: "财务部" }],
    esc: escHtml,
  };
  vm.runInNewContext(
    sliceBetween(actionsSrc, "function indexIssues(", "const retryingHere ="),
    box,
  );

  // 场景 A：仅 3 个正常仅按文件名项（旧 .doc / .zip / 无文字图）-> 不再误标"需核对"
  const only3 = box.indexIssues([
    { key: "k-doc", error: "仅可按文件名搜索，请用可信软件另存为 DOCX" },
    { key: "k-zip", error: "暂不支持该格式" },
    { key: "k-img", error: "未识别到文字" },
  ]);
  assert.equal(only3.counts.filenameOnly, 3);
  assert.equal(only3.counts.anomalies, 0);
  assert.equal(only3.counts.limitExceeded, 0);
  assert.equal(only3.counts.partial, 0);
  assert.equal(only3.summary, "3 个附件仅按文件名索引");
  assert.doesNotMatch(only3.summary, /需核对/);

  // 场景 B：混合（加密异常 + 未知 fail-safe 异常 + 部分完成 + 超出上限 + 2 个仅按文件名）
  const mixed = box.indexIssues([
    { key: "k-doc", error: "仅可按文件名搜索，请用可信软件另存为 DOCX" },
    { key: "k-zip", error: "暂不支持该格式" },
    { key: "k-big", error: "超过 100 页，请拆分 PDF" },
    { key: "k-part", error: "部分完成，位置或区域缺失，请重试", partial: true, missingPages: [3, 5] },
    { key: "k-enc", error: "需要密码或禁止复制" },
    { key: "k-unk", error: "从未见过的底盘报错码 XYZ" },
  ]);
  assert.equal(mixed.counts.anomalies, 2, "加密与未知报错必须 fail-safe 归入 anomalies");
  assert.equal(mixed.counts.partial, 1);
  assert.equal(mixed.counts.limitExceeded, 1);
  assert.equal(mixed.counts.filenameOnly, 2);
  assert.match(mixed.summary, /2 个附件需核对/);
  assert.match(mixed.summary, /1 个(?:附件)?部分完成/);
  assert.match(mixed.summary, /1 个(?:附件)?超出解析上限/);
  assert.match(mixed.summary, /2 个(?:附件)?仅按文件名索引/);

  // 明细渲染排序：anomalies -> partial -> limitExceeded -> filenameOnly，且 XSS 严格转义
  assert.equal(typeof box.renderIndexIssuesHtml, "function", "必须提供共享明细渲染函数 renderIndexIssuesHtml");
  const html = box.renderIndexIssuesHtml(
    [
      { key: "k-doc", error: "仅可按文件名搜索，请用可信软件另存为 DOCX" },
      { key: "k-enc", error: "需要密码或禁止复制" },
      { key: "k-big", error: "超过 100 页，请拆分 PDF" },
    ],
    { interactive: true },
  );
  const posEnc = html.indexOf("加密合同.pdf");
  const posBig = html.indexOf("超大报告.pdf");
  const posDoc = html.indexOf("旧合同&lt;1&gt;.doc");
  assert.ok(posEnc >= 0 && posBig > posEnc && posDoc > posBig, "明细必须按 anomalies -> limitExceeded -> filenameOnly 排序");
  assert.doesNotMatch(html, /<script>1<\/script>|<部>/, "标题、文件名、项目名必须纯文本转义防 XSS");
  assert.match(html, /data-a="locateIssue:101:0"/, "每行必须提供定位并查看快捷操作");
  assert.doesNotMatch(html, /revealIssue/, "不得在设置页/搜索窗明细行暴露失效的 revealIssue 按钮");
  assert.match(html, /data-a="refreshIndexStatus"/, "真实异常项必须提供重新核对快捷按钮");
});

test("UX2-3（P1-1）：彻底移除失效 revealIssue，定位并查看跳入详情高亮目标附件并受控清理计时器", () => {
  const actionsSrc = readSrc("actions.js");
  const rendererSrc = readSrc("renderer.js");
  const styleSrc = readSrc("style.css");

  assert.doesNotMatch(actionsSrc, /revealIssue/, "actions.js 不得生成 revealIssue 按钮");
  assert.doesNotMatch(rendererSrc, /case "revealIssue":/, "renderer.js 不得保留失效 revealIssue 分支");
  assert.match(actionsSrc, /定位并查看/, "明细行按钮应为「定位并查看」");
  assert.match(
    rendererSrc,
    /已定位到对应附件，如附件已锁定请先点击「重新检查文件」再展开查看或显示原件/,
    "locateIssue 必须贴合详情页锁定态引导提示",
  );
  assert.match(rendererSrc, /att-locate-flash/, "locateIssue 必须高亮对应附件");
  assert.match(rendererSrc, /function closeDialog\(\)[\s\S]{0,400}attachHighlightTimer/, "closeDialog 必须清理附件高亮计时器");
  assert.match(styleSrc, /\.att-locate-flash\b/, "style.css 必须定义 .att-locate-flash 样式");
});

test("UX2-4（P2-3）：limitExceeded 仅精确匹配真实生产端超限/编码/扩展名不符文案，宽泛文本一律 fail-safe 归入 anomalies", () => {
  const actionsSrc = readSrc("actions.js");
  const box = {
    items: [
      {
        id: 1,
        deleted: 0,
        p: 0,
        dir: 0,
        title: "核验样本",
        files: [
          { key: "k1", name: "a.pdf" },
          { key: "k2", name: "b.docx" },
          { key: "k3", name: "c.png" },
          { key: "k4", name: "d.txt" },
          { key: "k5", name: "e.pdf" },
          { key: "k6", name: "f.doc" },
          { key: "k7", name: "g.xlsx" },
          { key: "k8", name: "h.txt" },
        ],
      },
    ],
    projects: [{ n: "项目" }],
    esc: escHtml,
  };
  vm.runInNewContext(
    sliceBetween(actionsSrc, "function indexIssues(", "const retryingHere ="),
    box,
  );

  // 必须 fail-safe 归入 anomalies 的宽泛/未知/运行故障/自造数字文案（R3 P2）
  assert.doesNotMatch(actionsSrc, /LIMIT_EXCEEDED_PATTERNS/, "actions.js 必须彻底移除任意位数数字正则");
  const falseLimitCandidates = [
    { key: "k1", error: "超过权限上限，登记损坏" },
    { key: "k2", error: "扩展名与未知格式不符" },
    { key: "k3", error: "识别内存超过上限" },
    { key: "k4", error: "超过解压条目上限 0" },
    { key: "k5", error: "超过正文上限 000 单元" },
    { key: "k6", error: "超过 99999999999 页，请拆分 PDF" },
  ];
  const badRes = box.indexIssues(falseLimitCandidates);
  assert.equal(badRes.counts.anomalies, 6, "宽泛/未知/OOM/自造数字文案必须全部归入 anomalies");
  assert.equal(badRes.counts.limitExceeded, 0, "宽泛/未知/OOM/自造数字文案绝不能误归为 limitExceeded");
  assert.equal(badRes.counts.filenameOnly, 0);

  // 全部 19 条生产端真实硬编码常量正例必须归入 limitExceeded
  const realLimits = [
    "文件超过 64 MB，请拆分",
    "文本超过 6 MB，请拆分",
    "超过 100 页，请拆分 PDF",
    "超过 6000 万像素，请缩小图片",
    "系统不支持该图片长边，请拆分图片",
    "正文超过上限",
    "超过解压或正文上限",
    "超过 4000000 字节正文上限",
    "超过解压条目上限 3000",
    "超过解压总量上限 64000000 字节",
    "重复 XML 或超过解压单项上限 16000000 字节",
    "超过解压 XML 累计上限 32000000 字节",
    "超过正文上限 1500000 单元",
    "超过段落或单元格上限 50000",
    "超过 256 张工作表上限",
    "扩展名与文件格式不符",
    "扩展名与旧文件格式不符",
    "请转换为 UTF-8 文本",
    "不支持的文本编码",
  ].map((error, idx) => ({ key: "k" + ((idx % 8) + 1), error }));
  const okRes = box.indexIssues(realLimits);
  assert.equal(okRes.counts.limitExceeded, realLimits.length);
  assert.equal(okRes.counts.anomalies, 0);
});

test("UX2-2：设置页展开明细在 500ms 轮询重绘期间保持展开不折叠，view.clear() 彻底清理", async () => {
  const rendererSrc = readSrc("renderer.js");
  const actionsSrc = readSrc("actions.js");
  const timers = new Map();
  let nextId = 1;
  let pollStep = 0;

  const responses = [
    {
      paused: false,
      failed: false,
      working: true,
      done: 5,
      total: 8,
      cache: "/tmp/c.sqlite",
      size: 2048,
      errors: [{ key: "k-doc", error: "仅可按文件名搜索，请用可信软件另存为 DOCX" }],
    },
    {
      paused: false,
      failed: false,
      working: true,
      done: 6,
      total: 8,
      cache: "/tmp/c.sqlite",
      size: 4096,
      errors: [
        { key: "k-doc", error: "仅可按文件名搜索，请用可信软件另存为 DOCX" },
        { key: "k-zip", error: "暂不支持该格式" },
      ],
    },
    {
      paused: false,
      failed: false,
      working: false,
      done: 5,
      total: 8,
      cache: "/tmp/c.sqlite",
      size: 4096,
      errors: [
        { key: "k-doc", error: "仅可按文件名搜索，请用可信软件另存为 DOCX" },
        { key: "k-zip", error: "暂不支持该格式" },
        { key: "k-img", error: "未识别到文字" },
      ],
    },
  ];

  // 构造支持 details.open 持久查询的模拟容器
  let detailsOpenState = false;
  let detailsScrollTop = 42;
  const issuesWrap = {
    hidden: true,
    _html: "",
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      this._html = v;
      // 模拟浏览器解析 <details ... open>
      if (/<details[^>]*\bopen\b/.test(v)) detailsOpenState = true;
      else if (v.includes("<details")) detailsOpenState = false;
    },
    querySelector(sel) {
      if (sel === ".privacy-issues-details" && this._html.includes("privacy-issues-details")) {
        return {
          get open() {
            return detailsOpenState;
          },
          set open(val) {
            detailsOpenState = !!val;
          },
          addEventListener() {},
        };
      }
      if (sel === ".privacy-issues-list" && this._html.includes("privacy-issues-list")) {
        return {
          get scrollTop() {
            return detailsScrollTop;
          },
          set scrollTop(v) {
            detailsScrollTop = v;
          },
        };
      }
      return null;
    },
  };

  const els = {
    privacyStatus: makeFakeElement("p"),
    privacyBadge: makeFakeElement("span"),
    privacyActions: makeFakeElement("div"),
    privacyIssuesWrap: issuesWrap,
    privacyDetailsBody: makeFakeElement("div"),
    rollbackButton: makeFakeElement("span"),
    snapshotTime: makeFakeElement("p"),
  };
  els.rollbackButton.hidden = true;
  els.snapshotTime.hidden = true;

  const ctx = {
    $: (id) => els[id],
    esc: escHtml,
    btn: (cmd, label) => `<button data-a="${cmd}">${label}</button>`,
    items: [
      {
        id: 1,
        deleted: 0,
        p: 0,
        dir: 0,
        title: "混合测试资料",
        files: [
          { key: "k-doc", name: "a.doc" },
          { key: "k-zip", name: "b.zip" },
          { key: "k-img", name: "c.png" },
        ],
      },
    ],
    projects: [{ n: "默认项目" }],
    validProgress: (r) => Number.isSafeInteger(r?.done) && Number.isSafeInteger(r?.total) && Array.isArray(r?.errors),
    updatingIndex: () => false,
    queryWorking: (r) => !!(r && !r.failed && !r.paused && r.working === true),
    bindRebuildControl: () => {},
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
    accessToken: "tok-ux2",
    indexGeneration: 1,
    settings: { id: "lib-1", rev: 1, migration: null },
    device: { lib: { path: "/tmp/lib-1" } },
    checkingRollback: "核对中…",
    pendingLibErrorScroll: false,
    call: async () => responses[Math.min(pollStep++, responses.length - 1)],
    setTimeout: (fn) => {
      const id = nextId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  vm.runInNewContext(
    sliceBetween(actionsSrc, "function indexIssues(", "const retryingHere =") +
      "\n" +
      sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus;",
    ctx,
  );

  // 首轮拿到 1 个误差项，面板默认收起
  await ctx.refreshSettingsStatus();
  assert.equal(issuesWrap.hidden, false);
  assert.match(issuesWrap.innerHTML, /查看这 1 个附件明细/);
  assert.equal(detailsOpenState, false, "默认应处于收起状态");

  // 用户手动展开面板
  detailsOpenState = true;
  // 500ms 第 1 次轮询（新增第 2 个误差项导致 HTML 刷新）-> 必须保持展开！
  const [[tid1, fn1]] = [...timers.entries()];
  timers.delete(tid1);
  await fn1();
  assert.match(issuesWrap.innerHTML, /查看这 2 个附件明细/);
  assert.equal(detailsOpenState, true, "500ms 轮询刷新明细时不得把用户展开的面板刷合");

  // 500ms 第 2 次轮询（收尾 3 个仅按文件名索引）-> 仍保持展开，且状态文案无"需核对"
  const [[tid2, fn2]] = [...timers.entries()];
  timers.delete(tid2);
  await fn2();
  assert.match(issuesWrap.innerHTML, /查看这 3 个附件明细/);
  assert.equal(detailsOpenState, true, "收尾更新后仍必须保持展开");
  assert.match(els.privacyStatus.textContent, /3 个附件仅按文件名索引/);
  assert.doesNotMatch(els.privacyStatus.textContent, /需核对/);

  ctx.settingsView.clear();
  assert.equal(timers.size, 0);
  assert.equal(issuesWrap.hidden, true);
  assert.equal(issuesWrap.innerHTML, "");
});

// ============================================================
// 修复 3：按钮按压动效、withButtonBusy 防连点/220ms/view.clear() 0 泄漏、模型与静默成功回执
// ============================================================

test("UX3-1：style.css 包含按压微动效、.is-busy 旋转环、.is-done 与 prefers-reduced-motion 停用", () => {
  const css = readSrc("style.css");
  assert.match(css, /transform\s+0\.1s\s+ease-out/, "button transition 必须补充 transform 0.1s ease-out");
  assert.match(css, /button:not\(:disabled\):active[\s\S]{0,160}scale\(0\.985\)/, "button:active 必须包含克制按压缩放");
  assert.match(css, /\.is-busy\b[\s\S]{0,200}pointer-events:\s*none/, "必须定义 .is-busy 忙碌禁用样式");
  assert.match(css, /\.is-busy::before[\s\S]{0,260}animation:/, "必须定义 .is-busy::before 纯 CSS 旋转环");
  assert.match(css, /\.is-done\b/, "必须定义 .is-done 短时完成态");
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]{0,400}transform:\s*none/,
    "prefers-reduced-motion 下必须停用位移缩放",
  );
});

test("UX3-2：withButtonBusy 防连点、满足 220ms 最小可视时间、支持 disconnected 节点，且纳入 view 统一清理零泄漏", async () => {
  const rendererSrc = readSrc("renderer.js");
  assert.match(rendererSrc, /async function withButtonBusy\(/, "renderer.js 必须定义 withButtonBusy");

  let now = 1000;
  let nextTid = 1;
  const timers = new Map();
  const ctx = {
    Date: { now: () => now },
    setTimeout: (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };
  vm.runInNewContext(
    sliceBetween(rendererSrc, "const busyButtons =", "function runRefreshIndexStatus(") +
      "\nthis.withButtonBusy = withButtonBusy;",
    ctx,
  );

  // 1) 防连点重入 + 220ms 最小可视时长 + 1.4s .is-done 回执
  const btn = makeFakeElement("button", "重新核对");
  let runs = 0;
  let resolveJob;
  const p1 = ctx.withButtonBusy(
    btn,
    "正在核对…",
    () => {
      runs++;
      return new Promise((r) => {
        resolveJob = r;
      });
    },
    { doneText: "✓ 已核对" },
  );
  // 连点第二次立即被拦截
  const p2 = ctx.withButtonBusy(btn, "正在核对…", () => {
    runs++;
  });
  assert.equal(runs, 1, "忙碌中二次点击必须被拦截");
  assert.equal(btn.disabled, true);
  assert.equal(btn.classList.contains("is-busy"), true);
  assert.equal(btn.getAttribute("aria-busy"), "true");
  assert.equal(btn.textContent, "正在核对…");

  // 极速 20ms 返回 -> 应调度剩余 200ms 最小忙碌定时器
  now += 20;
  resolveJob("ok");
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.size, 1, "极速返回后应等待剩余 200ms 防闪烁");
  const [[tidMin, tMin]] = [...timers.entries()];
  assert.equal(tMin.ms, 200);
  timers.delete(tidMin);
  now += 200;
  tMin.fn();
  await Promise.all([p1, p2]);

  assert.equal(btn.disabled, false);
  assert.equal(btn.classList.contains("is-busy"), false);
  assert.equal(btn.getAttribute("aria-busy"), null);
  assert.equal(btn.classList.contains("is-done"), true);
  assert.equal(btn.textContent, "✓ 已核对");
  assert.equal(timers.size, 1, "应调度 1400ms .is-done 恢复定时器");

  const [[tidDone, tDone]] = [...timers.entries()];
  assert.equal(tDone.ms, 1400);
  timers.delete(tidDone);
  tDone.fn();
  assert.equal(btn.classList.contains("is-done"), false);
  assert.equal(btn.textContent, "重新核对");

  // 2) 纳入 settingsView 统一清理（trackTimer）时，view.clear() 后待执行计时器严格为 0
  const tracked = new Set();
  const trackTimer = (fn, ms) => {
    const id = nextTid++;
    timers.set(id, { fn, ms });
    tracked.add(id);
    return id;
  };
  const clearAllTracked = () => {
    for (const id of tracked) {
      timers.delete(id);
    }
    tracked.clear();
  };
  const btn2 = makeFakeElement("button", "重新核对");
  const pTracked = ctx.withButtonBusy(
    btn2,
    "正在核对…",
    async () => "done",
    { doneText: "✓ 已核对", scheduleTimer: trackTimer },
  );
  await new Promise((r) => setImmediate(r));
  // 处于 220ms 最小等待态，模拟 view.clear() 提前退场
  assert.equal(timers.size, 1);
  clearAllTracked();
  assert.equal(timers.size, 0, "view.clear() 后 220ms 计时器残留必须严格为 0");
  // 同时验证 disconnected 节点不抛错
  btn2.isConnected = false;
  // 让 pTracked 结束（若 trackTimer 取消了回调不会阻塞外部，验证普通已完成态 1.4s 清理）
  const btn3 = makeFakeElement("button", "重新核对");
  await ctx.withButtonBusy(btn3, "正在核对…", async () => "ok", {
    minMs: 0,
    doneText: "✓ 已核对",
    scheduleTimer: trackTimer,
  });
  assert.equal(timers.size, 1, "1.4s .is-done 定时器必须纳入 trackTimer");
  clearAllTracked();
  assert.equal(timers.size, 0, "view.clear() 后 1.4s 计时器残留必须严格为 0");
  void pTracked;
});

test("UX3-3：高频按钮接入检查（refreshIndexStatus、modelTest/modelList、backup/open/recover/reveal/togglePrefill、organize-ui）", () => {
  const rendererSrc = readSrc("renderer.js");
  const actionsSrc = readSrc("actions.js");
  const modelSrc = readSrc("model-ui.js");
  const orgSrc = readSrc("organize-ui.js");

  // 1) refreshIndexStatus 保留 { recover: true } 并在 120 字符内，且有轻提示回执
  assert.match(rendererSrc, /case "refreshIndexStatus":[\s\S]{0,120}refreshSettingsStatus\(\{\s*recover:\s*true\s*\}\)/);
  assert.match(rendererSrc, /索引状态已核对/);

  // 2) modelTest / modelList 接入 withButtonBusy
  assert.match(modelSrc, /withButtonBusy[\s\S]{0,200}正在拉取…|正在测试…/);

  // 3) actions.js 接入 backup / reveal:lib / togglePrefill 轻提示与忙碌态
  assert.match(actionsSrc, /已在访达中打开资料库目录|已在.+中打开资料库目录/);
  assert.match(actionsSrc, /已开启入库预填|已关闭入库预填/);
  assert.match(actionsSrc, /withButtonBusy/);

  // 4) organize-ui.js 核心异步按钮对齐 .is-busy
  assert.match(orgSrc, /is-busy/);
});

test("UX3-4（P2-1）：view.clear({ keepDom: true }) 取消 220ms 最小等待时立即结算 Promise，按钮恢复可点击、计时器严格为 0 且抑制旧回执", async () => {
  const rendererSrc = readSrc("renderer.js");
  let now = 1000;
  let nextTid = 1;
  const timers = new Map();
  let toastCount = 0;

  const els = {
    privacyStatus: makeFakeElement("p"),
    privacyBadge: makeFakeElement("span"),
    privacyActions: makeFakeElement("div"),
    privacyIssuesWrap: makeFakeElement("div"),
    privacyDetailsBody: makeFakeElement("div"),
    rollbackButton: makeFakeElement("span"),
    snapshotTime: makeFakeElement("p"),
  };
  els.rollbackButton.hidden = true;
  els.snapshotTime.hidden = true;

  const ctx = {
    Date: { now: () => now },
    $: (id) => els[id],
    esc: escHtml,
    btn: (cmd, label) => `<button data-a="${cmd}">${label}</button>`,
    validProgress: () => true,
    indexIssues: () => ({ summary: "" }),
    updatingIndex: () => false,
    queryWorking: () => false,
    bindRebuildControl: () => {},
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
    accessToken: "tok-p21",
    indexGeneration: 1,
    settings: { id: "lib-1", rev: 1, migration: null },
    device: { lib: { path: "/tmp/lib-1" } },
    checkingRollback: "核对中…",
    pendingLibErrorScroll: false,
    call: async () => ({ paused: false, failed: false, working: false, done: 2, total: 2, errors: [], cache: "/tmp/c.sqlite", size: 512 }),
    msg: () => { toastCount++; },
    setTimeout: (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  vm.runInNewContext(
    sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\n" +
      sliceBetween(rendererSrc, "const busyButtons =", "async function act(") +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus;" +
      "\nthis.withButtonBusy = withButtonBusy;",
    ctx,
  );

  await ctx.refreshSettingsStatus();
  const btn = makeFakeElement("button", "重新核对");
  const p = ctx.withButtonBusy(
    btn,
    "正在核对…",
    async () => {
      now += 20;
      return "ok";
    },
    {
      minMs: 220,
      doneText: "✓ 已核对",
      scheduleTimer: (fn, ms, onCancel) => ctx.settingsView?.trackTimer?.(fn, ms, onCancel) ?? null,
      cancelTimer: (tid) => ctx.settingsView?.cancelTimer?.(tid),
      onDone: () => {
        toastCount++;
      },
    },
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(btn.disabled, true);
  assert.equal(btn.classList.contains("is-busy"), true);
  assert.equal(timers.size, 1, "处于 220ms 最小等待期");

  // 触发 view.clear({ keepDom: true }) -> 必须立即结算等待 Promise 并恢复按钮可用！
  ctx.settingsView.clear({ keepDom: true });
  assert.equal(timers.size, 0, "view.clear 后待执行计时器必须严格为 0");
  await Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error("P2-1_HUNG_BUSY")), 100)),
  ]);
  assert.equal(btn.disabled, false, "取消后按钮必须恢复可点击");
  assert.equal(btn.classList.contains("is-busy"), false, "取消后必须移除 .is-busy");
  assert.equal(btn.classList.contains("is-done"), false, "已取消请求不得展示过时 .is-done");
  assert.equal(btn.textContent, "重新核对", "取消后必须恢复原始文案");
  assert.equal(toastCount, 0, "已取消请求不得触发旧轻提示回执");

  // 再次点击必须能正常执行第二轮
  let secondRan = false;
  await ctx.withButtonBusy(
    btn,
    "正在核对…",
    async () => {
      secondRan = true;
    },
    { minMs: 0 },
  );
  assert.equal(secondRan, true, "恢复后必须允许再次点击");
});

test("UX3-5（P2-2）：300ms .is-done 窗口内连续点击「重新核对」不重叠 .is-done/.is-busy，1.9s 后恢复原始文案且零残留计时器", async () => {
  const rendererSrc = readSrc("renderer.js");
  let now = 1000;
  let nextTid = 1;
  const timers = new Map();
  const ctx = {
    Date: { now: () => now },
    setTimeout: (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, due: now + ms, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };
  vm.runInNewContext(
    sliceBetween(rendererSrc, "const busyButtons =", "function runRefreshIndexStatus(") +
      "\nthis.withButtonBusy = withButtonBusy;",
    ctx,
  );

  const flushDue = async () => {
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.due <= now).sort((a, b) => a[1].due - b[1].due);
      if (!due.length) break;
      const [id, t] = due[0];
      timers.delete(id);
      t.fn();
      await new Promise((r) => setImmediate(r));
    }
  };

  const btn = makeFakeElement("button", "重新核对");

  // 第 1 轮完成 -> 进入 1400ms .is-done ("✓ 已核对")
  const p1 = ctx.withButtonBusy(btn, "正在核对…", async () => "ok", {
    minMs: 220,
    doneMs: 1400,
    doneText: "✓ 已核对",
  });
  await new Promise((r) => setImmediate(r));
  now += 220;
  await flushDue();
  await p1;
  assert.equal(btn.classList.contains("is-done"), true);
  assert.equal(btn.textContent, "✓ 已核对");
  assert.equal(timers.size, 1, "第 1 轮 1.4s 恢复定时器在途");

  // 300ms 后（仍在 .is-done 窗口内）连续点击第 2 轮
  now += 300;
  let resolveRun2;
  const p2 = ctx.withButtonBusy(
    btn,
    "正在核对…",
    () => new Promise((r) => { resolveRun2 = r; }),
    { minMs: 220, doneMs: 1400, doneText: "✓ 已核对" },
  );
  assert.equal(btn.classList.contains("is-busy"), true, "第 2 轮期间 is-busy 必须为 true");
  assert.equal(btn.classList.contains("is-done"), false, "第 2 轮期间绝不能与 is-done 重叠");
  assert.equal(btn.textContent, "正在核对…");
  assert.equal(timers.size, 0, "第 1 轮遗留的 1.4s .is-done 定时器必须已取消");

  // 第 2 轮在 50ms 完成 -> 等待剩余 170ms -> 进入新 1.4s .is-done
  now += 50;
  resolveRun2("ok");
  await new Promise((r) => setImmediate(r));
  now += 170;
  await flushDue();
  await p2;
  assert.equal(btn.classList.contains("is-busy"), false);
  assert.equal(btn.classList.contains("is-done"), true);
  assert.equal(btn.textContent, "✓ 已核对");
  assert.equal(timers.size, 1);

  // 推进 1400ms（累计自第 2 轮起 <1.9s）-> 恢复稳定原始文案 "重新核对" 且待执行计时器为 0
  now += 1400;
  await flushDue();
  assert.equal(btn.classList.contains("is-done"), false);
  assert.equal(btn.classList.contains("is-busy"), false);
  assert.equal(btn.textContent, "重新核对", "绝不能永久停留在 ✓ 已核对");
  assert.equal(timers.size, 0, "恢复后待执行计时器必须严格为 0");
});

test("UX3-6（R3 P2）：refreshIndexStatus 在途期间被新一轮 refreshSettingsStatus({recover:true}) 替代后，旧回执被彻底抑制（无 .is-done / 无 ✓ 已核对 / 无轻提示 / 计时器为 0）", async () => {
  const rendererSrc = readSrc("renderer.js");
  let now = 1000;
  let nextTid = 1;
  const timers = new Map();
  const toasts = [];
  const pendingCalls = [];

  const els = {
    privacyStatus: makeFakeElement("p"),
    privacyBadge: makeFakeElement("span"),
    privacyActions: makeFakeElement("div"),
    privacyIssuesWrap: makeFakeElement("div"),
    privacyDetailsBody: makeFakeElement("div"),
    rollbackButton: makeFakeElement("span"),
    snapshotTime: makeFakeElement("p"),
  };
  els.rollbackButton.hidden = true;
  els.snapshotTime.hidden = true;

  const ctx = {
    Date: { now: () => now },
    $: (id) => els[id],
    esc: escHtml,
    btn: (cmd, label) => `<button data-a="${cmd}">${label}</button>`,
    validProgress: () => true,
    indexIssues: () => ({ summary: "" }),
    updatingIndex: () => false,
    queryWorking: () => false,
    bindRebuildControl: () => {},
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
    accessToken: "tok-r3",
    indexGeneration: 1,
    settings: { id: "lib-1", rev: 1, migration: null },
    device: { lib: { path: "/tmp/lib-1" } },
    checkingRollback: "核对中…",
    pendingLibErrorScroll: false,
    call: () =>
      new Promise((resolve) => {
        pendingCalls.push(resolve);
      }),
    msg: (t) => {
      toasts.push(t);
    },
    setTimeout: (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  vm.runInNewContext(
    sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\n" +
      sliceBetween(rendererSrc, "const busyButtons =", "async function act(") +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus;" +
      "\nthis.runRefreshIndexStatus = runRefreshIndexStatus;",
    ctx,
  );

  // 初始化设置页视图
  const pInit = ctx.refreshSettingsStatus();
  pendingCalls.shift()({ paused: false, failed: false, working: false, done: 3, total: 3, errors: [], cache: "/tmp/c.sqlite", size: 512 });
  await pInit;

  const btn = makeFakeElement("button", "重新核对");
  btn.closest = () => btn;

  // 1) 发起第 1 轮 refreshIndexStatus（在途挂起，绑定 view1）
  const pOld = ctx.runRefreshIndexStatus({ target: btn }, () =>
    ctx.refreshSettingsStatus({ recover: true }),
  );
  const view1 = ctx.settingsView;
  assert.equal(btn.classList.contains("is-busy"), true);
  assert.equal(btn.textContent, "正在核对…");

  // 2) 在途期间立即触发新一轮 refreshSettingsStatus({ recover: true }) -> 使 view1.invalid = true，切换到 view2
  const pNew = ctx.refreshSettingsStatus({ recover: true });
  const view2 = ctx.settingsView;
  assert.notEqual(view1, view2);
  assert.equal(view1.invalid, true);

  // 先结算新一轮 view2，再结算过时的旧轮 view1
  const resolveCall1 = pendingCalls.shift();
  const resolveCall2 = pendingCalls.shift();
  resolveCall2({ paused: false, failed: false, working: false, done: 3, total: 3, errors: [], cache: "/tmp/c.sqlite", size: 512 });
  await pNew;

  now += 250;
  resolveCall1({ paused: false, failed: false, working: false, done: 3, total: 3, errors: [], cache: "/tmp/c.sqlite", size: 512 });
  await pOld;

  // 断言旧回执被彻底抑制：无 .is-done、无 "✓ 已核对"、无轻提示、恢复原始 "重新核对"、待执行计时器严格为 0
  assert.equal(btn.classList.contains("is-busy"), false);
  assert.equal(btn.classList.contains("is-done"), false, "旧请求结算不得写入 .is-done");
  assert.equal(btn.textContent, "重新核对", "旧请求结算必须恢复原始文案重新核对");
  assert.equal(btn.disabled, false);
  assert.equal(toasts.length, 0, "旧请求结算不得弹出过时轻提示");
  assert.equal(timers.size, 0, "待执行计时器必须严格为 0");
});
