"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { Library } = require("../library");
const { ContentIndex } = require("../content");

const ROOT = path.resolve(__dirname, "..");

function legacyPartId(root, libId, instance = null) {
  return createHash("sha256")
    .update(JSON.stringify(instance ? [root, libId, instance] : [root, libId]))
    .digest("hex");
}

function writeLegacyDeleteDb(cachePath, secretText) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
  const oldDb = new DatabaseSync(cachePath);
  try {
    oldDb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE pending(key TEXT PRIMARY KEY, stamp TEXT NOT NULL, attempt TEXT NOT NULL, evidence TEXT NOT NULL);
      CREATE TABLE files(key TEXT PRIMARY KEY, stamp TEXT, error TEXT, attempt TEXT NOT NULL);
      CREATE TABLE chunks(key TEXT, loc TEXT, body TEXT, meta TEXT, attempt TEXT NOT NULL);
      CREATE INDEX owner ON chunks(key);
      CREATE VIRTUAL TABLE search USING fts5(body, tokenize='trigram');
      PRAGMA user_version = 704;
    `);
    oldDb.prepare("INSERT INTO chunks(key, loc, body, meta, attempt) VALUES(?, ?, ?, ?, ?)").run(
      "legacy-k1",
      "第 1 页",
      secretText,
      "{}",
      "legacy-1",
    );
    oldDb.prepare("INSERT INTO search(rowid, body) VALUES(1, ?)").run(secretText);
  } finally {
    oldDb.close();
  }
}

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

test("LW-1（P1-1 + P1-2）：真实 a5f6ebf9 location-v2.json 自动打开旧库 + 精准清理同库旧分区明文且绝不误伤他库", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw1-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  let siblingIndex;
  t.after(async () => {
    await index?.close();
    await siblingIndex?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib-main"), "legacy-secret-a");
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

  // 旁路独立第二资料库：验证清理本库旧分区时他库新旧索引 100% 完好无损
  const sibling = await Library.create(path.join(root, "lib-sibling"), "legacy-secret-b");
  const sibFile = path.join(root, "sibling.txt");
  await fsp.writeFile(sibFile, "旁路独立他库保护词 SiblingIntactToken789");
  await sibling.save({
    transfer: "copy",
    title: "他库文档",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await sibling.describe(sibFile)],
  });

  const priorRoot = path.join(root, "retired-old-location");
  const locData = {
    id: lib.db.id,
    roots: {
      [lib.db.id]: {
        root: lib.root,
        secret: lib.secret,
        rev: lib.db.rev,
        checksum: createHash("sha256").update(JSON.stringify(lib.db)).digest("hex"),
        identity: "1:2:3",
        instance: null,
        priorRoots: [priorRoot],
        priorInstances: [null],
      },
      [sibling.db.id]: {
        root: sibling.root,
        secret: sibling.secret,
        rev: sibling.db.rev,
        checksum: createHash("sha256").update(JSON.stringify(sibling.db)).digest("hex"),
        identity: "1:2:4",
        instance: null,
      },
    },
  };
  const locPath = path.join(profile, "location-v2.json");
  const locRaw = JSON.stringify({
    data: locData,
    checksum: createHash("sha256").update(JSON.stringify(locData)).digest("hex"),
  });
  await fsp.writeFile(locPath, locRaw, { mode: 0o600 });
  const libJsonBefore = await fsp.readFile(path.join(lib.root, "library.json"), "utf8");

  // 预埋 Phase 1 历史残留 + 真实 a5f6ebf9 SHA-256 分区公式旧明文库（当前根 + 迁址历史根 + 旁路他库）
  await fsp.writeFile(path.join(profile, "authority.sqlite"), "legacy-authority-stub");
  await fsp.writeFile(path.join(profile, "v1.seal"), "legacy-seal-stub");
  const mainLegacyPid = legacyPartId(lib.root, lib.db.id, null);
  const priorLegacyPid = legacyPartId(priorRoot, lib.db.id, null);
  const sibLegacyPid = legacyPartId(sibling.root, sibling.db.id, null);
  const mainLegacyCache = path.join(profile, "index-" + mainLegacyPid, "content.sqlite");
  const priorLegacyCache = path.join(profile, "index-" + priorLegacyPid, "content.sqlite");
  const sibLegacyCache = path.join(profile, "index-" + sibLegacyPid, "content.sqlite");
  writeLegacyDeleteDb(mainLegacyCache, "MAIN_LEGACY_PLAINTEXT_SECRET_111");
  writeLegacyDeleteDb(priorLegacyCache, "PRIOR_LEGACY_PLAINTEXT_SECRET_222");
  writeLegacyDeleteDb(sibLegacyCache, "SIBLING_LEGACY_PLAINTEXT_KEEP_333");

  // 1) 验证 P1-1：main.js openRegisteredLibrary 读取仅有 data.id + roots 的真实 location-v2.json 自动打开旧库
  const channel = require("./channel.cjs");
  index = new ContentIndex(profile);
  const bridge = channel({ i: index, lib: null }, async () => true, false);
  const autoOpened = await bridge.ctx.openRegisteredLibrary(profile);
  assert.ok(autoOpened, "仅有 data.id + roots 的 location-v2.json 必须自动打开旧库，不能返回 null");
  assert.equal(autoOpened.db.id, lib.db.id);
  assert.equal(autoOpened.root, lib.root);
  assert.equal(fs.existsSync(path.join(profile, "library-registry.json")), true, "首次打开应平滑写入 library-registry.json");
  assert.equal(await fsp.readFile(locPath, "utf8"), locRaw, "不得损坏原 location-v2.json");
  assert.equal(await fsp.readFile(path.join(lib.root, "library.json"), "utf8"), libJsonBefore, "不得损坏原 library.json");

  // 也为旁路他库建立新 WAL 分区
  siblingIndex = new ContentIndex(profile);
  assert.equal(await siblingIndex.sync(sibling), true);
  const sibRes = await waitConverged(siblingIndex, "SiblingIntactToken789");
  assert.equal(sibRes.hits.length, 1);
  // 重新放一份他库旧分区，确认本库任何操作都不触碰他库旧分区
  writeLegacyDeleteDb(sibLegacyCache, "SIBLING_LEGACY_PLAINTEXT_KEEP_333");

  // 2) 验证 P1-2(a)：旧库升级进入新 WAL 分区后，本库新分区可用且本库旧分区陈旧明文自动清理，他库完好
  assert.equal(await index.sync(autoOpened), true);
  const res = await waitConverged(index, "LegacyWalToken99");
  assert.equal(res.hits.length, 1);
  assert.equal(res.done, 1);
  assert.equal(res.total, 1);
  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(mainLegacyCache), false, "升级至新 WAL 分区后，本库旧分区明文副本应已清理");
  assert.equal(fs.existsSync(priorLegacyCache), false, "升级至新 WAL 分区后，本库迁址历史旧分区明文副本应已清理");
  assert.equal(fs.existsSync(sibLegacyCache), true, "旁路独立他库的旧分区绝不可被误删");

  const { cache } = index.paths(autoOpened);
  await index.close();
  const checkDb = new DatabaseSync(cache);
  try {
    assert.equal(checkDb.prepare("PRAGMA journal_mode").get().journal_mode.toLowerCase(), "wal");
    assert.equal(checkDb.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.deepEqual(checkDb.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    checkDb.close();
  }

  // 3) 验证 P1-2(b)：若清缓存前同时存在新分区与本库旧分区明文，clearIndex 必须清空全部同库新旧分区明文，且他库新旧索引 100% 完好
  writeLegacyDeleteDb(mainLegacyCache, "MAIN_LEGACY_PLAINTEXT_AGAIN");
  writeLegacyDeleteDb(priorLegacyCache, "PRIOR_LEGACY_PLAINTEXT_AGAIN");
  await index.clearIndex(autoOpened);
  assert.equal(fs.existsSync(cache), false, "清空后新分区 content.sqlite 必须删除");
  assert.equal(fs.existsSync(mainLegacyCache), false, "清空后本库当前根旧分区明文必须彻底删除");
  assert.equal(fs.existsSync(priorLegacyCache), false, "清空后本库迁址历史根旧分区明文必须彻底删除");
  assert.equal(fs.existsSync(sibLegacyCache), true, "清空本库后他库旧分区仍须完好无损");
  const sibStillOk = await waitConverged(siblingIndex, "SiblingIntactToken789");
  assert.equal(sibStillOk.hits.length, 1, "清空本库后他库新 WAL 索引仍须 100% 可检索");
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

test("LW-8（P1-3）：clearIndex 遇 EACCES 不吞错、强制持久化 paused=true，恢复权限后重试清空干净转成功", async (t) => {
  if (process.getuid?.() === 0) return;
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw8-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  let lockedDir = null;
  t.after(async () => {
    if (lockedDir) {
      try { await fsp.chmod(lockedDir, 0o700); } catch {}
    }
    await index?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib"), "sec");
  const f = path.join(root, "secret.txt");
  await fsp.writeFile(f, "清理失败不吞错验证词 FailClearToken42");
  await lib.save({
    transfer: "copy",
    title: "secret",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(f)],
  });

  index = new ContentIndex(profile);
  assert.equal(await index.sync(lib), true);
  assert.equal((await waitConverged(index, "FailClearToken42")).hits.length, 1);

  const { dir, cache } = index.paths(lib);
  await index.close();
  // 将索引目录置为只读（0500），模拟 POSIX unlinkSync EACCES
  lockedDir = dir;
  await fsp.chmod(dir, 0o500);

  // 通过 main.js IPC 路径验证：绝不可报 data: true，必须返回中文报错 + disabled + partialClear
  const channel = require("./channel.cjs");
  const bridge = channel({ i: index, lib }, async () => true, false);
  const ipcReply = await bridge.call("clearIndex");
  assert.equal(ipcReply.data, undefined, "清理失败绝不可返回成功");
  assert.equal(ipcReply.partialClear, true);
  assert.match(ipcReply.error, /索引已停建.*缓存残留|EACCES/);
  assert.equal(fs.existsSync(cache), true, "EACCES 时原缓存文件仍在磁盘上");
  assert.equal(index.isPaused(lib), true, "即使删除失败也必须先持久化停建状态");

  // 冷重启全新 ContentIndex 实例：仍保持停建且如实上报 residualCache=true 与 size>0
  const cold = new ContentIndex(profile);
  cold.lib = lib;
  assert.equal(cold.isPaused(lib), true);
  assert.equal(await cold.sync(lib), false);
  const coldStatus = await cold.query("");
  assert.equal(coldStatus.paused, true);
  assert.equal(coldStatus.residualCache, true);
  assert.ok(coldStatus.size > 0);

  // 恢复目录权限后重试清空：必须成功并彻底清除残留明文
  await fsp.chmod(dir, 0o700);
  lockedDir = null;
  const retryReply = await bridge.call("clearIndex");
  assert.equal(retryReply.error, undefined);
  assert.equal(retryReply.data, true);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    assert.equal(fs.existsSync(cache + suffix), false);
  }
  const finalStatus = await cold.query("");
  assert.equal(finalStatus.paused, true);
  assert.equal(finalStatus.residualCache, false);
  assert.equal(finalStatus.size, 0);
});

test("LW-9（P1-4）：统一窗口 close 与应用 before-quit 决策流，保护未保存草稿与忙态且无草稿时优雅退出", async () => {
  const channel = require("./channel.cjs");
  let closeCalls = 0;
  let dialogResponses = [0, 1];
  let dialogCount = 0;
  const fakeIndex = {
    profile: "/tmp/lw9-prof",
    lib: null,
    generation: 1,
    isPaused: () => false,
    blocked: () => false,
    close: async () => {
      closeCalls++;
    },
  };
  const owner = { root: "/tmp/lw9-lib", secret: "s", db: { id: "lib-lw9", rev: 1, items: [] } };
  const bridge = channel({ i: fakeIndex, lib: owner }, async () => true, false);
  bridge.ctx.dialog.showMessageBox = async () => {
    const response = dialogResponses[dialogCount++] ?? 0;
    return { response };
  };

  // 1) dirty=true + before-quit -> 选「继续编辑」（response=0）：必须 preventDefault、保活、不关库、可再次触发
  bridge.ctx.dirty = true;
  let prevented1 = false;
  bridge.ctx.closeWithIntent({ preventDefault: () => { prevented1 = true; } }, "app");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prevented1, true);
  assert.equal(dialogCount, 1);
  assert.equal(bridge.ctx.allowClose, false);
  assert.equal(bridge.ctx.closing, false);
  assert.equal(closeCalls, 0);
  assert.equal(bridge.ctx._appQuitCalls || 0, 0);

  // 2) busy=true + before-quit：必须置 cancelled=true 且拒绝退出
  bridge.ctx.busy = true;
  let preventedBusy = false;
  bridge.ctx.closeWithIntent({ preventDefault: () => { preventedBusy = true; } }, "app");
  assert.equal(preventedBusy, true);
  assert.equal(bridge.ctx.cancelled, true);
  assert.equal(dialogCount, 1);
  assert.equal(bridge.ctx.allowClose, false);
  bridge.ctx.busy = false;
  bridge.ctx.cancelled = false;

  // 3) 再次触发 before-quit -> 选「放弃更改」（response=1）：必须执行 gracefulClose 并调用 win.close + app.quit
  let prevented2 = false;
  bridge.ctx.closeWithIntent({ preventDefault: () => { prevented2 = true; } }, "app");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prevented2, true);
  assert.equal(dialogCount, 2);
  assert.equal(closeCalls, 1);
  assert.equal(bridge.ctx.allowClose, true);
  assert.equal(bridge.ctx._winCloseCalls, 1);
  assert.equal(bridge.ctx._appQuitCalls, 1);

  // 4) 另一干净实例：无草稿（dirty=false, busy=false）直接优雅退出
  const bridge2 = channel({ i: fakeIndex, lib: owner }, async () => true, false);
  bridge2.ctx.dirty = false;
  bridge2.ctx.busy = false;
  let preventedClean = false;
  bridge2.ctx.closeWithIntent({ preventDefault: () => { preventedClean = true; } }, "app");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(preventedClean, true);
  assert.equal(bridge2.ctx.allowClose, true);
  assert.equal(bridge2.ctx._appQuitCalls, 1);
});

test("LW-10（P1-5）：短转曲文字（8pt/14pt/24pt PAID 与 14pt/24pt CONTRACT）整词召回 + 6 类 30 页办公 PDF 极速与全量召回", async (t) => {
  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw10-"));
  t.after(() => fsp.rm(tmp, { recursive: true, force: true }));

  // 使用 macOS CoreText 构造与独立盲审完全一致的 600x800pt + Helvetica 18pt HEADER TITLE + Arial Bold 逐字转曲样本
  const genSwift = path.join(tmp, "gen.swift");
  await fsp.writeFile(
    genSwift,
    `import Foundation
import CoreGraphics
import CoreText

let outDir = CommandLine.arguments[1]

func drawOutlined(_ ctx: CGContext, word: String, fontSize: CGFloat, x: CGFloat, y: CGFloat) {
    let wordFont = CTFontCreateWithName("Arial-BoldMT" as CFString, fontSize, nil)
    let wordAttr = NSAttributedString(
        string: word,
        attributes: [NSAttributedString.Key(kCTFontAttributeName as String): wordFont]
    )
    let wordLine = CTLineCreateWithAttributedString(wordAttr)
    let runs = CTLineGetGlyphRuns(wordLine) as! [CTRun]
    for run in runs {
        let count = CTRunGetGlyphCount(run)
        var glyphs = [CGGlyph](repeating: 0, count: count)
        var positions = [CGPoint](repeating: .zero, count: count)
        CTRunGetGlyphs(run, CFRangeMake(0, count), &glyphs)
        CTRunGetPositions(run, CFRangeMake(0, count), &positions)
        for i in 0..<count {
            var transform = CGAffineTransform(translationX: x + positions[i].x, y: y + positions[i].y)
            if let path = CTFontCreatePathForGlyph(wordFont, glyphs[i], &transform) {
                ctx.addPath(path)
                ctx.fillPath()
            }
        }
    }
}

func makeShortOutlined(filename: String, word: String, fontSize: CGFloat) {
    let url = URL(fileURLWithPath: outDir).appendingPathComponent(filename) as CFURL
    var mediaBox = CGRect(x: 0, y: 0, width: 600, height: 800)
    guard let ctx = CGContext(url, mediaBox: &mediaBox, nil) else { fatalError("ctx") }
    ctx.beginPDFPage(nil)
    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    ctx.fill(mediaBox)
    let headerFont = CTFontCreateWithName("Helvetica" as CFString, 18, nil)
    let headerAttr = NSAttributedString(
        string: "HEADER TITLE",
        attributes: [
            NSAttributedString.Key(kCTFontAttributeName as String): headerFont,
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1),
        ]
    )
    ctx.textPosition = CGPoint(x: 72, y: 720)
    CTLineDraw(CTLineCreateWithAttributedString(headerAttr), ctx)
    ctx.setFillColor(CGColor(gray: 0.05, alpha: 1))
    drawOutlined(ctx, word: word, fontSize: fontSize, x: 120, y: 500)
    ctx.endPDFPage()
    ctx.closePDF()
}

