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
// 首次等待前固定票据。后续即使同键重发、内容相同，也不能沿用这一次授权。
function ticketProof(lib, tickets, key, current, permit) {
  const info = tickets.get(key);
  check(info?.source && info.identity, "附件票据已失效，本次未发送");
  const { source, identity } = info;
  const same = () =>
    tickets.get(key) === info &&
    info.source === source &&
    info.identity === identity;
  function accepts() {
    if (!same()) return false;
    const io = require("node:fs");
    const s = io.lstatSync(source, { bigint: true });
    io.accessSync(source, io.constants.R_OK);
    return (
      s.isFile() &&
      s.nlink === 1n &&
      [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") === identity
    );
  }
  async function verify() {
    current();
    try {
      // 即使只是重新取身份，也不能用旧会话发起。后检失败须接回已经发起的任务。
      let task;
      try {
        permit(() => {
          check(accepts(), "票据已失效");
          task = lib.describe(source);
        });
      } catch (error) {
        if (task) await task.catch(() => {});
        throw error;
      }
      const now = await task;
      permit(() => check(
        now.source === source && now.identity === identity && accepts(), "来源已变化",
      ));
    } catch {
      throw new ModelError("附件授权无法复核，本次未发送");
    }
    current();
  }
  async function read(signal) {
    await verify();
    current();
    check(same(), "附件票据已失效，本次未发送");
    try {
      return await readText(
        info,
        () => {
          current();
          check(same(), "附件票据已失效，本次未发送");
          return source;
        },
        signal,
        start => permit(() => {
          // 同键重发也必须失效；每次发起时同时核票对象、实体与读取权限。
          if (accepts()) start();
        }),
      );
    } finally {
      // 解析器可能返回错误或抛出异常，均不能略过读取后的权限核验。
      await verify();
    }
  }
  return { accepts, verify, read };
}
async function fresh(lib, ref, signal, index, permit) {
  if (!(ref.bytes instanceof Uint8Array) || ref.bytes.length > 64000000)
    return { error: "临时附件无效或过大" };
  // 缺登记能力时不可另建无归属的临时件。离开失败也须等这个任务收尾。
  let task, cancelled = false;
  try {
    permit(() => {
      task = index.temporary(lib, ref.name, ref.bytes, (p, verify, closing) =>
        readText({ name: ref.name, size: ref.bytes.length }, () => p,
          signal ? AbortSignal.any([signal,closing]) : closing,
          start => permit(() => {
            verify();
            if (!cancelled) start();
          }),require("./guard").orderTurn),
      );
    });
    return await task;
  } catch {
    cancelled = true;
    if (task) await task.catch(() => {});
    return { authorizationLost: true };
  }
}

async function prepareAttachments(
  lib,
  index,
  tickets,
  item,
  signal,
  session = () => true,
) {
  const db = lib.db,
    generation = index?.generation;
  // 旧载荷不能因同库显式重建后 key 又有效而恢复授权。
  const current = () => {
    signal.throwIfAborted();
    check(
      session() &&
        db === lib.db &&
        item.library === db.id &&
        item.rev === db.rev &&
        index?.generation === generation &&
        !index?.blocked?.(lib),
      "附件授权已失效",
    );
  };
  check(
    item.library === db.id && item.rev === db.rev,
    "资料库已变化，请重新打开",
  );
  current();
  // 本地续建许可不能替代逐次发送许可。授权期间只发起同步操作，不把承诺交给目录持有方。
  const worker = index?.worker, sessionOwner = index?.publicationSession;
  function permit(start) {
    current();
    return require("./guard").local.use(index.localScope(lib), mode => {
      current();
      check(mode === "ordinary" && index.lib === lib && index.worker === worker &&
        index.publicationSession === sessionOwner && sessionOwner?.(lib) &&
        !index.stopState(lib), "附件授权已失效");
      start();
      current();
      return true;
    });
  }
  const record = db.items.find((r) => r.id === item.itemId && !r.deleted);
  const refs = item.files.slice(0, 8).map((ref) => {
      check(!(ref.key && ref.ticket), "附件来源不明，本次未发送");
      const ticket =
        ref.ticket !== undefined
          ? ticketProof(lib, tickets, ref.ticket, current, permit)
          : null;
      return { ...ref, ticket };
    }),
    budget = Math.floor((6001 - refs.length) / refs.length);
  const checks = [];
  const attachments = [],
    notes = [];
  let truncated = item.files.length > refs.length;
  for (const [i, ref] of refs.entries()) {
    current();
    const f = ref.key && record?.files.find((f) => f.key === ref.key);
    check(!ref.key || f, "附件不属于当前资料");
    let result;
    try {
      if (f) result = await index.excerpt(f.key, budget, signal);
      else {
        const raw = ref.ticket
          ? await ref.ticket.read(signal)
          : await fresh(lib, ref, signal, index, permit);
        // 票据末检恢复可读也不能抵消提取时已发生的拒读。匿名副本仍按解析错误处理。
        if (ref.ticket && raw.sourceFailed)
          throw new ModelError("附件读取失败，本次未发送");
        result =
          raw.authorizationLost || raw.error || raw.sourceUnknown ? raw : summarize(raw.parts, budget);
      }
    } catch {
      if (f || ref.ticket) throw new ModelError("附件授权已失效，本次未发送");
      result = { error: "无法校验或读取" };
    }
    current();
    // 只有直读原件需要凭这次读取判断授权，匿名副本超时仍可报告部分成功。
    if (result?.authorizationLost) throw new ModelError("附件授权已失效，本次未发送");
    if (ref.ticket && result?.sourceUnknown)
      throw new ModelError(
        result.sourceUnknown === "timeout"
          ? "附件解析超时，无法核验，本次未发送"
          : "附件读取未完成，无法核验，本次未发送",
      );
    check(result && !result.failed, "附件授权已失效，本次未发送");
    // 失败件仍属于本次授权范围。可以少发未解析出的内容，不能漏掉后续撤权。
    if (f) {
      check(typeof index.accepts === "function", "缺少附件授权，本次未发送");
      checks.push(
        () =>
          index.accepts(result, f.key) === true &&
          db.items.includes(record) &&
          !record.deleted &&
          record.id === item.itemId &&
          record.files.includes(f),
      );
    } else {
      // 前件等候后件期间也可能已切换会话，发送前重验同一组来源。
      checks.push(() => permit(() => {
        if (ref.ticket) check(ref.ticket.accepts(), "附件票据已失效");
      }));
    }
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
  // 最后一件等待期间，先前核过的附件仍可能失权。整组在交付点同步复核，
  // 不把回执、源路径或复核函数放进发送载荷。
  function authorize() {
    current();
    try {
      check(
        checks.every((fn) => fn()),
        "附件已失效，本次未发送",
      );
    } catch {
      throw new ModelError("附件已失效，本次未发送");
    }
    current();
    return true;
  }
  async function revalidate() {
    for (const ref of refs) {
      current();
      if (ref.key)
        check(
          typeof index.validate === "function" &&
            (await index.validate(ref.key)) === true,
          "附件已失效，本次未发送",
        );
      if (ref.ticket) await ref.ticket.verify();
    }
    authorize();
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
    authorize,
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
