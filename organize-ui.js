/* 拾页第二阶段：智能整理向导 UI 与持久化撤销交互（批次 3） */
(function (global) {
  "use strict";

  const host = {
    $: (id) => (typeof $ === "function" ? $(id) : host.$(id)),
    esc: (v) => (typeof esc === "function" ? esc(v) : global.esc?.(v)),
    openDialog: (...a) => (typeof openDialog === "function" ? openDialog(...a) : global.openDialog?.(...a)),
    closeDialog: () => (typeof closeDialog === "function" ? closeDialog() : global.closeDialog?.()),
    msg: (...a) => (typeof msg === "function" ? msg(...a) : host.msg(...a)),
    render: (...a) => (typeof render === "function" ? render(...a) : global.render?.(...a)),
    go: (...a) => (typeof go === "function" ? go(...a) : global.go?.(...a)),
    sync: (db) => (typeof sync === "function" ? sync(db) : global.sync?.(db)),
    call: (...a) => (typeof call === "function" ? call(...a) : host.call(...a)),
    modelCall: (...a) => (typeof modelCall === "function" ? modelCall(...a) : host.modelCall(...a)),
    lookup: () => (typeof lookup === "function" ? lookup() : host.lookup()),
    pathName: (p, d) => (typeof pathName === "function" ? pathName(p, d) : global.pathName?.(p, d)),
    providerLabel: () => (typeof providerLabel === "function" ? providerLabel() : global.providerLabel?.()),
    projectId: () => (typeof projectId === "function" ? projectId() : global.projectId?.()),
    items: () => (typeof items !== "undefined" ? items : host.items()),
    folders: () => (typeof folders !== "undefined" ? folders : global.folders || []),
    projects: () => (typeof projects !== "undefined" ? projects : global.projects || []),
    settings: () => (typeof settings !== "undefined" ? settings : global.settings || {}),
    modelSettings: () => (typeof modelSettings !== "undefined" ? modelSettings : global.modelSettings || { mode: "off" }),
    accessToken: () => (typeof accessToken !== "undefined" ? accessToken : global.accessToken),
    modal: () => (typeof modal !== "undefined" ? modal : global.modal),
    here: () => (typeof here !== "undefined" ? here : global.here),
    resetHere: () => { if (typeof here !== "undefined") here = 0; else global.here = 0; },
  };

  const MAX_UTF8_FILENAME_BYTES = 180;
  const MAX_TITLE_LEN = 100;
  const MAX_CORE_NAME_CHARS = 28;
  const MIN_STEM_UTF8_BYTES = 12;
  const WIN_RESERVED_RE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
  const BAD_NAME_RE = /[\\/:*?"<>|\x00-\x1f\x7f]|[. ]$/;

  function stripNumberPrefixClient(name) {
    return String(name || "")
      .normalize("NFC")
      .trim()
      .replace(/^\d{1,3}[_\-.\s、]+/, "")
      .trim();
  }

  function deriveShortLabelClient(name) {
    const stripped = stripNumberPrefixClient(name)
      .replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, "")
      .replace(/[与和及、，,]+/g, "");
    return [...stripped].slice(0, 6).join("") || "分类";
  }

  function sanitizeSegmentClient(str) {
    return String(str || "")
      .normalize("NFC")
      .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^[-.\s_]+|[-.\s_]+$/g, "");
  }

  function truncateUtf8SafeClient(str, maxBytes) {
    if (utf8Bytes(str) <= maxBytes) return str;
    let out = "";
    let bytes = 0;
    for (const ch of [...str]) {
      const cb = utf8Bytes(ch);
      if (bytes + cb > maxBytes) break;
      out += ch;
      bytes += cb;
    }
    return out.replace(/[-.\s_]+$/g, "");
  }

  function guardWinReservedClient(stem) {
    return WIN_RESERVED_RE.test(stem) ? "文件_" + stem : stem;
  }

  function buildStandardTitleClient({ datePrefix, categoryLabel, coreName, version }) {
    const parts = [
      sanitizeSegmentClient(datePrefix),
      sanitizeSegmentClient(categoryLabel),
      sanitizeSegmentClient(coreName) || "文档",
      version ? sanitizeSegmentClient(version) : "",
    ].filter(Boolean);
    return [...parts.join("_").normalize("NFC")].slice(0, MAX_TITLE_LEN).join("");
  }

  function buildStandardFileNameClient({
    datePrefix,
    categoryLabel,
    coreName,
    version,
    ext,
    seqSuffix = "",
    maxBytes = MAX_UTF8_FILENAME_BYTES,
  }) {
    const lockedExt = ext ? String(ext).toLowerCase() : "";
    const extBytes = utf8Bytes(lockedExt);
    const stemBudget = maxBytes - extBytes;
    if (stemBudget < MIN_STEM_UTF8_BYTES) return "";

    const safeDate = sanitizeSegmentClient(datePrefix);
    const safeCat = sanitizeSegmentClient(categoryLabel);
    const safeVer = version ? sanitizeSegmentClient(version) : "";
    const safeSeq = seqSuffix ? sanitizeSegmentClient(seqSuffix) : "";

    const prefix = [safeDate, safeCat].filter(Boolean).join("_");
    const tailParts = [safeVer, safeSeq].filter(Boolean);
    const tail = tailParts.length ? "_" + tailParts.join("_") : "";

    let core = sanitizeSegmentClient(coreName) || "文档";
    core = [...core].slice(0, MAX_CORE_NAME_CHARS).join("").replace(/[-.\s_]+$/g, "") || "文档";

    const fixedBytes = utf8Bytes((prefix ? prefix + "_" : "") + tail) + extBytes;
    const coreBudget = maxBytes - fixedBytes;
    if (coreBudget >= 4) {
      core = truncateUtf8SafeClient(core, coreBudget) || "文档";
    } else {
      core = truncateUtf8SafeClient(core, Math.max(4, stemBudget - utf8Bytes(tail))) || "文";
    }

    let stem = (prefix ? prefix + "_" : "") + core + tail;
    if (!lockedExt && stem.includes(".")) {
      stem = stem.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "");
    }
    stem = guardWinReservedClient(stem).normalize("NFC");
    if (utf8Bytes(stem) > stemBudget) {
      const headBudget = stemBudget - utf8Bytes(tail);
      if (headBudget >= 4) {
        let head = truncateUtf8SafeClient((prefix ? prefix + "_" : "") + core, headBudget).replace(/[-.\s_]+$/g, "") || "文件";
        if (!lockedExt && head.includes(".")) {
          head = head.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "") || "文件";
        }
        stem = guardWinReservedClient(head + tail).normalize("NFC");
      }
      stem = truncateUtf8SafeClient(stem, stemBudget).replace(/[. ]+$/g, "") || "";
    }
    if (!lockedExt && stem.includes(".")) {
      stem = stem.replace(/\./g, "-").replace(/-{2,}/g, "-").replace(/^[-.\s_]+|[-.\s_]+$/g, "");
    }
    if (!stem) return "";
    const fullName = (stem + lockedExt).normalize("NFC");
    if (utf8Bytes(fullName) > maxBytes || !safeFileNameCheck(fullName).ok) return "";
    if (splitLockedExt(fullName).ext !== lockedExt) return "";
    return fullName;
  }

  function isMeaninglessStemClient(stem) {
    const s = String(stem || "").normalize("NFC").trim();
    if (!s) return true;
    if (/^\d+$/.test(s)) return true;
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s)) return true;
    if (/^[a-f0-9]{12,}$/i.test(s)) return true;
    if (/^[a-f0-9_-]{16,}$/i.test(s) && /[a-f]/i.test(s) && /\d/.test(s)) return true;
    return /^(?:wechatimg|mmexport|wx_camera_|wxwork(?:capture)?|dingtalk|img|dsc|pxl|screenshot|screen\s?shot|截屏|屏幕快照|微信图片|企业微信截图|未命名|新建.*文档|document|image|photo|scan)[\s_\-0-9()（）.]*$/i.test(
      s,
    );
  }

  function matchKeywordClient(haystackLower, kw) {
    const k = String(kw || "").normalize("NFC").trim().toLowerCase();
    if (!k) return false;
    if (/^[a-z0-9]+$/.test(k)) {
      const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp("(?<![a-z0-9])" + escaped + "(?![a-z0-9])", "i").test(haystackLower);
    }
    return haystackLower.includes(k);
  }

  /**
   * Step 1 毫秒级纯同步模板预打分（仅基于元信息与已有短正文，不触发 OCR），
   * 返回各模板预计可匹配数与推荐模板 ID（全为 0 时默认回退 general-5）。
   */
  function estimateTemplateMatches(templatesList, allItems, projectIndex, includeSubfolders) {
    const targetItems = (allItems || []).filter(
      (r) =>
        !r.deleted &&
        r.p === projectIndex &&
        (includeSubfolders ? true : (r.dir || 0) === 0),
    );
    const total = targetItems.length;
    const byId = new Map();
    const summaries = [];

    for (const tpl of templatesList || []) {
      const folders = tpl.folders || [];
      const extFreq = new Map();
      for (const f of folders) {
        for (const e of new Set(f.exts || [])) {
          extFreq.set(e, (extFreq.get(e) || 0) + 1);
        }
      }
      let matched = 0;
      let close = 0;
      for (const r of targetItems) {
        const files = r.files || [];
        const nameH = files.flatMap((f) => [f.name, f.original]).filter(Boolean).join(" ").normalize("NFC").toLowerCase();
        const metaH = [r.title, r.note, r.tags, r.summary, r.src].filter(Boolean).join(" ").normalize("NFC").toLowerCase();
        const bodyH = [r.text, ...files.map((f) => f.content || "")].filter(Boolean).join("\n").normalize("NFC").toLowerCase();
        const itemExts = new Set(files.map((f) => splitLockedExt(f.name).ext).filter(Boolean));
        const allM = files.length > 0 && files.every((f) => isMeaninglessStemClient(splitLockedExt(f.name).stem));
        const bHW = allM ? 2.8 : 1.8;
        const bAW = allM ? 1.2 : 0.8;

        let s1 = 0, s2 = 0, sem1 = 0;
        for (let idx = 0; idx < folders.length; idx++) {
          const slot = folders[idx];
          let sem = 0;
          let prior = 0;
          const base = stripNumberPrefixClient(slot.name);
          if (base && base.length >= 2) {
            if (matchKeywordClient(nameH, base)) sem += 3.0;
            else if (matchKeywordClient(metaH, base)) sem += 2.4;
          }
          let bh = 0;
          for (const kw of slot.keywords || []) {
            if (matchKeywordClient(nameH, kw)) sem += 3.0;
            else if (matchKeywordClient(metaH, kw)) sem += 2.4;
            else if (bodyH && matchKeywordClient(bodyH, kw) && bh < 3) { sem += bHW; bh++; }
          }
          let ba = 0;
          for (const kw of slot.auxKeywords || []) {
            if (matchKeywordClient(nameH, kw)) sem += 1.5;
            else if (matchKeywordClient(metaH, kw)) sem += 1.2;
            else if (bodyH && matchKeywordClient(bodyH, kw) && ba < 3) { sem += bAW; ba++; }
          }
          const matchedExts = (slot.exts || []).filter((e) => itemExts.has(e));
          if (matchedExts.length) {
            const hasExclusive = matchedExts.some((e) => (extFreq.get(e) || 0) === 1);
            prior += hasExclusive ? 0.4 : 0.2;
          }
          if ((slot.kindHints || []).includes(r.kind)) prior += 1.2;
          const sc = sem + prior;
          if (sc > s1 || (sc === s1 && sem > sem1)) {
            s2 = s1;
            s1 = sc;
            sem1 = sem;
          } else if (sc > s2) {
            s2 = sc;
          }
        }
        if (sem1 > 0) {
          if (s1 >= 2.8 && (s2 === 0 || s1 / s2 >= 1.25 || s1 - s2 >= 0.8)) matched++;
          else if (s1 >= 1.8 && s2 > 0 && s1 / s2 < 1.25 && s1 - s2 < 0.8) close++;
        }
      }
      const stat = { id: tpl.id, builtin: !!tpl.builtin, matched, close, total };
      byId.set(tpl.id, stat);
      summaries.push(stat);
    }

    const builtinOnly = summaries.filter((s) => s.builtin);
    let recommendedId = builtinOnly[0]?.id || "general-5";
    if (builtinOnly.length) {
      const sorted = [...builtinOnly].sort(
        (a, b) =>
          b.matched - a.matched ||
          b.close - a.close ||
          (a.id === "general-5" ? -1 : b.id === "general-5" ? 1 : 0),
      );
      recommendedId = sorted[0].matched > 0 ? sorted[0].id : (builtinOnly.some((s) => s.id === "general-5") ? "general-5" : sorted[0].id);
    }
    return { total, recommendedId, byId, summaries };
  }

  /**
   * 决定智能整理向导默认选中的项目索引：
   * - 非全局入口且指定/当前位于项目页：定位当前项目；
   * - 全局入口（左侧栏 / 全部资料）：自动预选根目录散放文件最多的项目；
   * - 无任何项目：返回 -1。
   */
  function pickDefaultProjectIndex(projects, allItems, preferredIdx, isGlobal = false) {
    if (!Array.isArray(projects) || !projects.length) return -1;
    if (!isGlobal && Number.isInteger(preferredIdx) && preferredIdx >= 0 && projects[preferredIdx]) {
      return preferredIdx;
    }
    let bestIdx = 0;
    let bestLoose = -1;
    let bestAll = -1;
    for (let i = 0; i < projects.length; i++) {
      let loose = 0;
      let total = 0;
      for (const r of allItems || []) {
        if (r.deleted || r.p !== i) continue;
        total++;
        if ((r.dir || 0) === 0) loose++;
      }
      if (loose > bestLoose || (loose === bestLoose && total > bestAll)) {
        bestIdx = i;
        bestLoose = loose;
        bestAll = total;
      }
    }
    return bestIdx;
  }

  function htmlEsc(v) {
    const e = host.esc(v); if (typeof e === "string") return e;
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return new TextEncoder().encode(String(str || "")).length;
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.byteLength(String(str || ""), "utf8");
    }
    return String(str || "").length * 3;
  }

  function normKey(s) {
    return String(s || "").normalize("NFC").trim().toLowerCase();
  }

  function splitLockedExt(fileName) {
    const raw = String(fileName || "");
    const dot = raw.lastIndexOf(".");
    if (dot > 0 && dot < raw.length - 1) {
      return { stem: raw.slice(0, dot), ext: raw.slice(dot).toLowerCase() };
    }
    return { stem: raw, ext: "" };
  }

  function composeLockedFileName(stemInput, lockedExt) {
    const stem = String(stemInput ?? "").normalize("NFC").trim();
    const ext = String(lockedExt || "").toLowerCase();
    if (!stem) return "";
    return stem + ext;
  }

  function safeFileNameCheck(fileName) {
    if (typeof fileName !== "string") return { ok: false, reason: "文件名无效" };
    const nfc = fileName.normalize("NFC");
    if (!nfc || !nfc.trim()) return { ok: false, reason: "文件名不能为空" };
    if (/^\.\.?$/.test(nfc)) return { ok: false, reason: "文件名不能为 . 或 .." };
    if (BAD_NAME_RE.test(nfc) || WIN_RESERVED_RE.test(nfc)) {
      return { ok: false, reason: "文件名包含非法字符或系统保留名" };
    }
    if (utf8Bytes(nfc) > MAX_UTF8_FILENAME_BYTES) {
      return { ok: false, reason: "文件名超出 180 字节上限" };
    }
    return { ok: true, reason: "" };
  }

  function targetDirKeyOf(row) {
    if (row.targetSlotId) return "slot:" + row.targetSlotId;
    return "dir:" + (row.targetDir || 0);
  }

  /**
   * 实时校验审核表全部选中行：检查标题非空、扩展名锁定、safeName、180B 限长、
   * 组合内子附件重名、以及批后逻辑目录同名冲突（支持同批 A↔B 互换）。
   */
  function validateReviewPlan(rows, dbItems, projectIndex) {
    const selectedById = new Map();
    for (const r of rows || []) {
      if (r.selected) selectedById.set(r.id, r);
    }

    // 1) 未参与本批的活跃条目占据槽位；选中条目中未改名的附件也占据目标目录槽位
    const staticOccupied = new Map(); // slotKey -> itemTitle
    for (const item of dbItems || []) {
      if (item.deleted || item.p !== projectIndex) continue;
      if (selectedById.has(item.id)) continue;
      const dKey = "dir:" + (item.dir || 0);
      for (const f of item.files || []) {
        staticOccupied.set(
          `${projectIndex}|${dKey}|${normKey(f.name)}`,
          item.title || f.name,
        );
      }
    }

    const batchCounts = new Map(); // fullKey -> count
    for (const row of rows || []) {
      if (!row.selected) continue;
      const dKey = targetDirKeyOf(row);
      for (const fp of row.files || []) {
        const finalName = fp.willRename ? fp.afterName : fp.beforeName;
        const fullKey = `${projectIndex}|${dKey}|${normKey(finalName)}`;
        batchCounts.set(fullKey, (batchCounts.get(fullKey) || 0) + 1);
      }
    }

    const rowErrors = new Map();
    let totalErrors = 0;

    for (const row of rows || []) {
      const errs = [];
      if (row.selected) {
        const t = String(row.afterTitle || "").trim();
        if (!t) errs.push("标题不能为空");
        else if ([...t].length > MAX_TITLE_LEN) errs.push("标题不能超过 100 字");

        const dKey = targetDirKeyOf(row);
        const intraUsed = new Set();
        for (const fp of row.files || []) {
          const finalName = fp.willRename ? fp.afterName : fp.beforeName;
          const locked = splitLockedExt(fp.beforeName).ext;
          if (fp.willRename) {
            const chk = safeFileNameCheck(finalName);
            if (!chk.ok) {
              errs.push(`「${fp.beforeName}」：${chk.reason}`);
              continue;
            }
            const actualExt = splitLockedExt(finalName).ext;
            if (actualExt !== locked) {
              errs.push(
                locked
                  ? `「${fp.beforeName}」：扩展名 ${locked} 已锁定，不可更改`
                  : `「${fp.beforeName}」：原文件无扩展名，不可新增扩展名`,
              );
              continue;
            }
          }
          const nk = normKey(finalName);
          if (intraUsed.has(nk)) {
            errs.push(`组合资料内存在重名附件：${finalName}`);
          } else {
            intraUsed.add(nk);
          }
          const fullKey = `${projectIndex}|${dKey}|${nk}`;
          if (staticOccupied.has(fullKey)) {
            errs.push(`目标目录已有同名文件：${finalName}`);
          } else if ((batchCounts.get(fullKey) || 0) > 1) {
            errs.push(`本批整理目标目录内重名冲突：${finalName}`);
          }
        }
      }
      if (errs.length) {
        rowErrors.set(row.id, errs);
        totalErrors += errs.length;
      }
    }

    return { valid: totalErrors === 0, totalErrors, rowErrors };
  }

  function formatUndoFeedback(res) {
    const restored = res?.restoredCount ?? 0;
    const skipped = Array.isArray(res?.skipped) ? res.skipped : [];
    const removed = Array.isArray(res?.removedFolders) ? res.removedFolders : [];
    const kept = Array.isArray(res?.keptFolders) ? res.keptFolders : [];

    const parts = [`已恢复 ${restored} 条资料`];
    if (skipped.length) parts.push(`跳过 ${skipped.length} 条冲突资料`);
    if (removed.length) parts.push(`回收 ${removed.length} 个空目录`);
    if (kept.length) parts.push(`保留 ${kept.length} 个非空或仍被引用的目录`);
    return {
      summary: "撤销智能整理完成 · " + parts.join("，"),
      hasDetails: skipped.length > 0 || kept.length > 0,
      restored,
      skipped,
      removed,
      kept,
    };
  }

  function renderUndoDetailsHtml(res) {
    const fb = formatUndoFeedback(res);
    let html = '<div class="org-undo-report">';
    html += '<p class="org-undo-summary">' + htmlEsc(fb.summary) + "</p>";
    if (fb.skipped.length) {
      html += '<div class="org-undo-sec"><h4>已跳过条目（保留现状，未覆盖）</h4><ul class="org-undo-list">';
      for (const s of fb.skipped) {
        html +=
          '<li><b>' +
          htmlEsc(s.title || "条目 #" + s.id) +
          '</b><span class="org-err-inline"> · ' +
          htmlEsc(s.reason || "检测到二次修改冲突") +
          "</span></li>";
      }
      html += "</ul></div>";
    }
    if (fb.removed.length) {
      html +=
        '<div class="org-undo-sec"><h4>已回收空目录</h4><p class="small">' +
        fb.removed.map((f) => htmlEsc(f.name || String(f.id))).join("、") +
        "</p></div>";
    }
    if (fb.kept.length) {
      html += '<div class="org-undo-sec"><h4>已保留新建目录</h4><ul class="org-undo-list">';
      for (const k of fb.kept) {
        html +=
          '<li><b>' +
          htmlEsc(k.name || String(k.id)) +
          '</b><span class="small"> · ' +
          htmlEsc(k.reason || "目录内仍有资料") +
          "</span></li>";
      }
      html += "</ul></div>";
    }
    html +=
      '<div class="row org-footer"><span class="grow"></span><button class="primary" data-a="close">知道了</button></div>';
    html += "</div>";
    return html;
  }

  // ===================== 浏览器交互向导 =====================
  let orgState = null;

  function isAliveState(state) {
    return !!state && orgState === state && !state.closed;
  }

  function sameIdList(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function invalidateAiTreePreview(state) {
    if (!state) return;
    state.aiTreePreviewGen = (state.aiTreePreviewGen || 0) + 1;
    state.aiTreePreview = null;
    if (state.aiTreePreviewing) {
      state.aiTreePreviewing = false;
      state.aiBusy = false;
      state.aiStatus = "";
    }
  }

  function invalidateAiClassifyPreview(state) {
    if (!state) return;
    state.aiClassifyPreviewGen = (state.aiClassifyPreviewGen || 0) + 1;
    state.aiClassifyPreview = null;
    if (state.aiClassifyPreviewing) {
      state.aiClassifyPreviewing = false;
      state.aiClassifyBusy = false;
      state.aiClassifyStatus = "";
    }
  }

  function resetOrganizeState() {
    if (orgState) {
      orgState.closed = true;
      invalidateAiTreePreview(orgState);
      invalidateAiClassifyPreview(orgState);
      if (orgState.aiBusy || orgState.aiClassifyBusy) {
        try {
          host.modelCall("cancel");
        } catch {}
      }
    }
    orgState = null;
  }

  function projectLooseCount(p) {
    return host.items().filter(
      (r) => !r.deleted && r.p === p && (r.dir || 0) === 0,
    ).length;
  }

  function projectAllCount(p) {
    return host.items().filter((r) => !r.deleted && r.p === p).length;
  }

  function projectPendingCount(p, includeSubfolders) {
    return host.items()
      .filter(
        (r) =>
          !r.deleted &&
          r.p === p &&
          (includeSubfolders ? true : (r.dir || 0) === 0),
      )
      .reduce(
        (sum, r) => sum + (r.files || []).filter((f) => !!f.pending).length,
        0,
      );
  }

  function sampleRenamePreview(state) {
    const p = state.projectIndex;
    const sample = host.items().find(
      (r) =>
        !r.deleted &&
        r.p === p &&
        (state.includeSubfolders ? true : (r.dir || 0) === 0) &&
        (r.files || []).some((f) => !f.pending),
    );
    if (!sample) return "";
    const f = sample.files.find((x) => !x.pending);
    const { ext } = splitLockedExt(f.name);
    const tpl = getActiveTemplateFolders(state);
    const firstLabel = (tpl?.[0]?.shortLabel || "归类").slice(0, 6);
    const d = new Date(sample.created || Date.now());
    const dateStr =
      String(d.getFullYear()) +
      String(d.getMonth() + 1).padStart(2, "0") +
      String(d.getDate()).padStart(2, "0");
    const m = (f.original || f.name).match(/(20\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])/);
    const prefix = m ? m[1] + m[2] + m[3] : dateStr;
    const core = splitLockedExt(f.name).stem.replace(/[^\p{L}\p{N}_-]+/gu, "").slice(0, 12) || "资料示例";
    const sampleName = `${prefix}_${firstLabel}_${core}${ext}`;
    if (utf8Bytes(sampleName) > MAX_UTF8_FILENAME_BYTES) {
      return `${f.name}（扩展名过长，保留原文件名）`;
    }
    return `${f.name} → ${sampleName}`;
  }

  function getActiveTemplateFolders(state) {
    if (state.mode === "ai" && Array.isArray(state.aiTreeFolders) && state.aiTreeFolders.length) {
      return state.aiTreeFolders;
    }
    const all = [
      ...(state.templates?.builtin || []),
      ...(state.templates?.custom || []),
    ];
    const picked = all.find((t) => t.id === state.selectedTemplateId) || all[0];
    return picked ? picked.folders || [] : [];
  }

  function getActiveTemplateMeta(state) {
    if (state.mode === "ai") {
      return { id: "ai-suggested", name: "AI 建议结构" };
    }
    const all = [
      ...(state.templates?.builtin || []),
      ...(state.templates?.custom || []),
    ];
    const picked = all.find((t) => t.id === state.selectedTemplateId) || all[0];
    return {
      id: picked?.id || "general-5",
      name: picked?.name || "通用五段式编号模板",
    };
  }

  function refreshTemplateEstimates(state, autoPick = false) {
    const allTemplates = [
      ...(state.templates?.builtin || []).map((t) => ({ ...t, builtin: true })),
      ...(state.templates?.custom || []).map((t) => ({ ...t, builtin: false })),
    ];
    const est = estimateTemplateMatches(
      allTemplates,
      host.items(),
      state.projectIndex,
      state.includeSubfolders,
    );
    state.templateEstimates = est;
    if (autoPick && !state.userPickedTemplate && state.mode === "builtin" && est.recommendedId) {
      state.selectedTemplateId = est.recommendedId;
    }
  }

  async function openAutoOrganizeWizard(projectIdx, opts = {}) {
    const projs = host.projects() || [];
    if (!projs.length) {
      host.msg("资料库暂无项目，请先新建项目并存入资料后再使用智能整理");
      return;
    }
    const isGlobal = opts.global === true;
    const preferred = Number.isInteger(projectIdx) ? projectIdx : host.projectId();
    const p = pickDefaultProjectIndex(projs, host.items(), preferred, isGlobal);
    if (p < 0 || !projs[p]) {
      host.msg("请先新建项目后再使用智能整理");
      return;
    }
    const loose = projectLooseCount(p);
    const all = projectAllCount(p);
    if (orgState) orgState.closed = true;
    const state = (orgState = {
      closed: false,
      step: 1,
      projectIndex: p,
      projectName: projs[p].n,
      includeSubfolders: loose === 0 && all > 0,
      mode: "builtin",
      templates: { builtin: [], custom: [], warning: "" },
      selectedTemplateId: "general-5",
      userPickedTemplate: false,
      templateEstimates: null,
      customEditor: null,
      renameFiles: true,
      renameCompositeFiles: true, // Q1 默认 true
      aiIncludeContent: false,
      aiTreePreview: null,
      aiTreePreviewGen: 0,
      aiTreePreviewing: false,
      aiTreeFolders: null,
      aiBusy: false,
      aiStatus: "",
      aiError: "",
      plan: null,
      filterTab: "all",
      userEditedIds: new Set(),
      aiClassifyPreview: null,
      aiClassifyPreviewGen: 0,
      aiClassifyPreviewing: false,
      aiClassifyIncludeContent: false,
      aiClassifyBusy: false,
      aiClassifyStatus: "",
      aiClassifyError: "",
      aiClassifyWarnings: [],
      loadingPreview: false,
      applying: false,
    });

    try {
      const tplData = await host.call("organizeTemplatesList");
      if (!isAliveState(state)) return;
      state.templates = tplData || { builtin: [], custom: [], warning: "" };
      refreshTemplateEstimates(state, true);
    } catch (e) {
      if (!isAliveState(state)) return;
      state.aiError = e.message || "无法读取整理模板";
    }
    if (!isAliveState(state)) return;
    renderOrganizeWizard();
  }

  function renderWizardStepsHeader(step) {
    const steps = [
      [1, "1. 范围与方案"],
      [2, "2. 审核与微调"],
      [3, "3. 执行整理"],
    ];
    return (
      '<div class="org-steps" role="list">' +
      steps
        .map(
          ([n, label]) =>
            '<span class="org-step' +
            (step === n ? " active" : step > n ? " done" : "") +
            '" role="listitem">' +
            htmlEsc(label) +
            "</span>",
        )
        .join('<span class="org-step-sep" aria-hidden="true">›</span>') +
      "</div>"
    );
  }

  function renderStep1Html(state) {
    const p = state.projectIndex;
    const loose = projectLooseCount(p);
    const all = projectAllCount(p);
    const pendingCount = projectPendingCount(p, state.includeSubfolders);
    const modelEnabled = host.modelSettings()?.mode && host.modelSettings().mode !== "off";
    const builtinList = state.templates?.builtin || [];
    const customList = state.templates?.custom || [];

    let html = '<div class="org-scroll" id="orgScroll">';
    if (state.templates?.warning) {
      html += '<p class="org-warn-banner">' + htmlEsc(state.templates.warning) + "</p>";
    }

    // 1. 整理范围与目标项目选择
    const projs = host.projects() || [];
    html += '<section class="org-sec">';
    html += '<h3 class="org-sec-title">整理范围 · ' + htmlEsc(state.projectName) + "</h3>";
    html += '<div class="org-proj-row">';
    html += '<label class="org-field-lbl" for="orgProjectSelect">整理项目</label>';
    html += '<select id="orgProjectSelect" data-org-change="project">';
    for (let idx = 0; idx < projs.length; idx++) {
      const pr = projs[idx];
      const pLoose = projectLooseCount(idx);
      const pAll = projectAllCount(idx);
      html +=
        '<option value="' +
        idx +
        '"' +
        (idx === state.projectIndex ? " selected" : "") +
        ">" +
        htmlEsc(pr.n) +
        "（" +
        pLoose +
        " 份散放" +
        (pAll > pLoose ? "，共 " + pAll + " 份" : "") +
        "）</option>";
    }
    html += "</select></div>";
    html += '<div class="org-scope-row">';
    html +=
      '<label class="org-radio"><input type="radio" name="orgScope" value="root"' +
      (!state.includeSubfolders ? " checked" : "") +
      ' data-org-change="scope"><span>仅项目根目录散放文件（' +
      loose +
      " 份）</span></label>";
    html +=
      '<label class="org-radio"><input type="radio" name="orgScope" value="all"' +
      (state.includeSubfolders ? " checked" : "") +
      ' data-org-change="scope"><span>包含子目录文件（共 ' +
      all +
      " 份）</span></label>";
    html += "</div>";
    if (pendingCount > 0) {
      html +=
        '<p class="org-info-banner">检测到 ' +
        pendingCount +
        " 个待核对原件附件：整理时将仅移动目录并保留其原文件名，避免影响原件核验。</p>";
    }
    html += "</section>";

    // 2. 目录结构方案
    html += '<section class="org-sec">';
    html += '<h3 class="org-sec-title">目录结构方案</h3>';
    html += '<div class="seg org-mode-seg" role="tablist">';
    html +=
      '<button type="button" role="tab" aria-selected="' +
      (state.mode === "builtin") +
      '" class="' +
      (state.mode === "builtin" ? "on" : "") +
      '" data-a="orgMode:builtin">内置模板</button>';
    html +=
      '<button type="button" role="tab" aria-selected="' +
      (state.mode === "custom") +
      '" class="' +
      (state.mode === "custom" ? "on" : "") +
      '" data-a="orgMode:custom">自定义模板</button>';
    html +=
      '<button type="button" role="tab" aria-selected="' +
      (state.mode === "ai") +
      '" class="' +
      (state.mode === "ai" ? "on" : "") +
      (!modelEnabled ? " muted" : "") +
      '" data-a="orgMode:ai">AI 建议结构</button>';
    html += "</div>";

    if (state.mode === "builtin") {
      if (!state.templateEstimates) refreshTemplateEstimates(state, false);
      const est = state.templateEstimates;
      const recId = est?.recommendedId || "general-5";
      html += '<div class="org-tpl-grid">';
      for (const tpl of builtinList) {
        const on = state.selectedTemplateId === tpl.id;
        const tEst = est?.byId?.get(tpl.id);
        const isRec = tEst && tEst.matched > 0 && tpl.id === recId;
        html +=
          '<button type="button" class="org-tpl-card' +
          (on ? " sel" : "") +
          '" data-a="orgPickTpl:' +
          htmlEsc(tpl.id) +
          '">' +
          '<div class="org-tpl-head"><b>' +
          htmlEsc(tpl.name) +
          "</b>" +
          (isRec ? '<span class="org-badge org-badge-rec">推荐</span>' : "") +
          (tEst
            ? '<span class="org-badge org-badge-match">预计可匹配 ' +
              tEst.matched +
              "/" +
              tEst.total +
              "</span>"
            : "") +
          '<span class="org-badge">' +
          (tpl.folders?.length || 0) +
          " 个子目录</span></div>" +
          '<p class="small">' +
          htmlEsc(tpl.description || "") +
          "</p>" +
          '<div class="org-chips">' +
          (tpl.folders || [])
            .map((f) => '<span class="org-chip">' + htmlEsc(f.name) + "</span>")
            .join("") +
          "</div></button>";
      }
      html += "</div>";
      html +=
        '<p class="small org-hint">按需创建：仅创建实际分入文件的子目录，已存在的同语义目录自动复用，绝不产生空文件夹。</p>';
    } else if (state.mode === "custom") {
      html += '<div class="org-custom-bar"><span class="small">自定义模板保存在本机，最多 20 套。</span><button type="button" class="outline" data-a="orgCustomNew">＋ 新建模板</button></div>';
      if (state.customEditor) {
        const ed = state.customEditor;
        html += '<div class="org-custom-form">';
        html +=
          '<label for="orgCustomName">模板名称</label><input id="orgCustomName" maxlength="40" value="' +
          htmlEsc(ed.name) +
          '" placeholder="例如：市场活动归档模板">';
        html +=
          '<label for="orgCustomDesc">适用说明（可选）</label><input id="orgCustomDesc" maxlength="80" value="' +
          htmlEsc(ed.description) +
          '" placeholder="简要说明适用场景">';
        html +=
          '<label for="orgCustomFolders">编号子目录（每行一个，1 至 20 个）</label><textarea id="orgCustomFolders" rows="5" placeholder="01_方案与预算&#10;02_素材原稿&#10;03_定稿交付">' +
          htmlEsc(ed.foldersText) +
          "</textarea>";
        html +=
          '<div class="row org-custom-actions"><button type="button" class="outline" data-a="orgCustomCancel">取消编辑</button><button type="button" class="primary" data-a="orgCustomSave">保存模板</button></div>';
        html += "</div>";
      }
      if (!customList.length) {
        html += '<p class="small org-empty-note">暂无自定义模板，可点击上方「新建模板」创建，或从 AI 建议结构另存。</p>';
      } else {
        if (!state.templateEstimates) refreshTemplateEstimates(state, false);
        const est = state.templateEstimates;
        html += '<div class="org-tpl-grid">';
        for (const tpl of customList) {
          const on = state.selectedTemplateId === tpl.id;
          const tEst = est?.byId?.get(tpl.id);
          html +=
            '<div class="org-tpl-card' +
            (on ? " sel" : "") +
            '">' +
            '<div class="org-tpl-head"><button type="button" class="org-tpl-pick grow" data-a="orgPickTpl:' +
            htmlEsc(tpl.id) +
            '"><b>' +
            htmlEsc(tpl.name) +
            "</b></button>" +
            (tEst
              ? '<span class="org-badge org-badge-match">预计可匹配 ' +
                tEst.matched +
                "/" +
                tEst.total +
                "</span>"
              : "") +
            '<button type="button" class="outline sm" data-a="orgCustomEdit:' +
            htmlEsc(tpl.id) +
            '">编辑</button><button type="button" class="outline sm danger" data-a="orgCustomDel:' +
            htmlEsc(tpl.id) +
            '">删除</button></div>' +
            (tpl.description ? '<p class="small">' + htmlEsc(tpl.description) + "</p>" : "") +
            '<div class="org-chips">' +
            (tpl.folders || [])
              .map((f) => '<span class="org-chip">' + htmlEsc(f.name) + "</span>")
              .join("") +
            "</div></div>";
        }
        html += "</div>";
      }
    } else {
      // AI 建议结构
      if (!modelEnabled) {
        html +=
          '<div class="org-ai-disabled"><p class="small">当前未启用模型（模型处于关闭状态）。如需使用「AI 建议结构」，请先前往设置配置本机 Ollama、HTTPS API 或 CLI 模型。</p><button type="button" class="outline" data-a="orgGotoSettings">前往模型设置</button></div>';
      } else {
        html += '<div class="org-ai-box">';
        html +=
          '<p class="small">当前模型：<b>' +
          htmlEsc(host.providerLabel() || host.modelSettings().mode) +
          "</b>。生成前会先在本机展示脱敏外发预览，确认后才发送单次请求。</p>";
        html +=
          '<label class="check"><input type="checkbox" id="orgAiTreeContent" data-org-change="aiTreeContent"' +
          (state.aiIncludeContent ? " checked" : "") +
          ">本次包含正文与 OCR 摘录（默认关闭；单条限 300 字、整批限 6000 字，自动脱敏）</label>";
        html +=
          '<div class="row org-ai-btns"><button type="button" class="outline' +
          (state.aiBusy ? " is-busy" : "") +
          '" id="orgAiTreePreviewBtn" data-a="orgAiTreePreview"' +
          (state.aiBusy ? ' disabled aria-busy="true"' : "") +
          ">生成脱敏外发预览（零网络）</button>" +
          (state.aiBusy
            ? '<button type="button" class="outline danger" data-a="orgAiCancel">取消请求</button>'
            : "") +
          "</div>";

        if (state.aiStatus) {
          html += '<p class="small" role="status">' + htmlEsc(state.aiStatus) + "</p>";
        }
        if (state.aiError) {
          html += '<p class="org-err-banner" role="alert">' + htmlEsc(state.aiError) + "</p>";
        }

        if (state.aiTreePreview) {
          const pv = state.aiTreePreview;
          html += '<div class="org-ai-preview" id="orgAiTreePreviewCard">';
          html +=
            '<div class="org-ai-preview-head"><b>即将外发的脱敏数据预览</b><span class="small">共 ' +
            pv.itemCount +
            " 条元信息" +
            (pv.excerptCount ? ` · 含 ${pv.excerptCount} 条脱敏摘录（${pv.excerptChars} 字）` : " · 不含正文/OCR 摘录") +
            "</span></div>";
          html +=
            '<details class="org-json-details" open><summary>查看脱敏 JSON 载荷（不含本机路径与密钥）</summary><pre class="org-json-pre" id="orgAiTreeJson">' +
            htmlEsc(pv.payloadJson) +
            "</pre></details>";
          html +=
            '<div class="row org-ai-confirm-row"><button type="button" class="primary' +
            (state.aiBusy ? " is-busy" : "") +
            '" id="orgAiTreeConfirmBtn" data-a="orgAiTreeRun"' +
            (state.aiBusy ? ' disabled aria-busy="true"' : "") +
            ">确认外发并生成建议目录树</button></div>";
          html += "</div>";
        }

        if (Array.isArray(state.aiTreeFolders) && state.aiTreeFolders.length) {
          const existingFolders = host.folders().filter(
            (f) => f.p === state.projectIndex,
          );
          html += '<div class="org-ai-tree-editor" id="orgAiTreeEditor">';
          html +=
            '<div class="row org-tree-head"><b>可编辑 AI 建议目录树（' +
            state.aiTreeFolders.length +
            ' 个）</b><span class="grow"></span><button type="button" class="outline sm" data-a="orgAiTreeAdd">＋ 新增目录</button><button type="button" class="outline sm" data-a="orgAiTreeSaveTpl">另存为自定义模板</button></div>';
          html += '<div class="org-tree-rows">';
          state.aiTreeFolders.forEach((f, idx) => {
            html += '<div class="org-tree-row">';
            html +=
              '<input class="org-tree-name" maxlength="48" value="' +
              htmlEsc(f.name) +
              '" data-org-tree="name:' +
              idx +
              '" aria-label="目录名">';
            html +=
              '<input class="org-tree-short" maxlength="12" value="' +
              htmlEsc(f.shortLabel || "") +
              '" data-org-tree="shortLabel:' +
              idx +
              '" placeholder="简称" aria-label="目录简称">';
            html +=
              '<select class="org-tree-reuse" data-org-tree="reuse:' +
              idx +
              '" aria-label="复用已有目录"><option value="">新建子目录</option>' +
              existingFolders
                .map(
                  (ex) =>
                    '<option value="' +
                    ex.id +
                    '"' +
                    (f.reuseFolderId === ex.id ? " selected" : "") +
                    ">复用：" +
                    htmlEsc(ex.n) +
                    "</option>",
                )
                .join("") +
              "</select>";
            html += '<div class="org-tree-ops">';
            html +=
              '<button type="button" class="outline sm" data-a="orgAiTreeUp:' +
              idx +
              '"' +
              (idx === 0 ? " disabled" : "") +
              ">↑</button>";
            html +=
              '<button type="button" class="outline sm" data-a="orgAiTreeDown:' +
              idx +
              '"' +
              (idx === state.aiTreeFolders.length - 1 ? " disabled" : "") +
              ">↓</button>";
            html +=
              '<button type="button" class="outline sm danger" data-a="orgAiTreeDel:' +
              idx +
              '"' +
              (state.aiTreeFolders.length <= 1 ? " disabled" : "") +
              ">删</button>";
            html += "</div>";
            if (f.reason) {
              html += '<div class="org-tree-reason small">' + htmlEsc(f.reason) + "</div>";
            }
            html += "</div>";
          });
          html += "</div></div>";
        }
        html += "</div>";
      }
    }
    html += "</section>";

    // 3. 规范重命名设置
    const sampleLine = sampleRenamePreview(state);
    html += '<section class="org-sec">';
    html += '<h3 class="org-sec-title">规范重命名</h3>';
    html +=
      '<label class="check"><input type="checkbox" id="orgRenameFiles" data-org-change="renameFiles"' +
      (state.renameFiles ? " checked" : "") +
      ">同步规范展示标题与库内磁盘文件名（锁定扩展名，保持校验完整）</label>";
    if (sampleLine && state.renameFiles) {
      html += '<p class="small org-sample">样例预览：<code>' + htmlEsc(sampleLine) + "</code></p>";
    }
    html +=
      '<label class="check"><input type="checkbox" id="orgKeepComposite" data-org-change="keepComposite"' +
      (!state.renameCompositeFiles ? " checked" : "") +
      (!state.renameFiles ? " disabled" : "") +
      ">组合资料仅改标题、保留子附件原名</label>";
    html += "</section>";

    html += "</div>";

    const canProceed =
      !state.loadingPreview &&
      !state.aiBusy &&
      (state.includeSubfolders ? all > 0 : loose > 0) &&
      (state.mode !== "ai" || (Array.isArray(state.aiTreeFolders) && state.aiTreeFolders.length > 0)) &&
      (state.mode !== "custom" || customList.some((t) => t.id === state.selectedTemplateId));

    html += '<div class="row org-footer">';
    html += '<button type="button" class="outline" data-a="close">取消</button>';
    html += '<span class="grow"></span>';
    html +=
      '<button type="button" class="primary' +
      (state.loadingPreview ? " is-busy" : "") +
      '" id="orgNextStepBtn" data-a="orgToStep2"' +
      (canProceed ? "" : " disabled") +
      (state.loadingPreview ? ' aria-busy="true"' : "") +
      ">" +
      (state.loadingPreview ? "正在分析…" : "下一步：生成整理预览") +
      "</button>";
    html += "</div>";
    return html;
  }

  // P1-1 唯一共享筛选器：仅纳入离线未命中（level !== "good"）且未被用户手动排除的条目
  function getAiRecheckTargets(rows) {
    return (rows || []).filter((r) => r.level !== "good" && !r.manualUnchecked);
  }

  function renderStep2Html(state) {
    const plan = state.plan;
    const rows = plan?.items || [];
    const validation = validateReviewPlan(rows, host.items(), state.projectIndex);
    const modelEnabled = host.modelSettings()?.mode && host.modelSettings().mode !== "off";

    // P2-3 严格互斥统计：已归类 + 候选接近 + 待确认 + 已手动取消 === 全部
    const counts = {
      all: rows.length,
      good: rows.filter((r) => !r.manualUnchecked && r.level === "good").length,
      close: rows.filter((r) => !r.manualUnchecked && r.level === "close").length,
      none: rows.filter((r) => !r.manualUnchecked && r.level === "none").length,
      manualUnchecked: rows.filter((r) => !!r.manualUnchecked).length,
    };
    const missRows = getAiRecheckTargets(rows);
    const missIds = missRows.map((r) => r.id);
    const showLowHitBanner =
      rows.length > 0 &&
      missIds.length > 0 &&
      (missIds.length / rows.length > 0.3 || missIds.length >= 5);

    const visibleRows = rows.filter((r) => {
      if (state.filterTab === "good") return !r.manualUnchecked && r.level === "good";
      if (state.filterTab === "close") return !r.manualUnchecked && r.level === "close";
      if (state.filterTab === "none") return !r.manualUnchecked && r.level === "none";
      if (state.filterTab === "manualUnchecked") return !!r.manualUnchecked;
      return true;
    });

    const slots = plan?.slots || [];
    const existingOtherFolders = host.folders().filter(
      (f) =>
        f.p === state.projectIndex &&
        !slots.some((s) => s.existingFolderId === f.id),
    );

    const filterTabs = [
      ["all", "全部"],
      ["good", "已归类"],
      ["close", "候选接近"],
      ["none", "待确认"],
    ];
    if (counts.manualUnchecked > 0 || state.filterTab === "manualUnchecked") {
      filterTabs.push(["manualUnchecked", "已手动取消"]);
    }

    let html = '<div class="org-step2-top">';
    html += '<div class="org-filter-bar" role="tablist">';
    for (const [key, label] of filterTabs) {
      html +=
        '<button type="button" role="tab" aria-selected="' +
        (state.filterTab === key) +
        '" class="org-pill' +
        (state.filterTab === key ? " on" : "") +
        '" data-a="orgFilter:' +
        key +
        '">' +
        label +
        " (" +
        counts[key] +
        ")</button>";
    }
    html += "</div>";
    html += '<div class="org-ai-recheck-bar">';
    if (modelEnabled) {
      html +=
        '<button type="button" class="outline' +
        (state.aiClassifyBusy ? " is-busy" : "") +
        '" id="orgAiClassifyPreviewBtn" data-a="orgAiClassifyPreview"' +
        (state.aiClassifyBusy || !missIds.length ? " disabled" : "") +
        (state.aiClassifyBusy ? ' aria-busy="true"' : "") +
        ">仅对未命中项用 AI 复判 (" +
        missIds.length +
        ")</button>";
      if (state.aiClassifyBusy) {
        html +=
          '<button type="button" class="outline danger" data-a="orgAiCancel">取消</button>';
      }
    } else {
      html +=
        '<button type="button" class="outline" disabled title="请先在设置中配置模型">仅对未命中项用 AI 复判（未配模型）</button>';
    }
    html += "</div>";
    html += "</div>";

    html += '<div class="org-scroll" id="orgScroll">';

    if (state.aiClassifyStatus) {
      html += '<p class="small" role="status">' + htmlEsc(state.aiClassifyStatus) + "</p>";
    }
    if (state.aiClassifyError) {
      html += '<p class="org-err-banner" role="alert">' + htmlEsc(state.aiClassifyError) + "</p>";
    }
    if (state.aiClassifyWarnings.length) {
      html +=
        '<div class="org-warn-banner" id="orgAiWarnings">' +
        state.aiClassifyWarnings.map((w) => "<div>" + htmlEsc(w) + "</div>").join("") +
        "</div>";
    }

    if (showLowHitBanner && !state.aiClassifyPreview) {
      html += '<div class="org-lowhit-banner" id="orgLowHitBanner" role="status">';
      if (modelEnabled) {
        html +=
          '<div class="org-lowhit-text"><b>离线规则还有 ' +
          missIds.length +
          "/" +
          rows.length +
          ' 份资料待确认</b><span class="small">可用 AI 复判未命中项（外发前会先展示脱敏预览并经你确认），或返回切换更匹配的模板。</span></div>' +
          '<div class="row org-lowhit-actions"><button type="button" class="primary sm' +
          (state.aiClassifyBusy ? " is-busy" : "") +
          '" id="orgLowHitAiBtn" data-a="orgAiClassifyPreview"' +
          (state.aiClassifyBusy ? ' disabled aria-busy="true"' : "") +
          ">用 AI 复判未命中项 (" +
          missIds.length +
          ')</button><button type="button" class="outline sm" data-a="orgBackStep1">切换模板</button></div>';
      } else {
        html +=
          '<div class="org-lowhit-text"><b>离线规则还有 ' +
          missIds.length +
          "/" +
          rows.length +
          ' 份资料待确认</b><span class="small">可返回切换更匹配的模板、手动为条目指定目标目录，或在设置中配置模型启用 AI 复判。</span></div>' +
          '<div class="row org-lowhit-actions"><button type="button" class="outline sm" data-a="orgBackStep1">切换模板</button><button type="button" class="outline sm" data-a="orgGotoSettings">前往设置配置模型</button></div>';
      }
      html += "</div>";
    }

    if (state.aiClassifyPreview) {
      const pv = state.aiClassifyPreview;
      html += '<div class="org-ai-preview" id="orgAiClassifyPreviewCard">';
      html +=
        '<div class="org-ai-preview-head"><b>AI 复判外发脱敏预览</b><span class="small">共 ' +
        pv.itemCount +
        " 条 · 分 " +
        pv.batchCount +
        " 批发送" +
        (pv.excerptCount ? ` · 含 ${pv.excerptCount} 条脱敏摘录` : " · 不含正文/OCR 摘录") +
        "</span></div>";
      html +=
        '<label class="check"><input type="checkbox" data-org-change="aiClassifyContent"' +
        (state.aiClassifyIncludeContent ? " checked" : "") +
        ">包含正文与 OCR 摘录（更改后将刷新脱敏预览）</label>";
      html +=
        '<details class="org-json-details"><summary>查看首批脱敏 JSON 载荷</summary><pre class="org-json-pre">' +
        htmlEsc(pv.batches?.[0]?.payloadJson || "{}") +
        "</pre></details>";
      html +=
        '<div class="row org-ai-confirm-row"><button type="button" class="outline sm" data-a="orgAiClassifyDismiss">收起</button><button type="button" class="primary sm' +
        (state.aiClassifyBusy ? " is-busy" : "") +
        '" id="orgAiClassifyConfirmBtn" data-a="orgAiClassifyRun"' +
        (state.aiClassifyBusy ? ' disabled aria-busy="true"' : "") +
        ">确认外发并复判</button></div>";
      html += "</div>";
    }

    if (!visibleRows.length) {
      html += '<p class="small org-empty-note">当前筛选条件下没有资料条目。</p>';
    } else {
      html += '<div class="org-review-list">';
      for (const row of visibleRows) {
        const errs = validation.rowErrors.get(row.id) || [];
        const badgeCls =
          row.aiFallback
            ? "fallback"
            : row.level === "good"
              ? "good"
              : row.level === "close"
                ? "close"
                : "none";
        const badgeText =
          row.aiFallback
            ? "离线降级"
            : row.level === "good"
              ? "已归类"
              : row.level === "close"
                ? "候选接近"
                : "待确认";
        const curTargetVal = row.targetSlotId
          ? "slot:" + row.targetSlotId
          : "dir:" + (row.targetDir || 0);

        html +=
          '<article class="org-row' +
          (row.selected ? " selected" : "") +
          (errs.length ? " has-err" : "") +
          '" data-row-id="' +
          row.id +
          '">';

        // 行头：勾选 + 原位置/原名 + 置信徽章 + 依据
        html += '<div class="org-row-head">';
        html +=
          '<label class="org-row-check"><input type="checkbox" data-org-row="select:' +
          row.id +
          '"' +
          (row.selected ? " checked" : "") +
          '><span class="org-orig-title">' +
          htmlEsc(row.beforeTitle) +
          "</span></label>";
        html +=
          '<span class="org-conf-badge ' +
          badgeCls +
          '">' +
          badgeText +
          (row.level === "none" && !row.confidence
            ? " · 未命中"
            : row.confidence
              ? " · " + Math.round(row.confidence * 100) + "%"
              : "") +
          "</span>";
        html += "</div>";

        html +=
          '<div class="org-row-meta small">原位置：' +
          htmlEsc(host.pathName(row.beforeP, row.beforeDir) || state.projectName) +
          " · " +
          htmlEsc(row.why || "") +
          "</div>";

        // 候选接近 Top-2 快捷芯片
        if (row.level === "close" && Array.isArray(row.candidates) && row.candidates.length) {
          html += '<div class="org-top2-chips"><span class="small">快捷选择：</span>';
          for (const c of row.candidates.slice(0, 2)) {
            const val = c.existingFolderId !== null ? "dir:" + c.existingFolderId : "slot:" + c.slotId;
            html +=
              '<button type="button" class="org-chip-btn' +
              (curTargetVal === val ? " on" : "") +
              '" data-a="orgQuickPick:' +
              row.id +
              ":" +
              htmlEsc(val) +
              '">' +
              htmlEsc(c.name) +
              (c.willCreate ? " [新建]" : "") +
              "</button>";
          }
          html += "</div>";
        }

        // 编辑区：目标目录 + 新标题
        html += '<div class="org-row-grid">';
        html += '<div class="org-field"><span class="org-field-lbl">目标子目录</span><select data-org-row="target:' + row.id + '">';
        html +=
          '<option value="dir:' +
          (row.beforeDir || 0) +
          '"' +
          (curTargetVal === "dir:" + (row.beforeDir || 0) ? " selected" : "") +
          ">保持原位置（不移动）</option>";
        for (const s of slots) {
          const v = s.existingFolderId !== null ? "dir:" + s.existingFolderId : "slot:" + s.slotId;
          html +=
            '<option value="' +
            htmlEsc(v) +
            '"' +
            (curTargetVal === v ? " selected" : "") +
            ">" +
            htmlEsc(s.name) +
            (s.willCreate ? " [新建]" : " [已有]") +
            "</option>";
        }
        for (const ex of existingOtherFolders) {
          const v = "dir:" + ex.id;
          html +=
            '<option value="' +
            htmlEsc(v) +
            '"' +
            (curTargetVal === v ? " selected" : "") +
            ">" +
            htmlEsc(ex.n) +
            " [已有]</option>";
        }
        html += "</select></div>";

        html +=
          '<div class="org-field"><span class="org-field-lbl">新展示标题</span><input type="text" maxlength="100" value="' +
          htmlEsc(row.afterTitle) +
          '" data-org-row="title:' +
          row.id +
          '"' +
          (!row.selected ? " disabled" : "") +
          "></div>";
        html += "</div>";

        // 附件磁盘名编辑区（锁定扩展名）
        if (row.files && row.files.length) {
          html += '<div class="org-file-edits">';
          row.files.forEach((fp, fIdx) => {
            const locked = splitLockedExt(fp.beforeName);
            const curParts = splitLockedExt(fp.afterName);
            const stemVal =
              locked.ext && curParts.ext === locked.ext
                ? curParts.stem
                : locked.ext && fp.afterName.toLowerCase().endsWith(locked.ext)
                  ? fp.afterName.slice(0, -locked.ext.length)
                  : curParts.stem;
            html += '<div class="org-file-line">';
            html +=
              '<span class="org-file-orig small" title="' +
              htmlEsc(fp.beforeName) +
              '">' +
              htmlEsc(fp.beforeName) +
              " →</span>";
            if (fp.blockedByPending) {
              html += '<span class="small org-pending-tag">原件待核对，保持原文件名</span>';
            } else if (fp.blockedByLongExt) {
              html +=
                '<span class="small org-pending-tag">' +
                htmlEsc(fp.skipReason || "扩展名过长，已保留原文件名") +
                "</span>";
            } else if (!state.renameFiles || (row.isComposite && !state.renameCompositeFiles)) {
              html +=
                '<span class="small org-file-keep">' +
                htmlEsc(fp.beforeName) +
                "（保持原磁盘名）</span>";
            } else {
              html +=
                '<div class="org-stem-wrap"><input type="text" class="org-stem-input" value="' +
                htmlEsc(stemVal) +
                '" data-org-row="file:' +
                row.id +
                ":" +
                fIdx +
                '"' +
                (!row.selected ? " disabled" : "") +
                ' aria-label="新磁盘文件名">' +
                (locked.ext
                  ? '<span class="org-ext-lock" aria-label="锁定扩展名">' +
                    htmlEsc(locked.ext) +
                    "</span>"
                  : "") +
                "</div>";
            }
            html += "</div>";
          });
          html += "</div>";
        }

        if (errs.length) {
          html +=
            '<div class="org-row-errs" role="alert">' +
            errs.map((e) => "<div>" + htmlEsc(e) + "</div>").join("") +
            "</div>";
        }
        html += "</article>";
      }
      html += "</div>";
    }
    html += "</div>";

    // 底部实时摘要与提交按钮
    const selectedRows = rows.filter((r) => r.selected);
    const neededNewSlots = computeNeededNewFolders(plan, selectedRows);
    const renameFileCount = selectedRows.reduce(
      (sum, r) => sum + (r.files || []).filter((fp) => fp.willRename && fp.afterName !== fp.beforeName).length,
      0,
    );

    html += '<div class="org-summary-bar">';
    html +=
      '<div class="org-summary-text small">已选 <b>' +
      selectedRows.length +
      "</b> 条 · 新建 <b>" +
      neededNewSlots.length +
      "</b> 个目录 · 同步改名 <b>" +
      renameFileCount +
      "</b> 个附件" +
      (!validation.valid
        ? ' · <span class="org-err-inline">存在 ' + validation.totalErrors + " 处名称/冲突错误</span>"
        : "") +
      "</div>";
    html += '<div class="row org-footer-btns">';
    html += '<button type="button" class="outline" data-a="orgBackStep1">上一步</button>';
    html +=
      '<button type="button" class="primary' +
      (state.applying ? " is-busy" : "") +
      '" id="orgApplyBtn" data-a="orgApply"' +
      (!selectedRows.length || !validation.valid || state.applying || state.aiClassifyBusy
        ? " disabled"
        : "") +
      (state.applying ? ' aria-busy="true"' : "") +
      ">确认执行整理</button>";
    html += "</div></div>";

    return html;
  }

  function computeNeededNewFolders(plan, selectedRows) {
    const slotById = new Map((plan?.slots || []).map((s) => [s.slotId, s]));
    const needed = new Set();
    for (const r of selectedRows || []) {
      if (!r.targetSlotId) continue;
      let cur = slotById.get(r.targetSlotId);
      while (cur && cur.willCreate) {
        needed.add(cur.slotId);
        cur = cur.parentSlotId ? slotById.get(cur.parentSlotId) : null;
      }
    }
    return (plan?.slots || [])
      .filter((s) => needed.has(s.slotId))
      .map((s) => ({
        slotId: s.slotId,
        name: s.name,
        parentSlotId: s.parentSlotId ?? null,
        parentExistingFolderId:
          s.parentSlotId == null
            ? 0
            : (slotById.get(s.parentSlotId)?.existingFolderId ?? null),
      }));
  }

  function renderOrganizeWizard() {
    if (!orgState) return;
    const scrollEl = host.$("orgScroll");
    const prevScroll = scrollEl ? scrollEl.scrollTop : 0;

    const bodyHtml =
      '<div class="org-wizard">' +
      renderWizardStepsHeader(orgState.step) +
      (orgState.step === 1 ? renderStep1Html(orgState) : renderStep2Html(orgState)) +
      "</div>";

    host.openDialog("organize", "智能整理 · " + orgState.projectName, bodyHtml, true);
    const nextScroll = host.$("orgScroll");
    if (nextScroll && prevScroll) nextScroll.scrollTop = prevScroll;
    bindOrganizeInputs();
  }

  function bindOrganizeInputs() {
    const overlay = host.$("overlay");
    if (!overlay || !orgState) return;

    overlay.onchange = (e) => {
      if (!orgState) return;
      const el = e.target;
      const chg = el.dataset?.orgChange;
      if (chg === "project") {
        const nextP = Number(el.value);
        const projs = host.projects() || [];
        if (Number.isInteger(nextP) && projs[nextP]) {
          orgState.projectIndex = nextP;
          orgState.projectName = projs[nextP].n;
          const pLoose = projectLooseCount(nextP);
          const pAll = projectAllCount(nextP);
          orgState.includeSubfolders = pLoose === 0 && pAll > 0;
          invalidateAiTreePreview(orgState);
          invalidateAiClassifyPreview(orgState);
          orgState.aiTreeFolders = null;
          orgState.plan = null;
          refreshTemplateEstimates(orgState, true);
          renderOrganizeWizard();
        }
        return;
      }
      if (chg === "scope") {
        orgState.includeSubfolders = el.value === "all";
        invalidateAiTreePreview(orgState);
        invalidateAiClassifyPreview(orgState);
        refreshTemplateEstimates(orgState, true);
        renderOrganizeWizard();
        return;
      }
      if (chg === "renameFiles") {
        orgState.renameFiles = !!el.checked;
        invalidateAiClassifyPreview(orgState);
        renderOrganizeWizard();
        return;
      }
      if (chg === "keepComposite") {
        // 勾选「组合资料仅改标题、保留子附件原名」=> renameCompositeFiles = false
        orgState.renameCompositeFiles = !el.checked;
        invalidateAiClassifyPreview(orgState);
        renderOrganizeWizard();
        return;
      }
      if (chg === "aiTreeContent") {
        orgState.aiIncludeContent = !!el.checked;
        invalidateAiTreePreview(orgState);
        renderOrganizeWizard();
        return;
      }
      if (chg === "aiClassifyContent") {
        orgState.aiClassifyIncludeContent = !!el.checked;
        invalidateAiClassifyPreview(orgState);
        triggerAiClassifyPreview();
        return;
      }

      const treeBind = el.dataset?.orgTree;
      if (treeBind && orgState.aiTreeFolders) {
        const [field, idxStr] = treeBind.split(":");
        const item = orgState.aiTreeFolders[Number(idxStr)];
        if (item) {
          if (field === "reuse") {
            item.reuseFolderId = el.value ? Number(el.value) : null;
          } else {
            item[field] = el.value;
          }
        }
        return;
      }

      const rowBind = el.dataset?.orgRow;
      if (rowBind && orgState.plan) {
        const [kind, idStr, fIdxStr] = rowBind.split(":");
        const row = orgState.plan.items.find((x) => x.id === Number(idStr));
        if (!row) return;
        orgState.userEditedIds.add(row.id);
        if (kind === "select") {
          row.selected = !!el.checked;
          if (!row.selected && (row.initiallySelected || row.level === "good" || row.targetSlotId || row.targetDir !== row.beforeDir)) {
            row.manualUnchecked = true;
          } else if (row.selected) {
            row.manualUnchecked = false;
          }
          invalidateAiClassifyPreview(orgState);
          renderOrganizeWizard();
        } else if (kind === "target") {
          applyTargetSelection(row, el.value);
          invalidateAiClassifyPreview(orgState);
          renderOrganizeWizard();
        }
      }
    };

    overlay.oninput = (e) => {
      if (!orgState) return;
      const el = e.target;
      const treeBind = el.dataset?.orgTree;
      if (treeBind && orgState.aiTreeFolders) {
        const [field, idxStr] = treeBind.split(":");
        const item = orgState.aiTreeFolders[Number(idxStr)];
        if (item && field !== "reuse") item[field] = el.value;
        return;
      }
      const rowBind = el.dataset?.orgRow;
      if (!rowBind || !orgState.plan) return;
      const [kind, idStr, fIdxStr] = rowBind.split(":");
      const row = orgState.plan.items.find((x) => x.id === Number(idStr));
      if (!row) return;
      orgState.userEditedIds.add(row.id);
      if (kind === "title") {
        row.afterTitle = el.value;
        row.userEditedTitle = true;
        updateLiveValidationInPlace();
      } else if (kind === "file") {
        const fp = row.files?.[Number(fIdxStr)];
        if (!fp || fp.blockedByPending || fp.blockedByLongExt) return;
        const lockedExt = splitLockedExt(fp.beforeName).ext;
        fp.afterName = composeLockedFileName(el.value, lockedExt);
        fp.willRename = fp.afterName !== fp.beforeName;
        fp.userEdited = true;
        updateLiveValidationInPlace();
      }
    };
  }

  function applyTargetSelectionToRow(row, val, planSlots, allFolders, opts = {}) {
    const renameFiles = opts.renameFiles !== false;
    const renameCompositeFiles = opts.renameCompositeFiles !== false;
    let newShortLabel = "";

    if (val.startsWith("slot:")) {
      const slotId = val.slice(5);
      const slot = (planSlots || []).find((s) => s.slotId === slotId);
      row.targetSlotId = slotId;
      row.targetDir = 0;
      row.targetFolderName = slot ? slot.name : "";
      row.willCreateFolder = !!slot?.willCreate;
      row.selected = true;
      row.manualUnchecked = false;
      newShortLabel = slot?.shortLabel || deriveShortLabelClient(slot?.name || "");
    } else if (val.startsWith("dir:")) {
      const dirId = Number(val.slice(4));
      const slot = (planSlots || []).find((s) => s.existingFolderId === dirId);
      const folder = (allFolders || []).find((f) => f.id === dirId);
      row.targetSlotId = null;
      row.targetDir = dirId;
      row.targetFolderName = slot?.name || folder?.n || "";
      row.willCreateFolder = false;
      if (dirId !== row.beforeDir) {
        row.selected = true;
        row.manualUnchecked = false;
      }
      newShortLabel =
        slot?.shortLabel || (dirId > 0 ? deriveShortLabelClient(folder?.n || "") : "");
    } else {
      return row;
    }

    if (renameFiles) {
      if (!row.userEditedTitle && row.renameParts) {
        const nextTitle = buildStandardTitleClient({
          datePrefix: row.renameParts.datePrefix,
          categoryLabel: newShortLabel,
          coreName: row.renameParts.coreName,
          version: row.renameParts.version,
        });
        if (nextTitle) {
          row.afterTitle = nextTitle;
          row.renameParts.categoryLabel = newShortLabel;
        }
      }
      for (const fp of row.files || []) {
        if (
          fp.userEdited ||
          fp.blockedByPending ||
          fp.blockedByLongExt ||
          (row.isComposite && !renameCompositeFiles) ||
          !fp.renameParts
        ) {
          continue;
        }
        const lockedExt = splitLockedExt(fp.beforeName).ext;
        const nextName = buildStandardFileNameClient({
          datePrefix: fp.renameParts.datePrefix,
          categoryLabel: newShortLabel,
          coreName: fp.renameParts.coreName,
          version: fp.renameParts.version,
          ext: lockedExt,
          seqSuffix: fp.renameParts.baseSeq || "",
        });
        if (nextName) {
          fp.afterName = nextName;
          fp.willRename = nextName !== fp.beforeName;
          fp.renameParts.categoryLabel = newShortLabel;
        }
      }
    }
    return row;
  }

  function applyTargetSelection(row, val) {
    applyTargetSelectionToRow(row, val, orgState?.plan?.slots, host.folders(), {
      renameFiles: orgState?.renameFiles !== false,
      renameCompositeFiles: orgState?.renameCompositeFiles !== false,
    });
  }

  function updateLiveValidationInPlace() {
    if (!orgState || !orgState.plan) return;
    const rows = orgState.plan.items;
    const validation = validateReviewPlan(rows, host.items(), orgState.projectIndex);
    const applyBtn = host.$("orgApplyBtn");
    const selectedRows = rows.filter((r) => r.selected);
    if (applyBtn) {
      applyBtn.disabled =
        !selectedRows.length || !validation.valid || orgState.applying || orgState.aiClassifyBusy;
    }
    const overlay = host.$("overlay");
    if (!overlay) return;
    for (const card of overlay.querySelectorAll(".org-row[data-row-id]")) {
      const id = Number(card.dataset.rowId);
      const errs = validation.rowErrors.get(id) || [];
      card.classList.toggle("has-err", errs.length > 0);
      let box = card.querySelector(".org-row-errs");
      if (errs.length) {
        if (!box) {
          box = document.createElement("div");
          box.className = "org-row-errs";
          box.setAttribute("role", "alert");
          card.appendChild(box);
        }
        box.innerHTML = errs.map((e) => "<div>" + htmlEsc(e) + "</div>").join("");
      } else if (box) {
        box.remove();
      }
    }
    const summaryEl = overlay.querySelector(".org-summary-text");
    if (summaryEl) {
      const needed = computeNeededNewFolders(orgState.plan, selectedRows);
      const renameCount = selectedRows.reduce(
        (sum, r) => sum + (r.files || []).filter((fp) => fp.willRename && fp.afterName !== fp.beforeName).length,
        0,
      );
      summaryEl.innerHTML =
        "已选 <b>" +
        selectedRows.length +
        "</b> 条 · 新建 <b>" +
        needed.length +
        "</b> 个目录 · 同步改名 <b>" +
        renameCount +
        "</b> 个附件" +
        (!validation.valid
          ? ' · <span class="org-err-inline">存在 ' + validation.totalErrors + " 处名称/冲突错误</span>"
          : "");
    }
  }

  async function triggerAiTreePreview() {
    const state = orgState;
    if (!isAliveState(state) || state.aiBusy) return;
    const reqGen = (state.aiTreePreviewGen = (state.aiTreePreviewGen || 0) + 1);
    const projectIndex = state.projectIndex;
    const includeSubfolders = Boolean(state.includeSubfolders);
    const includeContent = Boolean(state.aiIncludeContent);
    state.aiTreePreview = null;
    state.aiBusy = true;
    state.aiTreePreviewing = true;
    state.aiError = "";
    state.aiStatus = "正在本机生成脱敏预览（零网络）…";
    renderOrganizeWizard();
    try {
      const pv = await host.modelCall("organizeAiTreePreview", {
        projectIndex,
        includeSubfolders,
        includeContent,
      });
      const stillValid =
        isAliveState(state) &&
        state.step === 1 &&
        state.mode === "ai" &&
        state.aiTreePreviewGen === reqGen &&
        state.projectIndex === projectIndex &&
        Boolean(state.includeSubfolders) === includeSubfolders &&
        Boolean(state.aiIncludeContent) === includeContent;
      if (!stillValid) return;
      state.aiTreePreview = {
        ...pv,
        _reqGen: reqGen,
        _projectIndex: projectIndex,
        _includeSubfolders: includeSubfolders,
        _includeContent: includeContent,
      };
      state.aiStatus = "脱敏预览已就绪，请核对后点击「确认外发并生成建议目录树」。";
    } catch (e) {
      if (!isAliveState(state) || state.aiTreePreviewGen !== reqGen) return;
      state.aiError = e.message || "生成脱敏预览失败";
      state.aiStatus = "";
    } finally {
      if (isAliveState(state) && state.aiTreePreviewGen === reqGen) {
        state.aiTreePreviewing = false;
        state.aiBusy = false;
        renderOrganizeWizard();
      }
    }
  }

  async function triggerAiTreeRun() {
    const state = orgState;
    if (!isAliveState(state) || state.aiBusy || !state.aiTreePreview) return;
    const pv = state.aiTreePreview;
    const previewMatches =
      pv._reqGen === state.aiTreePreviewGen &&
      state.projectIndex === pv._projectIndex &&
      Boolean(state.includeSubfolders) === Boolean(pv._includeSubfolders) &&
      Boolean(state.aiIncludeContent) === Boolean(pv._includeContent);
    if (!previewMatches) {
      invalidateAiTreePreview(state);
      state.aiError = "项目、范围或摘录选项已变化，请重新生成预览后再发送";
      renderOrganizeWizard();
      return;
    }
    state.aiBusy = true;
    state.aiError = "";
    state.aiStatus = "正在请求模型生成建议目录树…";
    renderOrganizeWizard();
    try {
      const res = await host.modelCall("organizeAiTreeRun", {
        confirmToken: pv.confirmToken,
        payloadDigest: pv.payloadDigest,
      });
      if (!isAliveState(state)) return;
      invalidateAiTreePreview(state);
      state.aiTreeFolders = (res.folders || []).map((f) => ({
        name: f.name,
        shortLabel: f.shortLabel,
        reuseFolderId: f.reuseFolderId ?? null,
        reason: f.reason || "",
      }));
      state.aiStatus = "已生成 " + state.aiTreeFolders.length + " 个建议子目录，可自由编辑或排序后再继续。";
    } catch (e) {
      if (!isAliveState(state)) return;
      invalidateAiTreePreview(state);
      state.aiError = (e.message || "模型请求失败") + "，可重试或切换回内置模板离线整理。";
      state.aiStatus = "";
    } finally {
      if (isAliveState(state)) {
        state.aiBusy = false;
        renderOrganizeWizard();
      }
    }
  }

  async function generateStep2Plan() {
    const state = orgState;
    if (!isAliveState(state) || state.loadingPreview) return;
    state.loadingPreview = true;
    state.aiError = "";
    renderOrganizeWizard();
    try {
      const meta = getActiveTemplateMeta(state);
      const arg = {
        projectIndex: state.projectIndex,
        includeSubfolders: state.includeSubfolders,
        renameFiles: state.renameFiles,
        renameCompositeFiles: state.renameCompositeFiles,
        templateId: meta.id,
        templateName: meta.name,
      };
      if (state.mode === "ai") {
        arg.templateFolders = (state.aiTreeFolders || []).map((f, idx) => ({
          code: String(idx + 1).padStart(2, "0"),
          name: String(f.name || "").trim(),
          shortLabel: String(f.shortLabel || "").trim(),
          reuseFolderId: f.reuseFolderId ?? null,
          keywords: [],
          auxKeywords: [],
          exts: [],
          kindHints: [],
        }));
      }
      const plan = await host.call("organizePreviewOffline", arg);
      if (!isAliveState(state)) return;
      for (const item of plan?.items || []) {
        item.initiallySelected = !!item.selected;
        item.manualUnchecked = false;
        item.userEditedTitle = false;
        for (const fp of item.files || []) fp.userEdited = false;
      }
      state.plan = plan;
      state.step = 2;
      state.filterTab = "all";
      state.userEditedIds = new Set();
      invalidateAiClassifyPreview(state);
      state.aiClassifyWarnings = [];
      state.aiClassifyError = "";
      state.aiClassifyStatus = "";
    } catch (e) {
      if (!isAliveState(state)) return;
      state.aiError = e.message || "生成整理预览失败";
    } finally {
      if (isAliveState(state)) {
        state.loadingPreview = false;
        renderOrganizeWizard();
      }
    }
  }

  async function triggerAiClassifyPreview() {
    const state = orgState;
    if (!isAliveState(state) || !state.plan || state.aiClassifyBusy) return;
    const targetIds = getAiRecheckTargets(state.plan.items).map((r) => r.id);
    if (!targetIds.length) {
      host.msg("当前没有需要 AI 复判的未命中条目");
      return;
    }
    const reqGen = (state.aiClassifyPreviewGen = (state.aiClassifyPreviewGen || 0) + 1);
    const projectIndex = state.projectIndex;
    const includeSubfolders = Boolean(state.includeSubfolders);
    const includeContent = Boolean(state.aiClassifyIncludeContent);
    state.aiClassifyPreview = null;
    state.aiClassifyBusy = true;
    state.aiClassifyPreviewing = true;
    state.aiClassifyError = "";
    state.aiClassifyStatus = "正在生成 AI 复判脱敏预览（零网络）…";
    renderOrganizeWizard();
    try {
      const arg = {
        projectIndex,
        targetItemIds: targetIds.slice(),
        includeSubfolders,
        includeContent,
        renameFiles: state.renameFiles,
        renameCompositeFiles: state.renameCompositeFiles,
      };
      if (state.mode === "ai") {
        arg.aiFolders = state.aiTreeFolders;
      } else {
        arg.templateId = getActiveTemplateMeta(state).id;
      }
      const pv = await host.modelCall("organizeAiClassifyPreview", arg);
      const liveIds = getAiRecheckTargets(state.plan?.items).map((r) => r.id);
      const stillValid =
        isAliveState(state) &&
        state.step === 2 &&
        state.aiClassifyPreviewGen === reqGen &&
        state.projectIndex === projectIndex &&
        Boolean(state.includeSubfolders) === includeSubfolders &&
        Boolean(state.aiClassifyIncludeContent) === includeContent &&
        sameIdList(liveIds, targetIds);
      if (!stillValid) return;
      state.aiClassifyPreview = {
        ...pv,
        _reqGen: reqGen,
        _targetIds: targetIds.slice(),
        _includeContent: includeContent,
        _projectIndex: projectIndex,
        _includeSubfolders: includeSubfolders,
      };
      state.aiClassifyStatus = "";
    } catch (e) {
      if (!isAliveState(state) || state.aiClassifyPreviewGen !== reqGen) return;
      state.aiClassifyError = e.message || "无法生成 AI 复判预览";
      state.aiClassifyStatus = "";
    } finally {
      if (isAliveState(state) && state.aiClassifyPreviewGen === reqGen) {
        state.aiClassifyPreviewing = false;
        state.aiClassifyBusy = false;
        renderOrganizeWizard();
      }
    }
  }

  async function triggerAiClassifyRun() {
    const state = orgState;
    if (!isAliveState(state) || !state.plan || !state.aiClassifyPreview || state.aiClassifyBusy) {
      return;
    }
    const pv = state.aiClassifyPreview;
    const liveIds = getAiRecheckTargets(state.plan.items).map((r) => r.id);
    const previewMatches =
      pv._reqGen === state.aiClassifyPreviewGen &&
      sameIdList(liveIds, pv._targetIds) &&
      Boolean(state.aiClassifyIncludeContent) === Boolean(pv._includeContent) &&
      state.projectIndex === pv._projectIndex &&
      Boolean(state.includeSubfolders) === Boolean(pv._includeSubfolders);
    if (!previewMatches) {
      invalidateAiClassifyPreview(state);
      state.aiClassifyError = "待复判清单或选项已变化，请重新生成预览后再发送";
      renderOrganizeWizard();
      return;
    }
    state.aiClassifyBusy = true;
    state.aiClassifyError = "";
    state.aiClassifyStatus = "正在串行调用模型复判未命中条目…";
    renderOrganizeWizard();
    try {
      const res = await host.modelCall("organizeAiClassifyRun", {
        confirmToken: pv.confirmToken,
        payloadDigest: pv.payloadDigest,
      });
      if (!isAliveState(state) || !state.plan) return;
      invalidateAiClassifyPreview(state);
      state.aiClassifyWarnings = Array.isArray(res.warnings) ? res.warnings : [];
      const mergedById = new Map((res.items || []).map((x) => [x.id, x]));
      state.plan.items = state.plan.items.map((existing) => {
        // 保留用户已手改的行
        if (state.userEditedIds.has(existing.id)) return existing;
        const next = mergedById.get(existing.id);
        if (!next) return existing;
        next.initiallySelected = !!next.selected;
        next.manualUnchecked = false;
        next.userEditedTitle = false;
        for (const fp of next.files || []) fp.userEdited = false;
        return next;
      });
      if (Array.isArray(res.slots) && res.slots.length) {
        state.plan.slots = res.slots;
      }
      state.aiClassifyStatus =
        `复判完成：成功 ${res.completedBatches}/${res.batchCount} 批` +
        (res.failedBatches ? `（${res.failedBatches} 批已降级回离线结果）` : "");
    } catch (e) {
      if (!isAliveState(state)) return;
      invalidateAiClassifyPreview(state);
      state.aiClassifyError =
        (e.message || "AI 复判失败") + "，已保留当前离线规则结果与手工修改。";
      state.aiClassifyStatus = "";
    } finally {
      if (isAliveState(state)) {
        state.aiClassifyBusy = false;
        renderOrganizeWizard();
      }
    }
  }

  async function executeAutoOrganize() {
    const state = orgState;
    if (!isAliveState(state) || !state.plan || state.applying) return;
    const rows = state.plan.items;
    const validation = validateReviewPlan(rows, host.items(), state.projectIndex);
    const selectedRows = rows.filter((r) => r.selected);
    if (!selectedRows.length || !validation.valid) return;

    state.applying = true;
    const meta = getActiveTemplateMeta(state);
    const foldersToCreate = computeNeededNewFolders(state.plan, selectedRows);
    const payload = {
      projectIndex: state.projectIndex,
      templateId: meta.id,
      templateName: meta.name,
      foldersToCreate,
      items: selectedRows.map((r) => ({
        id: r.id,
        moveRev: r.moveRev,
        targetP: r.targetP,
        targetDir: r.targetDir,
        targetSlotId: r.targetSlotId,
        afterTitle: String(r.afterTitle || "").trim(),
        files: (r.files || []).map((fp) => ({
          key: fp.key,
          afterName: fp.willRename ? fp.afterName : fp.beforeName,
        })),
      })),
    };

    const overlay = host.$("overlay");
    const guardEl = host.$("guard");
    if (overlay) overlay.inert = true;
    if (guardEl) {
      guardEl.innerHTML =
        '<div class="cover"><section class="dialog" role="status" aria-live="polite"><div class="org-progress-box"><b>正在执行智能整理…</b><p class="small" id="orgProgressText">正在核对原件与规范目录…</p></div></section></div>';
    }

    try {
      const res = await host.call("autoOrganizeApply", payload);
      if (!isAliveState(state)) {
        if (guardEl) guardEl.innerHTML = "";
        if (overlay) overlay.inert = false;
        return;
      }
      host.sync(res.db);
      resetOrganizeState();
      host.closeDialog();
      host.render();
      const batch = res.batch || res.db?.undo?.batch;
      const summary =
        `智能整理完成：已归类 ${res.movedCount} 条` +
        (res.renamedCount ? `，规范改名 ${res.renamedCount} 个附件` : "") +
        (res.createdFolders?.length ? `，新建 ${res.createdFolders.length} 个目录` : "");
      host.msg(summary, batch && "autoOrganizeUndo", (session) => {
        if (batch && batch === host.settings()?.undo?.batch) {
          return runAutoOrganizeUndo(session, batch);
        }
      });
    } catch (e) {
      if (guardEl) guardEl.innerHTML = "";
      if (overlay) overlay.inert = false;
      if (isAliveState(state)) {
        state.applying = false;
        state.aiClassifyError = "执行整理失败：" + (e.message || "请核对资料库状态");
        renderOrganizeWizard();
      } else {
        host.msg("执行整理失败：" + (e.message || ""));
      }
    } finally {
      if (guardEl && !orgState) guardEl.innerHTML = "";
      if (overlay && !orgState) overlay.inert = false;
    }
  }

  async function runAutoOrganizeUndo(
    session = host.accessToken(),
    batch = host.settings()?.undo?.batch,
  ) {
    if (!batch) {
      host.msg("暂无可撤销的智能整理批次");
      return;
    }
    const undoRec = host.settings()?.undo;
    const orgInfo = undoRec?.organize || {};
    const projName =
      (Number.isInteger(orgInfo.projectIndex) && host.projects?.()[orgInfo.projectIndex]?.n) ||
      orgInfo.projectName ||
      "";
    const guardEl = host.$("guard");
    if (guardEl) {
      guardEl.innerHTML =
        '<div class="cover"><section class="dialog" role="status">正在安全撤销' +
        (projName ? "项目「" + htmlEsc(projName) + "」的" : "") +
        "本次智能整理…</section></div>";
    }
    try {
      const res = await host.call("autoOrganizeUndo", { batch }, session);
      const changed = res.db?.rev !== host.settings()?.rev;
      if (res.db) host.sync(res.db);
      if (guardEl) guardEl.innerHTML = "";
      // 若当前正停留在被回收的目录内，自动回退到该项目根目录
      if (host.here() && !host.folders().some((f) => f.id === host.here())) { host.resetHere(); }
      host.render();
      if (changed && host.modal() === "search") host.lookup();
      const fb = formatUndoFeedback(res);
      host.msg(fb.summary);
      if (fb.hasDetails) {
        host.openDialog("undoReport", "撤销智能整理结果", renderUndoDetailsHtml(res));
      }
    } catch (e) {
      if (guardEl) guardEl.innerHTML = "";
      host.msg("撤销智能整理失败：" + (e.message || ""));
    }
  }

  async function saveCustomTemplateFromForm() {
    const state = orgState;
    if (!isAliveState(state) || !state.customEditor) return;
    const name = host.$("orgCustomName")?.value?.trim() || "";
    const description = host.$("orgCustomDesc")?.value?.trim() || "";
    const rawLines = (host.$("orgCustomFolders")?.value || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!name || !rawLines.length) {
      host.msg("请填写模板名称并至少输入 1 个子目录");
      return;
    }
    try {
      const saved = await host.call("organizeTemplatesSave", {
        id: state.customEditor.id || undefined,
        name,
        description,
        folders: rawLines.map((fn, idx) => ({
          code: String(idx + 1).padStart(2, "0"),
          name: fn,
        })),
      });
      if (!isAliveState(state)) return;
      const tplData = await host.call("organizeTemplatesList");
      if (!isAliveState(state)) return;
      state.templates = tplData;
      state.selectedTemplateId = saved.id;
      state.customEditor = null;
      renderOrganizeWizard();
      host.msg("自定义模板已保存");
    } catch (e) {
      if (!isAliveState(state)) return;
      host.msg("保存模板失败：" + (e.message || ""));
    }
  }

  async function saveAiTreeAsCustomTemplate() {
    const state = orgState;
    if (!isAliveState(state) || !Array.isArray(state.aiTreeFolders) || !state.aiTreeFolders.length) {
      return;
    }
    const name = (state.projectName + " · AI 结构").slice(0, 40);
    try {
      const saved = await host.call("organizeTemplatesSave", {
        name,
        description: "由 AI 建议结构另存",
        folders: state.aiTreeFolders.map((f, idx) => ({
          code: String(idx + 1).padStart(2, "0"),
          name: String(f.name || "").trim(),
          shortLabel: String(f.shortLabel || "").trim(),
        })),
      });
      if (!isAliveState(state)) return;
      const tplData = await host.call("organizeTemplatesList");
      if (!isAliveState(state)) return;
      state.templates = tplData;
      host.msg("已另存为自定义模板「" + saved.name + "」");
    } catch (e) {
      if (!isAliveState(state)) return;
      host.msg("另存模板失败：" + (e.message || ""));
    }
  }

  async function organizeAction(cmd, x, fullAction) {
    switch (cmd) {
      case "openAutoOrganize":
        return openAutoOrganizeWizard();
      case "openAutoOrganizeGlobal":
        return openAutoOrganizeWizard(undefined, { global: true });
      case "autoOrganizeUndo":
        return runAutoOrganizeUndo();
      case "orgMode":
        if (!orgState) return true;
        orgState.mode = x;
        invalidateAiTreePreview(orgState);
        invalidateAiClassifyPreview(orgState);
        if (x === "custom" && orgState.templates?.custom?.length) {
          if (!orgState.templates.custom.some((t) => t.id === orgState.selectedTemplateId)) {
            orgState.selectedTemplateId = orgState.templates.custom[0].id;
          }
        } else if (x === "builtin" && orgState.templates?.builtin?.length) {
          if (!orgState.templates.builtin.some((t) => t.id === orgState.selectedTemplateId)) {
            orgState.selectedTemplateId = orgState.templateEstimates?.recommendedId || orgState.templates.builtin[0].id;
          }
        }
        renderOrganizeWizard();
        return true;
      case "orgPickTpl":
        if (!orgState) return true;
        orgState.selectedTemplateId = x;
        orgState.userPickedTemplate = true;
        invalidateAiClassifyPreview(orgState);
        renderOrganizeWizard();
        return true;
      case "orgCustomNew":
        if (!orgState) return true;
        orgState.customEditor = { id: "", name: "", description: "", foldersText: "01_立项资料\n02_过程记录\n03_交付定稿" };
        renderOrganizeWizard();
        return true;
      case "orgCustomEdit": {
        if (!orgState) return true;
        const t = (orgState.templates?.custom || []).find((c) => c.id === x);
        if (!t) return true;
        orgState.customEditor = {
          id: t.id,
          name: t.name,
          description: t.description || "",
          foldersText: (t.folders || []).map((f) => f.name).join("\n"),
        };
        renderOrganizeWizard();
        return true;
      }
      case "orgCustomCancel":
        if (!orgState) return true;
        orgState.customEditor = null;
        renderOrganizeWizard();
        return true;
      case "orgCustomSave":
        await saveCustomTemplateFromForm();
        return true;
      case "orgCustomDel": {
        const state = orgState;
        if (!isAliveState(state)) return true;
        try {
          await host.call("organizeTemplatesDelete", { id: x });
          if (!isAliveState(state)) return true;
          const tplData = await host.call("organizeTemplatesList");
          if (!isAliveState(state)) return true;
          state.templates = tplData;
          if (state.selectedTemplateId === x) {
            state.selectedTemplateId =
              tplData.custom?.[0]?.id || tplData.builtin?.[0]?.id || "general-5";
          }
          renderOrganizeWizard();
          host.msg("已删除自定义模板");
        } catch (e) {
          if (!isAliveState(state)) return true;
          host.msg("删除模板失败：" + (e.message || ""));
        }
        return true;
      }
      case "orgGotoSettings":
        resetOrganizeState();
        host.closeDialog();
        host.go("settings");
        return true;
      case "orgAiTreePreview":
        await triggerAiTreePreview();
        return true;
      case "orgAiTreeRun":
        await triggerAiTreeRun();
        return true;
      case "orgAiCancel":
        try {
          await host.modelCall("cancel");
        } catch {}
        if (orgState) {
          invalidateAiTreePreview(orgState);
          invalidateAiClassifyPreview(orgState);
          orgState.aiBusy = false;
          orgState.aiClassifyBusy = false;
          orgState.aiStatus = "已取消模型请求";
          orgState.aiClassifyStatus = "已取消复判请求";
          renderOrganizeWizard();
        }
        return true;
      case "orgAiTreeAdd":
        if (!orgState?.aiTreeFolders) return true;
        if (orgState.aiTreeFolders.length >= 12) {
          host.msg("最多支持 12 个建议子目录");
          return true;
        }
        orgState.aiTreeFolders.push({
          name: String(orgState.aiTreeFolders.length + 1).padStart(2, "0") + "_新目录",
          shortLabel: "新目录",
          reuseFolderId: null,
          reason: "",
        });
        renderOrganizeWizard();
        return true;
      case "orgAiTreeDel": {
        if (!orgState?.aiTreeFolders || orgState.aiTreeFolders.length <= 1) return true;
        orgState.aiTreeFolders.splice(Number(x), 1);
        renderOrganizeWizard();
        return true;
      }
      case "orgAiTreeUp": {
        const idx = Number(x);
        if (!orgState?.aiTreeFolders || idx <= 0) return true;
        const arr = orgState.aiTreeFolders;
        [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
        renderOrganizeWizard();
        return true;
      }
      case "orgAiTreeDown": {
        const idx = Number(x);
        if (!orgState?.aiTreeFolders || idx >= orgState.aiTreeFolders.length - 1) return true;
        const arr = orgState.aiTreeFolders;
        [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
        renderOrganizeWizard();
        return true;
      }
      case "orgAiTreeSaveTpl":
        await saveAiTreeAsCustomTemplate();
        return true;
      case "orgToStep2":
        await generateStep2Plan();
        return true;
      case "orgBackStep1":
        if (!orgState) return true;
        orgState.step = 1;
        invalidateAiClassifyPreview(orgState);
        renderOrganizeWizard();
        return true;
      case "orgFilter":
        if (!orgState) return true;
        orgState.filterTab = x;
        renderOrganizeWizard();
        return true;
      case "orgQuickPick": {
        if (!orgState?.plan) return true;
        const parts = String(fullAction || "").split(":");
        const id = Number(parts[1]);
        const targetVal = parts.slice(2).join(":");
        const row = orgState.plan.items.find((r) => r.id === id);
        if (row) {
          orgState.userEditedIds.add(row.id);
          applyTargetSelection(row, targetVal);
          invalidateAiClassifyPreview(orgState);
          renderOrganizeWizard();
        }
        return true;
      }
      case "orgAiClassifyPreview":
        await triggerAiClassifyPreview();
        return true;
      case "orgAiClassifyDismiss":
        if (!orgState) return true;
        invalidateAiClassifyPreview(orgState);
        renderOrganizeWizard();
        return true;
      case "orgAiClassifyRun":
        await triggerAiClassifyRun();
        return true;
      case "orgApply":
        await executeAutoOrganize();
        return true;
      default:
        return false;
    }
  }

  function updateOrganizeProgress(text) {
    const el = host.$("orgProgressText");
    if (el && typeof text === "string") el.textContent = text;
  }

  if (typeof global !== "undefined") {
    global.organizeAction = organizeAction;
    global.cleanupOrganizeWizard = resetOrganizeState;
    global.runAutoOrganizeUndo = runAutoOrganizeUndo;
    global.updateOrganizeProgress = updateOrganizeProgress;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = Object.freeze({
      MAX_UTF8_FILENAME_BYTES,
      htmlEsc,
      splitLockedExt,
      composeLockedFileName,
      safeFileNameCheck,
      validateReviewPlan,
      formatUndoFeedback,
      renderUndoDetailsHtml,
      computeNeededNewFolders,
      estimateTemplateMatches,
      pickDefaultProjectIndex,
      applyTargetSelectionToRow,
      getAiRecheckTargets,
    });
  }
})(typeof window !== "undefined" ? window : globalThis);
