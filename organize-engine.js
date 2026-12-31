"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { safeName } = require("./library");
const { readText } = require("./read-text");
const {
  normalizeKey,
  stripNumberPrefix,
  deriveShortLabel,
  resolveTemplateFolders,
} = require("./organize-templates");

const MAX_EXCERPT_CHARS = 1500;
const EXCERPT_TIMEOUT_MS = 12000;
const EXTRACT_CONCURRENCY = 3;
const MAX_SESSION_CACHE_ENTRIES = 500;
const MAX_FILENAME_UTF8_BYTES = 180;
const MAX_CORE_NAME_CHARS = 28;
const MAX_TITLE_CHARS = 100;

const SUPPORTED_READ_EXTS = new Set([
  ".pdf", ".jpg", ".jpeg", ".png", ".docx", ".doc", ".xlsx", ".xls",
  ".txt", ".md", ".markdown",
]);
const TEXT_EXTS = new Set([".txt", ".md", ".markdown"]);
const IMG_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif", ".heic"]);
const SHEET_EXTS = new Set([".xlsx", ".xls", ".csv"]);

// 会话级纯内存摘录缓存：绝不落盘任何新缓存文件，切换库/停建/退出即清空。
// 引入单调递增代次 cacheGen，杜绝在途异步提取在 clearSessionCache() 后迟到回填。
const sessionExcerptCache = new Map();
let cacheGen = 0;

function clearSessionCache() {
  cacheGen++;
  sessionExcerptCache.clear();
}

function getSessionCacheSize() {
  return sessionExcerptCache.size;
}

function isBatchValid(gen, signal) {
  return (gen === undefined || gen === cacheGen) && !signal?.aborted;
}

function cacheSet(cacheKey, value, gen, signal) {
  if (!isBatchValid(gen, signal)) return;
  if (sessionExcerptCache.size >= MAX_SESSION_CACHE_ENTRIES) {
    const oldest = sessionExcerptCache.keys().next().value;
    if (oldest !== undefined) sessionExcerptCache.delete(oldest);
  }
  sessionExcerptCache.set(cacheKey, value);
}

