"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const { createHash } = require("node:crypto");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  const e = src.indexOf(endMarker, s);
  assert.ok(s >= 0 && e > s, `Cannot slice between ${startMarker} and ${endMarker}`);
  return src.slice(s, e);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngFromRgb(width, height, rgbBuf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgbBuf.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function makeSolidRgb(width, height, r = 235, g = 240, b = 248) {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    buf[i * 3] = r;
    buf[i * 3 + 1] = g;
    buf[i * 3 + 2] = b;
  }
  return buf;
}

// 5x7 crisp bitmap font for pure-JS synthetic OCR fixtures (no external font/GUI dependency)
const FONT_5X7 = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  M: ["10001", "11011", "10101", "10001", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

function renderBlockTextRgb(text, scale = 10, pad = 40, fg = 15, fixedSize = null, origin = null) {
  const chars = [...text.toUpperCase()];
  const charW = 6 * scale;
  const width = fixedSize ? fixedSize.width : pad * 2 + chars.length * charW;
  const height = fixedSize ? fixedSize.height : pad * 2 + 7 * scale;
  const startX = origin ? origin.x : pad;
  const startY = origin ? origin.y : pad;
  const rgb = makeSolidRgb(width, height, 255, 255, 255);
  chars.forEach((ch, idx) => {
    const glyph = FONT_5X7[ch] || FONT_5X7[" "];
    const ox = startX + idx * charW;
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] !== "1") continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = ox + gx * scale + dx;
            const py = startY + gy * scale + dy;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            const off = (py * width + px) * 3;
            rgb[off] = fg;
            rgb[off + 1] = fg;
            rgb[off + 2] = fg;
          }
        }
      }
    }
  });
  return { width, height, rgb };
}

function makeConcentricEllipsesRgb(width = 360, height = 320, rings = 12) {
  const rgb = makeSolidRgb(width, height, 255, 255, 255);
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - cx) / (width * 0.46);
      const dy = (y - cy) / (height * 0.46);
      const r = Math.hypot(dx, dy);
      if (r <= 1.0) {
        const ringPos = r * rings;
        const frac = ringPos - Math.floor(ringPos);
        if (frac < 0.28) {
          const off = (y * width + x) * 3;
          rgb[off] = 10;
          rgb[off + 1] = 10;
          rgb[off + 2] = 10;
        }
      }
    }
  }
  return { width, height, rgb };
}

// Render bold vector outlined letters using PDF filled paths (m/l/c/h/f) with zero electronic text layer
function vectorOutlineTextOps(text, startX, baselineY, cell = 7) {
  const ops = ["q 0 0 0 rg"];
  const chars = [...text.toUpperCase()];
  chars.forEach((ch, idx) => {
    const glyph = FONT_5X7[ch] || FONT_5X7[" "];
    const ox = startX + idx * (6 * cell);
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] !== "1") continue;
        const x0 = ox + gx * cell;
        const y0 = baselineY + (6 - gy) * cell;
        const x1 = x0 + cell;
        const y1 = y0 + cell;
        // Draw each glyph cell as a filled polygon/curve path (like text_as_path outlines)
        ops.push(
          `${x0} ${y0} m ${x1} ${y0} l ${x1} ${y1} l ${x0} ${y1} ${x0} ${y1} ${x0} ${y1} c h f`,
        );
      }
    }
  });
  ops.push("Q");
  return ops.join("\n");
}

