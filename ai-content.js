const fs = require("node:fs/promises"),
  { join, extname } = require("node:path"),
  os = require("node:os");
const { check, ModelError } = require("./model-cli"),
  { readText } = require("./read-text");
function redact(value) {
  return String(value || "")
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[已隐藏私钥]",
    )
    .replace(
      /(?:bearer\s+|(?:api[_ -]?key|password|passwd|token|secret|密码|密钥)["']?\s*[:=：]\s*["']?)[^\s"',;]+|\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}/gi,
      "[已隐藏凭据]",
    )
    .replace(
      /(?:file:\/\/|[A-Za-z]:[\\/]|\\\\|~?\/)[^\r\n]*/gi,
      "[已隐藏路径]",
    );
}
function summarize(parts, budget) {
  // 正文和扫描页分配独立额度，长首页不能挤掉后续 OCR。
  const groups = [[], []];
  let privateBlock = false,
    dual = false;
  for (const part of parts) {
    if (privateBlock || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(part.text)) {
      privateBlock = !/-----END [A-Z ]*PRIVATE KEY-----/.test(part.text);
      continue;
    }
    const text = redact(part.text).replace(/\s+/g, " ").trim();
    if (!text) continue;
    const ocr = part.source === "ocr";
    dual ||= !!part.sources?.includes("ocr");
    groups[Number(ocr)].push(
      (part.loc === "正文" ? "" : redact(part.loc) + " ") + text,
    );
  }
  const nonempty = groups.filter((g) => g.length);
  if (!nonempty.length) return { error: "未识别到文字" };
  const cap = Math.floor((budget - 1) / nonempty.length);
  let truncated = false;
  const text = nonempty
    .map((g) => {
      const value = g.join("\n");
      if (value.length <= cap) return value;
      truncated = true;
      const tail = Math.floor(cap / 3);
      return (
        value.slice(0, cap - tail - 1).replace(/[\uD800-\uDBFF]$/, "") +
        "…" +
        value.slice(-tail).replace(/^[\uDC00-\uDFFF]/, "")
      );
    })
    .join("\n");
  return {
    text,
    ocr: dual || !!groups[1].length,
    body: !!groups[0].length,
    truncated,
  };
}
async function fresh(lib, tickets, ref, signal, index) {
  if (ref.ticket) {
    const info = tickets.get(ref.ticket);
    if (!info) return { error: "选择已失效" };
    const valid = async () =>
      tickets.get(ref.ticket) === info &&
      (await lib.describe(info.source)).identity === info.identity;
    if (!(await valid())) return { error: "来源已变化" };
    const result = await readText(info, () => info.source, signal);
    if (!(await valid())) return { error: "来源已变化" };
    return result;
  }
  if (!(ref.bytes instanceof Uint8Array) || ref.bytes.length > 64000000)
    return { error: "临时附件无效或过大" };
  if (index?.temporary)
    return index.temporary(lib, ref.name, ref.bytes, (p) =>
      readText({ name: ref.name, size: ref.bytes.length }, () => p, signal),
    );
  const dir = await fs.mkdtemp(join(os.tmpdir(), "shiye-text-"));
  try {
    return await readText(
      { name: ref.name, size: ref.bytes.length },
      async () => {
        const path = join(dir, "input" + extname(ref.name));
        await fs.writeFile(path, ref.bytes, { mode: 0o600, flag: "wx" });
        return path;
      },
      signal,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
async function prepareAttachments(lib, index, tickets, item, signal) {
  const db = lib.db,
    generation = index?.generation;
  // 旧载荷不能因同库显式重建后 key 又有效而恢复授权。
  const current = () =>
    check(
      index?.generation === generation && !index?.blocked?.(lib),
      "附件授权已失效",
    );
  current();
  check(
    item.library === db.id && item.rev === db.rev,
    "资料库已变化，请重新打开",
  );
  const record = db.items.find((r) => r.id === item.itemId && !r.deleted);
  const refs = item.files.slice(0, 8),
    budget = Math.floor((6001 - refs.length) / refs.length);
  const attachments = [],
    notes = [];
  let truncated = item.files.length > refs.length;
  for (const [i, ref] of refs.entries()) {
    signal.throwIfAborted();
    const f = ref.key && record?.files.find((f) => f.key === ref.key);
    check(!ref.key || f, "附件不属于当前资料");
    let result;
    try {
      if (f) result = await index.excerpt(f.key, budget, signal);
      if (result?.failed) throw new ModelError("索引已停用");
      if (!f) {
        const raw = await fresh(lib, tickets, ref, signal, index);
        result = raw.error ? raw : summarize(raw.parts, budget);
      }
    } catch {
      result = { error: "无法校验或读取" };
    }
    signal.throwIfAborted();
    if (result.error) {
      notes.push("附件 " + (i + 1) + " 失败：" + result.error);
      continue;
    }
    truncated ||= result.truncated;
    attachments.push({
      index: i + 1,
      text: result.text,
      ocr: result.ocr,
      body: result.body,
    });
  }
  async function revalidate() {
    current();
    for (const { index: i } of attachments) {
      const ref = refs[i - 1];
      if (ref.key && index.validate)
        check(await index.validate(ref.key), "附件已失效，本次未发送");
      if (ref.ticket) {
        const info = tickets.get(ref.ticket);
        check(
          info && (await lib.describe(info.source)).identity === info.identity,
          "来源已失效",
        );
      }
    }
    signal.throwIfAborted();
    current();
    check(db === lib.db, "资料已变化，请重新分析");
  }
  await revalidate();
  if (!attachments.length)
    throw new ModelError("未能读取附件文字，本次未发送。" + notes.join("；"));
  const kinds = [
    attachments.some((v) => v.body) && "正文",
    attachments.some((v) => v.ocr) && "OCR",
  ].filter(Boolean);
  return {
    attachments,
    revalidate,
    usage: [
      "已使用附件" +
        kinds.join("及") +
        " · " +
        attachments.length +
        "/" +
        item.files.length,
      truncated && "已截断",
      ...notes,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}
module.exports = { prepareAttachments, summarize, redact };