function isSensitiveOrConfigLine(line) {
  const s = String(line || "").trim();
  if (!s) return true;
  if (/-----BEGIN\b|-----END\b/i.test(s)) return true;
  // 常见环境变量/配置键值对（如 AES-KEY=xxxx、API_KEY: xxxx）
  if (/^[A-Za-z0-9_.\-]{1,40}\s*=/.test(s)) return true;
  if (
    /\b(?:aes|rsa|sm2|sm4|api|app|access|private|public|secret|token|password|passwd|pwd|auth|key|sk|ak|bearer|client)[A-Za-z0-9_\-.]*\s*[:=]/i.test(
      s,
    )
  ) {
    return true;
  }
  if (
    /\b(?:sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/.test(
      s,
    )
  ) {
    return true;
  }
  // 含显式敏感英文键名且几乎无可读中文语义
  if (
    /\b(?:PRIVATE[\s_-]*KEY|PUBLIC[\s_-]*KEY|ACCESS[\s_-]*KEY|SECRET[\s_-]*KEY|APPSECRET|APPKEY|PASSWORD|PASSWD|TOKEN)\b/i.test(
      s,
    ) &&
    !/[\u3400-\u9fff]{3,}/.test(s)
  ) {
    return true;
  }
  // 长随机十六进制或 Base64 凭据串（不含中文语义）
  if (!/[\u3400-\u9fff]/.test(s)) {
    if (/(?:^|[\s:=,"'])[A-Fa-f0-9]{16,}(?:$|[\s;,"'])/.test(s)) return true;
    if (
      /(?:^|[\s:=,"'])[A-Za-z0-9+/=_-]{24,}(?:$|[\s;,"'])/.test(s) &&
      /[A-Za-z]/.test(s) &&
      /\d/.test(s)
    ) {
      return true;
    }
  }
  return false;
}

function extractFirstHeading(text) {
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const cleaned = raw
      .replace(/^[\s#*>\-•·●\d.)、]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || cleaned.length < 2) continue;
    if (/^[\d\s\-_./:：]+$/.test(cleaned)) continue;
    if (/^(第?\s*\d+\s*页|page\s*\d+|共\s*\d+\s*页)$/i.test(cleaned)) continue;
    if (isSensitiveOrConfigLine(cleaned)) continue;
    return [...cleaned].slice(0, 24).join("");
  }
  return "";
}

/**
 * 会话级只读正文/OCR 摘录提取：
 * 先经 lib.verify(f) 验证原件完整性，再只读读取或调用 read-text.js（12s 超时，截断 <=1500 字）。
 * 严格按批次代次 expectedGen 与 AbortSignal 在每一步门控，且绝不缓存暂时超时/报错为空。
 */
async function extractReadOnlySnippet(lib, f, opts = {}) {
  const gen = Number.isInteger(opts.expectedGen) ? opts.expectedGen : cacheGen;
  const externalSignal = opts.signal;
  const timeoutMs = opts.timeoutMs ?? EXCERPT_TIMEOUT_MS;
  const maxChars = opts.maxChars ?? MAX_EXCERPT_CHARS;
  const readTextImpl = opts.readTextFn || readText;
  const cacheKey = `${f.key}:${f.hash}`;

  if (!isBatchValid(gen, externalSignal)) {
    return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
  }

  if (sessionExcerptCache.has(cacheKey)) {
    return sessionExcerptCache.get(cacheKey);
  }

  const ext = path.extname(f.name || "").toLowerCase();
  if (!SUPPORTED_READ_EXTS.has(ext)) {
    const empty = Object.freeze({ text: "", ocr: false, firstHeading: "", source: "unsupported" });
    cacheSet(cacheKey, empty, gen, externalSignal);
    return empty;
  }

  if (!isBatchValid(gen, externalSignal)) {
    return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
  }

  let verifiedPath;
  try {
    verifiedPath = await lib.verify(f);
  } catch {
    return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "verify-failed", transientError: true });
  }
  if (!isBatchValid(gen, externalSignal)) {
    return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
  }

  if (TEXT_EXTS.has(ext)) {
    let raw = "";
    let readFailed = false;
    try {
      const h = await fs.open(verifiedPath, "r");
      try {
        if (!isBatchValid(gen, externalSignal)) {
          return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
        }
        const buf = Buffer.alloc(Math.min(f.size || 0, 8192));
        if (buf.length > 0) {
          const { bytesRead } = await h.read(buf, 0, buf.length, 0);
          raw = buf.toString("utf8", 0, bytesRead);
        }
      } finally {
        await h.close();
      }
    } catch {
      if (typeof f.content === "string" && f.content.length > 0) {
        raw = f.content;
      } else {
        readFailed = true;
      }
    }
    if (!isBatchValid(gen, externalSignal)) {
      return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
    }
    if (readFailed) {
      return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "error", transientError: true });
    }
    const text = [...raw.trim()].slice(0, maxChars).join("");
    const result = Object.freeze({
      text,
      ocr: false,
      firstHeading: extractFirstHeading(text),
      source: "text",
    });
    cacheSet(cacheKey, result, gen, externalSignal);
    return result;
  }

  const ctl = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => ctl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctl.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);

  try {
    if (!isBatchValid(gen, externalSignal)) {
      return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
    }
    const parsed = await readTextImpl(
      f,
      () => verifiedPath,
      ctl.signal,
      (fn) => {
        if (ctl.signal.aborted || !isBatchValid(gen, externalSignal)) return false;
        fn();
        return !ctl.signal.aborted && isBatchValid(gen, externalSignal);
      },
    );
    if (!isBatchValid(gen, externalSignal)) {
      return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "stale", transientError: true });
    }
    if (timedOut) {
      return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "timeout", transientError: true });
    }
    if (!parsed || parsed.error || !Array.isArray(parsed.parts)) {
      // 提取报错或结构异常属暂时故障，绝不写入缓存锁死为空
      return Object.freeze({ text: "", ocr: false, firstHeading: "", source: "error", transientError: true });
    }
    const ocr = parsed.parts.some((p) => p.source === "ocr" || p.sources?.includes("ocr"));
    const joined = parsed.parts
      .map((p) => String(p.text || "").trim())
      .filter(Boolean)
      .join("\n");
    const text = [...joined].slice(0, maxChars).join("");
    const result = Object.freeze({
      text,
      ocr,
      firstHeading: extractFirstHeading(joined),
      source: ocr ? "ocr" : "extract",
    });
    cacheSet(cacheKey, result, gen, externalSignal);
    return result;
  } catch {
    return Object.freeze({
      text: "",
      ocr: false,
      firstHeading: "",
      source: timedOut ? "timeout" : "error",
      transientError: true,
    });
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

// ============================================================
// 离线分词与项目内历史 TF-IDF 辅助模型（2-gram + 英文词元）
// ============================================================

function tokenize(text) {
  const set = new Set();
  const cleaned = String(text || "")
    .normalize("NFC")
    .slice(0, 8500)
    .toLowerCase()
    .replace(/\.(?:xlsx?|docx?|pdf|png|jpe?g|gif|csv|pptx?|webp|txt|md|markdown|zip)\b/g, " ");
  for (const w of cleaned.match(/[\u3400-\u9fff]+|[a-z0-9]{2,}/g) || []) {
    if (/^[a-z0-9]/.test(w)) {
      set.add(w);
    } else if (w.length === 1) {
      set.add(w);
    } else {
      for (let j = 1; j < w.length; j++) {
        set.add(w.slice(j - 1, j + 1));
      }
    }
  }
  return [...set];
}

function buildProjectTfIdf(db, projectIndex, excludeItemIds = new Set()) {
  const docs = [];
  const df = new Map();
  const byTerm = new Map();

  for (const r of db.items || []) {
    if (r.deleted || r.p !== projectIndex || !r.dir || excludeItemIds.has(r.id)) continue;
    const corpus = [
      r.title,
      r.text,
      r.note,
      r.tags,
      r.summary,
      ...(r.files || []).flatMap((f) => [f.name, f.original]),
    ]
      .filter(Boolean)
      .join(" ");
    const tokens = tokenize(corpus);
    if (!tokens.length) continue;
    docs.push({ dirId: r.dir, title: r.title, tokens });
    for (const t of tokens) df.set(t, (df.get(t) || 0) + 1);
  }

  if (!docs.length) {
    return () => new Map();
  }

  const idf = (t) => Math.log((docs.length + 1) / ((df.get(t) || 0) + 1)) + 1;
  const norm = (ts) => Math.sqrt(ts.reduce((acc, t) => acc + idf(t) ** 2, 0));

  for (const d of docs) {
    d.norm = norm(d.tokens);
    for (const t of d.tokens) {
      if (!byTerm.has(t)) byTerm.set(t, []);
      byTerm.get(t).push(d);
    }
  }

  return (queryText) => {
    const q = tokenize(queryText);
    const qLen = norm(q);
    if (!q.length || !qLen) return new Map();
    const qSet = new Set(q);
    const candidates = new Set();
    for (const t of q) {
      for (const d of byTerm.get(t) || []) candidates.add(d);
    }
    const bestByDir = new Map();
    for (const d of candidates) {
      const hit = d.tokens.filter((t) => qSet.has(t));
      if (!hit.length) continue;
      let score = hit.reduce((acc, t) => acc + idf(t) ** 2, 0) / (qLen * d.norm);
      if (hit.length >= 3) score *= 1.15;
      const prev = bestByDir.get(d.dirId);
      if (!prev || prev.score < score) {
        bestByDir.set(d.dirId, { score, title: d.title, hitCount: hit.length });
      }
    }
    return bestByDir;
  };
}

function matchKeywordInText(haystackLower, kw) {
  const k = String(kw || "").normalize("NFC").trim().toLowerCase();
  if (!k) return false;
  if (/^[a-z0-9]+$/.test(k)) {
    // 英文/缩写词使用边界匹配，避免 "api" 误命中 "rapid"、"ui" 误命中 "build"。
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(?<![a-z0-9])" + escaped + "(?![a-z0-9])", "i").test(haystackLower);
  }
  return haystackLower.includes(k);
}

// ============================================================
// 自动规范重命名引擎
// ============================================================

function isValidCalendarDate(y, m, d, maxYear) {
  if (y < 2000 || y > maxYear || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Q2 裁定：日期前缀严格按「原文件名/原名合法日期（2000..当前年+1）」→ 兜底「条目入库时间 r.created」，
 * 绝不抓取正文或 OCR 日期。
 */
function extractDatePrefix(fileNames, createdMs, nowYear = new Date().getFullYear()) {
  const maxYear = nowYear + 1;
  const candidates = Array.isArray(fileNames) ? fileNames : [fileNames];

  for (const rawName of candidates) {
    if (typeof rawName !== "string" || !rawName) continue;
    const stem = path.basename(rawName, path.extname(rawName)).normalize("NFC");

    // 1) 带分隔符日期：2026-03-15 / 2026_3_5 / 2026.03.15 / 2026年3月15日
    const sepRe = /(?<!\d)(20\d{2})[-_.年/](0?[1-9]|1[0-2])[-_.月/](0?[1-9]|[12]\d|3[01])日?(?!\d)/g;
    for (const m of stem.matchAll(sepRe)) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      if (isValidCalendarDate(y, mo, d, maxYear)) {
        return `${y}${pad2(mo)}${pad2(d)}`;
      }
    }

    // 2) 紧凑 8 位日期：20260315（排除 13 位毫秒时间戳如 1712345678901）
    const compactRe = /(?<!\d)(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g;
    for (const m of stem.matchAll(compactRe)) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      if (isValidCalendarDate(y, mo, d, maxYear)) {
        return `${y}${pad2(mo)}${pad2(d)}`;
      }
    }
  }

  // 兜底：条目入库时间 r.created
  const ts = Number.isFinite(createdMs) && createdMs > 0 ? createdMs : Date.now();
  const dt = new Date(ts);
  return `${dt.getFullYear()}${pad2(dt.getMonth() + 1)}${pad2(dt.getDate())}`;
}

function extractVersionAndClean(stem) {
  let s = String(stem || "").normalize("NFC");
  let version = "";

  const patterns = [
    /(?<![a-z0-9])(?:ver|version|v|r)[\s._-]?(\d+(?:\.\d+)?)(?![a-z0-9])/i,
    /第\s*(\d+)\s*版/,
    /(?:修改|修订|改)\s*(\d+)(?:版)?/,
  ];

  for (const re of patterns) {
    const m = s.match(re);
    if (m) {
      version = "v" + m[1];
      s = s.replace(re, " ");
      break;
    }
  }

  return { version, rest: s };
}

const NOISE_PHRASES_RE =
  /(?:绝对最终版?|打死不改版?|最终定稿版?|最终版|终稿版|终版|最新版|定稿版|新建(?:文本文档|文档|工作表|演示文稿)?|副本|拷贝|复制|未命名|草稿版?)/gi;
const ENGLISH_NOISE_RE =
  /(?<![a-z0-9])(?:final\d*|new|copy\d*|draft\d*|edited|backup|untitled|latest)(?![a-z0-9])/gi;
const DATE_TOKEN_RE =
  /(?<!\d)20\d{2}(?:[-_.年/](?:0?[1-9]|1[0-2])[-_.月/](?:0?[1-9]|[12]\d|3[01])日?|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))(?!\d)/g;

function stripNoiseWords(raw) {
  let s = String(raw || "").normalize("NFC");
  s = s.replace(DATE_TOKEN_RE, " ");
  s = s.replace(NOISE_PHRASES_RE, " ");
  s = s.replace(ENGLISH_NOISE_RE, " ");
  // 去掉孤立括号序号如 (1) （2） [3]
  s = s.replace(/[(\[（【]\s*\d{1,3}\s*[)\]）】]/g, " ");
  // 去掉空括号
  s = s.replace(/[(\[（【]\s*[)\]）】]/g, " ");
  // 清理非法文件名字符
  s = s.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "-");
  // 去掉紧贴汉字的冗余空白（如「E 签宝应用」→「E签宝应用」），其余分隔符折叠为连字符
  s = s.replace(/(?<=[\u3400-\u9fff])\s+|\s+(?=[\u3400-\u9fff])/g, "");
  s = s.replace(/[\s_—–]+/g, "-").replace(/-{2,}/g, "-");
  s = s.replace(/^[-.,、，。·_+\s]+|[-.,、，。·_+\s]+$/g, "");
  return s;
}