function buildPdf(pageSpecs) {
  // Minimal valid PDF 1.4 builder supporting electronic text, table lines, shaded rects, and embedded RGB Image XObjects
  const objs = [];
  const addObj = (body) => {
    objs.push(body);
    return objs.length;
  };
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = [];
  for (const spec of pageSpecs) {
    const xobjs = [];
    for (let i = 0; i < (spec.images || []).length; i++) {
      const img = spec.images[i];
      const compressed = zlib.deflateSync(img.rgb);
      const header = `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`;
      const footer = "\nendstream";
      const id = addObj(Buffer.concat([Buffer.from(header, "ascii"), compressed, Buffer.from(footer, "ascii")]));
      xobjs.push({ name: `Im${i}`, id });
    }
    const streamBuf = Buffer.from(spec.stream, "ascii");
    const contentId = addObj(
      Buffer.concat([
        Buffer.from(`<< /Length ${streamBuf.length} >>\nstream\n`, "ascii"),
        streamBuf,
        Buffer.from("\nendstream", "ascii"),
      ]),
    );
    const xobjDict = xobjs.length
      ? ` /XObject << ${xobjs.map((x) => `/${x.name} ${x.id} 0 R`).join(" ")} >>`
      : "";
    const pageId = addObj(
      `<< /Type /Page /Parent __PAGES__ 0 R /MediaBox [0 0 595 842] /CropBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >>${xobjDict} >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }
  const pagesId = addObj(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`);
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  const chunks = [Buffer.from("%PDF-1.4\n", "ascii")];
  const offsets = [0];
  let pos = chunks[0].length;
  for (let i = 0; i < objs.length; i++) {
    offsets.push(pos);
    let body = objs[i];
    if (typeof body === "string") {
      body = Buffer.from(body.replace("__PAGES__", String(pagesId)), "ascii");
    }
    const part = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, "ascii"),
      body,
      Buffer.from("\nendobj\n", "ascii"),
    ]);
    chunks.push(part);
    pos += part.length;
  }
  const xrefPos = pos;
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "ascii"));
  return Buffer.concat(chunks);
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nb = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nb.length, 26);
    localParts.push(lh, nb, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nb.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nb);
    offset += lh.length + nb.length + comp.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

function makeDocx(text) {
  return makeZip([
    [
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    ],
  ]);
}

function findRecognizeBin() {
  for (const p of [path.join(ROOT, "recognize"), path.join(ROOT, "dist", "recognize")]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function runRecognizeAsync(bin, file) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    cp.execFile(
      bin,
      [file],
      { maxBuffer: 16 * 1024 * 1024, encoding: "utf8", timeout: 4500, killSignal: "SIGKILL" },
      (err, out) => {
        if (err) return reject(err);
        resolve({ ms: performance.now() - t0, parts: JSON.parse(out) });
      },
    );
  });
}