func make30pWithOutlined(filename: String, kind: String) {
    let url = URL(fileURLWithPath: outDir).appendingPathComponent(filename) as CFURL
    var mediaBox = CGRect(x: 0, y: 0, width: 595, height: 842)
    guard let ctx = CGContext(url, mediaBox: &mediaBox, nil) else { fatalError("ctx") }
    let bodyFont = CTFontCreateWithName("Helvetica" as CFString, 12, nil)
    for pageIdx in 0..<30 {
        ctx.beginPDFPage(nil)
        ctx.setFillColor(CGColor(gray: 1, alpha: 1))
        ctx.fill(mediaBox)
        let attr = NSAttributedString(
            string: "Office Page \\(pageIdx + 1) Electronic Body",
            attributes: [
                NSAttributedString.Key(kCTFontAttributeName as String): bodyFont,
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1),
            ]
        )
        ctx.textPosition = CGPoint(x: 56, y: 750)
        CTLineDraw(CTLineCreateWithAttributedString(attr), ctx)
        if kind == "seal" {
            ctx.setStrokeColor(CGColor(red: 0.85, green: 0.1, blue: 0.1, alpha: 1))
            ctx.setLineWidth(2)
            ctx.strokeEllipse(in: CGRect(x: 455, y: 720, width: 72, height: 72))
            ctx.setFillColor(CGColor(red: 0.85, green: 0.1, blue: 0.1, alpha: 1))
            drawOutlined(ctx, word: "PAID", fontSize: 16, x: 472, y: 750)
        } else if kind == "logo" {
            ctx.setStrokeColor(CGColor(red: 0.1, green: 0.35, blue: 0.8, alpha: 1))
            ctx.setLineWidth(2)
            ctx.strokeEllipse(in: CGRect(x: 440, y: 740, width: 96, height: 48))
            ctx.setFillColor(CGColor(red: 0.1, green: 0.35, blue: 0.8, alpha: 1))
            drawOutlined(ctx, word: "LOGO", fontSize: 16, x: 463, y: 758)
        } else if kind == "esign" && pageIdx == 29 {
            ctx.setFillColor(CGColor(red: 0.05, green: 0.05, blue: 0.35, alpha: 1))
            drawOutlined(ctx, word: "SIGNED", fontSize: 18, x: 380, y: 120)
        }
        ctx.endPDFPage()
    }
    ctx.closePDF()
}