function isMeaninglessName(stem) {
  const s = String(stem || "").normalize("NFC").trim();
  if (!s) return true;
  // 纯数字（含时间戳）
  if (/^\d+$/.test(s)) return true;
  // UUID 或长度 >=12 的纯十六进制/随机哈希串（含可选连字符/下划线）
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s)) return true;
  if (/^[a-f0-9]{12,}$/i.test(s)) return true;
  if (/^[a-f0-9_-]{16,}$/i.test(s) && /[a-f]/i.test(s) && /\d/.test(s)) return true;
  // 微信/企微/系统截图/相机自动命名
  if (
    /^(?:wechatimg|mmexport|wx_camera_|wxwork(?:capture)?|dingtalk|img|dsc|pxl|screenshot|screen\s?shot|截屏|屏幕快照|微信图片|企业微信截图|未命名|新建.*文档|document|image|photo|scan)[\s_\-0-9()（）.]*$/i.test(
      s,
    )
  ) {
    return true;
  }
  return false;
}

function fallbackCoreByExt(origStem, ext, kind) {
  if (/^(?:screenshot|screen\s?shot|截屏|屏幕快照|wxwork|企业微信截图)/i.test(origStem)) {
    return "截图";
  }
  if (/^scan/i.test(origStem)) return "扫描件";
  if (IMG_EXTS.has(ext) || kind === "图片") return "图片";
  if (SHEET_EXTS.has(ext)) return "表格";
  if (kind === "聊天") return "聊天记录";
  if (kind === "笔记") return "笔记";
  return "文档";
}

function sanitizeSegment(str) {
  let s = String(str || "")
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.\s_]+|[-.\s_]+$/g, "");
  return s;
}

function truncateUtf8Safe(str, maxBytes) {
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const chars = [...str];
  let out = "";
  let bytes = 0;
  for (const ch of chars) {
    const cb = Buffer.byteLength(ch, "utf8");
    if (bytes + cb > maxBytes) break;
    out += ch;
    bytes += cb;
  }
  return out.replace(/[-.\s_]+$/g, "");
}

function guardWindowsReserved(stem) {
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem)) {
    return "文件_" + stem;
  }
  return stem;
}

const MIN_STEM_UTF8_BYTES = 12;

function canFitStandardFileName(ext, maxBytes = MAX_FILENAME_UTF8_BYTES) {
  const lockedExt = ext ? String(ext).toLowerCase() : "";
  return maxBytes - Buffer.byteLength(lockedExt, "utf8") >= MIN_STEM_UTF8_BYTES;
}

/**
 * 构建单个规范文件名（严守扩展名锁定、safeName、NFC、<=180 UTF-8 字节）。
 * 若锁定扩展名过长导致 180 字节内无法容纳有效核心名，返回空字符串由上层跳过改名并保留原文件名。
 */
