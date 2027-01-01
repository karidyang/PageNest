const pc = Number(desktop.win),
  device = { label: pc ? "Windows" : "Mac" },
  machine = () => device;
let accessToken,
  projects = [],
  folders = [],
  items = [],
  settings = {},
  here = 0,
  saving = false,
  setup,
  pick,
  libraryActionError = "",
  pendingLibErrorScroll = false,
  loading = new WeakMap();
const gb = (n) => (n / 1073741824).toFixed(1) + " GB";
const btn = (cmd, label, cls = "outline") =>
  '<button class="' +
  cls +
  '" data-a="' +
  esc(cmd) +
  '">' +
  esc(label) +
  "</button>";
const unwrap = (r) => {
  if (r.error) {
    const err = Error(r.error);
    if (typeof r.reason === "string") err.reason = r.reason;
    throw err;
  }
  return r.data;
};
let switching = false;
const call = async (cmd, arg, session = accessToken) => {
  if (session !== accessToken) throw Error("资料库会话已变化");
  if (switching) {
    if (cmd === "release") return;
    throw Error("正在切换资料库");
  }
  const result = await desktop.request(cmd, arg, session);
  if (session !== accessToken) throw Error("资料库会话已变化");
  // 只有主进程这条明确的预览应答代表整库禁读，传输异常或单件拒权没有这个含义。
  if (
    cmd === "preview" &&
    result.error === "索引已停用，不能读取附件预览" &&
    Object.keys(result).length === 1
  )
    throw Error(result.error, { cause: previewStopped });
  return unwrap(result);
};
async function switchLibrary(cmd, arg) {
  if (switching) return;
  if (modal === "capture") return msg("请先保存或取消当前收集");
  libraryActionError = "";
  pendingLibErrorScroll = false;
  switching = true;
  recycling = null;
  // 等真实交接结果再决定撤销提示的归属，原十秒计时不暂停。
  const frozen = timer?.recycle ? timer : null;
  const original = settings, token = accessToken, rev = settings.rev;
  if (frozen?.button) frozen.button.disabled = true;
  settingsView?.clear();
  settingsView = undefined;
  lookupToken++;
  clearTimeout(lookupTimer);
  if (modal === "search") {
    // 缺区页码同样来自旧库，不能等切换结果返回后才撤下。
    $("matches").innerHTML = "";
    $("indexState").innerHTML = "";
  }
  let reply;
  try {
    reply = await desktop.request(cmd, arg, accessToken);
  } catch {
    // 无法判明主进程是否已经激活新库时，不能让旧界面继续提交操作。
    throw Error("资料库切换结果未收到，请退出后重新打开核对");
  }
  switching = false;
  if (frozen && timer === frozen) {
    if (reply.data || (reply.error && reply.retainedSession !== token) || accessToken !== token || settings !== original || settings.rev !== rev ||
        !frozen.current?.() || !frozen.button?.isConnected || Date.now() >= frozen.expires) clearNotice();
    else frozen.button.disabled = false;
  }
  if (!reply.data && modal === "search") lookup();
  if (reply.error && frozen && timer === frozen && !frozen.button.disabled) {
    // 原记录仍有效时让失败原因与撤销按钮共存，不经通用报错替换整条提示。
    if (page === "settings") render();
    $("toast").prepend(reply.error + " · ");
    return;
  }
  if (reply.error) {
    if (modal === "setup" || page === "settings") {
      showLibraryError(reply.error);
      return;
    }
  }
  if (!reply.data && page === "settings") render();
  ready(unwrap(reply));
}
function revealSettingsLibError() {
  const err = $("settingsLibError");
  if (!err || modal) return;
  err.scrollIntoView?.({ block: "end", inline: "nearest" });
  const body = $("body");
  if (
    body &&
    typeof err.getBoundingClientRect === "function" &&
    typeof body.getBoundingClientRect === "function"
  ) {
    const er = err.getBoundingClientRect(),
      br = body.getBoundingClientRect();
    if (er.bottom > br.bottom - 12)
      body.scrollTop += Math.ceil(er.bottom - (br.bottom - 12)) + 4;
  }
}
function showLibraryError(text) {
  libraryActionError = String(text || "");
  if (modal === "setup" && typeof setupDialog === "function") {
    pendingLibErrorScroll = false;
    setupDialog();
    return;
  }
  if (page === "settings" && typeof render === "function") {
    pendingLibErrorScroll = true;
    render();
    revealSettingsLibError();
    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(() => revealSettingsLibError());
    return;
  }
  if (typeof openDialog === "function") {
    openDialog(
      "warning",
      "资料库操作失败",
      '<p class="liberr" role="alert">' + esc(libraryActionError) + "</p>" + btn("close", "知道了"),
    );
    return;
  }
  msg(libraryActionError);
}
let migrationToken;
desktop.migration((token, state) => {
  if (state === "running") {
    migrationToken = token;
    $("guard").innerHTML =
      '<div class="cover"><section class="dialog"><h2>正在核验迁移</h2><p>取消后保留现场，不自动回滚。</p><button class="outline" id="stopMigration">取消迁移</button></section></div>';
    $("stopMigration").onclick = () => desktop.cancelMigration(token);
  } else if (token === migrationToken) {
    if (state === "stopping") {
      $("stopMigration").disabled = true;
      $("stopMigration").textContent = "正在停止，请等待助手退出";
    } else {
      migrationToken = undefined;
      $("guard").innerHTML = "";
    }
  }
});
window.addEventListener("unhandledrejection", (e) => {
  msg(e.reason.message);
  e.preventDefault();
});
function sync(db) {
  // 撤销或换版后即使旧提示尚未到期，也不能把它留在新资料旁。
  if (timer?.recycle && db !== settings) clearNotice();
  settings = db;
  settingsView?.onSync();
  projects = db.projects;
  folders = db.folders;
  items = db.items;
  device.undo = db.undo;
  for (const r of items) {
    r.when = fmtTime(r.created);
    for (const f of r.files)
      if (isImg(f.name))
        f.url =
          "asset://" + f.key + "/image?token=" + accessToken + "&rev=" + db.rev;
  }
}
async function change(cmd, arg) {
  sync(await call(cmd, arg));
}
function persist() {
  if (settings.id)
    localStorage.setItem(
      settings.id,
      JSON.stringify({ page, here, mode, filter, rev, selected }),
    );
}
function ready(s) {
  if (!s || s.indexGeneration < indexGeneration) return;
  libraryActionError = "";
  pendingLibErrorScroll = false;
  if (!s.db) {
    setup = s;
    render();
    setupDialog();
    return;
  }
  // 旧对话框的关闭回调不能把释放票据或取消模型投给刚激活的库。
  switching = true;
  closeDialog();
  clearNotice();
  dragId = null;
  detailNotice();
  accessToken = s.accessToken;
  bindUpload();
  switching = false;
  indexGeneration = s.indexGeneration;
  sync(s.db);
  device.lib = {
    path: s.root,
    free: s.free == null ? null : gb(s.free),
  };
  let last = {};
  try {
    last = JSON.parse(localStorage.getItem(settings.id) || "{}") || {};
  } catch {
    msg("上次浏览位置无法读取，已回到首页");
  }
  page = last.page || "home";
  here = last.here || 0;
  mode = last.mode || "grid";
  filter = last.filter || "全部";
  rev = !!last.rev;
  selected = last.selected || 0;
  if ((!names[page] && !projects[projectId()]) || (here && !directory(here))) {
    page = "home";
    here = 0;
  }
  render(true);
  if (s.warnings.length)
    openDialog(
      "warning",
      "资料库核对结果",
      '<p class="detailtext">' +
        esc(s.warnings.join("\n")) +
        "</p>" +
        btn("close", "知道了"),
    );
}
function setupDialog() {
  const option = (k, info, label) =>
    '<button class="libopt ' +
    (!!pick === k ? "sel" : "") +
    '" data-a="' +
    (k ? "choose" : "default") +
    '"><span class="radio"></span><div class="grow"><b>' +
    label +
    "</b><small>" +
    (info
      ? esc(info.path) +
        (info.free == null ? " · 剩余空间未知" : " · 剩余 " + gb(info.free))
      : "需为可写的本地空文件夹，不会覆盖已有文件") +
    "</small></div></button>";
  openDialog(
    "setup",
    "创建" + device.label + "本机资料库",
    '<div class="setup-brand"><img class="setup-brand-mark" src="assets/svg/pagenest-logo-mark-fullbleed.svg" width="32" height="32" alt="" aria-hidden="true" draggable="false"><p class="small intro">请选择本地文件夹。资料和附件都保存在这里，不上传。</p></div>' +
      '<p class="small setup-index-note">创建后将在本机离线自动建立搜索索引，可随时在设置中清空并停建。</p>' +
      (setup.error
        ? '<p class="liberr">' +
          esc(setup.error) +
          "</p>" +
          btn("start", "重试")
        : "") +
      (libraryActionError
        ? '<p class="liberr" id="setupActionError" role="alert">' +
          esc(libraryActionError) +
          "</p>"
        : "") +
      option(false, setup, "~/拾页资料库（推荐）") +
      option(true, pick, "选择其他空目录…") +
      '<div class="row actions">' +
      btn("open", "打开已有库") +
      btn("recover", "恢复备份") +
      '<span class="grow"></span>' +
      btn("createLib", "创建资料库", "primary") +
      "</div>",
  );
}
let modelCache;
function train(id) {
  if (!id && modelCache?.db === settings) return modelCache.predict;
  const fail = () => ({
    level: "none",
    good: false,
    unavailable: true,
    why: "本机分类暂不可用，请手动选择位置或重试",
  });
  try {
    const fn = buildModel(id);
    const predict = (q) => {
      try {
        return fn(q);
      } catch {
        return fail();
      }
    };
    if (!id) modelCache = { db: settings, predict };
    return predict;
  } catch {
    return fail;
  }
}
async function applyPlan() {
  stopAnalysis();
  const moves = plan
    .filter((v) => v.to !== v.before)
    .map(({ r, to }) => {
      const [tp, th] = to.split("|").map(Number);
      return { id: r.id, fp: r.p, fh: r.dir, tp, th, rev: r.moveRev };
    });
  if (!moves.length || $("apply").disabled) return;
  $("overlay").inert = true;
  $("apply").disabled = true;
  try {
    const review = plan;
    const { db, count, errors } = await call("organize", moves);
    sync(db);
    render();
    if (plan !== review) {
      msg("已归档 " + count + " 条，失败 " + errors.length + " 条");
      return;
    }
    const summary =
      "已归档 " +
      count +
      " 条，失败 " +
      errors.length +
      " 条，未变更 " +
      (plan.length - moves.length) +
      " 条";
    if (!errors.length) {
      closeDialog();
      const batch = db.undo?.batch;
      msg(summary, count && "undo", (session) => {
        if (batch && batch === settings.undo?.batch)
          return undoAI(session, batch);
      });
      return;
    }
    plan.forEach((v, j) => {
      const err = errors.find((e) => e.id === v.r.id);
      if (!err) {
        v.to = v.before;
        $("choose" + j)
          ?.closest(".propose")
          .remove();
      } else
        $("choose" + j)
          .closest(".propose")
          .querySelector(".reason").textContent =
          err.message + "，请重新选择或重试";
    });
    $("overlay").querySelector(".batchhead").textContent = summary;
  } finally {
    $("overlay").inert = false;
    if ($("apply")) batchCount();
  }
}
async function undoAI(session = accessToken, batch = settings.undo?.batch) {
  const { db, count, errors } = await call("undo", { batch }, session);
  const changed = db.rev !== settings.rev;
  sync(db);
  render();
  // 撤销可与快捷搜索交错。底页重绘不更新搜索框，不能让旧片段等到下一轮。
  if (changed && modal === "search") lookup();
  msg(
    "已撤销 " +
      count +
      " 条" +
      (errors.length
        ? "，跳过 " +
          errors
            .map((e) => (get(e.id)?.title || "已删除") + " · " + e.message)
            .join("、")
        : ""),
  );
}
async function move(r, p, dir) {
  await change("move", { id: r.id, p, dir });
  closeDialog();
  render();
  msg("已移至 " + pathName(p, dir));
}
let recycling;
// 旧框即使重新打开也不能重投尚未核实的同一条记录。同步新快照后由新对象重新判断。
const recycleTargets = new WeakMap(), unverifiedMoves = new WeakSet();
function moveWarning(restore, error, keepFocus = false) {
  // 错误可能含正文或路径。只引用固定的可公开反馈，是否写入仍须靠资料回执确认。
  const reason = restore
    ? error === "索引已隔离，无法恢复，请核对资料库状态" ? error + "。" : ""
    : error === "资料预检未通过" || error === "登记尚未确认" ? error + "。" : "";
  const text = reason + (restore
    ? "恢复结果未确认。请重新打开本库，核对资料和回收站，勿重复操作。"
    : "回收结果未确认。请重新打开本库，核对资料、回收站和索引状态，勿重复回收。");
  // 等待撤销时用户可能已经移走焦点，此时只在原页报告，不抢键盘输入。
  if (keepFocus) {
    msg(text);
    timer.recycle = true;
    const toast = $("toast"), origin = document.activeElement;
    toast.classList.add("recycle");
    // 用户正在别处操作，短时消失会让键盘来不及回读。仅保留核对文字，绝不延长撤销。
    clearTimeout(timer.timeout);
    const dismiss = document.createElement("button");
    dismiss.className = "outline";
    dismiss.textContent = "关闭提示";
    dismiss.setAttribute("aria-description", text);
    dismiss.onclick = () => {
      if (!dismiss.isConnected) return;
      const back = document.activeElement === dismiss;
      clearNotice();
      if (back && !modal && origin.isConnected) origin.focus();
    };
    toast.append(dismiss);
    return;
  }
  // 背景提示在弹窗中不可达。保留原确认框，撤掉提交能力，按住回车也不能直接关掉错误。
  if (!restore && modal === "delete") {
    const footer = $("overlay").querySelector(".actions");
    footer.lastElementChild.disabled = true;
    footer.querySelector('[data-a="close"]').textContent = "关闭";
    footer.insertAdjacentHTML("beforebegin", '<p class="detailtext" id="moveWarning" role="alert" tabindex="-1"></p>');
  } else {
    openDialog("moveCheck", "请核对资料库",
      '<p class="detailtext" id="moveWarning" role="alert" tabindex="-1"></p>' + btn("close", "关闭"));
  }
  const warning = $("moveWarning");
  warning.textContent = text;
  for (const b of $("overlay").querySelectorAll('[data-a="close"]'))
    b.setAttribute("aria-describedby", warning.id);
  warning.focus();
}
async function recycle(r, cmd, session = accessToken) {
  if (unverifiedMoves.has(r)) return moveWarning(cmd === "restore");
  if (cmd === "del") {
    openDialog(
      "delete",
      "移入回收站？",
      '<p class="detailtext">' +
        esc(r.title) +
        " · 1 条资料，含 " +
        (r.files.length + r.removed.length) +
        " 个附件，可在回收站恢复。</p>" +
        footer("trashIt:" + r.id, "移入回收站"),
    );
    recycleTargets.set($("overlay").firstElementChild, r);
    return;
  }
  if ((r.p >= 0 && !projects[r.p]) || (r.dir && !directory(r.dir))) {
    working = r.id;
    openDialog(
      "recover",
      "原位置不可用，请选择恢复位置",
      '<select id="dest">' +
        options(-1) +
        "</select>" +
        footer("restoreTo", "恢复"),
    );
    return;
  }
  const owner = settings, version = owner.rev, screen = $("body").firstElementChild,
    dialog = $("overlay").firstElementChild, round = dialogRound, focus = document.activeElement;
  const { id, p, dir, deleted, moveRev } = r;
  unverifiedMoves.add(r);
  let db, error;
  try {
    db = await call("restore", { id, p, dir, deleted, moveRev }, session);
  } catch (failure) {
    error = failure?.message;
  }
  if (switching || session !== accessToken || owner !== settings || version !== owner.rev ||
      get(id) !== r || r.deleted !== deleted || r.moveRev !== moveRev) return;
  // 无弹窗时发起的撤销也可能跨过一次完整的打开和关闭，不能只看当前弹窗是否为空。
  const current = screen === $("body").firstElementChild && round === dialogRound &&
    dialog === $("overlay").firstElementChild && !timer;
  const row = Array.isArray(db?.items) && db.items.find(v => v?.id === id);
  if (db?.id !== owner.id || db.rev !== version + 1 || row?.deleted !== false ||
      row.moveRev !== moveRev + 1 || row.p !== p || row.dir !== dir) {
    if (current) moveWarning(true, error, !dialog && focus !== document.activeElement);
    return;
  }
  const returnFocus = current && document.activeElement === focus;
  sync(db);
  if (current) closeDialog();
  render(false, true);
  if (!current) return;
  msg("已恢复至 " + pathName(r.p, r.dir));
  timer.recycle = true;
  $("toast").classList.add("recycle");
  // 只在原焦点随旧控件一并消失时回访。设置、详情或筛选页可能没有恢复后的资料行。
  if (returnFocus && document.activeElement === document.body)
    ($("body").querySelector('[data-a="detail:' + id + '"]') ||
      $("head").querySelector('[data-a="search"]'))?.focus();
}
async function purge() {
  const s = await call("purge", purgeIds);
  sync(s.db);
  closeDialog();
  render();
  msg(s.warnings.join("、") || "已永久删除");
}
async function extra(cmd, x, fullAction, pointer) {
  const btnEl = pointer?.target?.closest?.("[data-a]");
  switch (cmd) {
    case "more":
      limit += 60;
      lookup();
      break;
    case "chooseFiles":
      $("upload").click();
      break;
    case "inboxAdd":
      capture(null, -1, "", [], 0, 3);
      break;
    case "choose":
      libraryActionError = "";
      pick = (await call("choose")) || pick;
      setupDialog();
      break;
    case "default":
      libraryActionError = "";
      pick = null;
      setupDialog();
      break;
    case "start":
    case "open":
    case "recover":
      if (typeof withButtonBusy === "function" && btnEl && (cmd === "open" || cmd === "recover")) {
        await withButtonBusy(
          btnEl,
          cmd === "recover" ? "正在恢复…" : "正在打开…",
          () => switchLibrary(cmd),
          { minMs: 220 },
        );
      } else {
        await switchLibrary(cmd);
      }
      break;
    case "createLib":
      await switchLibrary("create", !!pick);
      break;
    case "togglePrefill":
      await change("prefill");
      render();
      msg(settings.prefill ? "已开启入库预填" : "已关闭入库预填");
      break;
    case "rollbackCopy": {
      // 展示凭据只对当前设置页有效，回退本身仍由主进程核验原件和完整快照。
      const view = settingsView;
      if (!view?.available || !view.current()) return;
      try {
        await call(cmd);
      } finally {
        if (view.current()) render();
      }
      break;
    }
    case "backup": {
      libraryActionError = "";
      const runBackup = async () => {
        try {
          const s = await call(cmd);
          if (s) {
            msg(s);
            return true;
          }
          return false;
        } catch (e) {
          showLibraryError(e.message);
          return false;
        }
      };
      if (typeof withButtonBusy === "function" && btnEl) {
        await withButtonBusy(btnEl, "正在备份…", runBackup, {
          minMs: 220,
          doneText: "✓ 已备份",
          shouldShowDone: (ok) => ok === true,
          scheduleTimer: (fn, ms, onCancel) => (typeof settingsView !== "undefined" ? settingsView?.trackTimer?.(fn, ms, onCancel) ?? null : null),
          cancelTimer: (tid) => (typeof settingsView !== "undefined" ? settingsView?.cancelTimer?.(tid) : undefined),
        });
      } else {
        if (page === "settings") render();
        await runBackup();
      }
      break;
    }
    case "restoreTo": {
      const [p, dir] = destParts();
      await change("restore", { id: working, p, dir });
      go(p < 0 ? "inbox" : "p" + p, dir);
      break;
    }
    case "trashIt": {
      const id = +x, owner = settings, session = accessToken, before = get(id);
      const dialog = $("overlay").firstElementChild, version = owner.rev,
        screen = $("body").firstElementChild;
      if (!session || switching || modal !== "delete" || !dialog || !before || before.deleted ||
          recycleTargets.get(dialog) !== before || unverifiedMoves.has(before) ||
          recycling?.owner === owner) return;
      unverifiedMoves.add(before);
      const task = recycling = { owner };
      let reply;
      try {
        reply = await desktop.request("del", { id }, session);
      } catch {
        // 只收到停发通知也无法确认资料结果。失答不得自动重发或提供猜测的撤销。
      }
      if (recycling !== task) return;
      recycling = null;
      if (switching || session !== accessToken || settings !== owner ||
          version !== owner.rev || get(id) !== before) return;
      const sameDialog = modal === "delete" && $("overlay").firstElementChild === dialog &&
        screen === $("body").firstElementChild;
      const db = reply?.data;
      const r = Array.isArray(db?.items) && db.items.find(row => row?.id === id);
      if (reply?.error || !db || db.id !== owner.id || db.rev !== version + 1 ||
          !Number.isSafeInteger(r?.deleted) || r.deleted <= 0 || r.moveRev !== before.moveRev + 1 ||
          !Array.isArray(r.files) || !Array.isArray(r.removed)) {
        if (sameDialog) moveWarning(false, reply?.error);
        return;
      }
      const returnFocus = sameDialog && dialog.contains(document.activeElement);
      const stamp = reply.recycleCleanup;
      const warning = stamp?.state === "unconfirmed" && stamp.token === session &&
        stamp.id === id && stamp.rev === db.rev && Number.isSafeInteger(stamp.generation) &&
        stamp.generation > 0 && stamp.generation >= indexGeneration;
      // 回包先到或独立通知缺失时同样撤回旧视图，重复同代沿用原去重规则。
      if (warning) disableIndex(stamp);
      sync(db);
      if (sameDialog) closeDialog();
      render(false, true);
      if (!sameDialog) return;
      const { deleted, moveRev } = r;
      msg(
        (warning ? "1 条资料已移入回收站，含 " : "已回收 1 条资料，含 ") +
          (r.files.length + r.removed.length) + " 个附件" +
          (warning ? "。索引清理未确认，可能有残留。无需重复回收。" : ""),
        "restore:" + x,
        (session) => {
          const current = get(x);
          if (
            current?.deleted &&
            current.deleted === deleted &&
            current.moveRev === moveRev
          )
            return recycle(current, "restore", session);
        },
      );
      timer.recycle = true;
      timer.current = () => settings === db && settings.rev === version + 1 &&
        get(id) === r && r.deleted === deleted && r.moveRev === moveRev;
      $("toast").classList.add("recycle");
      if (warning) $("toast").insertAdjacentHTML("beforeend", btn("go:settings", "到设置核对"));
      // 先落在无动作的状态上，松开或继续按确认键都不会误撤销。再按一次 Tab 才到撤销。
      if (returnFocus && document.activeElement === document.body) {
        $("toast").tabIndex = -1;
        $("toast").focus({ preventScroll: true });
      }
      break;
    }
    case "reveal":
      if (x === "lib") {
        const runRevealLib = async () => {
          await call("revealLib");
          msg("已在" + (typeof fm === "function" ? fm() : "访达") + "中打开资料库目录");
          return true;
        };
        if (typeof withButtonBusy === "function" && btnEl) {
          await withButtonBusy(btnEl, "正在打开…", runRevealLib, {
            minMs: 220,
            doneText: "✓ 已打开",
            shouldShowDone: (ok) => ok === true,
            scheduleTimer: (fn, ms, onCancel) => (typeof settingsView !== "undefined" ? settingsView?.trackTimer?.(fn, ms, onCancel) ?? null : null),
            cancelTimer: (tid) => (typeof settingsView !== "undefined" ? settingsView?.cancelTimer?.(tid) : undefined),
          });
        } else {
          await runRevealLib();
        }
        break;
      }
      return openAttachment(x, cmd);
    case "openFile":
    case "export":
      return openAttachment(x, cmd);
    case "source":
      await call(cmd, x);
      break;
    case "relink":
      await call(cmd, x);
      showDetail(working, -1, 0, undefined, false, true);
      break;
    case "retry": {
      const result = await call(cmd, x);
      sync(result.db);
      showDetail(
        working,
        get(working).files.findIndex((f) => f.key === x),
        0,
        undefined,
        false,
        true,
      );
      if (result.warning) msg(result.warning);
      break;
    }
    case "reattach":
      await change(cmd, { id: working, key: x });
      showDetail(working, -1, 0, undefined, false, true);
      break;
    case "retryAI":
      modelCache = null;
      draftModel = train(working);
      draftHints();
      break;
    default:
      if (typeof organizeAction === "function") {
        return organizeAction(cmd, x, fullAction);
      }
      break;
  }
}
const opening = new WeakMap();
async function openAttachment(key, cmd) {
  const record = get(working), session = accessToken, rev = settings.rev;
  const status = $("fileError-" + key);
  if (modal !== "detail" || !status?.isConnected || !record?.files.some(f => f.key === key))
    return;
  // 同键在重开后可能对应全新的面板，旧请求的结果只属于当时的按钮。
  const request = {};
  opening.set(status, request);
  status.textContent = "";
  try {
    await call(cmd, key, session);
  } catch (error) {
    if (switching || session !== accessToken || rev !== settings.rev ||
        modal !== "detail" || get(working) !== record || !status.isConnected ||
        status !== $("fileError-" + key) || opening.get(status) !== request) return;
    // 系统异常可能附带本地路径，只呈现可直接指导操作的提示。
    const reason = error?.message;
    if (reason === "资料或文件状态已变化，请重新点开这条资料" || reason === "当前附件或权限已变化，请重新选择资料") {
      revokeIndexView();
      detailNotice(reason);
      return;
    }
    if (reason === "附件已变化，请重新检查后再打开" || reason === "附件已变化，请重新核对原件") {
      const body = $("file-" + key);
      body.replaceChildren();
      const retryBox = $("fileRetry-" + key);
      if (retryBox) retryBox.replaceChildren?.();
      for (const button of body.closest("details").querySelectorAll(".file-actions button"))
        button.disabled = true;
    }
    status.textContent = [
      "附件已变化，请重新检查后再打开",
      "附件已变化，请重新核对原件",
      "文件操作失败，请检查附件或目标位置",
      "另存位置已存在，拒绝覆盖",
      "无法打开文件，请检查默认应用或在文件管理器中显示",
      "请用可信软件另存为 DOCX 或 XLSX",
      "旧版文档请先转换",
      "为安全起见，该类型请在文件管理器中核对",
      "请等待当前任务结束",
    ].includes(reason) ? reason : "无法打开文件，请检查文件是否完整以及磁盘和访问权限。";
  }
}
function attachmentList(r) {
  return (
    r.files
      .map(
        (f, j) =>
          '<details class="attdetail" ' +
          (r.files.length === 1 ? "open" : "") +
          '><summary class="attach">' +
          i("clip") +
          '<span class="grow">' +
          (j + 1) +
          ". " +
          esc(f.name) +
          "</span><small>" +
          esc(extInfo(f.name).label) + " · " + kb(f.size) +
          "</small>" +
          i("down") +
          "</summary>" +
          (f.original !== f.name
            ? "<small>原名 " + esc(f.original) + "</small>"
            : "") +
          '<div class="row file-actions">' +
          btn("openFile:" + f.key, "用系统默认应用打开", "primary") +
          btn("reveal:" + f.key, "在" + fm() + "中显示") +
          btn("export:" + f.key, "另存为") +
          '</div><div class="file-error" role="status" aria-live="polite" aria-atomic="true" id="fileError-' +
          f.key + '"></div><div id="file-' + f.key + '">正在核对附件…</div>' +
          '<div class="file-retry" id="fileRetry-' + f.key + '"></div>' +
          (f.pending
            ? '<div class="movebox">已保存，原件待核对<br>' +
              esc(f.pending.source) +
              (f.pending.hold
                ? "<br>隔离位置（若存在，请先核对内容）<br>" +
                  esc(f.pending.hold)
                : "") +
              '<div class="row">' +
              btn(
                "source:" + f.key,
                f.pending.hold ? "定位待核对文件" : "定位来源",
              ) +
              btn("retry:" + f.key, "核对并重试移除") +
              "</div></div>"
            : "") +
          "</details>",
      )
      .join("") +
    r.removed
      .map(
        (f) =>
          '<p class="attach">已移除 · ' +
          esc(f.name) +
          (r.deleted ? "" : btn("reattach:" + f.key, "恢复附件")) +
          "</p>",
      )
      .join("")
  );
}
let previewGeneration = 0;
const stoppingHere = new Map();
let indexGeneration = -1;
let lastDisabled, retryAdvance;
// 重试确认可能晚于用户的新查询。只有这次非撤权的推进允许原请求继续核对。
function sameReadGeneration(generation) {
  return generation === indexGeneration ||
    (retryAdvance && retryAdvance.session === accessToken &&
      retryAdvance.from === generation && retryAdvance.to === indexGeneration);
}
let settingsView;
const previewStopped = Symbol();
const withdrawnPreviews = new WeakMap();
function disableIndex(stamp) {
  // 同库重开会更换会话，原地重建只推进代次。两者都要核对，重复事件也不能取消新任务。
  if (
    !stamp ||
    stamp.token !== accessToken ||
    !Number.isSafeInteger(stamp.generation) ||
    stamp.generation < indexGeneration ||
    (lastDisabled && lastDisabled.token === accessToken && lastDisabled.generation === stamp.generation)
  )
    return;
  // 控制答复先到时，同代首个禁读仍有效。只有已执行过的撤回可以去重。
  lastDisabled = { token: accessToken, generation: stamp.generation };
  retryAdvance = undefined;
  indexGeneration = stamp.generation;
  revokeIndexView();
  return true;
}
function detailNotice(message = "") {
  $("detailNotice").textContent = message;
  $("dismissDetailNotice").hidden = !message;
}
function revokeIndexView() {
  // 已发出的预览或检索响应可能晚于清空确认到达，先让旧视图与模型任务失效。
  previewGeneration++;
  lookupToken++;
  clearTimeout(lookupTimer);
  stopAnalysis();
  if (modal === "search") {
    if ($("indexState").contains?.(document.activeElement)) $("q").focus();
    $("indexState").innerHTML = "";
    lookup();
  }
  if (modal === "detail") {
    closeDialog();
    detailNotice("索引预览不可用，已关闭资料详情。请在设置中核对索引状态。");
  }
}
desktop.indexDisabled((stamp) => {
  const revoked = disableIndex(stamp);
  // 主动停建应答可能丢失，独立通知也须使仍在底页的设置重新核对登记。
  if (revoked && settingsView?.attached())
    refreshSettingsStatus();
});
const fileAccessMessages = {
  "library-not-initialized": {
    text: "这个资料库刚从其他配置打开，本机尚未完成接入初始化，请点击“重新检查文件”重试，或重新打开并确认此资料库。",
    retry: true,
  },
  "gesture-required": {
    text: "本次不是直接从资料列表点开的，为保护文件安全，操作按钮已暂时锁住，请点击“重新检查文件”启用。",
    retry: true,
  },
  "index-syncing": {
    text: "搜索索引正在同步，暂时无法检查和预览这个文件，请稍候点击“重新检查文件”。",
    retry: true,
  },
  "index-quarantined": {
    text: "本机索引已进入保护状态，为避免误读已锁住文件操作，请前往设置中的「隐私与索引缓存」查看详情。",
    retry: false,
  },
  "index-pending-clear": {
    text: "有尚未确认的清理操作，文件操作已暂停，请前往设置完成或取消清理。",
    retry: false,
  },
  "file-missing": {
    text: "资料库里找不到这个文件，可能已被移动或删除，可点击下方“重新定位”找回原文件。",
    retry: false,
    relink: true,
  },
  "file-modified": {
    text: "这个文件在外部被改动过，与保存时的记录不一致，已禁止打开和自动覆盖。请先在文件管理器中确认来源，如有需要请另建资料重新导入。",
    retry: false,
  },
  "file-unreadable": {
    text: "没有读取这个文件的权限，请检查磁盘连接或系统访问权限后再试。",
    retry: false,
  },
  "manifest-changed": {
    text: "资料库清单已被外部修改或损坏，请重新打开资料库或从备份核对恢复。",
    retry: false,
  },
  "lock-busy": {
    text: "另一个后台任务正在使用资料库，请稍候点击“重新检查文件”。",
    retry: true,
  },
  "view-changed": {
    text: "当前资料或窗口状态已变化，请点击“重新检查文件”或重新从列表点开。",
    retry: true,
  },
};
const defaultFileAccessMessage = {
  text: "暂时无法确认这个文件的状态，请检查资料库后重新点开这条资料。",
  retry: false,
};
const previewOnlyMessages = {
  "preview-indexing": {
    text: "索引仍在处理中，暂不显示应用内预览，可直接用系统默认应用打开原件。",
    retry: true,
  },
  "preview-encoding": {
    text: "该文件不是 UTF-8 编码或暂无可提取文字，暂不支持应用内预览和全文搜索，可直接用系统默认应用打开原件。",
    retry: false,
  },
  "preview-index-stale": {
    text: "原文件完整未改动，但本机索引记录待核对，暂不显示应用内预览，可直接用系统默认应用打开原件。如需恢复预览，请到设置的「隐私与索引缓存」点击“清空并重建”。",
    retry: false,
  },
};
function renderFileDenial(el, f, r, reason, showRetry) {
  const info = Object.hasOwn(fileAccessMessages, reason)
    ? fileAccessMessages[reason]
    : defaultFileAccessMessage;
  el.setAttribute?.("role", "status");
  if (info.relink && !r.deleted) {
    // 真实 DOM 中先设置 innerHTML 再设置 textContent 会清空子节点，故按宿主能力分支。
    if (typeof document !== "undefined" && typeof el.replaceChildren === "function") {
      const p = document.createElement("p");
      p.className = "small";
      p.textContent = info.text;
      el.replaceChildren(p);
      el.insertAdjacentHTML("beforeend", btn("relink:" + f.key, "重新定位"));
    } else {
      el.textContent = info.text;
      el.innerHTML = '<p class="small">' + esc(info.text) + "</p>" + btn("relink:" + f.key, "重新定位");
    }
  } else {
    el.textContent = info.text;
    if (typeof el.replaceChildren !== "function" && el.innerHTML) el.innerHTML = "";
  }
  showRetry(!!info.retry);
}
function loadAttachments(r, ordinary = false, access, duplicate = false) {
  // 延迟展开属于建卡时的会话，不能在 toggle 到达时借用新库对同名键的权限。
  const generation = previewGeneration,
    index = indexGeneration,
    search = lookupToken,
    detail = modal === "detail",
    token = accessToken,
    rev = settings.rev;
  for (const [position, f] of r.files.entries()) {
    const { key, hash } = f;
    const el = $("file-" + key);
    const showRetry = (visible) => {
      const box = $("fileRetry-" + key);
      if (!box || box.isConnected === false) return;
      box.innerHTML = visible && !r.deleted ? btn("checkOriginal:" + r.id, "重新检查文件") : "";
    };
    const load = async () => {
      const staleOwner = () =>
        switching ||
        generation !== previewGeneration ||
        panel.isConnected === false ||
        !sameReadGeneration(index) ||
        search !== lookupToken ||
        (detail &&
          (modal !== "detail" || working !== r.id || get(working) !== r)) ||
        r.files[position] !== f ||
        key !== f.key ||
        hash !== f.hash ||
        token !== accessToken ||
        rev !== settings.rev;
      const writable = () => el.isConnected && el === $("file-" + key);
      if (staleOwner() || !writable()) return;
      let mode;
      try {
        // 核准答复只属于本次点击创建的面板。明确禁读仍走原有撤回，
        // 绝不在 preview 拒绝之后补取原件许可或改读图片。
        if (access) {
          const choices = await access;
          if (staleOwner() || !writable()) return;
          const entry = Array.isArray(choices) ? choices.find(v => v?.key === key) : undefined;
          mode = entry?.mode;
          if (mode !== "preview" && mode !== "file-actions-only") {
            const reason = entry?.reason || (!Array.isArray(choices) ? choices?.reason : undefined);
            renderFileDenial(el, f, r, reason, showRetry);
            return;
          }
          if (mode === "file-actions-only") {
            for (const button of controls) button.disabled = false;
            showRetry(false);
            el.setAttribute?.("role", "status");
            el.textContent = "本地索引未就绪，暂不显示应用内预览，可直接用系统默认应用打开原件。";
            return;
          }
        }
        // 普通文件的示意图只使用清单字段。搜索结果、正文和图片仍需独立核权。
        const metadataOnly = ordinary && detail && !r.deleted && !isText(f.name) && !isImg(f.name);
        const t = metadataOnly ? undefined : await call("preview", { key: f.key, token, rev });
        if (staleOwner() || !writable()) return;
        if (mode === "preview" || (!ordinary && !r.deleted && detail && desktop.searchReady?.(key, token))) {
          for (const button of controls) button.disabled = false;
        }
        showRetry(false);
        el.innerHTML = isText(f.name)
          ? textView(f.name, t)
          : isImg(f.name)
            ? '<img class="full-image" src="' + esc(f.url) + '">'
            : fileCard(f.name, f.size) +
              '<p class="small">此类文件请用系统默认应用打开。</p>';
        const img = el.querySelector("img");
        if (img)
          img.onerror = () => {
            if (staleOwner() || !writable() || img !== el.querySelector("img"))
              return;
            panel.querySelector?.(".hitContext")?.remove();
            el.textContent = "当前图片无法内览，可使用系统打开";
          };
      } catch (e) {
        if (staleOwner()) return;
        if (!writable()) {
          // 逐件撤回只终止正文写入。仅原面板仍持有本轮替换的提示时，整库禁读仍有效。
          const marker = withdrawnPreviews.get(el);
          if (
            detail &&
            e.cause === previewStopped &&
            panel.isConnected &&
            marker &&
            marker === $("file-" + key)
          )
            revokeIndexView();
          return;
        }
        // 片段在预览容器外，替换卡片正文时也须撤回它。
        panel.querySelector?.(".hitContext")?.remove();
        showRetry(false);
        // 预览拒读可能先于停建通知。立即撤下同窗其他副本，但不能猜测主进程代次。
        if (e.cause === previewStopped) {
          el.innerHTML = '<p class="small">' + esc(e.message) + "</p>";
          if (detail) revokeIndexView();
          return;
        }
        const reason = e?.reason;
        if (Object.hasOwn(previewOnlyMessages, reason)) {
          const info = previewOnlyMessages[reason];
          // 仅普通详情已由 fileAccess 核准且主进程独立完成 guard.bytes 校验时启用原件三按钮；搜索未颁票时保持禁用。
          if (ordinary && mode === "preview" && !r.deleted) {
            for (const button of controls) button.disabled = false;
          }
          el.setAttribute?.("role", "status");
          el.textContent = info.text;
          if (typeof el.replaceChildren !== "function" && el.innerHTML) el.innerHTML = "";
          showRetry(!!info.retry && ordinary && !r.deleted);
          return;
        }
        for (const button of controls) button.disabled = true;
        renderFileDenial(el, f, r, reason, showRetry);
      }
    };
    const panel = el.closest("details");
    const controls = panel.querySelectorAll?.(".file-actions button") || [];
    for (const button of controls) button.disabled = true;
    if (duplicate) {
      el.setAttribute?.("role", "status");
      el.textContent = "这份文件已在资料库中，请先点击下方“重新检查文件”以启用打开和另存按钮。";
      showRetry(true);
      continue;
    }
    if (panel.open) load();
    else panel.addEventListener("toggle", load, { once: true });
  }
}
async function addFiles(fs) {
  const session = accessToken,
    box = $("files"),
    arr = Array.from(fs),
    progress = $("fileProgress"),
    issues = $("fileIssues");
  const stale = () =>
    switching || session !== accessToken || box !== $("files");
  if (!box || stale() || !arr.length) return;
  // 重叠批次共享这一轮的逐件错误。仅在上一轮全部结束后才因重试清空。
  if (!loading.get(box)) dismissFileIssues();
  progress.textContent = "正在检查附件";
  // 已关闭表单的异步检查不能阻塞新表单保存。
  loading.set(box, (loading.get(box) || 0) + 1);
  try {
    for (const file of arr) {
      let reason, temporary = false;
      try {
        if (stale()) return;
        const reply = await desktop.inspect(file, session);
        reason = reply.attachmentReason;
        if ("attachmentReason" in reply || "error" in reply) throw Error(reply.error);
        const inspected = reply.data;
        // 只有主侧明确给出空路径或临时文件回执，才允许读剪贴板内容。
        if (!inspected && inspected !== null) throw Error("校验失败");
        if (!inspected && stale()) return;
        temporary = inspected === null;
        const f = inspected || {
          name: file.name || "剪贴板.png",
          size: file.size,
          clip: true,
          bytes: new Uint8Array(await file.arrayBuffer()),
        };
        if (stale()) {
          if (f.ticket && session === accessToken)
            call("release", [f.ticket], session);
          return;
        }
        if (f.owner) {
          if (
            !working &&
            !draft.length &&
            !$("text").value &&
            !$("title").value &&
            !$("note").value &&
            !$("src").value &&
            !$("tags").value &&
            !$("summary").value &&
            // 同表单还有其他批次或拒绝说明时，不能用详情页替换整个表单。
            arr.length === 1 && loading.get(box) === 1 && !issues.textContent
          ) {
            closeDialog();
            showDetail(f.owner, -1, 0, undefined, true);
            return;
          }
          throw Error("已在资料库中，可直接移动资料");
        }
        if (temporary && (!f.size || f.bytes.length !== f.size)) throw Error("无法读取临时内容");
        temporary = false;
        if (f.source && draft.some((v) => v.source === f.source)) {
          call("release", [f.ticket]);
          throw Error("已添加，忽略重复来源");
        }
        if (isImg(f.name)) f.url = URL.createObjectURL(file);
        draft.push(f);
      } catch (e) {
        if (stale()) return;
        const name = String(file?.name || "").split(/[\\/]/).pop()
          .replace(/[\u0000-\u001f\u007f]/g, "") || "临时附件";
        const hint = fileIssue(reason, temporary, e?.message);
        const first = !issues.textContent;
        issues.textContent += (first ? "" : "\n") + name + " · " + hint;
        $("dismissFiles").hidden = false;
        if (first) issues.scrollIntoView?.({ block: "nearest" });
      }
    }
    if (stale()) return;
    attachments();
  } finally {
    const remaining = loading.get(box) - 1;
    loading.set(box, remaining);
    if (!remaining && !stale()) progress.textContent = "";
  }
}
function dismissFileIssues() {
  $("fileIssues").textContent = "";
  $("dismissFiles").hidden = true;
}
function fileIssue(reason, temporary, message) {
  if (reason === "inside-library")
    return "文件位于当前资料库内，请从库外的本地目录选择副本";
  if (reason === "library-marker")
    return "所在目录或上级目录存在资料库或备份标记，请从库外的本地目录选择副本";
  if (reason === "suspect-marker")
    return "所在目录或上级目录存在疑似资料库或备份标记，请从库外的本地目录选择副本";
  if (temporary) return "无法读取临时内容，请先另存至本地";
  if (message === "共享或同步位置可能传播删除，请另存到本地普通目录")
    return "文件位于共享或同步区域，请从本机普通目录选择文件";
  if (message === "无法确认本地磁盘，请另存到本地普通目录")
    return "无法确认本地磁盘，请从本机普通目录选择文件";
  // 系统错误或 IPC 异常可能夹带完整路径，只显示已知的固定提示。
  return [
    "已添加，忽略重复来源", "已在资料库中，可直接移动资料",
    "没有权限，请检查文件是否被占用", "没有访问权限", "文件正在使用",
    "未找到文件，请检查磁盘连接及原位置", "文件名不兼容，请先另存",
    "只支持普通本地文件，请先另存副本", "请先在原资料详情核对隔离文件",
    "不支持网络共享目录",
  ].includes(message) ? message : "附件校验失败，请检查文件位置和访问权限";
}
function importOptions(n) {
  const group = (cmd, label, choices, current) =>
    '<div class="seg ' +
    (cmd === "mode" ? "multimode" : "") +
    '" role="group" aria-label="' +
    label +
    '">' +
    choices
      .map(
        ([key, name]) =>
          '<button data-a="' +
          cmd +
          ":" +
          key +
          '" aria-pressed="' +
          (current === key) +
          '" class="' +
          (current === key ? "sel" : "") +
          '">' +
          name +
          "</button>",
      )
      .join("") +
    "</div>";
  $("importOptions").innerHTML =
    (isMulti()
      ? group(
          "mode",
          "多文件保存方式",
          [
            ["split", "分别保存"],
            ["combo", "合成一条组合资料"],
          ],
          multiMode,
        )
      : "") +
    (n
      ? group(
          "transfer",
          "原件处理方式",
          [
            ["copy", "复制到库"],
            ["move", "移动原件"],
          ],
          transfer,
        )
      : "");
}
function updateMove() {
  const fs = freshFiles(),
    n = fs.length,
    moving = transfer === "move",
    split = isMulti() && multiMode === "split";
  importOptions(n);
  const count = split ? perFile.length : 1;
  const target = (f) =>
    pathName(
      ...(split
        ? perFile
            .find((v) => v.f === f)
            .to.split("|")
            .map(Number)
        : destParts()),
    );
  const copies = draft.filter((f) => f.clip).length;
  const paths = [...new Set(draft.filter((f) => !f.key).map(target))];
  const route = paths.length > 1 ? paths.length + " 个目标位置" : paths[0];
  const details = draft
    .filter((f) => !f.key)
    .map((f) => esc(f.source || f.name) + " → " + esc(target(f)))
    .join("<br>");
  const how = working
    ? "更新"
    : split
      ? "分别保存"
      : isMulti()
        ? "合成"
        : "保存";
  const label = how + " " + count + " 条";
  $("moveNote").innerHTML = $("saveStatus")?.dataset.attachmentReview ? "" :
    (n
      ? '<div class="movebox ' +
        (moving ? "" : "copy-note") +
        '"><b>' +
        label +
        " · " +
        (moving
          ? "移动 " + n + " 个原件，原位置不再保留"
          : "复制 " + n + " 个文件，保留原件") +
        '</b><div class="routeLine" tabindex="0">保存至 ' +
        esc(route) +
        "</div>" +
        (n === 1 && !copies
          ? '<div class="origin" tabindex="0">来源 · ' +
            esc(fs[0].source) +
            "</div>"
          : '<details class="sources"><summary>核对 ' +
            (n + copies) +
            ' 份来源和完整目标路径</summary><div tabindex="0">' +
            details +
            "</div></details>") +
        "<small>本机资料库 · " +
        esc(device.lib.path) +
        "</small></div>"
      : "") +
    (copies
      ? "<small>" +
        (n ? "另存" : label + " · 保存") +
        "收到的副本 " +
        copies +
        " 份，不移除原件" +
        (n ? "" : " · " + esc(route)) +
        "</small>"
      : "");
  if ($("saveChecked")) $("saveChecked").disabled = !!draft.length;
  if (!$("saveStatus")?.dataset.attachmentReview) $("saveBtn").textContent = n
    ? label +
      " · " +
      (moving ? "移动 " + n + " 个原件" : "复制 " + n + " 个文件")
    : working
      ? "保存修改"
      : isMulti()
        ? label
        : "保存资料";
  document.querySelector(".form-capture .actions small").textContent =
    "仅保存在本机";
}
desktop.progress((s) => {
  if ($("progress")) $("progress").textContent = s;
  if (typeof updateOrganizeProgress === "function") updateOrganizeProgress(s);
});
// 逐条结论必须与原批次和旧回包同时吻合。总数、错误文字和附件次序都不能补齐缺项。
function checkedSaveReview(reply, count) {
  const exact = (v, ...keys) => v && typeof v === "object" && !Array.isArray(v) &&
    Reflect.ownKeys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
  const review = reply.saveReview;
  if (!exact(review, "phase", "states", "savedCount")) return;
  const { phase, states, savedCount } = review;
  if (!["save", "registration"].includes(phase) || !Number.isSafeInteger(savedCount) ||
      !Array.isArray(states) || states.length !== count || Reflect.ownKeys(states).length !== count + 1) return;
  let entered = count, saved = 0;
  while (entered && states[entered - 1] === "unprocessed") entered--;
  if (!entered) return;
  for (let j = 0; j < count; j++) {
    if (!Object.hasOwn(states, j)) return;
    if (j >= entered) continue;
    if (states[j] === "saved") saved++;
    else if (states[j] !== (phase === "save" && j === entered - 1 ? "unknown" : "failed")) return;
  }
  if (saved !== savedCount) return;
  if (phase === "registration" && saved) {
    const old = reply.saveOutcome;
    if (!exact(reply, "error", "saveReview", "saveOutcome") ||
        !exact(old, "state", "savedCount") || old.state !== "registrationPending" ||
        old.savedCount !== saved) return;
  } else if (!exact(reply, "error", "saveReview")) return;
  return review;
}
// 原因文案不能证明写入阶段。保护跟随本框，附件建议重画 moveNote 时仍须保留。
function saveProblem(box, session, reason, outcome, count, plain, routes, detail) {
  const shape = outcome && typeof outcome === "object" && !Array.isArray(outcome)
    ? Object.keys(outcome).sort().join(",") : "";
  const notStarted = shape === "state" && outcome.state === "notStarted";
  const pending = shape === "savedCount,state" && outcome.state === "registrationPending" &&
    Number.isSafeInteger(outcome.savedCount) && outcome.savedCount > 0 && outcome.savedCount <= count;
  const review = !pending && !notStarted && plain;
  const facts = pending ? "已确认保存 " + outcome.savedCount + " 条，登记结果未确认。" +
    (outcome.savedCount < count ? "其余条目的保存结果未确认。" : "") : "";
  const advice = notStarted ? "本次保存尚未开始。请核对原因后再保存。"
    : pending ? facts +
      "请勿重复保存。请复制草稿，核对资料和登记后再单独处理未保存的条目。"
    : "保存结果未确认。当前列表可能尚未更新，请勿直接重发。" +
      (review ? "请另行核对原笔记，确定未保存后再解除限制。如有新增附件，请先移除新增附件。"
        : "请复制草稿并逐项核对，关闭后仅单独处理确认未保存的条目。");
  if (!notStarted) {
    box.dataset.blocked = "1";
    $("saveBtn").disabled = true;
  }
  if (routes && !notStarted) {
    // 收尾未确认时可能已经入库。只展示回包给出的事实，不从原因文字推算结果。
    box.dataset.attachmentReview = "1";
    // 附件答复已锁定，继续提示回车确认会让用户误以为仍可提交。
    document.querySelector(".form-capture .actions small").textContent = "仅保存在本机";
    // 核对期间不能重投，改稿重画时也要保留状态，避免把旧的重试计划当成可执行操作。
    $("saveBtn").textContent = "待核对";
    // 让快捷键、答复焦点和 Tab 回访指向唯一的滚动区，避免整份明细与焦点提示重复播报。
    const heading = "核对明细共 " + routes.length + " 组";
    const guide = "请先复制草稿，再关闭收集框，重新打开资料库逐件核对资料和原件。请勿重复提交。";
    box.role = "region";
    box.tabIndex = 0;
    box.scrollTop = 0;
    $("moveNote").textContent = "";
    if (detail) {
      // 入库凭据不证明原件去向。沿用原框的锁定和焦点，只给一次核对指引。
      const labels = { saved: "已入库", failed: "处理失败，需核对", unknown: "结果待核对", unprocessed: "未处理" };
      const summary = "已入库 " + detail.savedCount + " 条（仅计已确认项）。" +
        (detail.phase === "registration" ? "登记结果未确认。" : "");
      box.ariaLabel = summary + heading + "。" + guide;
      box.innerHTML = '<div class="liberr">' + esc(summary) +
        '<strong>' + heading + '，见下方。</strong>' + guide +
        '<div class="detailtext">提交时的附件和目标位置<br>' +
        routes.map((files, j) => "第 " + (j + 1) + " 条 · " + labels[detail.states[j]] +
          "<br>" + files.join("<br>")).join("<br>") +
        "<br>本机资料库 · " + esc(device.lib.path) + "</div></div>";
      return box.focus();
    }
    // 旧原因可能要求先重开，草稿会丢失。只用结构化凭据报数，把原话与操作顺序分开。
    const summary = facts || "本次保存或登记结果仍待核对。";
    box.ariaLabel = summary + heading + "，可展开。" + guide;
    box.innerHTML = '<div class="liberr">' + esc(summary) + guide +
      '<details class="sources"><summary>提交时的附件和目标位置（共 ' + routes.length + ' 组）</summary><div>' +
      routes.flatMap((files, j) => files.map(f => "第 " + (j + 1) + " 条 · " + f)).join("<br>") +
      "<br>本机资料库 · " + esc(device.lib.path) + "</div></details>" +
      '<details><summary>详细说明（操作顺序以上方为准）</summary>' +
      '<div class="detailtext">' + esc(reason) + '</div></details></div>';
  } else {
    // 预检已结束，回车确认不再适用。标记随本次提示一起清空，避免影响下一次提交。
    const preflight = routes && notStarted;
    if (preflight)
      document.querySelector(".form-capture .actions small").textContent = "仅保存在本机";
    // 仅明确未开始的新笔记共用预检展示，结果未知时仍须人工核对。
    const errorClass = preflight ? "liberr attachment-preflight"
      : plain && notStarted ? "liberr note-preflight" : "liberr";
    box.innerHTML = '<div class="' + errorClass + '">' + esc(advice) + '<div class="detailtext">' +
      esc(reason) + '</div></div>' + (review
        ? '<button type="button" class="outline" id="saveChecked">我已另行核实本条未保存，允许再次保存</button>' : "");
  }
  if (review) {
    const button = $("saveChecked");
    button.onclick = () => {
      // 未知批次没有逐件凭据，单条核对不能放开整批重投。
      if (session !== accessToken || modal !== "capture" || switching || discarding ||
          saving || box !== $("saveStatus") || button !== $("saveChecked")) return;
      if (draft.length || loading.get($("files"))) return;
      delete box.dataset.blocked;
      $("saveBtn").disabled = false;
      box.textContent = "已按你的核对恢复保存，尚未重新提交。";
    };
  }
  box.focus();
}
async function save() {
  const box = $("saveStatus"), session = accessToken;
  if (modal !== "capture" || !box || !session || switching || discarding) return;
  if (box.dataset.blocked) return box.focus();
  if (saving || loading.get($("files"))) return msg("正在处理文件");
  const text = $("text").value,
    note = $("note").value,
    src = $("src").value,
    title = $("title").value.trim(),
    kind = $("kind").value;
  if (!text.trim() && !draft.length) return msg("写点内容或添加文件再保存");
  stopAnalysis();
  const split = isMulti() && multiMode === "split",
    rename = $("syncName")?.checked
      ? newDiskName(get(working), title).name
      : null;
  const groups = split
    ? perFile.map((v) => ({
        files: [v.f],
        title: title ? title + " · " + v.f.name : v.f.name,
        to: v.to,
      }))
    : [{ files: draft, title, to: $("dest").value }];
  const inputs = groups.map((g) => {
    const [p, dir] = g.to.split("|").map(Number);
    return {
      id: working,
      transfer,
      title: g.title,
      tags: $("tags").value.trim(),
      summary: $("summary").value.trim(),
      text,
      note,
      src,
      kind,
      p,
      dir,
      rename,
      files: g.files.map(({ key, ticket, bytes, name }) => ({
        key,
        ticket,
        bytes,
        name,
      })),
    };
  });
  // 草稿可继续编辑，核对时必须保留发出请求那一刻的来源和分组目标。
  const library = device.lib, libraryId = settings.id, root = library?.path;
  const routes = inputs.some(v => v.files.length) ? groups.map((g, j) => g.files.map((f) =>
    esc(f.source || f.name) + " → " + esc(pathName(inputs[j].p, inputs[j].dir))
  )) : null;
  const n = freshFiles().length,
    copies = draft.filter((f) => f.clip).length,
    moving = transfer === "move";
  saving = true;
  $("overlay").inert = true;
  $("guard").innerHTML =
    '<div class="cover"><section class="dialog"><h2>正在保存</h2><p id="progress">核对资料和可用空间…</p><button class="outline" id="stop">取消未提交的操作</button></section></div>';
  $("stop").onclick = () => desktop.cancel(session);
  box.dataset.waiting = "1";
  box.textContent = "";
  const current = () => box === $("saveStatus") && modal === "capture" &&
    session === accessToken && !switching &&
    library === device.lib && libraryId === settings.id && root === device.lib?.path;
  let reply, rejected;
  try {
    reply = await desktop.request("save", inputs, session);
  } catch (error) {
    rejected = typeof error?.message === "string" && error.message || "未收到保存答复";
  } finally {
    if (box === $("saveStatus") && modal === "capture") {
      delete box.dataset.waiting;
      saving = false;
      $("guard").innerHTML = "";
      $("overlay").inert = false;
      if (!current()) {
        box.dataset.blocked = "1";
        $("saveBtn").disabled = true;
      }
    }
  }
  if (!current()) return;
  const response = reply?.data, indexes = new Set();
  const unique = (v) => Number.isInteger(v?.index) && v.index >= 0 && v.index < inputs.length &&
    !indexes.has(v.index) && indexes.add(v.index);
  // 顶层错误与正常逐项回包分开处理，矛盾或残缺答复不能用来解锁。
  const top = !Array.isArray(reply) && typeof reply?.error === "string" && reply.error.trim() && !("data" in reply);
  // 矛盾的新字段不能借正常 data 或 notStarted 放开保存。旧回包仍按原约定处理。
  if (reply && typeof reply === "object" && "saveReview" in reply) {
    const detail = top && routes && libraryId && root && checkedSaveReview(reply, inputs.length);
    saveProblem(box, session, "未收到有效的逐条核对结果。", null, inputs.length, false, routes, detail);
    return;
  }
  if (!response || "error" in reply || "saveOutcome" in reply ||
      !Array.isArray(response.db?.items) || !Array.isArray(response.result) ||
      !Array.isArray(response.errors) ||
      !response.result.every(v => unique(v) && Array.isArray(v.errors) &&
        response.db.items.some(r => r?.id === v.id && Array.isArray(r.files))) ||
      !response.errors.every(v => unique(v) && typeof v.message === "string") ||
      (!response.errors.length && response.result.length !== inputs.length)) {
    saveProblem(box, session, rejected || typeof reply?.error === "string" && reply.error || "未收到有效保存答复",
      top ? reply.saveOutcome : null, inputs.length, !working && inputs.length === 1 && !inputs[0].files.length, routes);
    return;
  }
  const { db, result, errors } = response;
  sync(db);
  const made = result.map((v) => get(v.id)),
    pending = result.flatMap((v) => v.errors);
  const imported = result.flatMap((v) => inputs[v.index].files);
  const processed = imported.filter((f) => f.ticket).length,
    clips = imported.filter((f) => f.bytes).length;
  const left = made
    .flatMap((r) => r.files)
    .filter((f) => f.pending && !imported.some((g) => g.key === f.key)).length;
  const status =
    "已保存 " +
    made.length +
    " 条" +
    (processed
      ? moving
        ? " · 已移入 " + (processed - left) + " 个原件 · 未移除 " + left + " 个"
        : " · 已复制 " + processed + " 个文件 · 原件保留"
      : "") +
    (clips ? " · 已存副本 " + clips + " 份" : "");
  const summary = made
    .map((r) => r.title + " → " + pathName(r.p, r.dir))
    .join("\n");
  if (errors.length) {
    const failed = groups.filter(
      (g, index) => !result.some((v) => v.index === index),
    );
    if (split) {
      draft = failed.flatMap((g) => g.files);
      if (failed.length === 1) {
        $("dest").value = failed[0].to;
        pinned = true;
        $("title").value = failed[0].title;
      }
      attachments();
    }
    $("moveNote").insertAdjacentHTML(
      "afterbegin",
      '<div class="liberr">' +
        status +
        " · 待处理 " +
        failed.length +
        " 条（" +
        failed.flatMap((g) => g.files).filter((f) => !f.key).length +
        " 个文件）。" +
        '未提交的来源不移除，请核对后重试。<div class="detailtext">' +
        esc(
          [
            summary,
            ...pending,
            ...errors.map(
              (v) =>
                groups[v.index].files.map((f) => f.name).join("、") +
                " → " +
                pathName(...groups[v.index].to.split("|").map(Number)) +
                " · " +
                v.message,
            ),
          ].join("\n"),
        ) +
        "</div></div>",
    );
    $("saveBtn").textContent = "重试 · " + $("saveBtn").textContent;
    render();
    return;
  }
  const first = made[0];
  selected = first.id;
  go(first.p < 0 ? "inbox" : "p" + first.p, first.dir);
  document
    .querySelector('[data-id="' + selected + '"]')
    ?.scrollIntoView({ block: "nearest" });
  if (!n && !split && !pending.length)
    return msg(
      "已保存 1 条" +
        (copies ? " · 已存副本 " + copies + " 份" : "") +
        " · " +
        pathName(first.p, first.dir),
    );
  showSaved(
    made,
    pending.length
      ? "已保存，请核对原件"
      : n
        ? moving
          ? "移动完成"
          : "复制完成"
        : "分别保存完成",
    status,
    pending,
  );
}
function showSaved(rows, title, status, errors = [], split = false) {
  openDialog(
    "done",
    title,
    '<div class="movebox">' +
      esc(status) +
      "</div>" +
      (split ? splitUndoBar(rows[0]) : "") +
      (errors.length
        ? '<p class="detailtext">' + esc(errors.join("\n")) + "</p>"
        : "") +
      rows
        .map(
          (r) =>
            '<div class="row route"><span class="grow"><b>' +
            esc(r.title) +
            "</b><br><small>" +
            esc(pathName(r.p, r.dir)) +
            "</small></span>" +
            btn("detail:" + r.id, "查看资料") +
            "</div>" +
            (r.files.length > 1 ||
            (r.files[0]?.name !== r.title && r.files.length)
              ? '<ol class="saved-files">' +
                r.files.map((f) => "<li>" + esc(f.name) + "</li>").join("") +
                "</ol>"
              : ""),
        )
        .join("") +
      '<div class="row actions">' +
      btn("close", "完成", "primary") +
      "</div>",
  );
}
let mergeDraft = null;
function previewMerge() {
  if (!picks || picks.size < 2) return;
  const visible = new Map(items.map((r) => [r.id, r]));
  const rows = [...picks.keys()].map((id) => visible.get(id));
  if (rows.some((r) => !r || r.deleted)) return msg("资料已变化，请重新选择");
  mergeDraft = { ids: [...picks.keys()], rev: settings.rev };
  const first = rows[0],
    count = rows.reduce((n, r) => n + r.files.length, 0);
  const sections = rows
    .map(
      (r, j) =>
        "<details><summary><b>" +
        (j + 1) +
        " · " +
        esc(r.title) +
        "</b><span>" +
        r.files.length +
        " 个附件</span></summary>" +
        "<small>" +
        esc(pathName(r.p, r.dir)) +
        (r.fav ? " · 已收藏" : "") +
        '</small><p class="detailtext">' +
        esc(
          [r.text, ...r.files.map((f) => f.name)].filter(Boolean).join("\n"),
        ) +
        "</p></details>",
    )
    .join("");
  openDialog(
    "merge",
    "合并资料",
    '<p class="merge-count">' +
      rows.length +
      " 条资料 → 1 条组合资料 · 共 " +
      count +
      " 个附件</p>" +
      '<label for="mergeTitle">组合标题</label><input id="mergeTitle" maxlength="100">' +
      '<label for="dest">保存位置</label><select id="dest">' +
      options(first.p, first.dir) +
      "</select>" +
      '<div class="merge-rows">' +
      sections +
      "</div>" +
      '<p class="small">按上方顺序保留标题、正文和附件，备注、来源、标签与摘要按编号对应。任一条已收藏，组合也会收藏。</p>' +
      '<p class="small">原条目将由组合替代，原件不动。组合未修改时可撤销合并，恢复各条及原目录。</p>' +
      '<div role="alert" hidden></div>' +
      footer("confirmMerge", "确认合并"),
  );
  $("mergeTitle").value = (first.title + " 等 " + rows.length + " 条资料")
    .slice(0, 100)
    .replace(/[\uD800-\uDBFF]$/, "");
  $("mergeTitle").oninput = () =>
    (document.querySelector('[data-a="confirmMerge"]').disabled =
      !$("mergeTitle").value.trim());
}
function mergeUndoBar(r) {
  if (r.deleted || settings.splitHistory?.some((g) => g.original?.id === r.id))
    return "";
  const g = settings.mergeHistory?.find((g) => g.id === r.id);
  if (!g) return "";
  return (
    '<div class="split-undo merge-undo"><div class="row">' +
    i("undo") +
    '<div class="grow"><b>由 ' +
    g.originals.length +
    " 条资料合并</b><small>撤销后各条恢复到原目录，保留原始内容</small></div>" +
    btn("undoMerge:" + g.token, "撤销合并") +
    '</div><div role="alert" hidden></div></div>'
  );
}
async function runMerge(token) {
  if (saving || modal !== (token ? "detail" : "merge")) return;
  const [p, dir] = token ? [] : destParts();
  const input = token
    ? { token }
    : { ...mergeDraft, p, dir, title: $("mergeTitle").value.trim() };
  saving = true;
  $("overlay").inert = true;
  $("guard").innerHTML =
    '<div class="cover"><section class="dialog">正在核对资料与附件…</section></div>';
  try {
    const result = await call(token ? "undoMerge" : "merge", input);
    sync(result.db);
    selected = token ? result.ids[0] : result.id;
    const row = get(selected);
    go(row.p < 0 ? "inbox" : "p" + row.p, row.dir);
    if (token)
      showSaved(
        result.ids.map(get),
        "已撤销合并",
        "已恢复 " + result.ids.length + " 条资料及原目录",
      );
    else {
      showDetail(selected, -1, 0, undefined, false, true);
      msg("已合并为 1 条组合资料 · " + row.files.length + " 个附件");
    }
  } catch (error) {
    const alert = document.querySelector(
      token ? ".merge-undo [role=alert]" : ".form-merge [role=alert]",
    );
    if (!alert) throw error;
    alert.hidden = false;
    alert.className = "liberr merge-error";
    alert.textContent =
      (token ? "无法撤销合并，" : "合并失败，") + error.message;
    alert.scrollIntoView({ block: "nearest" });
  } finally {
    $("guard").innerHTML = "";
    $("overlay").inert = false;
    saving = false;
  }
}
function splitUndoBar(r) {
  const group = settings.splitHistory?.find((g) => g.ids.includes(r.id));
  if (!group) return "";
  if (group.ids.some((id) => !get(id)))
    return '<p class="small">该组部分资料已合并，请先撤销对应的合并。</p>';
  if (group.reason)
    return '<p class="small">无法撤销拆分，' + esc(group.reason) + "。</p>";
  return (
    '<div class="split-undo"><div class="row">' +
    i("undo") +
    '<div class="grow"><b>原组合 · ' +
    esc(group.original.title) +
    "</b><small>撤销后将本组 " +
    group.ids.length +
    " 条恢复为 1 条</small></div>" +
    btn("undoSplit:" + group.token, "撤销拆分") +
    '</div><div role="alert" hidden></div></div>'
  );
}
async function undoSplit(token) {
  if (saving || !["detail", "done"].includes(modal)) return;
  saving = true;
  $("overlay").inert = true;
  $("guard").innerHTML =
    '<div class="cover"><section class="dialog">正在核对拆分资料与附件…</section></div>';
  try {
    const { id, db } = await call("undoSplit", { token });
    sync(db);
    const r = get(id);
    selected = id;
    go(r.p < 0 ? "inbox" : "p" + r.p, r.dir);
    showDetail(id, -1, 0, undefined, false, true);
    msg("已撤销拆分，恢复 1 条组合资料 · " + r.files.length + " 个附件");
  } catch (e) {
    const error = document.querySelector(".split-undo [role=alert]");
    if (!error) throw e;
    error.hidden = false;
    error.className = "split-error";
    error.textContent = "无法撤销拆分：" + e.message + "。请核对本组资料。";
    error.scrollIntoView({ block: "nearest" });
  } finally {
    $("guard").innerHTML = "";
    $("overlay").inert = false;
    saving = false;
  }
}
function previewSplit(r) {
  if ([...r.files, ...r.removed].some((f) => f.pending))
    return msg("请先核对待处理原件，已移除附件可先恢复再核对");
  openDialog(
    "split",
    "拆分组合资料",
    '<div class="movebox copy-note">将 1 条资料拆为 ' +
      r.files.length +
      " 条 · " +
      esc(pathName(r.p, r.dir)) +
      "</div>" +
      '<p class="detailtext">' +
      esc(r.title) +
      '</p><ol class="saved-files">' +
      r.files.map((f) => "<li>" + esc(f.name) + "</li>").join("") +
      "</ol>" +
      "<p>每条保留正文、备注、来源、标签、摘要、收藏和创建时间。第一条沿用原标题并保留已移除附件的恢复入口，其余以文件名命名。</p>" +
      '<p class="small">原组合由这些条目替代。仅调整库内关联，不复制文件，不动外部原件。拆分按附件生成新条目，不会还原合并前的资料。本组未变更时可撤销拆分。</p>' +
      '<div class="row actions"><div class="grow"></div>' +
      btn("backDetail:" + r.id, "取消") +
      btn(
        "splitConfirm:" + r.id,
        "确认拆分为 " + r.files.length + " 条",
        "primary",
      ) +
      "</div>",
  );
}
async function confirmSplit(r) {
  if (saving || modal !== "split") return;
  saving = true;
  $("overlay").inert = true;
  $("guard").innerHTML =
    '<div class="cover"><section class="dialog">正在核对附件…</section></div>';
  try {
    const { ids, db } = await call("split", { id: r.id, rev: settings.rev });
    sync(db);
    selected = r.id;
    go(r.p < 0 ? "inbox" : "p" + r.p, r.dir);
    showSaved(
      ids.map((id) => get(id)),
      "拆分完成",
      "已拆分为 " + ids.length + " 条 · 每条 1 个附件 · 原文件未移动",
      [],
      true,
    );
  } finally {
    $("guard").innerHTML = "";
    $("overlay").inert = false;
    saving = false;
  }
}
let lookupToken = 0,
  lookupTimer,
  queryIssued = 0,
  queryApplied = 0;
