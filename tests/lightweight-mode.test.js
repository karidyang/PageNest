"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");
const { Library } = require("../library");
const { ContentIndex } = require("../content");

const ROOT = path.resolve(__dirname, "..");

function findRecognizeBin() {
  for (const p of [path.join(ROOT, "recognize"), path.join(ROOT, "dist", "recognize")]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function waitConverged(index, q = "") {
  for (let i = 0; i < 200; i++) {
    const r = await index.query(q);
    if (!r.failed && r.working === false) return r;
    await new Promise((res) => setTimeout(res, 25));
  }
  assert.fail("等待轻量索引收敛超时");
}

function buildPdf(streams) {
  const objs = [];
  const add = (b) => {
    objs.push(b);
    return objs.length;
  };
  const fontId = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = streams.map((s) => {
    const buf = Buffer.from(s, "ascii");
    const cid = add(
      Buffer.concat([Buffer.from(`<< /Length ${buf.length} >>\nstream\n`), buf, Buffer.from("\nendstream")]),
    );
    return add(
      `<< /Type /Page /Parent __P__ 0 R /MediaBox [0 0 595 842] /CropBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${cid} 0 R >>`,
    );
  });
  const pid = add(
    `<< /Type /Pages /Kids [${pageIds.map((i) => i + " 0 R").join(" ")}] /Count ${pageIds.length} >>`,
  );
  const cat = add(`<< /Type /Catalog /Pages ${pid} 0 R >>`);
  const parts = [Buffer.from("%PDF-1.4\n")];
  const off = [0];
  let pos = parts[0].length;
  for (let i = 0; i < objs.length; i++) {
    off.push(pos);
    let b = objs[i];
    if (typeof b === "string") b = Buffer.from(b.replace("__P__", String(pid)));
    const p = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), b, Buffer.from("\nendobj\n")]);
    parts.push(p);
    pos += p.length;
  }
  let x = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) x += `${String(off[i]).padStart(10, "0")} 00000 n \n`;
  x += `trailer\n<< /Size ${objs.length + 1} /Root ${cat} 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  parts.push(Buffer.from(x));
  return Buffer.concat(parts);
}

test("LW-1：旧用户历史配置目录（含 authority.sqlite / v1.seal / DELETE 模式 content.sqlite）无缝升级至 WAL 并正常检索", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw1-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  t.after(async () => {
    await index?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib"), "legacy-secret");
  const sample = path.join(root, "contract.txt");
  await fsp.writeFile(sample, "旧版升级平滑迁移验证词 LegacyWalToken99");
  await lib.save({
    transfer: "copy",
    title: "旧版样本",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(sample)],
  });

  // 预埋 Phase 1 历史残留与 DELETE 模式 content.sqlite
  await fsp.writeFile(path.join(profile, "authority.sqlite"), "legacy-authority-stub");
  await fsp.writeFile(path.join(profile, "v1.seal"), "legacy-seal-stub");
  await fsp.mkdir(path.join(profile, "local.shiye.desktop.order"), { recursive: true });
  index = new ContentIndex(profile);
  const { dir, cache } = index.paths(lib);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  {
    const oldDb = new DatabaseSync(cache);
    oldDb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE pending(key TEXT PRIMARY KEY, stamp TEXT NOT NULL, attempt TEXT NOT NULL, evidence TEXT NOT NULL);
      CREATE TABLE files(key TEXT PRIMARY KEY, stamp TEXT, error TEXT, attempt TEXT NOT NULL);
      CREATE TABLE chunks(key TEXT, loc TEXT, body TEXT, meta TEXT, attempt TEXT NOT NULL);
      CREATE INDEX owner ON chunks(key);
      CREATE VIRTUAL TABLE search USING fts5(body, tokenize='trigram');
      PRAGMA user_version = 704;
    `);
    oldDb.close();
  }

  assert.equal(await index.sync(lib), true);
  const res = await waitConverged(index, "LegacyWalToken99");
  assert.equal(res.hits.length, 1);
  assert.equal(res.done, 1);
  assert.equal(res.total, 1);
  assert.equal(res.errors.length, 0);
  await index.close();

  const checkDb = new DatabaseSync(cache);
  try {
    assert.equal(checkDb.prepare("PRAGMA journal_mode").get().journal_mode.toLowerCase(), "wal");
    assert.equal(checkDb.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    checkDb.close();
  }
});