function buildStandardFileName({
  datePrefix,
  categoryLabel,
  coreName,
  version,
  ext,
  seqSuffix = "",
  maxBytes = MAX_FILENAME_UTF8_BYTES,
}) {
  const lockedExt = ext ? ext.toLowerCase() : "";
  const extBytes = Buffer.byteLength(lockedExt, "utf8");
  const stemBudget = maxBytes - extBytes;
  if (stemBudget < MIN_STEM_UTF8_BYTES) {
    return "";
  }

  const safeDate = sanitizeSegment(datePrefix) || extractDatePrefix([], Date.now());
  const safeCat = sanitizeSegment(categoryLabel);
  const safeVer = version ? sanitizeSegment(version) : "";
  const safeSeq = seqSuffix ? sanitizeSegment(seqSuffix) : "";

  const prefixParts = [safeDate, safeCat].filter(Boolean);
  const prefix = prefixParts.join("_");
  const tailParts = [safeVer, safeSeq].filter(Boolean);
  const tail = tailParts.length ? "_" + tailParts.join("_") : "";

  let core = sanitizeSegment(coreName);
  if (!core) core = "文档";
  core = [...core].slice(0, MAX_CORE_NAME_CHARS).join("").replace(/[-.\s_]+$/g, "") || "文档";

  // 预留 prefix_ + core + tail + ext 的总字节上限 <= maxBytes
  const fixedBytes =
    Buffer.byteLength((prefix ? prefix + "_" : "") + tail, "utf8") + extBytes;
  const coreBudget = maxBytes - fixedBytes;
  if (coreBudget >= 4) {
    core = truncateUtf8Safe(core, coreBudget) || "文档";
  } else {
    core = truncateUtf8Safe(core, Math.max(4, stemBudget - Buffer.byteLength(tail, "utf8"))) || "文";
  }

  let stem = (prefix ? prefix + "_" : "") + core + tail;
  if (!lockedExt && stem.includes(".")) {
    stem = stem.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "");
  }
  stem = guardWindowsReserved(stem).normalize("NFC");
  // 严格遵守 stemBudget，绝不越过 maxBytes
  if (Buffer.byteLength(stem, "utf8") > stemBudget) {
    const tailBytes = Buffer.byteLength(tail, "utf8");
    const headBudget = stemBudget - tailBytes;
    if (headBudget >= 4) {
      let head = truncateUtf8Safe((prefix ? prefix + "_" : "") + core, headBudget).replace(/[-.\s_]+$/g, "") || "文件";
      if (!lockedExt && head.includes(".")) {
        head = head.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "") || "文件";
      }
      stem = guardWindowsReserved(head + tail).normalize("NFC");
    }
    stem = truncateUtf8Safe(stem, stemBudget).replace(/[. ]+$/g, "") || "";
  }
  if (!lockedExt && stem.includes(".")) {
    stem = stem.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "");
  }
  if (!stem) return "";

  const fullName = (stem + lockedExt).normalize("NFC");
  if (Buffer.byteLength(fullName, "utf8") > maxBytes) return "";
  if (!safeName(fullName) || path.extname(fullName).toLowerCase() !== lockedExt) {
    let fallbackStem = truncateUtf8Safe(safeDate + "_文档" + tail, stemBudget).replace(/[. ]+$/g, "");
    if (!lockedExt && fallbackStem.includes(".")) {
      fallbackStem = fallbackStem.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "");
    }
    const safeFallback = (fallbackStem + lockedExt).normalize("NFC");
    if (
      !fallbackStem ||
      Buffer.byteLength(safeFallback, "utf8") > maxBytes ||
      !safeName(safeFallback) ||
      path.extname(safeFallback).toLowerCase() !== lockedExt
    ) {
      return "";
    }
    return safeFallback;
  }
  return fullName;
}

function deriveReadableCoreName({
  origName,
  title,
  note,
  text,
  excerpt,
  ext,
  kind,
  aiCoreName,
}) {
  const origStem = origName ? path.basename(origName, path.extname(origName)).normalize("NFC") : "";
  const { version, rest } = extractVersionAndClean(origStem);
  const meaningless = !origStem || isMeaninglessName(origStem);

  let core = "";
  let fromContent = false;
  if (typeof aiCoreName === "string" && aiCoreName.trim()) {
    core = stripNoiseWords(aiCoreName);
  }

  if (!core && !meaningless) {
    core = stripNoiseWords(rest);
  }

  // 当原文件名为乱码/截图/组合资料无主文件名时，优先采用用户已命名的可读标题，绝不用首附件正文（如密钥）覆盖可读标题
  if (!core && title && title.trim()) {
    const titleTrim = title.trim();
    const titleStem = path.basename(titleTrim, path.extname(titleTrim));
    if (
      titleTrim !== origName &&
      !isMeaninglessName(titleStem)
    ) {
      const { rest: tRest } = extractVersionAndClean(titleStem);
      core = stripNoiseWords(tRest);
    }
  }
  if (!core) {
    const rawHeading = excerpt?.firstHeading || extractFirstHeading(excerpt?.text || "");
    const excerptHeading = rawHeading && !isSensitiveOrConfigLine(rawHeading) ? rawHeading : "";
    if (excerptHeading) {
      core = stripNoiseWords(excerptHeading);
      if (core) fromContent = true;
    }
  }
  if (!core && text && text.trim()) {
    const textHeading = extractFirstHeading(text);
    if (textHeading) {
      core = stripNoiseWords(textHeading);
      if (core) fromContent = true;
    }
  }
  if (!core && note && note.trim()) {
    const firstClause = note.trim().split(/[。！？\n；;]/)[0];
    if (firstClause && !isSensitiveOrConfigLine(firstClause)) {
      core = stripNoiseWords(firstClause);
      if (core) fromContent = true;
    }
  }
  if (!core) {
    core = fallbackCoreByExt(origStem, ext, kind);
  }

  return { coreName: core, version, wasMeaningless: meaningless, fromContent };
}

function buildStandardTitle({ datePrefix, categoryLabel, coreName, version }) {
  const parts = [
    sanitizeSegment(datePrefix),
    sanitizeSegment(categoryLabel),
    sanitizeSegment(coreName) || "文档",
    version ? sanitizeSegment(version) : "",
  ].filter(Boolean);
  const joined = parts.join("_").normalize("NFC");
  return [...joined].slice(0, MAX_TITLE_CHARS).join("");
}

// ============================================================
// 主分类 + 批后冲突避让规划入口
// ============================================================