const lookupDetails = new WeakMap();
// 只有原协议的空提示可以补查。它始终是不可用的读结果，不能据此保留详情或旧片段。
const updatingIndex = r => r?.reason === "index-updating" && r.working === true && Object.keys(r).length === 6 &&
  Number.isSafeInteger(r.requestGeneration) && r.requestGeneration > 0 &&
  r.currentGeneration === r.requestGeneration + 1 && r.currentGeneration <= 0x7fffffff &&
  Array.isArray(r.hits) && !r.hits.length && Array.isArray(r.errors) && !r.errors.length;
const blockedQuery = (r) => r.reason !== undefined || r.failed || r.paused || r.awaiting || r.residual;
// 计入数排除部分待核记录。只有本轮查询明确还有工作，才安排下一次检查。
const queryWorking = (r) => !blockedQuery(r) && r.working === true;
function validProgress(r) {
  return Number.isSafeInteger(r.done) && r.done >= 0 &&
    Number.isSafeInteger(r.total) && r.total >= 0 && Array.isArray(r.errors);
}
function indexProgress(r, when = "当前") {
  return "已计入 " + r.done + "/" + r.total +
    (r.errors.length && r.done ? "（可含失败或部分完成）" : "") +
    (queryWorking(r) ? " · 有任务排队或提取中" :
      r.done < r.total ? (r.working === false ? " · 仍有内容未计入，" + when + "无排队或提取任务" : " · 仍有内容未计入") : "");
}
// 普通解析失败、缺区和未命中都不表示原件已失效。
const invalidAttachments = new Set([
  "附件已变化，请重建",
  "附件缺失或权限变化",
  "权限或身份变化",
  "对象或权限变化，拒绝发布",
]);
function reviewDetail(view, result) {
  if (!result || blockedQuery(result)) return revokeIndexView();
  for (const { key, error, partial } of result.errors) {
    if (partial === true || !invalidAttachments.has(error)) continue;
    const card = view.cards.get(key);
    if (!card) continue;
    const { file, index, hash, body, panel } = card;
    if (
      view.record.files[index] !== file ||
      file.key !== key ||
      file.hash !== hash
    )
      continue;
    if (key === view.key) view.context.remove();
    if (
      !body?.isConnected ||
      body !== $("file-" + key) ||
      !panel?.contains(body)
    )
      continue;
    // 断开当时的预览容器，让进行中的读操作和延迟展开都不能再填入原文。
    const message = document.createElement("p");
    message.id = "file-" + key;
    message.className = "liberr";
    message.textContent = error;
    for (const button of panel.querySelectorAll?.(".file-actions button") || []) button.disabled = true;
    const retryBox = $("fileRetry-" + key);
    if (retryBox) retryBox.replaceChildren?.();
    body.replaceWith(message);
    withdrawnPreviews.set(body, message);
  }
}
function beginSearchRead(input) {
  // 同一输入框的轮询与点击可以交错。只按已采用的请求序号淘汰旧答复，重绘本身不能抵消后发拒权。
  const token = lookupToken,
    session = accessToken,
    generation = indexGeneration,
    rev = settings.rev,
    value = input.value,
    order = ++queryIssued;
  return (result) => {
    if (
      switching ||
      token !== lookupToken ||
      session !== accessToken ||
      !sameReadGeneration(generation) ||
      value !== input.value ||
      order < queryApplied
    )
      return false;
    // 只让仍占有输入框的最新请求接续，收藏等操作可能已经另发了新查。
    if (rev !== settings.rev) {
      if (modal === "search" && input === $("q") && order === queryIssued)
        lookup();
      return false;
    }
    // 拒绝、空答或缺少必要字段时撤销旧片段，不把异常当作一次成功空查。
    if (result && !blockedQuery(result) && (!validProgress(result) || !Array.isArray(result.hits)))
      result = undefined;
    if (modal === "detail") {
      // 同一详情可以同时展开多件。点击片段先被撤下时，其他卡片仍要接收失效通知。
      const view = lookupDetails.get(input);
      if (
        !view ||
        !(view.panel.isConnected ?? view.context.isConnected) ||
        working !== view.record.id ||
        get(working) !== view.record ||
        rev !== view.rev ||
        settings.rev !== view.rev
      )
        return false;
      queryApplied = order;
      reviewDetail(view, result);
      return false;
    }
    if (modal !== "search" || input !== $("q") || input.isConnected === false)
      return false;
    queryApplied = order;
    if (!result) {
      clearFailedSearch();
      renderMatches(value.trim().toLowerCase(), new Map(), "可继续搜索资料和附件名。");
      $("indexState").innerHTML =
        "搜索未完成，请重试。" + btn("retrySearch", "重试搜索");
      return false;
    }
    return true;
  };
}
function clearFailedSearch() {
  if ($("indexState").contains(document.activeElement) || $("matches").contains(document.activeElement))
    $("q").focus();
  // 点击回查可能与定时刷新同时在途，错误后两者的旧响应都不能回填。
  lookupToken++;
  clearTimeout(lookupTimer);
  $("indexState").innerHTML = "";
  $("matches").innerHTML = "";
  $("matches").setAttribute("aria-busy", "false");
}
function indexIssues(errors) {
  // 旧缓存只有固定的缺区提示。当前词没有命中，不能据此判定整件没有有效块。
  const list = Array.isArray(errors) ? errors : [];
  const partial = new Set();
  for (const e of list)
    if (
      e.partial === true ||
      (e.partial === undefined &&
        e.error === "部分完成，位置或区域缺失，请重试")
    )
      partial.add(e.key);
  // 只有当前未删除资料中的附件登记能说明类别。搜索与设置共用同一口径，
  // 不靠键前缀或错误文字判断，混合列表也保留已知附件的计数。
  const files = new Map();
  const fileMeta = new Map();
  if (list.length && Array.isArray(items))
    for (const row of items)
      if (!row.deleted && Array.isArray(row.files))
        row.files.forEach((file, fileIndex) => {
          if (typeof file.key === "string" && file.key) {
            files.set(file.key, file.name);
            fileMeta.set(file.key, {
              itemId: row.id,
              title: row.title || "",
              fileName: file.name,
              projectIndex: row.p,
              dir: row.dir || 0,
              fileIndex,
            });
          }
        });
  const groups = {
    anomalies: [],
    partial: [],
    limitExceeded: [],
    filenameOnly: [],
  };
  let filePartial = 0,
    fileCheck = 0,
    fileLimit = 0,
    fileNameOnly = 0,
    otherPartial = 0,
    otherCheck = 0,
    otherLimit = 0,
    otherNameOnly = 0,
    interrupted = 0,
    unchecked = 0,
    timedOut = 0,
    unfinished = 0;
  for (const e of list) {
    const isPart = partial.has(e.key);
    const cat = classifyIndexError(e, isPart);
    groups[cat].push(e);
    // 中断仅说明更新未完成。不能反推旧代可读，也不能因为旧错误或待核就判断没有索引。
    if (e.refreshInterrupted === true) interrupted++;
    // 设置只展示汇总。仅按本轮固定回包保留未更新原因，避免再算进普通待核项。
    else if (
      e.error === "本次刷新未通过原件核验，索引未更新。请核对原件和读取权限。" ||
      e.error === "这个文件未能读取或已被改动，搜索索引未更新，请检查原文件和访问权限。"
    )
      unchecked++;
    else if (e.error === "本次刷新解析超时，索引未更新。") timedOut++;
    else if (e.error === "本次刷新未完成，索引未更新。") unfinished++;
    else if (files.has(e.key)) {
      if (cat === "partial") filePartial++;
      else if (cat === "filenameOnly") fileNameOnly++;
      else if (cat === "limitExceeded") fileLimit++;
      else fileCheck++;
    } else if (cat === "partial") otherPartial++;
    else if (cat === "filenameOnly") otherNameOnly++;
    else if (cat === "limitExceeded") otherLimit++;
    else otherCheck++;
  }
  const hasPrevFileCount = fileCheck > 0 || filePartial > 0;
  const summary = [
    interrupted && "本次刷新中断，" + interrupted + " 项未更新",
    unchecked && "有 " + unchecked + " 个文件未能读取或已被改动，搜索索引未更新",
    timedOut && "本次刷新 " + timedOut + " 项解析超时，索引未更新",
    unfinished && "本次刷新 " + unfinished + " 项未完成，索引未更新",
    fileCheck && fileCheck + " 个附件需核对",
    filePartial && filePartial + " 个附件部分完成",
    fileLimit && (hasPrevFileCount ? fileLimit + " 个超出解析上限" : fileLimit + " 个附件超出解析上限"),
    fileNameOnly &&
      (hasPrevFileCount || fileLimit > 0
        ? fileNameOnly + " 个仅按文件名索引"
        : fileNameOnly + " 个附件仅按文件名索引"),
    otherCheck && otherCheck + " 项需核对",
    otherPartial && otherPartial + " 项部分完成",
    otherLimit && otherLimit + " 项超出解析上限",
    otherNameOnly && otherNameOnly + " 项仅按文件名索引",
  ]
    .filter(Boolean)
    .join(" · ");
  const counts = {
    anomalies: groups.anomalies.length,
    partial: groups.partial.length,
    limitExceeded: groups.limitExceeded.length,
    filenameOnly: groups.filenameOnly.length,
  };
  const hasRealAnomaly =
    counts.anomalies > 0 || counts.partial > 0 || counts.limitExceeded > 0;
  return { partial, summary, files, fileMeta, groups, counts, hasRealAnomaly };
}
const LIMIT_EXCEEDED_EXACT = new Set([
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
]);
function classifyIndexError(e, isPartial) {
  if (isPartial) return "partial";
  if (e?.refreshInterrupted === true) return "anomalies";
  const err = String(e?.error || "").trim();
  if (
    /^仅可按文件名搜索，请用可信软件另存为 (?:DOCX|XLSX)$/.test(err) ||
    err === "暂不支持该格式" ||
    err === "未识别到文字"
  ) {
    return "filenameOnly";
  }
  if (LIMIT_EXCEEDED_EXACT.has(err)) {
    return "limitExceeded";
  }
  return "anomalies";
}
const validPdfPage = (n) => Number.isInteger(n) && n >= 1 && n <= 100;
// 仅在展示时补办法。精确匹配可避免重复追加，也不把重名误判成单项过大。
const extractionHints = new Map([
  ["超过正文上限 1500000 单元", "（含位置信息，按 UTF-16 计）。请按章节或行拆分另存。"],
  ["超过段落或单元格上限 50000", "。请将长文按章节、表格按行拆成多个文件。"],
  ["超过 256 张工作表上限", "。请将工作表分批另存为多个工作簿。"],
  ["超过解压条目上限 3000", "。请把内容和插图分成多个文件另存。"],
  ["超过解压总量上限 64000000 字节", "。请按章节或工作表拆分，分别另存。"],
  ["重复 XML 或超过解压单项上限 16000000 字节", "。请用可信的本地软件另存为新副本，仍有此提示时按段落或行拆分。"],
  ["超过解压 XML 累计上限 32000000 字节", "。请将工作表分批另存为多个工作簿。"],
]);
function issueReason(e, partial, name) {
  if (e.refreshInterrupted === true)
    return "本次刷新中断，未更新。原索引能否使用仍需核对。";
  let reason = e.error;
  if (reason === "本次刷新读取已中断，未更新索引，请核对权限后重建")
    reason = "索引状态待核对。";
  if (reason === "本次刷新未通过原件核验，索引未更新。请核对原件和读取权限。")
    reason = "这个文件未能读取或已被改动，搜索索引未更新，请检查原文件和访问权限。";
  // 撤权、版本或身份不符都可能返回同一句，不能把重建当成恢复访问的办法。
  if (reason === "附件已变化，请重建") reason = "附件状态待核对，请检查原件和读取权限。";
  // 历史原因附带的操作指令没有本轮资格证明。只保留事实，仍由同一请求入口交主侧核对。
  if (reason === "索引尚未确认，请手动重试") reason = "索引尚未确认";
  if (reason === "附件读取失败，请重试") reason = "附件读取失败";
  if (reason === "部分完成，位置或区域缺失，请重试") reason = "部分完成，位置或区域缺失";
  // 未确认时可能只收到带页号的原始标记。不能据此断言已有可读块、确认缺区页或建议重试。
  if (e.partial === undefined && /^部分完成，位置或区域缺失，请重试（缺区页：[1-9]\d{0,2}(?:、[1-9]\d{0,2}){0,99}）$/.test(reason))
    reason = "位置或区域缺失，索引状态待核对。";
  if (!partial) reason += extractionHints.get(reason) || "";
  if (partial && !reason.startsWith("部分完成")) reason = "部分完成，" + reason;
  if (e.partial === false) reason = reason.replace(/^部分完成/, "未建立索引");
  // 本次命中只能证明片段所在页，缺区页必须来自同一附件的索引记录。
  if (/\.pdf$/i.test(name) && Array.isArray(e.missingPages)) {
    const pages = [...new Set(e.missingPages.filter(validPdfPage))].sort(
      (a, b) => a - b,
    );
    if (pages.length)
      reason +=
        "（缺区页码 " +
        pages.slice(0, 5).join("、") +
        (pages.length > 5 ? " 等 " + pages.length + " 页" : "") +
        "）";
  }
  return reason;
}
function issueAdvice(e, cat, reason) {
  const err = String(e?.error || "").trim();
  if (cat === "filenameOnly") {
    if (/^仅可按文件名搜索，请用可信软件另存为 (DOCX|XLSX)$/.test(err)) {
      const target = RegExp.$1;
      return "旧版 Office 格式仅按标题与文件名索引，不影响检索；如需全文内容搜索，请用可信软件另存为 " + target + "。";
    }
    if (err === "暂不支持该格式") {
      return "当前文件类型仅保留原件并按标题与文件名索引，不影响资料保存与按名搜索。";
    }
    if (err === "未识别到文字") {
      return "未在图片中检测到可读文字，仍可通过资料标题与文件名搜索。";
    }
  }
  if (cat === "limitExceeded") {
    return reason;
  }
  if (cat === "partial") {
    return reason + "（已识别部分仍可检索，可点击重新核对或更新索引重试）。";
  }
  return reason;
}
function formatIndexElapsed(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (sec < 60) return "已用 " + sec + " 秒";
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return "已用 " + min + " 分 " + (rem < 10 ? "0" : "") + rem + " 秒";
}
function formatIndexProgress(r, elapsedMs) {
  if (!r || r.working !== true || r.failed || r.paused || r.awaiting || r.residual) return "";
  const safeEsc =
    typeof esc === "function"
      ? esc
      : (v) =>
          String(v ?? "").replace(
            /[&<>"']/g,
            (c) =>
              ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
          );
  const total = Number.isSafeInteger(r.total) && r.total >= 0 ? r.total : 0;
  const rawDone = Number.isSafeInteger(r.done) && r.done >= 0 ? r.done : 0;
  const done = total > 0 ? Math.min(rawDone, total) : 0;
  const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((done * 100) / total))) : 0;
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? formatIndexElapsed(elapsedMs) : "";
  const curName =
    r.current && typeof r.current.name === "string" && r.current.name.trim()
      ? r.current.name.trim()
      : "";
  const curElapsed =
    curName && Number.isFinite(r.current?.elapsedMs) && r.current.elapsedMs >= 0
      ? formatIndexElapsed(r.current.elapsedMs)
      : "";
  const curHtml = curName
    ? '<div class="privacy-progress-current" id="privacyProgressCurrent">当前正在处理：' +
      safeEsc(curName) +
      (curElapsed ? "（" + curElapsed + "）" : "") +
      "</div>"
    : "";
  return (
    '<div class="privacy-progress" id="privacyProgress">' +
    '<div class="privacy-progress-meta">' +
    '<span class="privacy-progress-pct" id="privacyProgressPct">进度 ' + pct + '%（' + done + '/' + total + '）</span>' +
    (elapsed ? '<span class="privacy-progress-elapsed" id="privacyProgressElapsed">' + elapsed + '</span>' : "") +
    '</div>' +
    '<div class="privacy-progress-track" role="progressbar" aria-label="全文索引建立进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '">' +
    '<div class="privacy-progress-fill" style="width:' + pct + '%"></div>' +
    '</div>' +
    curHtml +
    '<p class="small privacy-progress-tip">纯文本与文档会快速完成，扫描件与图片识别耗时较长，可继续正常使用应用</p>' +
    '</div>'
  );
}
function renderIndexIssuesHtml(errors, opts = {}) {
  const safeEsc =
    typeof esc === "function"
      ? esc
      : (v) =>
          String(v ?? "").replace(
            /[&<>"']/g,
            (c) =>
              ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
          );
  const parsed = indexIssues(errors);
  const projectList =
    typeof projects !== "undefined" && Array.isArray(projects)
      ? projects
      : typeof settings !== "undefined" && Array.isArray(settings?.projects)
        ? settings.projects
        : [];
  const metaMap = parsed.fileMeta;
  const tagMap = {
    anomalies: { label: "需核对", cls: "tag-anomaly" },
    partial: { label: "部分完成", cls: "tag-partial" },
    limitExceeded: { label: "超出上限", cls: "tag-limit" },
    filenameOnly: { label: "仅按文件名", cls: "tag-filename" },
  };
  const ordered = [
    ["anomalies", parsed.groups.anomalies],
    ["partial", parsed.groups.partial],
    ["limitExceeded", parsed.groups.limitExceeded],
    ["filenameOnly", parsed.groups.filenameOnly],
  ];
  const rows = [];
  for (const [cat, list] of ordered) {
    const tag = tagMap[cat];
    for (const e of list) {
      const meta = metaMap.get(e.key);
      const name = parsed.files.get(e.key) || (parsed.files.has(e.key) ? "附件" : "索引项");
      const reason = issueReason(e, parsed.partial.has(e.key), name);
      const advice = issueAdvice(e, cat, reason);
      if (opts.interactive) {
        const projName =
          meta && Number.isInteger(meta.projectIndex) && meta.projectIndex >= 0
            ? projectList[meta.projectIndex]?.n || "项目"
            : "收集箱";
        const titleHtml =
          meta && meta.title && meta.title !== name
            ? '<span class="issue-title">资料：' + safeEsc(meta.title) + "</span>"
            : "";
        const projHtml = meta ? '<span class="issue-proj">' + safeEsc(projName) + "</span>" : "";
        const actionBtns = [];
        if (meta) {
          actionBtns.push(
            '<button type="button" class="outline" data-a="locateIssue:' +
              meta.itemId +
              ":" +
              meta.fileIndex +
              '">定位并查看</button>',
          );
        }
        if (cat === "anomalies" || cat === "partial") {
          actionBtns.push(
            '<button type="button" class="outline" data-a="refreshIndexStatus">重新核对</button>',
          );
        }
        rows.push(
          '<div class="issue-row" data-issue-cat="' +
            cat +
            '"><div class="issue-row-head"><span class="issue-tag ' +
            tag.cls +
            '">' +
            tag.label +
            '</span><span class="issue-file">' +
            safeEsc(name) +
            "</span>" +
            titleHtml +
            projHtml +
            '</div><div class="issue-reason">' +
            safeEsc(advice) +
            "</div>" +
            (actionBtns.length
              ? '<div class="issue-actions">' + actionBtns.join("") + "</div>"
              : "") +
            "</div>",
        );
      } else {
        rows.push(
          '<div><span class="issue-tag ' +
            tag.cls +
            '">' +
            tag.label +
            "</span> " +
            safeEsc(name) +
            " · " +
            safeEsc(advice) +
            "</div>",
        );
      }
    }
  }
  return rows.join("");
}
const retryingHere = new Map();
function unavailableSearch(result) {
  return result.failed && !result.paused && !result.awaiting && !result.residual;
}
async function retrySearchIndex(arg) {
  const session = accessToken,
    input = $("q");
  if (!session || !input || input.isConnected === false || stoppingHere.has(session))
    return;
  // 等待时按钮会被移除，不能让键盘焦点随它离开搜索弹窗。
  if ($("indexState").contains?.(document.activeElement)) input.focus();
  // 先撤销旧点击和在途轮询，仅留下普通匹配。重试本身不代表详情或分析被禁用。
  clearFailedSearch();
  const token = lookupToken, value = input.value;
  renderMatches(value.trim().toLowerCase(), new Map(), "可继续搜索资料和附件名。");
  $("indexState").textContent = "正在等待重试答复…";
  const retry = {};
  retryingHere.set(session, retry);
  let reply;
  try {
    reply = await desktop.request("retryIndex", arg, session);
  } catch {
    // 失答时写入结果未知，只能重新读取，不补发命令。
  } finally {
    // 只收回这次等待写过的提示，旧轮不能清掉重绘后的新节点。
    if (retry.wait?.isConnected) retry.wait.textContent = "";
    if (retryingHere.get(session) === retry) retryingHere.delete(session);
  }
  if (session !== accessToken || switching) return;
  // 搜索框可在命令期间换词或重开，控制代和底页登记仍属于当前会话。
  // 维护回执只确认清单受理，不给出实际重试项数。失答后也只能核对，不能代用户重发。
  let notice = "未能确认重试结果，请核对索引状态。";
  const generation = reply?.indexGeneration;
  if (reply?.disabled) disableIndex(reply.disabled);
  else if (!reply?.error && reply?.data === true &&
           Number.isSafeInteger(generation) && generation > indexGeneration) {
    notice = "请求已受理，不保证重新提取。";
    retryAdvance = { session, from: indexGeneration, to: generation };
    indexGeneration = generation;
  }
  retry.settled = true;
  if (
    modal === "search" &&
    input === $("q") &&
    input.isConnected !== false &&
    value === input.value &&
    token === lookupToken
  ) lookup(true, notice);
  else retry.recheck?.();
  if (settingsView?.attached()) refreshSettingsStatus();
}
function lookup(afterRetry = false, retryNotice = "", delayed = false, updates = 0) {
  const input = $("q");
  if (switching || !accessToken || !input || input.isConnected === false) return;
  const session = accessToken,
    value = input.value;
  if (stoppingHere.has(session)) {
    clearFailedSearch();
    // 等待期间换词和禁读通知只更新最后一次需求，不排队重发控制命令。
    const token = lookupToken;
    stoppingHere.set(session, () => {
      if (
        session === accessToken &&
        modal === "search" &&
        token === lookupToken &&
        input === $("q") &&
        input.value === value
      )
        lookup();
    });
    return;
  }
  // 撤权通知也会进入这里。没有当前清单时先撤下旧片段，不能继续安排读取。
  if (typeof settings === "undefined" || !settings) return clearFailedSearch();
  const token = ++lookupToken, generation = indexGeneration, db = settings, rev = db.rev,
    q = value.trim().toLowerCase();
  if ($("indexState").contains(document.activeElement)) input.focus();
  $("indexState").innerHTML = "";
  clearTimeout(lookupTimer);
  $("matches").setAttribute("aria-busy", "true");
  renderMatches(q, new Map(), q ? "正在检索附件全文…" : "");
  async function refresh() {
    const stale = () =>
      switching ||
      session !== accessToken ||
      token !== lookupToken ||
      input !== $("q") ||
      input.isConnected === false ||
      input.value !== value;
    const changed = () => stale() || modal !== "search" || generation !== indexGeneration ||
      settings !== db || rev !== settings.rev || stoppingHere.has(session) || retryingHere.has(session);
    if (stale()) return;
    if (updates && changed()) {
      if (modal === "search") {
        clearFailedSearch();
        renderLookup(q, { failed: true });
      }
      return;
    }
    const accept = beginSearchRead(input);
    const retry = retryingHere.get(session);
    let result;
    try {
      result = await call("contentQuery", q);
    } catch {
      // 原查询的拒绝只在仍有效时由本页提供重新搜索入口，不把底层异常传入全局提示。
      accept();
      return;
    }
    if (!accept(result)) return;
    if (updatingIndex(result)) {
      if (changed() || updates >= 2) {
        clearFailedSearch();
        renderLookup(q, { failed: true });
        return;
      }
      // 此页同词总共只补查两次，普通 working 回包仍按原节奏继续轮询。
      updates++;
      renderLookup(q, result);
      lookupTimer = setTimeout(refresh, 450);
      return;
    }
    // 提示只跟随本次查询。换词、禁读或切库均不能把旧回执带回。
    if (blockedQuery(result)) retryNotice = "";
    renderLookup(q, result, retryNotice);
    if (unavailableSearch(result)) {
      // 排空时查询可能先于清单投递。两边都结算后才补查，已换轮和禁读不借用旧请求。
      if (retry) {
        retry.recheck = () => {
          if (modal === "search" && !stale()) lookup(true);
        };
        if (retry.settled) retry.recheck();
      } else if (afterRetry === true) {
        $("indexState").innerHTML = "搜索未完成，请重试。" + btn("retrySearch", "重试搜索");
      }
    }
    if (queryWorking(result))
      lookupTimer = setTimeout(refresh, 450);
  }
  lookupTimer = setTimeout(refresh, delayed ? 450 : q ? 90 : 0);
}
function onIssueEnd(e) {
  const list = e.currentTarget;
  if (e.key !== "End" || e.defaultPrevented || e.isComposing ||
      e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
      e.target !== list || document.activeElement !== list) return;
  // 整数高度差可能多出一像素。只有明细实际向下移动才拦住外层，末端仍可继续翻页。
  const before = list.scrollTop;
  list.scrollTop = list.scrollHeight;
  if (list.scrollTop > before) e.preventDefault();
}
function renderLookup(q, result, retryNotice = "") {
  const { done, total, failed } = result;
  // 旧回包和真正的暂停看起来相同。缺少明确的本轮提示时绝不猜测。
  const manual = failed === true && result.paused === true &&
    !result.awaiting && !result.residual &&
    Number.isSafeInteger(result.manualRetry) && result.manualRetry > 0;
  const state = $("indexState");
  const focused = state.contains?.(document.activeElement) ? document.activeElement : null;
  // 与当前按钮一起重绘，换词、禁读和关闭自然撤下提示。
  const wait = retryingHere.has(accessToken)
    ? '<div id="retryWait" role="status"></div>'
    : "";
  if (updatingIndex(result)) {
    if (focused) $("q").focus();
    state.innerHTML = '<small role="status">索引更新中</small>';
    renderMatches(q, new Map(), "可继续搜索资料和附件名。");
    $("matches").setAttribute("aria-busy", "true");
    return;
  }
  if (blockedQuery(result)) {
    if (result.firstIndex===true && result.paused && !result.awaiting && !result.residual && !manual) {
      state.innerHTML = "<small>新资料库尚未开启全文索引。</small>" +
        rebuildControl("searchRebuild","indexAction","开启搜索索引");
      bindRebuildControl("searchRebuild");
      renderMatches(q,new Map(),"可继续搜索资料和附件名。");
      $("matches").setAttribute("aria-busy","false");
      return;
    }
    if (result.untracked===true && result.paused && !result.awaiting && !result.residual && !manual) {
      state.innerHTML = "<small>本库尚未开启全文索引，目前仅支持按标题和文件名搜索。</small>" +
        rebuildControl("searchRebuild","indexAction","开启并建立索引");
      bindRebuildControl("searchRebuild");
      renderMatches(q,new Map(),"可继续搜索资料和附件名。");
      $("matches").setAttribute("aria-busy","false");
      return;
    }
    // 禁读原因可能是失答或隔离。主侧原文留给设置页核对，不能据此建议清空或重建。
    const notice = manual
      ? "上次重试未发出，全文检索暂不可用"
      : result.awaiting === true
        ? "上次缓存清理尚未完成确认，全文检索暂不可用。请前往设置取消未完成的清理。"
        : "全文索引不可用，请在设置的「隐私与索引缓存」中核对详情。";
    if (focused) $("q").focus();
    state.innerHTML =
      '<div class="row"><small class="grow">' + notice + "</small>" +
      (manual ? btn("retryIndex:" + result.manualRetry, "再次重试", "indexAction") : "") +
      "</div>" + (manual ? wait : "");
    // 空词也要撤掉旧块，保留普通结果。全文未查成时无法断定没有匹配。
    renderMatches(q, new Map(), "可继续搜索资料和附件名。");
    $("matches").setAttribute("aria-busy", "false");
    return;
  }
  const { hits, errors } = result;
  const { partial, summary, files } = indexIssues(errors);
  const expanded = state.querySelector("details")?.open;
  // 未计入的失败项会伴随进度轮询反复重绘。同一份详情应当能读到末行。
  const reading = expanded && state.querySelector(".issues");
  const top = reading?.scrollTop;
  // 计入的记录可能失败或部分完成，异常也可能尚未计入，不能用差值推算成功数。
  state.innerHTML =
    '<div class="row"><small class="grow" style="line-height:1.55">' +
    "本机全文索引 · " + indexProgress(result) +
    "</small></div>" +
    (retryNotice ? '<div id="retryResult" style="line-height:1.55">' + esc(retryNotice) + "</div>" : "") +
    rebuildControl("searchRebuild", "indexAction", "更新索引") +
    (errors.length
      ? "<details " +
        (expanded ? "open" : "") +
        "><summary>" +
        summary +
        '</summary><div class="issues" tabindex="0" role="region" aria-label="索引异常详情">' +
        renderIndexIssuesHtml(errors, { interactive: false }) +
        "</div>" +
        // 查询未返回资格。是否入队由本次请求的授权和逐件检查决定，不能靠错误文字筛选。
        '<div class="row"><small id="retryHint" class="grow" style="line-height:1.55">系统会核对条件，可能没有可重试项。</small>' +
        '<button class="indexAction" style="flex:none" data-a="retryIndex" aria-describedby="retryHint">请求重试</button></div>' +
        "</details>" + wait
      : "");
  const list = state.querySelector(".issues");
  list?.addEventListener("keydown", onIssueEnd);
  const same = reading && list?.isEqualNode(reading);
  if (same) list.scrollTop = top;
  // 轮询会替换整块。只续接原位置，明细变化时不能把旧焦点直接交给新一批的重试键。
  if (focused) {
    const next = same && focused === reading ? list
      : same && focused.dataset.a === "retryIndex" ? state.querySelector('[data-a="retryIndex"]')
      : focused.dataset.a === "rebuildIndex" ? state.querySelector('[data-a="rebuildIndex"]')
      : focused.tagName === "SUMMARY" ? state.querySelector("summary")
      : null;
    if (next) next.focus({ preventScroll: true });
    else $("q").focus();
  }
  bindRebuildControl("searchRebuild");
  if (q) {
    const grouped = new Map();
    for (const hit of hits) {
      if (!grouped.has(hit.key)) grouped.set(hit.key, []);
      grouped.get(hit.key).push(hit);
    }
    // 逐件失败也可能计入总数。名搜和有效前代仍照常展示，只限定空结果的范围。
    const empty = errors.length
      ? "已检范围内没有匹配。请核对上方索引详情或调整关键词。"
      : done < total
        ? "已检范围内没有匹配。仍有内容未计入，请调整关键词。"
        : "";
    renderMatches(q, grouped, empty, partial);
  }
  $("matches").setAttribute("aria-busy", "false");
}
function highlight(h) {
  return esc(h.before) + "<mark>" + esc(h.match) + "</mark>" + esc(h.after);
}
function hitLocation(name, h, k, group) {
  const pdf = /\.pdf$/i.test(name);
  if (!pdf && h.source !== "ocr") return h.loc;
  const b = h.box;
  const located =
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) &&
    b[0] < b[2] &&
    b[1] < b[3];
  if (!pdf) return located ? h.loc : h.loc + " · 无法精确定位";

  const page = validPdfPage(h.page);
  const parts = [page ? "第 " + h.page + " 页" : "页码未知"];
  if (h.source === "ocr") parts.push("OCR");
  if (h.source === "text")
    parts.push(
      Array.isArray(h.sources) && h.sources.includes("ocr")
        ? "文字层及 OCR"
        : "文字层",
    );
  if (!page || !located) parts.push("无法精确定位");
  else if (Number.isInteger(h.column) && h.column >= 0 && h.column <= 2)
    parts.push(["跨栏", "左栏", "右栏"][h.column]);

  // 同一页可能有多条同栏同文。用原块顺序和码点起点区分，不能用本次结果序号冒充原文位置。
  const neighbors = [group[k - 1], group[k + 1]].filter(Boolean);
  if (
    Number.isSafeInteger(h.order) &&
    h.order >= 0 &&
    neighbors.some((v) => v.page === h.page)
  )
    parts.push("全文第 " + (h.order + 1) + " 块");
  if (
    neighbors.some((v) => v.chunk_id === h.chunk_id) &&
    Number.isSafeInteger(h.range[0]) &&
    h.range[0] >= 0
  )
    parts.push("块内第 " + (h.range[0] + 1) + " 个字符");
  return parts.join(" · ");
}
function hitLabel(file, h, k, group, partial) {
  return (
    file.name +
    " · " +
    hitLocation(file.name, h, k, group) +
    (h.conflict ? " · 待核" : "") +
    (partial.has(file.key) ? " · 部分完成" : "")
  );
}
function renderMatches(q, hits, emptyText, partial = new Set()) {
  if (switching || !accessToken) return;
  // 结果行即将被替换，避免键盘落到弹窗后的页面上。
  if ($("matches").contains(document.activeElement)) $("q").focus();
  const matches = listed("all").filter(
    (r) =>
      [
        r.title,
        r.text,
        r.note,
        r.src || "",
        r.tags || "",
        r.summary || "",
        r.kind,
        pathName(r.p, r.dir),
        ...r.files.flatMap((f) => [f.name, f.original]),
      ].some((t) => t.toLowerCase().includes(q)) ||
      hits.has("note-" + r.id) ||
      r.files.some((f) => hits.has(f.key)),
  );
  $("matches").innerHTML = matches.length
    ? '<div class="list">' +
      matches
        .slice(0, limit)
        .map((r) => {
          const field = [r.text, r.note, r.tags || "", r.summary || ""].find(
              (t) => t.toLowerCase().includes(q),
            ),
            pos = field?.toLowerCase().indexOf(q);
          return (
            row(r) +
            (q && field
              ? '<p class="small">' +
                highlight({
                  before: field.slice(Math.max(0, pos - 18), pos),
                  match: field.slice(pos, pos + q.length),
                  after: field.slice(pos + q.length, pos + q.length + 32),
                }) +
                "</p>"
              : "") +
            (q
              ? r.files
                  .map((f, j) =>
                    hits.has(f.key)
                      ? hits
                          .get(f.key)
                          .map(
                            (h, k, group) =>
                              '<button class="filematch contentHit" data-chunk="' +
                              esc(h.chunk_id) +
                              '" data-start="' +
                              h.range[0] +
                              '" data-a="hit:' +
                              r.id +
                              ":" +
                              j +
                              (k ? ":" + k : "") +
                              '"><b>' +
                              esc(hitLabel(f, h, k, group, partial)) +
                              "</b><span>" +
                              highlight(h) +
                              "</span></button>",
                          )
                          .join("")
                      : [f.name, f.original].some((t) =>
                            t.toLowerCase().includes(q),
                          )
                        ? btn(
                            "hit:" + r.id + ":" + j,
                            "匹配附件 · " +
                              f.name +
                              (f.original !== f.name
                                ? "（原名 " + f.original + "）"
                                : ""),
                            "filematch",
                          )
                        : "",
                  )
                  .join("")
              : "")
          );
        })
        .join("") +
      "</div>" +
      (matches.length > limit ? btn("more", "更多结果") : "")
    : '<div class="empty">' + esc(emptyText || "没有找到相关资料，请调整关键词") + "</div>";
}
let limit = 60;
modelCall("view").then((v) => {
  modelSettings = v;
  return switchLibrary("start");
});
