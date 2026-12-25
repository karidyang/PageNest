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
  if (r.error) throw Error(r.error);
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
  return unwrap(result);
};
async function switchLibrary(cmd, arg) {
  if (switching) return;
  if (modal === "capture") return msg("请先保存或取消当前收集");
  switching = true;
  lookupToken++;
  clearTimeout(lookupTimer);
  if (modal === "search") $("matches").innerHTML = "";
  let reply;
  try {
    reply = await desktop.request(cmd, arg, accessToken);
  } catch {
    // 无法判明主进程是否已经激活新库时，不能让旧界面继续提交操作。
    throw Error("资料库切换结果未收到，请退出后重新打开核对");
  }
  switching = false;
  if (!reply.data && modal === "search") lookup();
  ready(unwrap(reply));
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
  settings = db;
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
  accessToken = s.accessToken;
  bindUpload();
  switching = false;
  indexGeneration = s.indexGeneration;
  sync(s.db);
  device.lib = {
    path: s.root,
    free: s.free == null ? null : gb(s.free),
    snapshotTime: s.snapshotTime,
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
    '<p class="small intro">请选择本地文件夹。资料和附件都保存在这里，不上传。</p>' +
      (setup.error
        ? '<p class="liberr">' +
          esc(setup.error) +
          "</p>" +
          btn("start", "重试")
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
  sync(db);
  render();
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
async function recycle(r, cmd, session = accessToken) {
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
  sync(
    await call(
      "restore",
      { id: r.id, p: r.p, dir: r.dir, deleted: r.deleted, moveRev: r.moveRev },
      session,
    ),
  );
  closeDialog();
  render();
  msg("已恢复至 " + pathName(r.p, r.dir));
}
async function purge() {
  const s = await call("purge", purgeIds);
  sync(s.db);
  closeDialog();
  render();
  msg(s.warnings.join("、") || "已永久删除");
}
async function extra(cmd, x) {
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
      pick = (await call("choose")) || pick;
      setupDialog();
      break;
    case "default":
      pick = null;
      setupDialog();
      break;
    case "start":
    case "open":
    case "recover":
      await switchLibrary(cmd);
      break;
    case "createLib":
      await switchLibrary("create", !!pick);
      break;
    case "togglePrefill":
      await change("prefill");
      render();
      break;
    case "rollbackCopy":
    case "backup": {
      const s = await call(cmd);
      if (s) msg(s);
      break;
    }
    case "restoreTo": {
      const [p, dir] = destParts();
      await change("restore", { id: working, p, dir });
      go(p < 0 ? "inbox" : "p" + p, dir);
      break;
    }
    case "trashIt": {
      await change("del", { id: +x });
      closeDialog();
      render();
      const r = get(x),
        { deleted, moveRev } = r;
      msg(
        "已回收 1 条资料，含 " +
          (r.files.length + r.removed.length) +
          " 个附件",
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
      break;
    }
    case "reveal":
      if (x === "lib") {
        await call("revealLib");
        break;
      }
    case "openFile":
    case "source":
    case "export":
      await call(cmd, x);
      break;
    case "relink":
      await call(cmd, x);
      showDetail(working);
      break;
    case "retry": {
      const result = await call(cmd, x);
      sync(result.db);
      showDetail(
        working,
        get(working).files.findIndex((f) => f.key === x),
      );
      if (result.warning) msg(result.warning);
      break;
    }
    case "reattach":
      await change(cmd, { id: working, key: x });
      showDetail(working);
      break;
    case "retryAI":
      modelCache = null;
      draftModel = train(working);
      draftHints();
      break;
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
          kb(f.size) +
          "</small>" +
          i("down") +
          "</summary>" +
          (f.original !== f.name
            ? "<small>原名 " + esc(f.original) + "</small>"
            : "") +
          '<div id="file-' +
          f.key +
          '">正在核对附件…</div>' +
          '<div class="row file-actions">' +
          btn("openFile:" + f.key, "系统打开") +
          btn("reveal:" + f.key, "在" + fm() + "中显示") +
          btn("export:" + f.key, "另存为") +
          "</div>" +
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
let indexGeneration = -1;
function disableIndex(stamp) {
  // 同库重开会更换会话，原地重建只推进代次。两者都要核对，重复事件也不能取消新任务。
  if (
    !stamp ||
    stamp.token !== accessToken ||
    !Number.isSafeInteger(stamp.generation) ||
    stamp.generation <= indexGeneration
  )
    return;
  indexGeneration = stamp.generation;
  // 已发出的预览或检索响应可能晚于清空确认到达，先让旧视图与模型任务失效。
  previewGeneration++;
  lookupToken++;
  clearTimeout(lookupTimer);
  stopAnalysis();
  if (modal === "search") lookup();
  if (modal === "detail") closeDialog();
}
desktop.indexDisabled(disableIndex);
function loadAttachments(r) {
  // 延迟展开属于建卡时的会话，不能在 toggle 到达时借用新库对同名键的权限。
  const generation = previewGeneration,
    token = accessToken,
    rev = settings.rev;
  for (const f of r.files) {
    const el = $("file-" + f.key);
    const load = async () => {
      const stale = () =>
        switching ||
        generation !== previewGeneration ||
        !el.isConnected ||
        token !== accessToken ||
        rev !== settings.rev;
      if (stale()) return;
      try {
        const t = await call("preview", { key: f.key, token, rev });
        if (stale()) return;
        el.innerHTML = isText(f.name)
          ? textView(f.name, t)
          : isImg(f.name)
            ? '<img class="full-image" src="' + esc(f.url) + '">'
            : fileCard(f.name, f.size) +
              '<p class="small">此类文件请用系统默认应用打开。</p>';
        const img = el.querySelector("img");
        if (img)
          img.onerror = () => (el.textContent = "图片无法预览，请用系统打开");
      } catch (e) {
        if (stale()) return;
        // 命中停建保护只说明预览被拒，不能据此诱导用户重新关联原件。
        if (e.message === "索引已停用，不能读取附件预览") {
          el.innerHTML = '<p class="small">' + esc(e.message) + "</p>";
          return;
        }
        el.innerHTML =
          '<p class="liberr">附件缺失或不可用 · ' +
          esc(e.message) +
          "</p>" +
          btn("relink:" + f.key, "重新定位");
      }
    };
    const panel = el.closest("details");
    if (panel.open) load();
    else panel.addEventListener("toggle", load, { once: true });
  }
}
async function addFiles(fs) {
  const session = accessToken,
    box = $("files"),
    arr = Array.from(fs),
    errors = [];
  const stale = () =>
    switching || session !== accessToken || box !== $("files");
  if (!box || stale()) return;
  // 已关闭表单的异步检查不能阻塞新表单保存。
  loading.set(box, (loading.get(box) || 0) + 1);
  try {
    for (const file of arr) {
      try {
        if (stale()) return;
        const inspected = unwrap(await desktop.inspect(file, session));
        if (!inspected && stale()) return;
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
            arr.length === 1
          ) {
            closeDialog();
            showDetail(f.owner);
            msg("已在资料库中，可直接移动资料");
            return;
          }
          throw Error("已经入库 · " + get(f.owner).title);
        }
        if (!f.size && f.clip) throw Error("无法读取临时内容");
        if (f.source && draft.some((v) => v.source === f.source)) {
          call("release", [f.ticket]);
          throw Error("已添加，忽略重复来源");
        }
        if (isImg(f.name)) f.url = URL.createObjectURL(file);
        draft.push(f);
      } catch (e) {
        if (stale()) return;
        errors.push(file.name + " · " + e.message);
      }
    }
    if (stale()) return;
    attachments();
    if (errors.length) msg(errors.join("、") + "，必要时请先另存至本地");
  } finally {
    loading.set(box, loading.get(box) - 1);
  }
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
  $("moveNote").innerHTML =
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
  $("saveBtn").textContent = n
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
});
async function save() {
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
  const n = freshFiles().length,
    copies = draft.filter((f) => f.clip).length,
    moving = transfer === "move";
  saving = true;
  $("overlay").inert = true;
  $("guard").innerHTML =
    '<div class="cover"><section class="dialog"><h2>正在保存</h2><p id="progress">核对资料和可用空间…</p><button class="outline" id="stop">取消未提交的操作</button></section></div>';
  const session = accessToken;
  $("stop").onclick = () => desktop.cancel(session);
  let response;
  try {
    response = await call("save", inputs);
  } finally {
    saving = false;
    $("guard").innerHTML = "";
    $("overlay").inert = false;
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
      showDetail(selected);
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
    showDetail(id);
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
  lookupTimer;
function lookup() {
  if (switching || !accessToken) return;
  const input = $("q"),
    token = ++lookupToken,
    q = input.value.trim().toLowerCase();
  clearTimeout(lookupTimer);
  $("matches").setAttribute("aria-busy", "true");
  renderMatches(q, new Map(), Boolean(q));
  async function refresh() {
    const stale = () => switching || token !== lookupToken || input !== $("q");
    if (stale()) return;
    let result;
    try {
      result = await call("contentQuery", q);
    } catch (error) {
      if (stale()) return;
      throw error;
    }
    if (stale()) return;
    const { hits, errors, done, total, failed } = result;
    const state = $("indexState");
    const files = new Map(
      items
        .filter((r) => !r.deleted)
        .flatMap((r) => r.files.map((f) => [f.key, f.name])),
    );
    const expanded = state.querySelector("details")?.open;
    state.innerHTML =
      '<div class="row"><small class="grow">' +
      (result.residual
        ? esc(result.residual)
        : result.paused
          ? "已暂停，重建后恢复"
          : failed
            ? "全文索引不可用"
            : "本机全文索引 · " + done + "/" + total) +
      (done < total ? " · 处理中…" : "") +
      "</small>" +
      (result.residual
        ? btn("clearIndex", "重试清理", "indexAction")
        : btn("rebuildIndex", "重建索引", "indexAction")) +
      "</div>" +
      (errors.length
        ? "<details " +
          (expanded ? "open" : "") +
          "><summary>" +
          errors.length +
          ' 个附件未建立索引</summary><div class="issues">' +
          errors
            .map(
              (e) =>
                "<div>" +
                esc(files.get(e.key) || "附件") +
                " · " +
                esc(e.error) +
                "</div>",
            )
            .join("") +
          "</div>" +
          btn("retryIndex", "重试失败项", "indexAction") +
          "</details>"
        : "");
    if (q) {
      const grouped = new Map();
      for (const hit of hits) {
        if (!grouped.has(hit.key)) grouped.set(hit.key, []);
        grouped.get(hit.key).push(hit);
      }
      renderMatches(q, grouped);
    }
    $("matches").setAttribute("aria-busy", "false");
    if (done < total) lookupTimer = setTimeout(refresh, 450);
  }
  lookupTimer = setTimeout(refresh, q ? 90 : 0);
}
function highlight(h) {
  return esc(h.before) + "<mark>" + esc(h.match) + "</mark>" + esc(h.after);
}
function renderMatches(q, hits, pending = false) {
  if (switching || !accessToken) return;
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
                            (h, k) =>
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
                              esc(f.name) +
                              " · " +
                              esc(h.loc) +
                              (h.conflict ? " · 待核" : "") +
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
    : pending
      ? '<div class="empty">正在检索附件全文…</div>'
      : '<div class="empty">没有找到相关资料，请调整关键词</div>';
}
let limit = 60;
modelCall("view").then((v) => {
  modelSettings = v;
  return switchLibrary("start");
});