function classifySingleItem(r, slots, tfidfPredict, excerptText) {
  const fileNames = (r.files || []).flatMap((f) => [f.name, f.original]).filter(Boolean);
  const nameHaystack = fileNames.join(" ").normalize("NFC").toLowerCase();
  const metaHaystack = [r.title, r.note, r.tags, r.summary, r.src]
    .filter(Boolean)
    .join(" ")
    .normalize("NFC")
    .toLowerCase();
  const bodyHaystack = [
    r.text,
    ...(r.files || []).map((f) => f.content || ""),
    excerptText || "",
  ]
    .filter(Boolean)
    .join("\n")
    .normalize("NFC")
    .toLowerCase();
  const itemExts = new Set(
    (r.files || []).map((f) => path.extname(f.name || "").toLowerCase()).filter(Boolean),
  );
  const fullQuery = [nameHaystack, metaHaystack, bodyHaystack].filter(Boolean).join(" ");
  const tfidfMap = tfidfPredict ? tfidfPredict(fullQuery) : new Map();
  // 当附件均为无意义乱码/截图名时，正文与 OCR 是主要语义来源，适度提升正文命中权重。
  const allMeaningless =
    (r.files || []).length > 0 &&
    r.files.every((f) =>
      isMeaninglessName(path.basename(f.name || "", path.extname(f.name || ""))),
    );
  const bodyHighWeight = allMeaningless ? 2.8 : 1.8;
  const bodyAuxWeight = allMeaningless ? 1.2 : 0.8;

  // 统计每个扩展名在模板各目录的出现频次：目录专有扩展名 +0.4，多目录共享扩展名 +0.2
  const extFreq = new Map();
  for (const s of slots) {
    for (const e of new Set(s.exts || [])) {
      extFreq.set(e, (extFreq.get(e) || 0) + 1);
    }
  }

  const scored = slots.map((slot) => {
    let semanticScore = 0;
    let priorScore = 0;
    const reasons = [];

    const nameHighHits = [];
    const nameAuxHits = [];
    const metaHighHits = [];
    const metaAuxHits = [];
    const bodyHighHits = [];
    const bodyAuxHits = [];

    // 模板目录自身语义词（支持自定义模板与无预设词表的目录）
    const slotBaseName = stripNumberPrefix(slot.templateName || slot.name);
    if (slotBaseName && slotBaseName.length >= 2) {
      if (matchKeywordInText(nameHaystack, slotBaseName)) {
        semanticScore += 3.0;
        nameHighHits.push(slotBaseName);
      } else if (matchKeywordInText(metaHaystack, slotBaseName)) {
        semanticScore += 2.4;
        metaHighHits.push(slotBaseName);
      }
    }

    for (const kw of slot.keywords || []) {
      if (matchKeywordInText(nameHaystack, kw)) {
        semanticScore += 3.0;
        nameHighHits.push(kw);
      } else if (matchKeywordInText(metaHaystack, kw)) {
        semanticScore += 2.4;
        metaHighHits.push(kw);
      } else if (bodyHaystack && matchKeywordInText(bodyHaystack, kw)) {
        if (bodyHighHits.length < 3) {
          semanticScore += bodyHighWeight;
          bodyHighHits.push(kw);
        }
      }
    }

    for (const kw of slot.auxKeywords || []) {
      if (matchKeywordInText(nameHaystack, kw)) {
        semanticScore += 1.5;
        nameAuxHits.push(kw);
      } else if (matchKeywordInText(metaHaystack, kw)) {
        semanticScore += 1.2;
        metaAuxHits.push(kw);
      } else if (bodyHaystack && matchKeywordInText(bodyHaystack, kw)) {
        if (bodyAuxHits.length < 3) {
          semanticScore += bodyAuxWeight;
          bodyAuxHits.push(kw);
        }
      }
    }

    const matchedExts = (slot.exts || []).filter((e) => itemExts.has(e));
    let matchedExt = "";
    if (matchedExts.length) {
      const exclusiveExt = matchedExts.find((e) => (extFreq.get(e) || 0) === 1);
      matchedExt = exclusiveExt || matchedExts[0];
      priorScore += exclusiveExt ? 0.4 : 0.2;
    }
    const matchedKind = (slot.kindHints || []).includes(r.kind);
    if (matchedKind) {
      priorScore += 1.2;
    }

    let histHit = null;
    if (slot.existingFolderId !== null && tfidfMap.has(slot.existingFolderId)) {
      const h = tfidfMap.get(slot.existingFolderId);
      if (h.score >= 0.12) {
        semanticScore += Math.min(2.5, h.score * 4.0);
        histHit = h;
      }
    }

    const score = semanticScore + priorScore;

    const nameWords = [...new Set([...nameHighHits, ...nameAuxHits])].slice(0, 2);
    const metaWords = [...new Set([...metaHighHits, ...metaAuxHits])].slice(0, 2);
    const bodyWords = [...new Set([...bodyHighHits, ...bodyAuxHits])].slice(0, 2);
    if (nameWords.length) reasons.push("文件名含「" + nameWords.join("、") + "」");
    if (metaWords.length) reasons.push("标题/备注含「" + metaWords.join("、") + "」");
    if (bodyWords.length) reasons.push("正文/OCR 含「" + bodyWords.join("、") + "」");
    if (matchedExt) reasons.push("格式 (" + matchedExt + ")");
    else if (matchedKind) reasons.push("类型为「" + r.kind + "」");
    if (histHit) reasons.push("与已有《" + histHit.title + "》相似");

    return {
      slot,
      semanticScore: Number(semanticScore.toFixed(3)),
      score: Number(score.toFixed(3)),
      reasons,
    };
  });

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.semanticScore - a.semanticScore ||
      a.slot.index - b.slot.index,
  );
  const best = scored[0];
  const second = scored[1];
  const s1 = best ? best.score : 0;
  const s2 = second ? second.score : 0;
  const sem1 = best ? best.semanticScore : 0;

  let level = "none";
  let confidence = 0;
  if (sem1 <= 0) {
    // 语义得分为 0 时绝不凭纯扩展名/类型先验虚标百分比（彻底消除全员 17% 假分）
    level = "none";
    confidence = 0;
  } else if (s1 >= 2.8 && (s2 === 0 || s1 / s2 >= 1.25 || s1 - s2 >= 0.8)) {
    level = "good";
    const base = s1 / (s1 + 2.5);
    const margin = s2 === 0 ? 1.0 : Math.min(1.0, (s1 / s2) / 1.45);
    confidence = Number(Math.max(0.72, Math.min(0.98, base * (0.85 + 0.15 * margin))).toFixed(2));
  } else if (s1 >= 1.8 && s2 > 0 && s1 / s2 < 1.25 && s1 - s2 < 0.8) {
    level = "close";
    confidence = Number(Math.min(0.68, Math.max(0.45, s1 / (s1 + 3.5))).toFixed(2));
  } else {
    level = "none";
    confidence = s1 > 0 ? Number(Math.min(0.44, s1 / (s1 + 5.0)).toFixed(2)) : 0;
  }

  const topCandidates = scored
    .filter((x) => x.semanticScore > 0 && x.score >= 1.8)
    .slice(0, 2)
    .map((x) => ({
      slotId: x.slot.slotId,
      name: x.slot.name,
      existingFolderId: x.slot.existingFolderId,
      willCreate: x.slot.willCreate,
      score: x.score,
    }));

  const why =
    level === "good"
      ? "离线规则 · " + (best.reasons.join(" + ") || "关键词匹配") + " → " + best.slot.name
      : level === "close"
        ? "离线规则 · 候选接近（" +
          best.slot.name +
          " / " +
          second.slot.name +
          "），请确认：" +
          (best.reasons.join(" + ") || "关键词接近")
        : sem1 <= 0
          ? "离线规则 · 未命中关键词（待确认），建议用 AI 复判或手动指定"
          : "离线规则 · 线索不足（待确认），建议用 AI 复判或手动指定";

  return {
    level,
    confidence,
    semanticScore: sem1,
    targetSlot: level === "good" ? best.slot : null,
    candidates: topCandidates,
    why,
  };
}