test("A1：纯电子文本与办公表格 PDF 走零光栅化快路径，且图文混排嵌入图文字 100% 召回", async () => {
  const swiftSrc = readSrc("recognize.swift");
  assert.match(swiftSrc, /electronicHealthy && imageDraws\.isEmpty && !drawings\.unknown/, "缺少纯电子文本 PDF 零 OCR 快路径");
  assert.match(swiftSrc, /fallbackResources/, "缺少 Form XObject 缺省 Resources 继承处理");
  assert.match(swiftSrc, /renderCropRegion\(/, "缺少图文混排局部裁剪渲染函数");
  assert.match(swiftSrc, /cropCache/, "缺少重复页眉装饰图像素指纹缓存");
  // 保持 tests/native-budget.js 正则抽取锚点完整
  assert.match(swiftSrc, /struct Part: Codable \{[^}]*\}/);
  assert.match(swiftSrc, /func fail[^}]+\}/);
  assert.match(swiftSrc, /var parts = \[Part\]\(\)[\s\S]*?\n\}/);

  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-a1-"));
  try {
    // 1. 12 页带表格框与灰底矩形的纯电子办公 PDF：应零 OCR 输出且极快完成
    const officePages = [];
    for (let p = 1; p <= 12; p++) {
      officePages.push({
        stream: [
          "q 0.93 0.95 0.98 rg 40 740 515 48 re f Q",
          "q 0.4 0.4 0.4 RG 1 w 40 400 515 320 re S 40 560 m 555 560 l S 220 400 m 220 720 l S Q",
          `BT /F1 16 Tf 56 758 Td (Office Table Contract Page ${p} ALPHA-${p}) Tj ET`,
          `BT /F1 12 Tf 56 680 Td (Clause ${p}: Standard procurement specification verified.) Tj ET`,
        ].join("\n"),
      });
    }
    const officePdf = path.join(tmp, "office-table-12p.pdf");
    fs.writeFileSync(officePdf, buildPdf(officePages));
    const rOffice = await runRecognizeAsync(bin, officePdf);
    assert.ok(rOffice.ms < 1500, `12 页纯电子表格 PDF 应走快路径 (<1500ms)，实际 ${Math.round(rOffice.ms)}ms`);
    assert.equal(rOffice.parts.filter((x) => x.source === "ocr").length, 0, "纯电子表格 PDF 不应执行冗余整页 OCR");
    const officeJoined = rOffice.parts.map((x) => x.text).join("\n");
    assert.ok(officeJoined.includes("ALPHA-1") && officeJoined.includes("ALPHA-12"), "12 页电子文字须完整召回");

    // 2. 图文混排 PDF：电子正文 + 嵌入文字位图 + 极小纯色装饰方块
    const emb = renderBlockTextRgb("TEST 2026", 8, 28);
    const decor = { width: 32, height: 32, rgb: makeSolidRgb(32, 32, 40, 110, 200) };
    const mixedPdf = path.join(tmp, "mixed-embed.pdf");
    fs.writeFileSync(
      mixedPdf,
      buildPdf([
        {
          images: [emb, decor],
          stream: [
            "BT /F1 18 Tf 56 760 Td (Electronic Header MIXED-HDR) Tj ET",
            "q 32 0 0 32 500 750 cm /Im1 Do Q",
            "q 360 0 0 80 56 500 cm /Im0 Do Q",
          ].join("\n"),
        },
      ]),
    );
    const rMixed = await runRecognizeAsync(bin, mixedPdf);
    const mixedJoined = rMixed.parts.map((x) => x.text).join("\n");
    assert.ok(mixedJoined.includes("MIXED-HDR"), "图文混排电子文字须保留");
    assert.ok(mixedJoined.includes("2026") || mixedJoined.includes("TEST"), "图文混排嵌入图文字须被局部裁剪 OCR 召回: " + mixedJoined);
    assert.equal(
      rMixed.parts.filter((x) => x.source === "ocr" && x.text.includes("MIXED-HDR")).length,
      0,
      "图文混排不应把区域外电子标题重复整页 OCR",
    );
    assert.equal(
      rMixed.parts.some((x) => x.partial && !x.text),
      false,
      "纯色装饰小图与已识别嵌入图不得误报缺区",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("A2：空白/纯色图快返、按需第二遍英文精修与扫描图召回", async () => {
  const swiftSrc = readSrc("recognize.swift");
  assert.match(swiftSrc, /func hasVisibleInk\(_ image: CGImage\) -> Bool/, "缺少轻量墨迹预检");
  assert.match(swiftSrc, /let needEnglish = observations\.isEmpty/, "缺少按需英文第二遍判定");
  assert.match(swiftSrc, /if needEnglish \{/, "缺少条件执行 en-US 第二遍");

  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-a2-"));
  try {
    // 1. 纯色空白图快速返回空数组
    const blankPng = path.join(tmp, "blank.png");
    fs.writeFileSync(blankPng, makePngFromRgb(64, 64, makeSolidRgb(64, 64, 240, 244, 248)));
    const rBlank = await runRecognizeAsync(bin, blankPng);
    assert.deepEqual(rBlank.parts, []);
    assert.ok(rBlank.ms < 400, `空白纯色图应快返 (<400ms)，实际 ${Math.round(rBlank.ms)}ms`);

    // 2. 纯扫描文字图片召回
    const scanBmp = renderBlockTextRgb("OCR 2026", 10, 36);
    const scanPng = path.join(tmp, "scan.png");
    fs.writeFileSync(scanPng, makePngFromRgb(scanBmp.width, scanBmp.height, scanBmp.rgb));
    const rScan = await runRecognizeAsync(bin, scanPng);
    const scanText = rScan.parts.map((x) => x.text).join(" ");
    assert.ok(scanText.includes("2026") || scanText.includes("OCR"), "扫描图文字须完整召回: " + scanText);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("A3：常驻单槽 Worker 跨文件复用、异常/取消立即 terminate 重建，且空闲 unref 不挂起退出", async () => {
  const realWt = require("node:worker_threads");
  const stats = { created: 0, terminated: 0, unrefCalls: 0 };

  class SpyWorker extends realWt.Worker {
    constructor(...args) {
      super(...args);
      stats.created++;
    }
    terminate() {
      stats.terminated++;
      return super.terminate();
    }
    unref() {
      stats.unrefCalls++;
      return super.unref();
    }
  }

  // 在隔离的 require 环境中加载 read-text.js 并注入 SpyWorker
  const readTextPath = path.join(ROOT, "read-text.js");
  const src = fs.readFileSync(readTextPath, "utf8");
  const baseReq = Module.createRequire(readTextPath);
  const mod = { exports: {} };
  const customReq = (id) => {
    if (id === "node:worker_threads" || id === "worker_threads") {
      return { ...realWt, Worker: SpyWorker };
    }
    return baseReq(id);
  };
  new vm.Script(Module.wrap(src), { filename: readTextPath }).runInThisContext()(
    mod.exports,
    customReq,
    mod,
    readTextPath,
    ROOT,
  );
  const { readText } = mod.exports;
  const permit = (fn) => { fn(); return true; };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-a3-"));
  try {
    const f1 = path.join(tmp, "a.txt");
    const f2 = path.join(tmp, "b.txt");
    const f3 = path.join(tmp, "c.docx");
    const fBad = path.join(tmp, "bad.docx");
    fs.writeFileSync(f1, "第一份纯文本内容");
    fs.writeFileSync(f2, "第二份纯文本内容");
    const docxBuf = makeDocx("第三份 DOCX 合同正文");
    fs.writeFileSync(f3, docxBuf);
    const docxHash = createHash("sha256").update(docxBuf).digest("hex");
    const badBuf = Buffer.from("not-a-valid-zip-archive");
    fs.writeFileSync(fBad, badBuf);
    const badHash = createHash("sha256").update(badBuf).digest("hex");

    // 1. 连续 3 次有效提取必须复用同一个常驻 Worker
    const r1 = await readText({ name: "a.txt", size: fs.statSync(f1).size }, () => f1, undefined, permit);
    const r2 = await readText({ name: "b.txt", size: fs.statSync(f2).size }, () => f2, undefined, permit);
    const r3 = await readText(
      { key: "k3", name: "c.docx", size: docxBuf.length, hash: docxHash },
      () => f3,
      undefined,
      permit,
    );
    assert.equal(r1.parts?.[0]?.text, "第一份纯文本内容");
    assert.equal(r2.parts?.[0]?.text, "第二份纯文本内容");
    assert.equal(r3.parts?.[0]?.text, "第三份 DOCX 合同正文");
    assert.equal(stats.created, 1, `3 次连续提取应复用 1 个常驻 Worker，实际创建 ${stats.created} 次`);
    assert.ok(stats.unrefCalls >= 3, "每次空闲归位必须 unref 避免阻塞退出");

    // 2. 损坏文档出错时必须立刻 terminate 并销毁槽位，后续正常文件自动重建
    const rBad = await readText(
      { key: "kbad", name: "bad.docx", size: badBuf.length, hash: badHash },
      () => fBad,
      undefined,
      permit,
    );
    assert.ok(rBad.error, "损坏 DOCX 必须返回错误");
    assert.ok(stats.terminated >= 1, "异常结果必须立即 terminate 销毁 Worker");

    const r4 = await readText({ name: "a.txt", size: fs.statSync(f1).size }, () => f1, undefined, permit);
    assert.equal(r4.parts?.[0]?.text, "第一份纯文本内容");
    assert.equal(stats.created, 2, "销毁后下一次提取应按需重建 Worker");

    // 3. AbortSignal 取消必须立即 terminate
    const ac = new AbortController();
    ac.abort();
    const rAbort = await readText({ name: "a.txt", size: fs.statSync(f1).size }, () => f1, ac.signal, permit);
    assert.ok(rAbort.authorizationLost || rAbort.error);

    // 4. 独立子进程执行一次 readText 后无需手动退出，应在 < 2000ms 内自然退出（5s 空闲定时器已 unref）
    const t0 = performance.now();
    const child = cp.spawnSync(
      process.execPath,
      [
        "-e",
        `const { readText } = require(${JSON.stringify(readTextPath)});
         const f = ${JSON.stringify(f1)};
         const sz = require("node:fs").statSync(f).size;
         readText({ name: "a.txt", size: sz }, () => f, undefined, (fn) => { fn(); return true; })
           .then((r) => { if (r.parts?.[0]?.text !== "第一份纯文本内容") process.exit(2); });`,
      ],
      { timeout: 3500, encoding: "utf8" },
    );
    const exitMs = performance.now() - t0;
    assert.equal(child.status, 0, "子进程应正常退出: " + (child.stderr || ""));
    assert.ok(exitMs < 2500, `常驻 Worker 空闲态不应阻塞进程退出，实际耗时 ${Math.round(exitMs)}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("A4：设置页进度条与已用时长随既有轮询刷新，严守 preload DOM 结构且 view.clear() 后 0 计时器泄漏", async () => {
  const rendererSrc = readSrc("renderer.js");
  const actionsSrc = readSrc("actions.js");
  const styleSrc = readSrc("style.css");

  // 1. preload.js 冻结安全契约：#privacyActions 必须紧邻小字 #settingsRebuild 之前
  assert.match(
    rendererSrc,
    /<div class="privacy-progress-wrap" id="privacyProgressWrap" hidden><\/div>\s*' \+\s*'<div class="privacy-issues-wrap" id="privacyIssuesWrap" hidden><\/div>\s*' \+\s*'<div class="row privacy-actions" id="privacyActions"><\/div>\s*' \+\s*'<small class="privacy-auth" id="settingsRebuild">/,
    "#privacyProgressWrap 必须位于 #privacyActions 之前，不得破坏 preload.js 相邻节点绑定",
  );
  assert.match(styleSrc, /\.privacy-progress-track\s*\{/);
  assert.match(styleSrc, /\.privacy-progress-fill\s*\{/);

  // 2. 驱动真实 refreshSettingsStatus + formatIndexProgress + buildPrivacyState
  let fakeNow = 10000;
  let nextTid = 1;
  const timers = new Map();
  let pollReplies = [
    { paused: false, failed: false, working: true, done: 4, total: 20, size: 10240, errors: [] },
    { paused: false, failed: false, working: true, done: 12, total: 20, size: 20480, errors: [] },
    { paused: false, failed: false, working: false, done: 20, total: 20, size: 30720, errors: [] },
  ];
  let callIndex = 0;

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
    esc: (s) => String(s ?? ""),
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
    accessToken: "tok-1",
    indexGeneration: 1,
    settings: { id: "lib-1", rev: 1, migration: null },
    device: { lib: { path: "/tmp/lib" } },
    settingsView: null,
    stoppingHere: new Set(),
    retryingHere: new Set(),
    call: async (cmd) => {
      assert.equal(cmd, "indexStatus");
      return pollReplies[Math.min(callIndex++, pollReplies.length - 1)];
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
    sliceBetween(actionsSrc, "function formatIndexElapsed(", "function renderIndexIssuesHtml(") +
      "\n" +
      sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\nthis.refreshSettingsStatus = refreshSettingsStatus; this.formatIndexElapsed = formatIndexElapsed;",
    ctx,
  );

  // 验证格式化跨分钟输出
  assert.equal(ctx.formatIndexElapsed(0), "已用 0 秒");
  assert.equal(ctx.formatIndexElapsed(12400), "已用 12 秒");
  assert.equal(ctx.formatIndexElapsed(65000), "已用 1 分 05 秒");

  // 首轮 working: 4/20 (20%)
  const res1 = await ctx.refreshSettingsStatus();
  assert.equal(res1.applied, true);
  assert.equal(els.privacyProgressWrap.hidden, false);
  assert.match(els.privacyProgressWrap.innerHTML, /role="progressbar"[^>]*aria-valuenow="20"/);
  assert.match(els.privacyProgressWrap.innerHTML, /进度 20%（4\/20）/);
  assert.match(els.privacyProgressWrap.innerHTML, /已用 0 秒/);
  assert.match(
    els.privacyProgressWrap.innerHTML,
    /纯文本与文档会快速完成，扫描件与图片识别耗时较长，可继续正常使用应用/,
  );
  // 单飞轮询：严格只有 1 个受控轮询定时器，无独立附加定时器
  assert.equal(timers.size, 1, "working 期间严禁新增独立定时器，活跃定时器必须严格为 1");

  // 推进 6 秒并触发既有轮询回调 -> 12/20 (60%), 已用 6 秒
  fakeNow += 6000;
  const [[tid1, t1]] = [...timers.entries()];
  timers.delete(tid1);
  await t1.fn();
  assert.match(els.privacyProgressWrap.innerHTML, /aria-valuenow="60"/);
  assert.match(els.privacyProgressWrap.innerHTML, /进度 60%（12\/20）/);
  assert.match(els.privacyProgressWrap.innerHTML, /已用 6 秒/);
  assert.equal(timers.size, 1);

  // 测试 view.clear() 后待执行计时器严格等于 0
  ctx.settingsView.clear();
  assert.equal(timers.size, 0, "view.clear() 后待执行计时器必须严格为 0");

  // 重建完成后（working: false）自动隐藏进度条且 0 定时器
  callIndex = 2;
  const resDone = await ctx.refreshSettingsStatus();
  assert.equal(resDone.applied, true);
  assert.equal(els.privacyProgressWrap.hidden, true);
  assert.equal(els.privacyProgressWrap.innerHTML, "");
  assert.equal(timers.size, 0);
});

test("R2 P1-1：带电子页眉的轮廓矢量路径文字（3/3 页）不被快路径遮蔽，同时普通表格 PDF 仍走快路径", async () => {
  const swiftSrc = readSrc("recognize.swift");
  assert.match(swiftSrc, /hasComplexVectorPath/, "PDFDrawings 须记录持久的页级复杂矢量路径标记");

  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-p1-1-"));
  try {
    const vectorPages = [];
    for (let p = 1; p <= 3; p++) {
      vectorPages.push({
        stream: [
          `BT /F1 15 Tf 50 740 Td (HEADER TITLE PAGE ${p}) Tj ET`,
          vectorOutlineTextOps("VECTOR", 36, 440, 8),
          vectorOutlineTextOps("CONTRACT", 36, 330, 8),
        ].join("\n"),
      });
    }
    const vecPdf = path.join(tmp, "vector-header-3p.pdf");
    fs.writeFileSync(vecPdf, buildPdf(vectorPages));
    const rVec = await runRecognizeAsync(bin, vecPdf);
    for (let p = 1; p <= 3; p++) {
      const pageTxt = rVec.parts
        .filter((x) => x.page === p)
        .map((x) => x.text)
        .join(" ");
      assert.ok(pageTxt.includes("HEADER TITLE"), `第 ${p} 页须保留电子页眉: ${pageTxt}`);
      assert.ok(
        pageTxt.includes("VECTOR") || pageTxt.includes("CONTRACT"),
        `第 ${p} 页轮廓矢量文字不得被快路径遮蔽（应 3/3 召回）: ${pageTxt}`,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R2 P1-2：114x9pt 窄条高分嵌入图（1520x120px PAYMENT CONFIRMED）3/3 页 100% 召回", async () => {
  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-p1-2-"));
  try {
    // 1520x120px 白底黑字 PAYMENT CONFIRMED 放置在 114x9pt 窄条区域（短边 9pt < 10pt）
    const strip = renderBlockTextRgb("PAYMENT CONFIRMED", 14, 0, 10, { width: 1520, height: 120 }, { x: 40, y: 11 });
    const pages = [];
    for (let p = 1; p <= 3; p++) {
      pages.push({
        images: [strip],
        stream: [
          `BT /F1 16 Tf 56 760 Td (MAIN TEXT PAGE ${p}) Tj ET`,
          "q 114 0 0 9 56 500 cm /Im0 Do Q",
        ].join("\n"),
      });
    }
    const narrowPdf = path.join(tmp, "narrow-strip-3p.pdf");
    fs.writeFileSync(narrowPdf, buildPdf(pages));
    const rNarrow = await runRecognizeAsync(bin, narrowPdf);
    for (let p = 1; p <= 3; p++) {
      const pageTxt = rNarrow.parts
        .filter((x) => x.page === p)
        .map((x) => x.text)
        .join(" ");
      assert.ok(pageTxt.includes("MAIN TEXT"), `第 ${p} 页电子正文须保留`);
      assert.ok(
        pageTxt.replace(/\s+/g, "").includes("PAYMENTCONFIRMED"),
        `第 ${p} 页 114x9pt 窄条嵌入图 PAYMENT CONFIRMED 须召回: ${pageTxt}`,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R2 P1-3：1600x1200 白底角落浅灰 RGB=200/215/225/235 PAID 4/4 召回，纯白/纯蓝图毫秒快返", async () => {
  const swiftSrc = readSrc("recognize.swift");
  assert.doesNotMatch(swiftSrc, /let w = min\(96, image\.width\)/, "必须废除 96x96 降采样缩略图判空逻辑");

  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-p1-3-"));
  try {
    // 1. 4 档浅灰 RGB=(200, 215, 225, 235) 21px 高 PAID 在 (3,3) 角落 -> 必须 4/4 召回（串行调用避免并发触发 ANE 队列堆积）
    for (const gray of [200, 215, 225, 235]) {
      const bmp = renderBlockTextRgb("PAID", 3, 0, gray, { width: 1600, height: 1200 }, { x: 3, y: 3 });
      const pngPath = path.join(tmp, `corner-${gray}.png`);
      fs.writeFileSync(pngPath, makePngFromRgb(bmp.width, bmp.height, bmp.rgb));
      const r = await runRecognizeAsync(bin, pngPath);
      const txt = r.parts.map((x) => x.text).join(" ");
      assert.ok(txt.includes("PAID"), `RGB=${gray} 角落浅灰 PAID 必须召回，实际: ${JSON.stringify(r.parts)}`);
    }
    // 2. 纯白与纯蓝图仍毫秒级快返空
    for (const [name, rgb] of [
      ["pure-white.png", makeSolidRgb(1600, 1200, 255, 255, 255)],
      ["pure-blue.png", makeSolidRgb(128, 128, 40, 110, 200)],
    ]) {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, makePngFromRgb(name.includes("white") ? 1600 : 128, name.includes("white") ? 1200 : 128, rgb));
      const r = await runRecognizeAsync(bin, p);
      assert.deepEqual(r.parts, []);
      assert.ok(r.ms < 150, `${name} 应毫秒级快返，实际 ${Math.round(r.ms)}ms`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R2 P1-4：3 页重复 90x80pt 同心椭圆无字图必须 3/3 报 partial=[1,2,3] 且裁剪缓存升级为 SHA-256", async () => {
  const swiftSrc = readSrc("recognize.swift");
  assert.match(swiftSrc, /SHA256/, "局部裁剪缓存指纹必须升级为 256 位 SHA-256");
  assert.doesNotMatch(swiftSrc, /14695981039346656037/, "不得保留 64 位 FNV-1a 碰撞风险指纹");

  const bin = findRecognizeBin();
  if (!bin || process.platform !== "darwin") return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shiye-perf-p1-4-"));
  try {
    const ellipse = makeConcentricEllipsesRgb(360, 320, 12);
    const pages = [];
    for (let p = 1; p <= 3; p++) {
      pages.push({
        images: [ellipse],
        stream: [
          "BT /F1 16 Tf 56 760 Td (REPEATED HEADER) Tj ET",
          "q 90 0 0 80 200 300 cm /Im0 Do Q",
        ].join("\n"),
      });
    }
    const pdfPath = path.join(tmp, "concentric-3p.pdf");
    fs.writeFileSync(pdfPath, buildPdf(pages));
    const r = await runRecognizeAsync(bin, pdfPath);
    const partialPages = [...new Set(r.parts.filter((x) => x.partial).map((x) => x.page))].sort((a, b) => a - b);
    assert.deepEqual(partialPages, [1, 2, 3], "3 页重复同心椭圆无字图必须 3/3 报 partial=[1,2,3]");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("R2 P2-1：done > total 钳制为 100%（total/total）且不误报暂不可用，view.clear({ keepDom: true }) 必须清空进度条且 0 计时器", async () => {
  const rendererSrc = readSrc("renderer.js");
  const actionsSrc = readSrc("actions.js");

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
    Date: { now: () => 20000 },
    esc: (s) => String(s ?? ""),
    btn: (a, t) => `<button data-a="${a}">${t}</button>`,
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
    accessToken: "tok-p2",
    indexGeneration: 1,
    settings: { id: "lib-p2", rev: 1, migration: null },
    device: { lib: { path: "/tmp/lib-p2" } },
    settingsView: null,
    stoppingHere: new Set(),
    retryingHere: new Set(),
    call: async () => ({ paused: false, failed: false, working: true, done: 9, total: 3, size: 4096, errors: [] }),
    setTimeout: (fn, ms) => {
      const id = nextTid++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
  };

  // 加载真实的 validProgress + formatIndexElapsed + formatIndexProgress + buildPrivacyState + refreshSettingsStatus
  vm.runInNewContext(
    sliceBetween(actionsSrc, "function validProgress(", "function indexProgress(") +
      "\n" +
      sliceBetween(actionsSrc, "function formatIndexElapsed(", "function renderIndexIssuesHtml(") +
      "\n" +
      sliceBetween(rendererSrc, "function fmtCacheSize(", "function settingsPage(") +
      "\n" +
      sliceBetween(rendererSrc, "function buildPrivacyState(", "function go(") +
      "\nthis.validProgress = validProgress; this.formatIndexProgress = formatIndexProgress; this.buildPrivacyState = buildPrivacyState; this.refreshSettingsStatus = refreshSettingsStatus;",
    ctx,
  );

  // 1. formatIndexProgress(done=9, total=3) -> 必须钳制为 100%（3/3），绝非 0%（9/0）
  const htmlOver = ctx.formatIndexProgress({ working: true, done: 9, total: 3, errors: [] }, 5000);
  assert.match(htmlOver, /进度 100%（3\/3）/);
  assert.match(htmlOver, /aria-valuenow="100"/);
  assert.doesNotMatch(htmlOver, /9\/0/);

  // 2. total <= 0 -> 显示 0%
  const htmlZero = ctx.formatIndexProgress({ working: true, done: 5, total: 0, errors: [] }, 1000);
  assert.match(htmlZero, /进度 0%（0\/0）/);
  assert.match(htmlZero, /aria-valuenow="0"/);

  // 3. 真实状态入口 buildPrivacyState + validProgress 对 done=9, total=3 不得误判为「暂不可用」
  const uiOver = ctx.buildPrivacyState(
    { paused: false, failed: false, working: true, done: 9, total: 3, size: 4096, errors: [] },
    null,
    5000,
  );
  assert.equal(uiOver.badge, "建立中", "done > total 不得误判为「暂不可用」");
  assert.match(uiOver.summary, /已完成 3\/3 份/);
  assert.match(uiOver.progressHtml, /进度 100%（3\/3）/);

  // 4. refreshSettingsStatus 后调用 view.clear({ keepDom: true }) 必须隐藏并清空进度条容器，且 0 计时器泄漏
  const res = await ctx.refreshSettingsStatus();
  assert.equal(res.applied, true);
  assert.equal(els.privacyProgressWrap.hidden, false);
  assert.match(els.privacyProgressWrap.innerHTML, /进度 100%（3\/3）/);
  assert.equal(timers.size, 1);

  ctx.settingsView.clear({ keepDom: true });
  assert.equal(els.privacyProgressWrap.hidden, true, "view.clear({ keepDom: true }) 必须隐藏进度条容器");
  assert.equal(els.privacyProgressWrap.innerHTML, "", "view.clear({ keepDom: true }) 必须清空进度条内容");
  assert.equal(timers.size, 0, "view.clear({ keepDom: true }) 后待执行计时器必须严格为 0");
});