makeShortOutlined(filename: "paid-8pt.pdf", word: "PAID", fontSize: 8)
makeShortOutlined(filename: "paid-14pt.pdf", word: "PAID", fontSize: 14)
makeShortOutlined(filename: "paid-24pt.pdf", word: "PAID", fontSize: 24)
makeShortOutlined(filename: "contract-14pt.pdf", word: "CONTRACT", fontSize: 14)
makeShortOutlined(filename: "contract-24pt.pdf", word: "CONTRACT", fontSize: 24)
make30pWithOutlined(filename: "30p-seal-paid.pdf", kind: "seal")
make30pWithOutlined(filename: "30p-logo-word.pdf", kind: "logo")
make30pWithOutlined(filename: "30p-esign-signed.pdf", kind: "esign")
`,
  );

  await new Promise((res, rej) =>
    cp.execFile("swift", [genSwift, tmp], { timeout: 15000 }, (err) => (err ? rej(err) : res())),
  );

  const runRec = (file) =>
    new Promise((res, rej) => {
      const t0 = performance.now();
      cp.execFile(
        bin,
        [file],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 4500, killSignal: "SIGKILL" },
        (err, stdout) => (err ? rej(err) : res({ ms: performance.now() - t0, parts: JSON.parse(stdout) })),
      );
    });

  // 1) Codex 5 份短转曲样本逐一整词命中
  const shortCases = [
    ["paid-8pt.pdf", "PAID"],
    ["paid-14pt.pdf", "PAID"],
    ["paid-24pt.pdf", "PAID"],
    ["contract-14pt.pdf", "CONTRACT"],
    ["contract-24pt.pdf", "CONTRACT"],
  ];
  for (const [name, expectedWord] of shortCases) {
    const { parts } = await runRec(path.join(tmp, name));
    const joined = parts.map((p) => p.text).join("\n").toUpperCase();
    assert.ok(joined.includes("HEADER TITLE"), `${name} 必须保留电子页眉 HEADER TITLE`);
    assert.ok(joined.includes(expectedWord), `${name} 必须完整命中转曲整词 ${expectedWord}，实际：${joined}`);
  }

  // 2) 30 页办公矢量章/徽标/末页签章：全量召回 + <1000ms
  const sealRes = await runRec(path.join(tmp, "30p-seal-paid.pdf"));
  assert.ok(sealRes.ms < 1000, `30p-seal-paid 应 <1000ms，实际 ${Math.round(sealRes.ms)}ms`);
  assert.equal(sealRes.parts.filter((x) => x.source === "text").length, 30);
  assert.equal(sealRes.parts.filter((x) => x.source === "ocr" && /PAID/i.test(x.text)).length, 30);

  const logoRes = await runRec(path.join(tmp, "30p-logo-word.pdf"));
  assert.ok(logoRes.ms < 1000, `30p-logo-word 应 <1000ms，实际 ${Math.round(logoRes.ms)}ms`);
  assert.equal(logoRes.parts.filter((x) => x.source === "text").length, 30);
  assert.equal(logoRes.parts.filter((x) => x.source === "ocr" && /LOGO/i.test(x.text)).length, 30);

  const signRes = await runRec(path.join(tmp, "30p-esign-signed.pdf"));
  assert.ok(signRes.ms < 1000, `30p-esign-signed 应 <1000ms，实际 ${Math.round(signRes.ms)}ms`);
  assert.equal(signRes.parts.filter((x) => x.source === "text").length, 30);
  assert.equal(signRes.parts.filter((x) => x.source === "ocr" && /SIGNED/i.test(x.text)).length, 1);
});

test("LW-11（P2-2）：IPC 双向对齐、contentQuery/indexStatus 来源与参数校验、rebuild rev/TTL 校验与异常目录边界", async (t) => {
  const preloadSrc = fs.readFileSync(path.join(ROOT, "preload.js"), "utf8");
  const actionsSrc = fs.readFileSync(path.join(ROOT, "actions.js"), "utf8");
  assert.equal(/\bmigration\s*:|cancelMigration/.test(preloadSrc), false, "preload.js 不应残留死 IPC migration/cancelMigration");
  assert.equal(/desktop\.migration|cancelMigration/.test(actionsSrc), false, "actions.js 不应残留死 IPC migration/cancelMigration");

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw11-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  t.after(async () => {
    await index?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib"), "sec");
  index = new ContentIndex(profile);
  index.lib = lib;
  const channel = require("./channel.cjs");
  const bridge = channel({ i: index, lib }, async () => true, false);

  // 1) contentQuery / indexStatus 严格拒绝非主帧来源
  await assert.rejects(
    () =>
      bridge.ctx.libraryRequest(
        { sender: bridge.ctx.win.webContents, senderFrame: { frameToken: "subframe" } },
        "contentQuery",
        "hello",
        bridge.ctx.accessToken,
      ),
    /窗口无效/,
  );
  await assert.rejects(
    () =>
      bridge.ctx.libraryRequest(
        { sender: {}, senderFrame: bridge.ctx.win.webContents.mainFrame },
        "indexStatus",
        undefined,
        bridge.ctx.accessToken,
      ),
    /窗口无效/,
  );

  // 2) contentQuery / indexStatus 严格拒绝恶意对象与非法参数类型
  const badQ1 = await bridge.call("contentQuery", { toString: () => "evil" });
  assert.match(badQ1.error, /检索参数无效/);
  const badQ2 = await bridge.call("contentQuery", 12345);
  assert.match(badQ2.error, /检索参数无效/);
  const badS1 = await bridge.call("indexStatus", "not-an-object");
  assert.match(badS1.error, /索引状态参数无效/);
  const badS2 = await bridge.call("indexStatus", { recover: "yes" });
  assert.match(badS2.error, /索引状态参数无效/);

  // 3) local-rebuild-activate 严格校验 rev 变化与 createdAt 过期
  const req1 = await bridge.raw("local-rebuild-prepare", "settingsRebuild", bridge.ctx.accessToken, "rebuild");
  assert.ok(typeof req1 === "string" && req1.length > 0);
  lib.db.rev += 1;
  const staleRev = await bridge.raw("local-rebuild-activate", "settingsRebuild", bridge.ctx.accessToken, req1, "n", "rebuild");
  assert.match(staleRev.error, /重建入口已失效/);

  const req2 = await bridge.raw("local-rebuild-prepare", "settingsRebuild", bridge.ctx.accessToken, "rebuild");
  assert.ok(typeof req2 === "string");
  const rec2 = bridge.ctx.rebuildTokens.get(req2);
  rec2.createdAt = Date.now() - 180000; // 3 分钟前（超过 120s TTL）
  const expired = await bridge.raw("local-rebuild-activate", "settingsRebuild", bridge.ctx.accessToken, req2, "n", "rebuild");
  assert.match(expired.error, /重建入口已失效/);

  // 4) 原库路径失效时 start 干净回退提示（不崩溃）；手动迁址重新打开后，旧根纳入 priorRoots 并在清空时清理旧分区
  const movedFrom = lib.root;
  const movedTo = path.join(root, "lib-moved");
  bridge.ctx.saveLibraryRecord(profile, lib);
  const oldPid = legacyPartId(movedFrom, lib.db.id, null);
  const oldCache = path.join(profile, "index-" + oldPid, "content.sqlite");
  writeLegacyDeleteDb(oldCache, "RELOCATED_OLD_ROOT_PLAINTEXT");

  await fsp.rename(movedFrom, movedTo);
  const bootBridge = channel({ i: index, lib: null }, async () => true, false);
  const startRes = await bootBridge.raw("library", "start", undefined, undefined);
  assert.ok(startRes.data && typeof startRes.data.error === "string" && startRes.data.error.includes("无法载入上次的资料库"));

  const reopened = await bootBridge.ctx.openRegisteredLibrary(profile, movedTo);
  assert.equal(reopened.db.id, lib.db.id);
  const regAfter = bootBridge.ctx.readRegistrySync(profile);
  assert.ok(regAfter.roots[lib.db.id].priorRoots.includes(movedFrom), "迁址重开后应记录旧根到 priorRoots");
  await index.clearIndex(reopened);
  assert.equal(fs.existsSync(oldCache), false, "迁址后清空缓存应同步清理旧根历史分区明文");

  // 5) 索引目录不可写时（模拟磁盘故障）不崩溃且原件 100% 完好
  if (process.getuid?.() !== 0) {
    const sample = path.join(root, "keep.txt");
    await fsp.writeFile(sample, "原件保留验证 OriginalKeep55");
    await reopened.save({
      transfer: "copy",
      title: "keep",
      text: "",
      note: "",
      src: "",
      p: -1,
      dir: 0,
      files: [await reopened.describe(sample)],
    });
    const { dir } = index.paths(reopened);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.chmod(dir, 0o500);
    try {
      await index.sync(reopened, "rebuild").catch(() => false);
      const savedFile = reopened.db.items[0].files[0];
      const origPath = path.join(reopened.root, "files", savedFile.key, savedFile.name);
      assert.equal(await fsp.readFile(origPath, "utf8"), "原件保留验证 OriginalKeep55", "索引写入异常绝不可损坏原件");
    } finally {
      await fsp.chmod(dir, 0o700);
    }
  }
});

test("LW-12（R2 P1）：旧包 paused-* 与未完成清理标记升级继承四步闭环 + 旁路他库完好 + 只读目录降级暴露残留", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw12-"));
  const profile = path.join(root, "profile");
  await fsp.mkdir(profile, { mode: 0o700 });
  let index;
  let siblingIndex;
  let lockedLegacyDir = null;
  t.after(async () => {
    if (lockedLegacyDir) {
      try { await fsp.chmod(lockedLegacyDir, 0o700); } catch {}
    }
    await index?.close();
    await siblingIndex?.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const lib = await Library.create(path.join(root, "lib-paused"), "sec-p");
  for (let i = 1; i <= 6; i++) {
    const f = path.join(root, `p-${i}.txt`);
    await fsp.writeFile(f, `LegacyPausedInheritToken${i} 正文内容`);
    await lib.save({
      transfer: "copy",
      title: `p-${i}`,
      text: "",
      note: "",
      src: "",
      p: -1,
      dir: 0,
      files: [await lib.describe(f)],
    });
  }

  // 独立旁路他库（同样带有旧 paused-* 与旧明文），验证绝不被误删或误改状态
  const sibling = await Library.create(path.join(root, "lib-sib"), "sec-s");
  const sf = path.join(root, "sib.txt");
  await fsp.writeFile(sf, "SiblingKeepPausedToken999");
  await sibling.save({
    transfer: "copy",
    title: "sib",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await sibling.describe(sf)],
  });

  // 构造真实 a5f6ebf9 location-v2.json（无 current，仅有 data.id + roots）
  const locData = {
    id: lib.db.id,
    roots: {
      [lib.db.id]: {
        root: lib.root,
        secret: lib.secret,
        rev: lib.db.rev,
        checksum: createHash("sha256").update(JSON.stringify(lib.db)).digest("hex"),
        identity: "1:10:20",
        instance: null,
      },
      [sibling.db.id]: {
        root: sibling.root,
        secret: sibling.secret,
        rev: sibling.db.rev,
        checksum: createHash("sha256").update(JSON.stringify(sibling.db)).digest("hex"),
        identity: "1:11:21",
        instance: null,
      },
    },
  };
  await fsp.writeFile(
    path.join(profile, "location-v2.json"),
    JSON.stringify({
      data: locData,
      checksum: createHash("sha256").update(JSON.stringify(locData)).digest("hex"),
    }),
    { mode: 0o600 },
  );

  // 预埋本库旧 paused-<hash> + 残留旧明文 + clear.pending，以及旁路他库的 paused-<sibHash> + 旧明文
  const mainPid = legacyPartId(lib.root, lib.db.id, null);
  const sibPid = legacyPartId(sibling.root, sibling.db.id, null);
  const mainStop = path.join(profile, "paused-" + mainPid);
  const mainLegacyCache = path.join(profile, "index-" + mainPid, "content.sqlite");
  const mainPending = path.join(profile, "index-" + mainPid, "clear.pending");
  const sibStop = path.join(profile, "paused-" + sibPid);
  const sibLegacyCache = path.join(profile, "index-" + sibPid, "content.sqlite");

  await fsp.writeFile(mainStop, "paused", { mode: 0o600 });
  writeLegacyDeleteDb(mainLegacyCache, "OLD_PAUSED_PLAINTEXT_MUST_GO");
  await fsp.writeFile(mainPending, "clearing:" + mainPid, { mode: 0o600 });
  await fsp.writeFile(sibStop, "paused", { mode: 0o600 });
  writeLegacyDeleteDb(sibLegacyCache, "SIBLING_PAUSED_PLAINTEXT_MUST_STAY");

  // 步骤 (a)：首次升级打开 -> 必须继承停建、0 明文写入、index-state.json 落盘 paused=true、本库旧标记与旧明文清理、他库完好
  index = new ContentIndex(profile);
  const sync1 = await index.sync(lib);
  assert.equal(sync1, false, "命中旧 paused-* 时首次 sync 必须拒绝建索引");
  const { cache, stateFile } = index.paths(lib);
  assert.equal(fs.existsSync(cache), false, "停建继承期间新分区必须 0 明文写入");
  assert.equal(fs.existsSync(mainStop), false, "已继承的本库旧 paused-* 标记应已迁移清理");
  assert.equal(fs.existsSync(mainLegacyCache), false, "本库旧分区残留明文应已清理");
  assert.equal(fs.existsSync(mainPending), false, "本库旧 clear.pending 应已清理");
  const persisted = JSON.parse(await fsp.readFile(stateFile, "utf8"));
  assert.equal(persisted.enabled, false);
  assert.equal(persisted.paused, true);
  assert.equal(fs.existsSync(sibStop), true, "旁路他库 paused-* 绝不可被误删");
  assert.equal(fs.existsSync(sibLegacyCache), true, "旁路他库旧明文绝不可被误删");

  // 步骤 (b)：二次冷启 -> 仍严格保持停建且 0 明文
  const cold2 = new ContentIndex(profile);
  assert.equal(cold2.isPaused(lib), true);
  assert.equal(await cold2.sync(lib), false);
  assert.equal(fs.existsSync(cache), false);
  await cold2.close();

  // 步骤 (c)：用户显式触发重建 -> 恢复 6/6 全文检索
  assert.equal(await index.sync(lib, "rebuild"), true);
  const rebuilt = await waitConverged(index, "LegacyPausedInheritToken1");
  assert.equal(rebuilt.paused, false);
  assert.equal(rebuilt.done, 6);
  assert.equal(rebuilt.total, 6);
  assert.equal(rebuilt.hits.length, 1);
  for (let i = 1; i <= 6; i++) {
    const q = await index.query(`LegacyPausedInheritToken${i}`);
    assert.equal(q.hits.length, 1, `重建后第 ${i}/6 份应命中`);
  }
  await index.close();

  // 步骤 (d)：三次冷启 -> 保持已开启且 6/6 可检索
  index = new ContentIndex(profile);
  assert.equal(index.isPaused(lib), false);
  assert.equal(await index.sync(lib), true);
  const cold3 = await waitConverged(index, "LegacyPausedInheritToken6");
  assert.equal(cold3.paused, false);
  assert.equal(cold3.done, 6);
  assert.equal(cold3.hits.length, 1);

  // 额外边界：仅存在未完成 clear.pending（无 paused-*）且旧目录只读 EACCES 时，必须先持久化停建并暴露残留告警
  if (process.getuid?.() !== 0) {
    const root2 = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw12-eacces-"));
    t.after(() => fsp.rm(root2, { recursive: true, force: true }));
    const prof2 = path.join(root2, "prof");
    await fsp.mkdir(prof2, { mode: 0o700 });
    const lib2 = await Library.create(path.join(root2, "lib2"), "sec2");
    const pid2 = legacyPartId(lib2.root, lib2.db.id, null);
    const ldir2 = path.join(prof2, "index-" + pid2);
    const lcache2 = path.join(ldir2, "content.sqlite");
    writeLegacyDeleteDb(lcache2, "LOCKED_LEGACY_PLAINTEXT");
    await fsp.writeFile(path.join(ldir2, "clear.pending"), "clearing:" + pid2, { mode: 0o600 });
    lockedLegacyDir = ldir2;
    await fsp.chmod(ldir2, 0o500);

    const idx2 = new ContentIndex(prof2);
    idx2.lib = lib2;
    assert.equal(await idx2.sync(lib2), false, "命中 clear.pending 且旧目录只读时绝不可启用后台索引");
    assert.equal(idx2.isPaused(lib2), true);
    const st2 = await idx2.query("");
    assert.equal(st2.paused, true);
    assert.equal(st2.residualCache, true, "清理旧明文遇 EACCES 时必须暴露 residualCache=true");
    assert.ok(st2.size > 0);
    await idx2.close();
    await fsp.chmod(ldir2, 0o700);
    lockedLegacyDir = null;
  }
});

test("LW-13（R2 P2-1）：closeWithIntent 退出确认绑定草稿/库/会话/rev 代次，弹窗挂起期间状态变更必须作废旧确认", async () => {
  const channel = require("./channel.cjs");
  let closeCalls = 0;
  const fakeIndex = {
    profile: "/tmp/lw13-prof",
    lib: null,
    generation: 1,
    isPaused: () => false,
    blocked: () => false,
    close: async () => {
      closeCalls++;
    },
  };

  // 场景 1：挂起确认弹窗期间发生 dirty(true)->dirty(false)->dirty(true) 翻转，旧弹窗返回 1 绝不可设 allowClose 或关闭库
  {
    const owner = { root: "/tmp/lw13-a", secret: "s", db: { id: "lib-13a", rev: 1, items: [] } };
    const bridge = channel({ i: fakeIndex, lib: owner }, async () => true, false);
    const resolvers = [];
    bridge.ctx.dialog.showMessageBox = () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      });

    bridge.signal("dirty", true, bridge.ctx.accessToken);
    bridge.ctx.closeWithIntent({ preventDefault() {} }, "app");
    assert.equal(resolvers.length, 1);

    // 弹窗挂起期间草稿翻转：true -> false -> true（draftGeneration 递增两次）
    bridge.signal("dirty", false, bridge.ctx.accessToken);
    bridge.signal("dirty", true, bridge.ctx.accessToken);

    // 旧弹窗返回确认放弃（response=1）
    resolvers[0]({ response: 1 });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(bridge.ctx.allowClose, false, "草稿代次变化后旧弹窗确认必须作废，绝不可设 allowClose=true");
    assert.equal(bridge.ctx.closing, false);
    assert.equal(closeCalls, 0);
    assert.equal(bridge.ctx._appQuitCalls || 0, 0);
    assert.equal(resolvers.length, 2, "作废旧确认后应按最新 dirty=true 重新弹出新一轮确认框");

    // 新一轮确认框无变化时返回 1，正常优雅退出
    resolvers[1]({ response: 1 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bridge.ctx.allowClose, true);
    assert.equal(closeCalls, 1);
    assert.equal(bridge.ctx._appQuitCalls, 1);
  }

  // 场景 2：挂起确认弹窗期间发生换会话 / rev 递增，旧弹窗返回 1 必须彻底作废且绝不关闭库
  {
    closeCalls = 0;
    const owner = { root: "/tmp/lw13-b", secret: "s", db: { id: "lib-13b", rev: 5, items: [] } };
    const bridge = channel({ i: fakeIndex, lib: owner }, async () => true, false);
    let resolveDialog;
    bridge.ctx.dialog.showMessageBox = () =>
      new Promise((resolve) => {
        resolveDialog = resolve;
      });

    bridge.signal("dirty", true, bridge.ctx.accessToken);
    bridge.ctx.closeWithIntent({ preventDefault() {} }, "app");

    // 等待期间换会话 + rev 递增
    bridge.ctx.accessToken = "new-session-token";
    owner.db.rev = 6;
    resolveDialog({ response: 1 });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(bridge.ctx.allowClose, false, "换会话或 rev 变更后旧确认必须作废，绝不可关闭库");
    assert.equal(bridge.ctx.closing, false);
    assert.equal(closeCalls, 0);
    assert.equal(bridge.ctx._appQuitCalls || 0, 0);
  }
});

test("LW-14（R3 P1）：0400 不可遍历旧分区（有/无旧明文）、0500 对照、恢复 0700 清理与主状态文件 EACCES 均严格 fail-closed", async (t) => {
  if (process.getuid?.() === 0) return;

  const chmodCleanup = [];
  t.after(async () => {
    for (const p of chmodCleanup) {
      try { await fsp.chmod(p, 0o700); } catch {}
    }
  });

  // 场景 (a) + (c) + (d)：0400 旧分区含 clear.pending (clearing:<hash> 无换行 0600) + 旧 DELETE content.sqlite -> 恢复 0700 -> 显式重建 6/6 -> 冷启 6/6
  {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw14-a-"));
    const profile = path.join(root, "profile");
    await fsp.mkdir(profile, { mode: 0o700 });
    let index;
    t.after(async () => {
      await index?.close();
      await fsp.rm(root, { recursive: true, force: true });
    });

    const lib = await Library.create(path.join(root, "lib-a"), "sec-a");
    for (let i = 1; i <= 6; i++) {
      const f = path.join(root, `doc-${i}.txt`);
      await fsp.writeFile(f, `R3FailClosedToken${i} 合同条款`);
      await lib.save({
        transfer: "copy",
        title: `doc-${i}`,
        text: "",
        note: "",
        src: "",
        p: -1,
        dir: 0,
        files: [await lib.describe(f)],
      });
    }
    const sibling = await Library.create(path.join(root, "lib-sib"), "sec-s");
    const pidA = legacyPartId(lib.root, lib.db.id, null);
    const pidSib = legacyPartId(sibling.root, sibling.db.id, null);
    const legacyDirA = path.join(profile, "index-" + pidA);
    const legacyCacheA = path.join(legacyDirA, "content.sqlite");
    const legacyPendingA = path.join(legacyDirA, "clear.pending");
    const sibStop = path.join(profile, "paused-" + pidSib);
    const sibCache = path.join(profile, "index-" + pidSib, "content.sqlite");

    writeLegacyDeleteDb(legacyCacheA, "LEGACY_0400_PLAINTEXT");
    await fsp.writeFile(legacyPendingA, "clearing:" + pidA, { mode: 0o600 });
    await fsp.writeFile(sibStop, "paused", { mode: 0o600 });
    writeLegacyDeleteDb(sibCache, "SIBLING_0400_KEEP");

    // 关键：chmod 0400 使旧分区目录不可遍历（lstatSync(clear.pending) 触发 EACCES）
    chmodCleanup.push(legacyDirA);
    await fsp.chmod(legacyDirA, 0o400);

    index = new ContentIndex(profile);
    index.lib = lib;
    assert.equal(await index.sync(lib), false, "0400 旧分区不可核验时首次 sync 必须 fail-closed 拒绝建索引");
    assert.equal(await index.sync(lib), false, "连续二次 sync 仍必须保持停建且 0 写入");

    const { cache, stateFile } = index.paths(lib);
    assert.equal(fs.existsSync(cache), false, "0400 停建期间新分区必须 0 明文");
    const persisted = JSON.parse(await fsp.readFile(stateFile, "utf8"));
    assert.equal(persisted.enabled, false);
    assert.equal(persisted.paused, true);
    assert.equal(persisted.legacyVerifyPending, true);

    const qLocked = await index.query("");
    assert.equal(qLocked.paused, true);
    assert.equal(qLocked.residualCache, true, "0400 不可核验旧分区必须暴露 residualCache=true");
    await index.close();

    // (c) 恢复 0400 -> 0700 并冷重启：仍严格保持停建、0 新明文，且自动清理旧 clear.pending 与旧明文（旁路他库完好）
    await fsp.chmod(legacyDirA, 0o700);
    index = new ContentIndex(profile);
    index.lib = lib;
    assert.equal(index.isPaused(lib), true, "0400 恢复 0700 后冷启绝不可偷偷启用索引");
    assert.equal(await index.sync(lib), false);
    assert.equal(fs.existsSync(cache), false, "恢复权限冷启后仍须 0 新明文");
    assert.equal(fs.existsSync(legacyPendingA), false, "权限恢复后应清理旧 clear.pending");
    assert.equal(fs.existsSync(legacyCacheA), false, "权限恢复后应清理旧 DELETE 明文");
    assert.equal(fs.existsSync(sibStop), true, "旁路他库 paused-* 完好");
    assert.equal(fs.existsSync(sibCache), true, "旁路他库旧明文完好");
    const settledState = JSON.parse(await fsp.readFile(stateFile, "utf8"));
    assert.equal(settledState.paused, true);
    assert.equal(settledState.legacyVerifyPending, undefined);
    const qClean = await index.query("");
    assert.equal(qClean.paused, true);
    assert.equal(qClean.residualCache, false, "旧残留清理完毕后 residualCache 应转为 false");
    assert.equal(qClean.size, 0);

    // (d) 用户显式点击重建 -> 恢复 enabled=true 6/6，再次冷启保持 6/6
    assert.equal(await index.sync(lib, "rebuild"), true);
    const rebuilt = await waitConverged(index, "R3FailClosedToken1");
    assert.equal(rebuilt.paused, false);
    assert.equal(rebuilt.done, 6);
    assert.equal(rebuilt.hits.length, 1);
    for (let i = 1; i <= 6; i++) {
      assert.equal((await index.query(`R3FailClosedToken${i}`)).hits.length, 1);
    }
    await index.close();

    index = new ContentIndex(profile);
    assert.equal(index.isPaused(lib), false);
    assert.equal(await index.sync(lib), true);
    const coldOk = await waitConverged(index, "R3FailClosedToken6");
    assert.equal(coldOk.paused, false);
    assert.equal(coldOk.done, 6);
    assert.equal(coldOk.hits.length, 1);
  }

  // 场景 (b)：0400 旧分区无旧明文、仅有 clear.pending -> 即使可读字节数为 0，仍必须 paused=true 且 residualCache=true
  {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw14-b-"));
    const profile = path.join(root, "profile");
    await fsp.mkdir(profile, { mode: 0o700 });
    let index;
    t.after(async () => {
      await index?.close();
      await fsp.rm(root, { recursive: true, force: true });
    });

    const lib = await Library.create(path.join(root, "lib-b"), "sec-b");
    const pid = legacyPartId(lib.root, lib.db.id, null);
    const legacyDir = path.join(profile, "index-" + pid);
    await fsp.mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(legacyDir, "clear.pending"), "clearing:" + pid, { mode: 0o600 });
    chmodCleanup.push(legacyDir);
    await fsp.chmod(legacyDir, 0o400);

    index = new ContentIndex(profile);
    index.lib = lib;
    assert.equal(await index.sync(lib), false);
    const st = await index.query("");
    assert.equal(st.paused, true);
    assert.equal(st.size, 0);
    assert.equal(st.residualCache, true, "无旧明文仅有 0400 不可核验目录时，即使 size=0 也必须返回 residualCache=true");
    assert.equal(fs.existsSync(index.paths(lib).cache), false);
    await fsp.chmod(legacyDir, 0o700);
  }

  // 场景 (e)：0500 对照 + 主状态文件 index-state.json 自身 EACCES 必须 fail-closed
  {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "shiye-lw14-e-"));
    const profile = path.join(root, "profile");
    await fsp.mkdir(profile, { mode: 0o700 });
    let index;
    t.after(async () => {
      await index?.close();
      await fsp.rm(root, { recursive: true, force: true });
    });

    const lib = await Library.create(path.join(root, "lib-e"), "sec-e");
    index = new ContentIndex(profile);
    index.lib = lib;
    const { dir, stateFile } = index.paths(lib);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(stateFile, JSON.stringify({ enabled: true, paused: false, updatedAt: new Date().toISOString() }), { mode: 0o600 });
    chmodCleanup.push(stateFile);
    await fsp.chmod(stateFile, 0o000);

    assert.equal(index.isPaused(lib), true, "主状态文件 EACCES 时必须 fail-closed 视为停建");
    assert.equal(await index.sync(lib), false);
    const st = await index.query("");
    assert.equal(st.paused, true);
    assert.equal(st.residualCache, true, "主状态文件不可读时必须暴露 residualCache=true");
    await fsp.chmod(stateFile, 0o600);
  }

  // 确认 content.js 全文零 existsSync 探测残留
  const contentSrc = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");
  assert.equal(/existsSync/.test(contentSrc), false, "content.js 不应残留任何 existsSync 探测");
});