function conflictSlotKey(p, dirKey, name) {
  return `${p}|${dirKey}|${String(name || "").normalize("NFC").toLowerCase()}`;
}

/**
 * 批后逻辑目录冲突与 A↔B 互换 / 循环轮换无环分配器：
 * 接收初步规划条目，输出最终不冲突的磁盘文件名映射。
 */
function resolveBatchRenameConflicts(db, plans) {
  const planById = new Map(plans.map((p) => [p.id, p]));
  const occupied = new Set();

  // 1) 登记所有不参与本批移动/改名的活跃条目已占槽位；
  //    参与本批并发生移位或改名的条目释放其旧槽位，从而原生支持 A↔B 互换、三元轮换与仅改大小写。
  for (const r of db.items || []) {
    if (r.deleted) continue;
    const plan = planById.get(r.id);
    if (!plan || !plan.selected) {
      const dirKey = "dir:" + (r.dir || 0);
      for (const f of r.files || []) {
        occupied.add(conflictSlotKey(r.p, dirKey, f.name));
      }
    } else {
      // 若组合条目内有带 pending 跳过改名的子附件，先占住其在目标目录的保留名
      const targetDirKey = plan.targetSlotId ? "slot:" + plan.targetSlotId : "dir:" + plan.targetDir;
      for (const fp of plan.files) {
        if (!fp.willRename) {
          occupied.add(conflictSlotKey(plan.targetP, targetDirKey, fp.beforeName));
        }
      }
    }
  }

  // 2) 为所有待改名文件按确定顺序分配目标逻辑目录内唯一的文件名
  for (const plan of plans) {
    if (!plan.selected) continue;
    const targetDirKey = plan.targetSlotId ? "slot:" + plan.targetSlotId : "dir:" + plan.targetDir;
    const intraItemUsed = new Set(
      plan.files.filter((fp) => !fp.willRename).map((fp) => normalizeKey(fp.beforeName)),
    );

    for (const fp of plan.files) {
      if (!fp.willRename) {
        fp.afterName = fp.beforeName;
        continue;
      }
      const ext = path.extname(fp.beforeName).toLowerCase();
      let candidate = fp.proposedName;
      let seq = 1;
      while (
        occupied.has(conflictSlotKey(plan.targetP, targetDirKey, candidate)) ||
        intraItemUsed.has(normalizeKey(candidate))
      ) {
        seq++;
        const suffix = pad2(seq);
        const nextCand = buildStandardFileName({
          datePrefix: fp.renameParts.datePrefix,
          categoryLabel: fp.renameParts.categoryLabel,
          coreName: fp.renameParts.coreName,
          version: fp.renameParts.version,
          ext,
          seqSuffix: fp.renameParts.baseSeq ? `${fp.renameParts.baseSeq}_${suffix}` : suffix,
        });
        if (!nextCand) {
          fp.willRename = false;
          fp.blockedByLongExt = true;
          fp.skipReason = "扩展名过长，已保留原文件名";
          candidate = fp.beforeName;
          break;
        }
        candidate = nextCand;
        if (seq > 999) break;
      }
      fp.afterName = candidate;
      fp.conflictAdjusted = candidate !== fp.proposedName;
      occupied.add(conflictSlotKey(plan.targetP, targetDirKey, candidate));
      intraItemUsed.add(normalizeKey(candidate));
    }

    // 单附件条目若因冲突加了序号，标题同步保持可读一致
    if (plan.files.length === 1 && plan.files[0].willRename && plan.files[0].conflictAdjusted) {
      const ext = path.extname(plan.files[0].afterName);
      plan.afterTitle = ext
        ? plan.files[0].afterName.slice(0, -ext.length)
        : plan.files[0].afterName;
    }
  }

  return plans;
}

/**
 * 为指定项目生成完整的离线整理预览方案。
 */