test("LW-2：clearIndex 删除缓存文件并原子落盘 index-state.json，冷重启严格保持暂停直至显式重建", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw2-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  t.after(async () => {
    await index?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib"), "sec");
  const f = path.join(root, "doc.txt");
  await fsp.writeFile(f, "清空停建持久化验证词 ClearPause88");
  await lib.save({
    transfer: "copy",
    title: "doc",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(f)],
  });

  index = new ContentIndex(profile);
  assert.equal(await index.sync(lib), true);
  const first = await waitConverged(index, "ClearPause88");
  assert.equal(first.hits.length, 1);

  await index.clearIndex(lib);
  const { cache, stateFile } = index.paths(lib);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    assert.equal(fs.existsSync(cache + suffix), false, `清理后不应残留 ${cache + suffix}`);
  }
  const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(persisted.enabled, false);
  assert.equal(persisted.paused, true);

  // 冷重启全新 ContentIndex 实例：普通 sync 必须严格保持暂停
  index = new ContentIndex(profile);
  assert.equal(index.isPaused(lib), true);
  assert.equal(await index.sync(lib), false);
  const pausedQuery = await index.query("ClearPause88");
  assert.equal(pausedQuery.paused, true);
  assert.equal(pausedQuery.hits.length, 0);

  // 显式 rebuild 后恢复正常建立与检索
  assert.equal(await index.sync(lib, "rebuild"), true);
  const rebuilt = await waitConverged(index, "ClearPause88");
  assert.equal(rebuilt.paused, false);
  assert.equal(rebuilt.hits.length, 1);
});

test("LW-3：库内符号链接逃逸到库外文件时严格拦截，绝不建索引也不泄露库外内容", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw3-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  t.after(async () => {
    await index?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const secretOutside = path.join(root, "outside-secret.txt");
  await fsp.writeFile(secretOutside, "TOP_SECRET_OUTSIDE_TOKEN_777");
  const lib = await Library.create(path.join(root, "lib"), "sec");
  const okFile = path.join(root, "ok.txt");
  await fsp.writeFile(okFile, "库内正常文档内容 NormalInside123");
  await lib.save({
    transfer: "copy",
    title: "normal",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(okFile)],
  });

  // 把库内附件文件偷偷替换为指向库外的符号链接
  const stored = lib.db.items[0].files[0];
  const storedPath = path.join(lib.root, "files", stored.key, stored.name);
  await fsp.unlink(storedPath);
  await fsp.symlink(secretOutside, storedPath);

  index = new ContentIndex(profile);
  assert.equal(await index.sync(lib), true);
  const res = await waitConverged(index, "TOP_SECRET_OUTSIDE_TOKEN_777");
  assert.equal(res.hits.length, 0, "指向库外的符号链接绝不可被索引或检索");
  assert.ok(res.errors.length === 1, "符号链接逃逸必须被拦截并记为异常");
});

test("LW-4：并发 organizePreviewOffline 与 indexStatus 读写锁分离，绝不互斥报错或误降级为暂不可用", async () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");
  const channel = require("./channel.cjs");
  const owner = { root: "/tmp/lw4-lib", secret: "s", db: { id: "lib-lw4", rev: 1, items: [] } };
  const fakeIndex = {
    profile: "/tmp/lw4-prof",
    lib: owner,
    worker: { alive: true },
    generation: 1,
    isPaused: () => false,
    blocked: () => false,
    query: async () => ({
      working: false,
      failed: false,
      paused: false,
      awaiting: false,
      done: 4,
      total: 4,
      hits: [],
      errors: [],
      current: null,
      cache: "/tmp/lw4-prof/index-lib-lw4/content.sqlite",
      size: 4096,
    }),
    sync: async () => true,
    close: async () => {},
  };
  const bridge = channel({ i: fakeIndex, lib: owner }, async () => true, false);
  let releasePreview;
  bridge.ctx.dispatch = async (cmd) => {
    if (cmd === "organizePreviewOffline") {
      await new Promise((r) => {
        releasePreview = r;
      });
      return { items: [] };
    }
    return { ok: true };
  };

  const pPreview = bridge.call("organizePreviewOffline", { projectIndex: 0 });
  await Promise.resolve();
  await Promise.resolve();
  const statusRes = await bridge.call("indexStatus");
  assert.equal(statusRes.error, undefined);
  assert.equal(statusRes.data.failed, false);
  assert.equal(statusRes.data.done, 4);

  const writeRes = await bridge.call("fav", { id: 1 });
  assert.match(writeRes.error, /请等待当前任务结束/);

  releasePreview();
  const prevRes = await pPreview;
  assert.deepEqual(prevRes.data, { items: [] });
  assert.match(mainSrc, /let organizePlanBusy = false;/);
});

