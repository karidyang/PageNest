const { createHash } = require("node:crypto");
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const environment = hash([
  3,
  "NFC-lower-space-column",
  require("node:os").version(),
  process.versions.icu,
  "Vision-3-zh-Hans-en-US-accurate",
  "CropBox-upright-3200-display-EXIF-glyphs-sorted-pdfBGRA-r7",
]);
// 旧 Office 代不能证明当时解析的字节。单独分版，避免连带作废笔记、PDF 和其他附件。
const pdfEnvironment = hash([environment, "pdf-drawings-r14"]);
const docxEnvironment = hash([environment, "docx-zip-sha256-r1"]);
const xlsxEnvironment = hash([environment, "xlsx-zip-sha256-r1"]);
const officeVersion = (v) => v === docxEnvironment || v === xlsxEnvironment;
function environmentFor(f) {
  if (f.note) return environment;
  const ext = require("node:path").extname(f.name ?? "").toLowerCase();
  if (ext === ".docx") return docxEnvironment;
  if (ext === ".xlsx") return xlsxEnvironment;
  return ext === ".pdf" ? pdfEnvironment : environment;
}
const normalize = (s) => s.normalize("NFC").toLowerCase().replace(/\s+/gu, " ");
function matches(text, query) {
  const chars = [...text],
    map = [];
  let normalized = "",
    offset = 0;
  // 一个组合字或整段空白的规范结果必须能回到完整原文区间。
  for (const m of text.matchAll(/\s+|\P{M}\p{M}*|\p{M}+/gu)) {
    const s = normalize(m[0]),
      end = offset + [...m[0]].length;
    normalized += s;
    for (let j = 0; j < s.length; j++) map.push([offset, end]);
    offset = end;
  }
  const q = normalize(query),
    results = [];
  if (!q) return results;
  for (
    let i = normalized.indexOf(q);
    i >= 0;
    i = normalized.indexOf(q, i + 1)
  ) {
    const start = map[i][0],
      end = map[i + q.length - 1][1];
    results.push({
      range: [start, end],
      before: chars.slice(Math.max(0, start - 35), start).join(""),
      match: chars.slice(start, end).join(""),
      after: chars.slice(end, end + 55).join(""),
    });
  }
  return results;
}
function overlap(a, b) {
  const area = (r) => (r[2] - r[0]) * (r[3] - r[1]);
  const i =
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return i / (area(a) + area(b) - i);
}
function merge(parts) {
  const out = [],
    pages = new Map();
  for (const part of parts) {
    const { box: b, page } = part;
    if (!b) {
      out.push(page ? { ...part, partial: true } : part);
      continue;
    }
    if (
      b.length !== 4 ||
      !b.every((n) => n >= 0 && n <= 1) ||
      b[0] >= b[2] ||
      b[1] >= b[3]
    ) {
      out.push({ ...part, box: null, partial: true });
      continue;
    }
    const column = b[0] < 0.45 && b[2] > 0.55 ? 0 : b[0] >= 0.5 ? 2 : 1;
    const k = page + ":" + column;
    if (!pages.has(k)) pages.set(k, []);
    const list = pages.get(k);
    // 两轮 PDF 识别都可能返回同一行。归位分栏后才比较，缺框不能靠文字去重。
    const candidates = list.filter(
      (p) =>
        (p.source !== part.source || (page && part.source === "ocr")) &&
        overlap(b, p.box) > 0,
    );
    const same = candidates.filter(
      (p) => normalize(p.text) === normalize(part.text),
    );
    if (
      page &&
      part.source === "ocr" &&
      same.some(
        (p) =>
          (p.source === "ocr" || p.sources?.includes("ocr")) &&
          overlap(b, p.box) >= 0.8,
      )
    )
      continue;
    // 同一位置可能同时存在异文，先按同文与交并比选最佳来源，低于阈值只提示核对。
    const other = same
      .filter((p) => p.source !== part.source && !p.sources)
      .sort((p, q) => overlap(b, q.box) - overlap(b, p.box))[0];
    if (other && overlap(b, other.box) >= 0.8) {
      if (part.source === "text") Object.assign(other, part);
      other.sources = ["text", "ocr"];
      continue;
    }
    const row = { ...part, column };
    for (const p of candidates) p.conflict = row.conflict = true;
    list.push(row);
    out.push(row);
  }
  return out.sort(
    (a, b) =>
      (a.page || 0) - (b.page || 0) ||
      // 缺框项不能同时与任意两栏相等，否则会截断有框项之间的排序。页末保留其输入次序。
      (a.page ? Number(!a.box) - Number(!b.box) : 0) ||
      (a.box && b.box
        ? a.column - b.column || a.box[1] - b.box[1] || a.box[0] - b.box[0]
        : 0),
  );
}
function chunks(f, parts, partition) {
  const fingerprint = environmentFor(f);
  return parts.map(({ text, ...pos }, order) => {
    const meta = {
      // Swift 编码器每次启动的字段次序可能不同，块身份只取位置语义。
      ...Object.fromEntries(
        Object.keys(pos)
          .sort()
          .map((key) => [key, pos[key]]),
      ),
      order,
      docId: f.docId,
      fileId: f.note ? null : f.key,
      versionId: f.note
        ? hash([f.docId, f.hash])
        : createHash("sha256")
            .update(f.key + ":" + f.hash)
            .digest("hex"),
      hash: f.hash,
      environment: fingerprint,
      partition,
      library: f.library,
    };
    return { text, meta: { ...meta, chunk_id: hash([meta, text]) } };
  });
}
module.exports = { normalize, matches, merge, chunks, hash, environment, environmentFor, officeVersion };