async function planOfflineOrganize(lib, options = {}) {
  const db = lib.db;
  const projectIndex = options.projectIndex;
  if (!Number.isInteger(projectIndex) || !db.projects[projectIndex]) {
    throw Error("目标项目不存在");
  }
  const templateFolders = options.templateFolders || [];
  if (!Array.isArray(templateFolders) || !templateFolders.length) {
    throw Error("请提供有效的目标目录模板");
  }

  const includeSubfolders = options.includeSubfolders === true;
  const renameFiles = options.renameFiles !== false;
  const renameCompositeFiles = options.renameCompositeFiles !== false; // Q1 默认 true
  const extractContent = options.extractContent !== false;
  const nowYear = options.nowYear ?? new Date().getFullYear();

  const slots = resolveTemplateFolders(templateFolders, db.folders, projectIndex);
  const slotById = new Map(slots.map((s) => [s.slotId, s]));

  const targetItems = db.items.filter(
    (r) =>
      !r.deleted &&
      r.p === projectIndex &&
      (includeSubfolders ? true : (r.dir || 0) === 0),
  );
  const targetIds = new Set(targetItems.map((r) => r.id));
  const tfidfPredict = buildProjectTfIdf(db, projectIndex, targetIds);

  // 受限并发（concurrency = 3）提前完成只读正文/OCR 摘录，固定 batchGen 严防清空/取消后陈旧回填
  const globalExcerptsByKey = new Map();
  const batchGen = cacheGen;
  if (extractContent && targetItems.length) {
    const tasks = [];
    const seenKeys = new Set();
    for (const r of targetItems) {
      for (const f of r.files || []) {
        if (!f || !f.key || seenKeys.has(f.key)) continue;
        seenKeys.add(f.key);
        tasks.push(f);
      }
    }
    const rawConc = Number.isInteger(options.extractConcurrency)
      ? options.extractConcurrency
      : EXTRACT_CONCURRENCY;
    const concurrency = Math.max(1, Math.min(rawConc, tasks.length || 1));
    let cursor = 0;
    const worker = async () => {
      while (cursor < tasks.length) {
        if (!isBatchValid(batchGen, options.signal)) break;
        const f = tasks[cursor++];
        const snippet = await extractReadOnlySnippet(lib, f, {
          signal: options.signal,
          expectedGen: batchGen,
          timeoutMs: options.excerptTimeoutMs,
          readTextFn: options.readTextFn,
        });
        if (!isBatchValid(batchGen, options.signal)) break;
        globalExcerptsByKey.set(f.key, snippet);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  const plans = [];

  for (const r of targetItems) {
    const excerptsByKey = new Map();
    const combinedExcerpts = [];
    if (extractContent && r.files.length) {
      for (const f of r.files) {
        const snippet = globalExcerptsByKey.get(f.key);
        if (snippet) {
          excerptsByKey.set(f.key, snippet);
          if (snippet.text) combinedExcerpts.push(snippet.text);
        }
      }
    }

    const cls = classifySingleItem(r, slots, tfidfPredict, combinedExcerpts.join("\n"));
    const selected = cls.level === "good" && cls.targetSlot !== null;
    const targetSlot = selected ? cls.targetSlot : null;
    const targetDir = targetSlot
      ? (targetSlot.existingFolderId !== null ? targetSlot.existingFolderId : 0)
      : (r.dir || 0);
    const targetSlotId = targetSlot && targetSlot.existingFolderId === null ? targetSlot.slotId : null;
    const categoryLabel = targetSlot
      ? targetSlot.shortLabel
      : (r.dir ? deriveShortLabel(db.folders.find((f) => f.id === r.dir)?.n || "") : "");

    const isComposite = r.files.length > 1;
    const filePlans = [];
    let itemDatePrefix = extractDatePrefix(
      r.files.flatMap((f) => [f.original, f.name]),
      r.created,
      nowYear,
    );
    let itemCoreName = "";
    let itemVersion = "";
    let itemFromContent = false;
    const allFilesMeaningless =
      (r.files || []).length > 0 &&
      r.files.every((f) =>
        isMeaninglessName(path.basename(f.name || "", path.extname(f.name || ""))),
      );
    const titleStem = path.basename(String(r.title || "").trim(), path.extname(String(r.title || "").trim()));
    const titleMeaningless = !titleStem || isMeaninglessName(titleStem);

    if (r.files.length === 0) {
      const derived = deriveReadableCoreName({
        origName: "",
        title: r.title,
        note: r.note,
        text: r.text,
        excerpt: null,
        ext: "",
        kind: r.kind,
      });
      itemCoreName = derived.coreName;
      itemVersion = derived.version;
      itemFromContent = !!derived.fromContent;
    } else if (r.files.length === 1) {
      const f = r.files[0];
      const ext = path.extname(f.name).toLowerCase();
      const excerpt = excerptsByKey.get(f.key) || null;
      const datePrefix = extractDatePrefix([f.original, f.name], r.created, nowYear);
      itemDatePrefix = datePrefix;
      const derived = deriveReadableCoreName({
        origName: f.name,
        title: r.title,
        note: r.note,
        text: r.text,
        excerpt,
        ext,
        kind: r.kind,
      });
      itemCoreName = derived.coreName;
      itemVersion = derived.version;
      itemFromContent = !!derived.fromContent;

      const blockedByPending = !!f.pending;
      const canRenameBase = renameFiles && !blockedByPending;
      const builtName = canRenameBase
        ? buildStandardFileName({
            datePrefix,
            categoryLabel,
            coreName: derived.coreName,
            version: derived.version,
            ext,
          })
        : "";
      const blockedByLongExt =
        canRenameBase &&
        (!builtName || Buffer.byteLength(builtName, "utf8") > MAX_FILENAME_UTF8_BYTES);
      const willRename = canRenameBase && !blockedByLongExt;
      const proposedName = willRename ? builtName : f.name;
      filePlans.push({
        key: f.key,
        hash: f.hash,
        beforeName: f.name,
        original: f.original,
        proposedName,
        afterName: proposedName,
        willRename: willRename && proposedName !== f.name,
        blockedByPending,
        blockedByLongExt,
        skipReason: blockedByPending
          ? "原件待核对，保持原文件名"
          : blockedByLongExt
            ? "扩展名过长，已保留原文件名"
            : "",
        wasMeaningless: derived.wasMeaningless,
        renameParts: {
          datePrefix,
          categoryLabel,
          coreName: derived.coreName,
          version: derived.version,
          baseSeq: "",
        },
      });
    } else {
      // 多附件组合资料（Q1：renameCompositeFiles 默认 true）
      const titleDerived = deriveReadableCoreName({
        origName: "",
        title: r.title,
        note: r.note,
        text: r.text,
        excerpt: excerptsByKey.get(r.files[0].key) || null,
        ext: "",
        kind: r.kind,
      });
      itemCoreName = titleDerived.coreName;
      itemVersion = titleDerived.version;
      itemFromContent = !!titleDerived.fromContent;

      for (let idx = 0; idx < r.files.length; idx++) {
        const f = r.files[idx];
        const ext = path.extname(f.name).toLowerCase();
        const excerpt = excerptsByKey.get(f.key) || null;
        const datePrefix = extractDatePrefix([f.original, f.name], r.created, nowYear);
        const derived = deriveReadableCoreName({
          origName: f.name,
          title: "",
          note: r.note,
          text: "",
          excerpt,
          ext,
          kind: r.kind,
        });
        const baseCore =
          derived.wasMeaningless && derived.coreName === fallbackCoreByExt(path.basename(f.name, ext), ext, r.kind)
            ? itemCoreName
            : derived.coreName;
        const seqStr = pad2(idx + 1);
        const blockedByPending = !!f.pending;
        const canRenameBase = renameFiles && renameCompositeFiles && !blockedByPending;
        const builtName = canRenameBase
          ? buildStandardFileName({
              datePrefix,
              categoryLabel,
              coreName: baseCore,
              version: derived.version,
              ext,
              seqSuffix: seqStr,
            })
          : "";
        const blockedByLongExt =
          canRenameBase &&
          (!builtName || Buffer.byteLength(builtName, "utf8") > MAX_FILENAME_UTF8_BYTES);
        const willRename = canRenameBase && !blockedByLongExt;
        const proposedName = willRename ? builtName : f.name;
        filePlans.push({
          key: f.key,
          hash: f.hash,
          beforeName: f.name,
          original: f.original,
          proposedName,
          afterName: proposedName,
          willRename: willRename && proposedName !== f.name,
          blockedByPending,
          blockedByLongExt,
          skipReason: blockedByPending
            ? "原件待核对，保持原文件名"
            : !renameCompositeFiles
              ? "组合资料已关闭子附件改名"
              : blockedByLongExt
                ? "扩展名过长，已保留原文件名"
                : "",
          wasMeaningless: derived.wasMeaningless,
          renameParts: {
            datePrefix,
            categoryLabel,
            coreName: baseCore,
            version: derived.version,
            baseSeq: seqStr,
          },
        });
      }
    }

    const afterTitle = renameFiles
      ? buildStandardTitle({
          datePrefix: itemDatePrefix,
          categoryLabel,
          coreName: itemCoreName,
          version: itemVersion,
        })
      : r.title;
    // 乱码文件名/标题且已从 OCR/正文提炼出可读核心名时，即使处于待确认态也同步展示规范可读标题（不含扩展名）
    const syncMeaninglessTitle =
      renameFiles && allFilesMeaningless && titleMeaningless && itemFromContent;

    plans.push({
      id: r.id,
      moveRev: r.moveRev || 0,
      kind: r.kind,
      isComposite,
      selected,
      level: cls.level,
      confidence: cls.confidence,
      why: cls.why,
      candidates: cls.candidates,
      beforeP: r.p,
      beforeDir: r.dir || 0,
      targetP: projectIndex,
      targetDir,
      targetSlotId,
      targetFolderName: targetSlot ? targetSlot.name : "",
      willCreateFolder: !!(targetSlot && targetSlot.willCreate),
      beforeTitle: r.title,
      afterTitle: selected || syncMeaninglessTitle ? afterTitle : r.title,
      renameParts: {
        datePrefix: itemDatePrefix,
        categoryLabel,
        coreName: itemCoreName,
        version: itemVersion,
        wasMeaningless: allFilesMeaningless && titleMeaningless,
        fromContent: itemFromContent,
      },
      files: filePlans,
    });
  }

  resolveBatchRenameConflicts(db, plans);

  // 统计按需创建的子目录（仅收集实际有 selected 条目落入的新建槽位，并包含其父槽位）
  const neededSlotIds = new Set();
  for (const p of plans) {
    if (!p.selected || !p.targetSlotId) continue;
    let cur = slotById.get(p.targetSlotId);
    while (cur && cur.willCreate) {
      neededSlotIds.add(cur.slotId);
      cur = cur.parentSlotId ? slotById.get(cur.parentSlotId) : null;
    }
  }
  const foldersToCreate = slots
    .filter((s) => neededSlotIds.has(s.slotId))
    .map((s) => ({
      slotId: s.slotId,
      name: s.name,
      parentSlotId: s.parentSlotId,
      parentExistingFolderId:
        s.parentSlotId === null
          ? 0
          : (slotById.get(s.parentSlotId)?.existingFolderId ?? null),
    }));

  return {
    projectIndex,
    slots,
    foldersToCreate,
    items: plans,
    summary: {
      total: plans.length,
      good: plans.filter((p) => p.level === "good").length,
      close: plans.filter((p) => p.level === "close").length,
      none: plans.filter((p) => p.level === "none").length,
      selected: plans.filter((p) => p.selected).length,
      newFolders: foldersToCreate.length,
    },
  };
}

/**
 * 纯同步毫秒级模板轻量预打分（不跑 OCR，仅据元信息与已有短正文）：
 * 用于 Step 1 展示各模板预计可匹配数并推荐最佳模板。
 */
function recommendTemplates(db, projectIndex, templateList, opts = {}) {
  const includeSubfolders = opts.includeSubfolders === true;
  const targetItems = (db?.items || []).filter(
    (r) =>
      !r.deleted &&
      r.p === projectIndex &&
      (includeSubfolders ? true : (r.dir || 0) === 0),
  );
  const targetIds = new Set(targetItems.map((r) => r.id));
  const tfidfPredict = buildProjectTfIdf(db || { items: [] }, projectIndex, targetIds);
  const total = targetItems.length;
  const estimates = [];

  for (const tpl of templateList || []) {
    const slots = resolveTemplateFolders(tpl.folders || [], db?.folders || [], projectIndex);
    let matched = 0;
    let close = 0;
    for (const r of targetItems) {
      const cls = classifySingleItem(r, slots, tfidfPredict, "");
      if (cls.level === "good") matched++;
      else if (cls.level === "close") close++;
    }
    estimates.push({
      id: tpl.id,
      builtin: !!tpl.builtin,
      matched,
      close,
      total,
    });
  }

  let recommendedId = "general-5";
  const builtinEst = estimates.filter((e) => e.builtin);
  if (builtinEst.length) {
    const sorted = [...builtinEst].sort(
      (a, b) =>
        b.matched - a.matched ||
        b.close - a.close ||
        (a.id === "general-5" ? -1 : b.id === "general-5" ? 1 : 0),
    );
    recommendedId = sorted[0].matched > 0 ? sorted[0].id : "general-5";
  }

  return { total, recommendedId, estimates };
}

module.exports = Object.freeze({
  MAX_EXCERPT_CHARS,
  MAX_FILENAME_UTF8_BYTES,
  EXCERPT_TIMEOUT_MS,
  EXTRACT_CONCURRENCY,
  clearSessionCache,
  getSessionCacheSize,
  extractReadOnlySnippet,
  extractFirstHeading,
  tokenize,
  buildProjectTfIdf,
  extractDatePrefix,
  extractVersionAndClean,
  stripNoiseWords,
  isMeaninglessName,
  canFitStandardFileName,
  buildStandardFileName,
  buildStandardTitle,
  deriveReadableCoreName,
  classifySingleItem,
  resolveBatchRenameConflicts,
  planOfflineOrganize,
  recommendTemplates,
});