test("LW-5：活跃索引构建中途触发 close() 优雅退出（<=2s），SQLite quick_check=ok 且 FK=0", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw5-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  t.after(async () => {
    await index?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib"), "sec");
  for (let i = 0; i < 20; i++) {
    const p = path.join(root, `doc-${i}.txt`);
    await fsp.writeFile(p, `第 ${i} 份长文本内容 `.repeat(300));
    await lib.save({
      transfer: "copy",
      title: `doc-${i}`,
      text: "",
      note: "",
      src: "",
      p: -1,
      dir: 0,
      files: [await lib.describe(p)],
    });
  }

  index = new ContentIndex(profile);
  assert.equal(await index.sync(lib), true);
  // 立即在索引构建活跃期调用优雅关闭
  const t0 = performance.now();
  await index.close(2000);
  const closeMs = performance.now() - t0;
  assert.ok(closeMs < 2000, `活跃索引期优雅关闭应在 2000ms 内完成，实际 ${Math.round(closeMs)}ms`);

  const { cache } = index.paths(lib);
  if (fs.existsSync(cache)) {
    const db = new DatabaseSync(cache);
    try {
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      db.close();
    }
  }
});

test("LW-6：5 类 30 页矢量办公 PDF 极速通过（<1000ms/份），无 70x 回退", async () => {
  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw6-"));
  try {
    const roundedRect =
      "q 0.8 0.8 0.8 RG 1 w 50 730 m 535 730 l 545 730 545 740 545 740 c 545 770 l 545 780 535 780 535 780 c 50 780 l 40 780 40 770 40 770 c 40 740 l 40 730 50 730 50 730 c S Q";
    const vectorSeal =
      "q 0.85 0.1 0.1 RG 2 w 520 755 m 520 771 507 785 490 785 c 473 785 460 771 460 755 c 460 739 473 725 490 725 c 507 725 520 739 520 755 c S Q";
    const vectorLogo =
      "q 0.1 0.35 0.8 rg 40 790 m 65 815 95 795 110 810 c 110 790 80 780 40 790 c f Q";
    const flowchart =
      "q 0.2 0.2 0.2 RG 1.2 w 100 500 m 200 500 l 192 505 l 200 500 m 192 495 l S 250 500 m 350 450 l 342 456 l S Q";
    const esign =
      "q 0.05 0.05 0.3 RG 1.5 w 120 120 m 135 140 150 110 165 135 c 180 150 195 115 210 130 c 225 145 240 118 255 128 c 270 138 285 115 300 125 c S Q";

    const fixtures = [
      ["rounded-rect", (i) => `${roundedRect}\nBT /F1 12 Tf 56 750 Td (Rounded Page ${i + 1}) Tj ET`],
      ["vector-seal", (i) => `${vectorSeal}\nBT /F1 12 Tf 56 750 Td (Seal Page ${i + 1}) Tj ET`],
      ["vector-logo", (i) => `${vectorLogo}\nBT /F1 12 Tf 56 750 Td (Logo Page ${i + 1}) Tj ET`],
      ["flowchart", (i) => `${flowchart}\nBT /F1 12 Tf 56 750 Td (Flow Page ${i + 1}) Tj ET`],
      ["esign-last", (i) => `${i === 29 ? esign : ""}\nBT /F1 12 Tf 56 750 Td (Sign Page ${i + 1}) Tj ET`],
    ];

    for (const [name, makePage] of fixtures) {
      const pdfPath = path.join(tmp, `${name}-30p.pdf`);
      await fsp.writeFile(pdfPath, buildPdf(Array.from({ length: 30 }, (_, i) => makePage(i))));
      const t0 = performance.now();
      const out = await new Promise((res, rej) =>
        cp.execFile(
          bin,
          [pdfPath],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 4500, killSignal: "SIGKILL" },
          (err, stdout) => (err ? rej(err) : res(stdout)),
        ),
      );
      const ms = performance.now() - t0;
      const parts = JSON.parse(out);
      assert.ok(ms < 1000, `30 页 ${name} PDF 应 <1000ms，实际 ${Math.round(ms)}ms`);
      assert.equal(parts.filter((x) => x.source === "text").length, 30, `${name} 30 页电子文本须完整召回`);
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("LW-7：设置页实时渲染「当前正在处理：某文件名（已用 X 秒）」，严格 XSS 转义且 view.clear() 后 0 计时器", async () => {
  const actionsSrc = fs.readFileSync(path.join(ROOT, "actions.js"), "utf8");
  const rendererSrc = fs.readFileSync(path.join(ROOT, "renderer.js"), "utf8");
  const sliceBetween = (src, a, b) => {
    const s = src.indexOf(a);
    const e = src.indexOf(b, s);
    assert.ok(s >= 0 && e > s);
    return src.slice(s, e);
  };

  let fakeNow = 20000;
  let nextTid = 1;
  const timers = new Map();
  const mkEl = () => ({
    isConnected: true,
    hidden: false,
    textContent: "",
    innerHTML: "",
    className: "",
    hasAttribute: () => false,
    removeAttribute: () => {},
    querySelector: () => null,
  });
  const els = {
    privacyStatus: mkEl(),
    privacyBadge: mkEl(),
    privacyActions: mkEl(),
    privacyProgressWrap: mkEl(),
    privacyIssuesWrap: mkEl(),
    privacyDetailsBody: mkEl(),
    rollbackButton: mkEl(),
    snapshotTime: mkEl(),
  };
  const ctx = {
    Date: { now: () => fakeNow },
    esc: (v) =>
      String(v ?? "").replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
      ),
    btn: (a, t) => `<button data-a="${a}">${t}</button>`,
    validProgress: (r) =>
      Number.isSafeInteger(r?.done) && Number.isSafeInteger(r?.total) && r.total >= r.done && Array.isArray(r.errors),
    indexIssues: () => ({ summary: "", counts: { anomalies: 0, partial: 0, limitExceeded: 0, filenameOnly: 0 } }),
    updatingIndex: () => false,
    queryWorking: (r) => !!(r && r.working === true && !r.failed && !r.paused && !r.awaiting && !r.residual),
    bindRebuildControl: () => {},
    revealRebuild: () => {},
    settingsForeground: () => true,
    document: { activeElement: null },
    $: (id) => els[id] || null,
    page: "settings",
    modal: null,
    switching: false,
    accessToken: "tok-lw7",
    indexGeneration: 1,
    settings: { id: "lib-lw7", rev: 1, migration: null },
    device: { lib: { path: "/tmp/lib" } },
    settingsView: null,
    stoppingHere: new Set(),
    retryingHere: new Set(),
    call: async () => ({
      paused: false,
      failed: false,
      working: true,
      done: 7,
      total: 21,
      size: 32768,
      errors: [],
      current: { name: '合同<img src=x onerror="alert(1)">.pdf', elapsedMs: 4200 },
    }),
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
    sliceBetween(actionsSrc, "function formatIndexElapsed(", "function renderIndexIssuesHtml(") +
      "\n" +
      sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus;",
    ctx,
  );

  const res = await ctx.refreshSettingsStatus();
  assert.equal(res.applied, true);
  assert.equal(els.privacyProgressWrap.hidden, false);
  assert.match(els.privacyProgressWrap.innerHTML, /id="privacyProgressCurrent"/);
  assert.match(
    els.privacyProgressWrap.innerHTML,
    /当前正在处理：合同&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;\.pdf（已用 4 秒）/,
  );
  assert.equal(els.privacyProgressWrap.innerHTML.includes("<img"), false, "必须严格转义文件名防止 XSS");
  assert.equal(timers.size, 1, "只允许 1 个受控轮询定时器");
  ctx.settingsView.clear();
  assert.equal(timers.size, 0, "view.clear() 后待执行计时器必须为 0");
});
