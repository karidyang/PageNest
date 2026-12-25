const {
  app,
  safeStorage,
  session,
  BrowserWindow,
  dialog,
  shell,
  ipcMain,
  Menu,

  protocol,
} = require("electron");
const { join, dirname, sep } = require("node:path");
const guard = require("./guard"),
  { hash } = require("./chunks");
const fs = require("node:fs/promises"),
  { randomUUID } = require("node:crypto");
const {
  Library,
  read,
  free,
  atomic,
  ensure,
  allFiles,
  safeName,
  validDest,
  classify,
  stream,
  exists,
} = require("./library");
const { Providers, ModelError, validate } = require("./providers");
const { detect } = require("./model-cli");
const { prepareAttachments } = require("./ai-content");
const { ContentIndex } = require("./content");
const protection = require("./protection");
let models,
  selectedCLI,
  content,
  accessToken = randomUUID();
let lib,
  win,
  config,
  dirty = false,
  busy = false,
  cancelled = false,
  chosen,
  defaultPath;
const tickets = new Map();
const message = (e) =>
  ({
    ENOENT: "未找到文件，请检查磁盘连接及原位置",
    ENOSPC: "磁盘空间不足",
    EPERM: "没有权限，请检查文件是否被占用",
    EACCES: "没有访问权限",
    EROFS: "磁盘只读",
    EBUSY: "文件正在使用",
    EEXIST: "已有同名文件，请更换位置",
  })[e.code] || e.message;
async function select(title, folder = true) {
  const res = await dialog.showOpenDialog(win, {
    title,
    properties: folder ? ["openDirectory", "createDirectory"] : ["openFile"],
  });
  return res.filePaths[0];
}
let migration;
function cancelMigration() {
  migration?.control.abort(
    Error("已取消迁移。请保留现场，核对已发布目标后显式重开"),
  );
}
// 只覆盖旧版迁移和意图补验。普通资料写入和新版恢复不能在后台被放弃。
async function protectedMigration(run) {
  ensure(!migration, "请等待原助手退出");
  const control = new AbortController(),
    token = randomUUID(),
    owner = win.webContents;
  const notify = (state) => {
    if (!owner.isDestroyed()) owner.send("migration", token, state);
  };
  migration = { token, control, owner };
  control.signal.addEventListener("abort", () => notify("stopping"), {
    once: true,
  });
  try {
    notify("running");
    const result = await require("./read-session").session.run(control, run);
    control.signal.throwIfAborted();
    return result;
  } finally {
    migration = undefined;
    notify("ended");
  }
}
async function confirm(message, detail) {
  return (
    (
      await dialog.showMessageBox(win, {
        signal: require("./read-session").session.getStore()?.signal,
        message,
        detail,
        buttons: ["取消", "确认"],
        defaultId: 0,
        cancelId: 0,
      })
    ).response === 1
  );
}
async function activate(next) {
  if (!next.bound) await protection.bind(config, next);
  models.cancel();
  tickets.clear();
  await content.close();
  // 登记、根身份和迁移预检通过后才允许按库续清，失败仍可查看原件并重试。
  try {
    await content.resume(next);
  } catch (error) {
    next.warnings.push(error.message);
  }
  // 切换期间拒绝两边的普通请求，完成后一次交接库和会话。取消或预检失败仍保留原绑定。
  accessToken = randomUUID();
  dirty = false;
  lib = next;
}
async function state() {
  // 登记和激活已经完成，附加展示信息失败不能让旧界面继续代表新库。
  let available = null,
    snapshotTime = null;
  try {
    available = await free(lib.root);
    if (lib.db.migration?.rule === 3)
      snapshotTime = (await protection.load(config)).roots[lib.db.id]?.retired
        ?.time;
  } catch {
    lib.warnings.push("无法取得剩余空间或快照时间，请核对磁盘连接。");
  }
  return {
    accessToken,
    indexGeneration: content.generation,
    db: lib.db,
    root: lib.root,
    snapshotTime,
    free: available,
    warnings: lib.warnings.splice(0),
  };
}
const findFile = (k) => {
  const f = allFiles(lib.db).find((f) => f.key === k);
  ensure(f, "附件不存在");
  return f;
};
function activeFile(key, token, rev) {
  ensure(
    lib &&
      !switchingLibrary &&
      accessToken === token &&
      lib.db.rev === rev &&
      guard.manifest(lib.root, hash(lib.db)),
    "资料库或权限已变化",
  );
  const f = lib.db.items
    .filter((r) => !r.deleted)
    .flatMap((r) => r.files)
    .find((f) => f.key === key);
  ensure(f, "附件已失效");
  return f;
}
async function dispatch(cmd, a) {
  switch (cmd) {
    case "start": {
      let error = "";
      try {
        const next = await protection.registered(
          config,
          undefined,
          undefined,
          protectedMigration,
        );
        if (next) {
          await activate(next);
          return await state();
        }
      } catch (e) {
        error = "无法载入上次的资料库，请重连或重新定位。" + message(e);
      }
      // 引导页的展示失败不能挡住重选库，实际写入仍由各操作独立核验空间。
      let available = null;
      try {
        available = await free(dirname(defaultPath));
      } catch {
        error += " 无法读取默认位置的剩余空间，请检查磁盘或选择其他位置。";
      }
      return { error, path: defaultPath, free: available };
    }
    case "choose": {
      const choice = await select("选择可写的本地空目录");
      if (!choice) return null;
      chosen = choice;
      return chosen ? { path: chosen, free: await free(chosen) } : null;
    }
    case "create":
      await activate(await Library.create(a ? chosen : defaultPath));
      return state();
    case "open": {
      const root = await select("打开已有的拾页资料库");
      if (!root) return null;
      if (lib && !(await confirm("切换资料库？", root))) return null;
      await activate(
        await protection.registered(
          config,
          await fs.realpath(root),
          confirm,
          protectedMigration,
        ),
      );
      return state();
    }
    case "recover": {
      const source = await select("选择完整备份所在目录");
      if (!source) return null;
      const dir = await select("选择独立的空目录用于恢复");
      if (!dir) return null;
      const dest = await fs.realpath(dir);
      ensure(
        !lib || !(dest === lib.root || dest.startsWith(lib.root + sep)),
        "请选择原库之外的独立空目录",
      );
      const backup = await read(source, "backup.json");
      if (backup.version === 1) {
        const origin = await select(
          "选择预先封存的离线见证目录（含 witness.json，勿选活动原库）",
        );
        if (!origin) return null;
        const next = await protectedMigration(async () =>
          protection.upgrade(
            await require("./read-session").metadata.realpath(source),
            dest,
            config,
            confirm,
            await require("./read-session").metadata.realpath(origin),
          ),
        );
        await activate(next);
        return state();
      }
      const space =
        process.platform === "darwin"
          ? await require("./capacity").capacity(dest, config, backup, 1)
          : undefined;
      const next = await Library.restore(source, dir, space);
      if (
        !(await confirm(
          "已校验恢复 " + next.db.items.length + " 条资料，切换到恢复库？",
          dir + "\n原库保持不变。",
        ))
      )
        return null;
      await activate(next);
      return state();
    }
    case "rollbackCopy": {
      const delta = await select("选择私有空目录保留新版全量备份和差异清单");
      if (!delta) return;
      const dest = await select("选择旧包将使用的另一个独立空目录");
      if (!dest) return;
      await require("./migration").rollbackCopy(
        config,
        lib,
        await fs.realpath(delta),
        await fs.realpath(dest),
        confirm,
        (detail) =>
          dialog.showMessageBox(win, {
            message: "新版写入已冻结，请保持本窗口并用旧包独立配置恢复",
            detail,
            buttons: ["结束交接并解除冻结"],
          }),
      );
      return;
    }
    case "backup": {
      const dir = await select("选择资料库外的空目录");
      if (!dir) return;
      if (
        (await fs.stat(dir)).dev === (await fs.stat(lib.root)).dev &&
        !(await confirm("同盘备份无法抵御整盘故障，仍要继续？", dir))
      )
        return;
      return (await lib.backup(dir)) + " 条资料已完整备份至 " + dir;
    }
    case "release":
      for (const ticket of a) tickets.delete(ticket);
      return;
    case "describe": {
      if (!a) return null;
      const session = accessToken,
        current = lib;
      const real = await fs.realpath(a);
      if (real.startsWith((await fs.realpath(app.getPath("temp"))) + sep))
        return null;
      ensure(currentSession(session), sessionError);
      const info = await current.describe(a);
      ensure(currentSession(session), sessionError);
      if (info.owner) return info;
      const ticket = randomUUID();
      tickets.set(ticket, info);
      return { ...info, ticket };
    }
    case "save": {
      const result = [],
        errors = [];
      let last;
      for (const [index, input] of a.entries()) {
        if (cancelled) {
          errors.push({ index, message: "已取消，其余文件未处理" });
          break;
        }
        try {
          const original = input.files;
          input.files = input.files.map((f) => {
            if (f.key) return { key: f.key };
            if (f.bytes)
              return { name: f.name, size: f.bytes.length, bytes: f.bytes };
            const info = tickets.get(f.ticket);
            ensure(info, "请重新选择文件");
            return info;
          });
          const saved = await lib.save(input, (n, x, total) => {
            if (cancelled) throw Error("已取消");
            const status =
              n + " · " + Math.floor((x * 100) / (total || 1)) + "%";
            if (status !== last) {
              win.webContents.send("progress", status);
              last = status;
            }
          });
          for (const f of original) if (f.ticket) tickets.delete(f.ticket);
          result.push({ ...saved, index });
        } catch (e) {
          errors.push({ index, message: message(e) });
        }
      }
      return { result, errors, db: lib.db };
    }
    case "merge": {
      const id = await lib.merge(a);
      return { id, db: lib.db };
    }
    case "undoMerge": {
      const ids = await lib.undoMerge(a.token);
      return { ids, db: lib.db };
    }
    case "split": {
      const ids = await lib.split(a.id, a.rev);
      return { ids, db: lib.db };
    }
    case "undoSplit": {
      const id = await lib.undoSplit(a.token);
      return { id, db: lib.db };
    }
    case "organize":
    case "undo": {
      const undo = cmd === "undo";
      if (undo)
        ensure(lib.db.undo && a?.batch === lib.db.undo.batch, "撤销记录已变化");
      const result = await lib.organize(undo ? lib.db.undo.moves : a, undo);
      return { ...result, db: lib.db };
    }
    case "revealLib":
      shell.showItemInFolder(lib.root);
      return;
    case "retry": {
      try {
        await lib.clean(a);
        return { db: lib.db };
      } catch (e) {
        // 失败也可能已产生新的隔离位置，详情应立即反映最新清单。
        return { db: lib.db, warning: message(e) };
      }
    }
    case "source": {
      const f = findFile(a);
      ensure(f.pending && lib.sign(f) === f.signature, "原件来源无法核对");
      shell.showItemInFolder(
        f.pending.hold && (await exists(f.pending.hold))
          ? f.pending.hold
          : f.pending.source,
      );
      return;
    }
    case "preview":
    case "reveal":
    case "openFile":
    case "export":
    case "relink": {
      const f =
        cmd === "preview" ? activeFile(a.key, a.token, a.rev) : findFile(a);
      if (cmd === "preview") {
        ensure(!content.blocked(lib), "索引已停用，不能读取附件预览");
        if (!/\.(txt|md|markdown)$/i.test(f.name)) return null;
        const data = guard.bytes(lib.root, f);
        ensure(activeFile(a.key, a.token, a.rev) === f, "附件已变化");
        return (
          data.toString("utf8", 0, 2097152) +
          (data.length > 2097152 ? "\n… 内容较长，请另存查看全文" : "")
        );
      }
      if (cmd === "relink") {
        const src = await select("选择内容与原件一致的文件", false);
        if (!src) return;
        ensure((await stream(src)) === f.hash, "文件内容不一致，无法关联");
        const dest = await lib.file(f).catch(async (e) => {
          if (e.code !== "ENOENT") throw e;
          return lib.file(f, true);
        });
        ensure(
          !(await exists(dest)),
          "库内文件仍然存在，请先在文件管理器核对并移开异常文件",
        );
        await fs.copyFile(src, dest, 1);
        await lib.verify(f);
        return;
      }
      const p = await lib.file(f);
      if (cmd === "reveal") {
        shell.showItemInFolder(p);
        return;
      }
      await lib.verify(f);
      if (cmd === "export") {
        const { filePath } = await dialog.showSaveDialog(win, {
          defaultPath: f.name,
        });
        if (filePath) await protection.exportFile(p, filePath, f.hash);
        return;
      }
      ensure(
        /\.(pdf|docx?|xlsx?|pptx?|csv|txt|md|markdown|png|gif|jpe?g|webp|bmp|avif|heic|rtf|odt|ods|odp|zip|mp4|mp3|mov|wav)$/i.test(
          f.name,
        ),
        "为安全起见，该类型请在文件管理器中核对",
      );
      if (
        /\.(ppt|csv)$/i.test(f.name) &&
        !(await confirm(
          "请确认文档来源可信",
          "外部程序可能处理宏或公式，请勿启用不明内容。",
        ))
      )
        return;
      ensure(!/\.(doc|xls)$/i.test(f.name), "请用可信软件另存为 DOCX 或 XLSX");
      const header = await fs.open(p, "r");
      try {
        const buf = Buffer.alloc(8);
        await header.read(buf);
        ensure(buf.toString("hex") !== "d0cf11e0a1b11ae1", "旧版文档请先转换");
      } finally {
        await header.close();
      }
      const error = await shell.openPath(p);
      ensure(!error, "无法打开文件，请检查默认应用或在文件管理器中显示");
      return;
    }
    case "purge": {
      if (lib.db.garbage) await lib.sweep();
      for (const f of allFiles({
        items: lib.db.items.filter((r) => a.includes(r.id) && r.deleted),
      })) {
        if (f.pending?.hold) {
          ensure(
            lib.sign(f) === f.signature &&
              (await exists(dirname(f.pending.source))) &&
              !(await exists(f.pending.hold)),
            "请先还原资料并核对隔离文件，避免丢失定位信息",
          );
        }
      }
      await lib.commit((db) => {
        const targets = db.items.filter((r) => a.includes(r.id) && r.deleted);
        ensure(targets.length === a.length, "回收站内容已变化");
        db.garbage = allFiles({ items: targets });
        db.items = db.items.filter((r) => !a.includes(r.id));
      });
      try {
        await lib.sweep();
      } catch {
        lib.warnings.push("清理未完成，请检查磁盘权限并重新打开库");
      }
      return state();
    }
    default:
      await lib.commit((db) => {
        if (cmd === "project" || cmd === "folder") {
          const { n, p, parent, k } = a,
            project = cmd === "project";
          ensure(
            safeName(n) && n.length <= (project ? 32 : 48),
            "名称无效，请移除特殊字符或保留名称",
          );
          if (!project)
            ensure(p >= 0 && validDest(db, p, parent), "上级目录无效");
          const list = project
            ? db.projects
            : db.folders.filter((f) => f.p === p && f.parent === parent);
          ensure(
            !list.some(
              (v) =>
                v.n.normalize().toLowerCase() === n.normalize().toLowerCase(),
            ),
            "同级名称已存在",
          );
          if (project) db.projects.push({ n, k });
          else {
            db.folderSeq =
              Math.max(
                db.folderSeq || 0,
                db.folders.reduce((n, f) => Math.max(n, f.id), 0),
              ) + 1;
            db.folders.push({ id: db.folderSeq, n, p, parent });
          }
          return;
        }
        if (cmd === "prefill") {
          db.prefill = !db.prefill;
          return;
        }
        const r = db.items.find((r) => r.id === a.id);
        ensure(
          r && (cmd === "restore" ? r.deleted : !r.deleted),
          "资料状态已改变",
        );
        if (cmd === "restore" && a.deleted !== undefined)
          ensure(
            r.deleted === a.deleted && r.moveRev === a.moveRev,
            "回收记录已变化",
          );
        if (cmd === "fav") r.fav = !r.fav;
        else if (cmd === "del") {
          r.deleted = Date.now();
          r.moveRev++;
        } else if (cmd === "restore" || cmd === "move") {
          ensure(validDest(db, a.p, a.dir), "位置不可用，请重新选择");
          if (r.deleted || r.p !== a.p || r.dir !== a.dir) r.moveRev++;
          Object.assign(r, { deleted: false, p: a.p, dir: a.dir });
        } else if (cmd === "reattach") {
          const f = r.removed.find((f) => f.key === a.key);
          ensure(f, "附件不存在");
          r.files.push(f);
          r.removed = r.removed.filter((v) => v !== f);
          r.kind = classify(r.files, r.text, r.kind);
        } else throw Error("操作无效");
        r.updated = Date.now();
      });
      return lib.db;
  }
}
let switchingLibrary = false;
const sessionError = "资料库会话已变化或正在切换，请核对当前库后重试";
function currentSession(session) {
  return (
    !switchingLibrary &&
    !!lib &&
    typeof session === "string" &&
    !!session &&
    session === accessToken
  );
}
ipcMain.handle("models", async (e, cmd, a = {}, session) => {
  if (
    !win ||
    e.sender !== win.webContents ||
    e.senderFrame !== win.webContents.mainFrame
  )
    return { error: "窗口无效" };
  if (
    !currentSession(session) &&
    !(cmd === "view" && !lib && !switchingLibrary && session === undefined)
  )
    return { error: sessionError };
  try {
    switch (cmd) {
      case "view":
        return { data: models.view() };
      case "detect":
        return { data: await detect() };
      case "pick": {
        const file = await select("选择信任的模型可执行文件", false);
        if (!currentSession(session)) return { error: sessionError };
        selectedCLI = file;
        return { data: selectedCLI };
      }
      case "save": {
        const { mode, config, key } = a;
        if (mode !== "off") {
          const c = validate(mode, config);
          if (mode === "cli") {
            const detected = await detect();
            if (!currentSession(session)) return { error: sessionError };
            if (
              ![
                selectedCLI,
                models.config.cli.file,
                detected[c.adapter],
              ].includes(c.file)
            )
              return { error: "请通过文件选择器指定程序" };
            if (
              !(await confirm(
                "信任并启用此程序？",
                c.file +
                  "\n" +
                  (c.adapter === "custom"
                    ? JSON.stringify(c.args)
                    : c.adapter +
                      " · " +
                      {
                        auto: "自动检测代理",
                        direct: "直连",
                        manual: "手动代理 " + c.proxy?.url,
                      }[c.proxy.mode]) +
                  "\n程序将以当前用户权限运行，可能联网并产生费用。仅选择可信的纯文本模型程序。",
              ))
            )
              return { error: "已取消启用" };
          }
          if (
            mode === "api" &&
            !(await confirm(
              "允许向此接口发送所选资料？",
              c.url +
                "\n仅在主动请求时发送当前条目文本、附件名及候选目录。逐次勾选后还会发送附件正文和 OCR 摘录，可能产生费用。",
            ))
          )
            return { error: "已取消启用" };
        }
        if (!currentSession(session)) return { error: sessionError };
        return { data: await models.save(mode, config, key) };
      }
      case "clear":
        return { data: await models.save("off", {}, "", true) };
      case "cancel":
        models.cancel();
        return { data: true };
      case "list":
      case "test":
      case "suggest": {
        const current = lib,
          db = current?.db;
        const generation = content.generation;
        const attachmentUse = cmd === "suggest" && a.includeText === true;
        if (attachmentUse && content.blocked(current))
          return { error: "索引已停用，请先重建" };
        const data = await models.run(cmd, a, db, (signal) =>
          prepareAttachments(current, content, tickets, a, signal),
        );
        if (attachmentUse && generation !== content.generation)
          return { error: "附件授权已失效" };
        if (!currentSession(session)) return { error: sessionError };
        if (cmd === "suggest" && (lib !== current || lib.db !== db))
          return { error: "资料已变化，请重新分析" };
        return { data };
      }
      default:
        return { error: "不支持的模型操作" };
    }
  } catch (err) {
    return {
      error:
        err instanceof ModelError
          ? err.message
          : "模型操作失败，请检查配置和本机权限",
    };
  }
});
ipcMain.on("cancelMigration", (event, token) => {
  if (
    migration &&
    event.sender === migration.owner &&
    event.senderFrame === migration.owner.mainFrame &&
    token === migration.token
  )
    cancelMigration();
});
function currentSender(e, session) {
  return (
    e.sender === win.webContents &&
    e.senderFrame === e.sender.mainFrame &&
    currentSession(session)
  );
}
ipcMain.on("cancel", (e, session) => {
  if (currentSender(e, session)) cancelled = true;
});
ipcMain.on("dirty", (e, v, session) => {
  if (currentSender(e, session)) dirty = v;
});
// 只有本进程明确确认过的分区才进补交表。切库、普通 close 和弹窗中断都不产生清理授权。
const handoffs = new Map();
async function clearBinding(current, expected) {
  const row = (await protection.load(config)).roots[current.db.id];
  ensure(
    row &&
      row.root === current.root &&
      row.secret &&
      row.secret === current.secret &&
      row.identity === (await protection.rootId(current.root)) &&
      (!expected || row.identity === expected) &&
      row.rev === current.db.rev &&
      row.checksum === hash(current.db) &&
      guard.manifest(current.root, row.checksum),
    "清理绑定已变化，请重开原库核对",
  );
  return row.identity;
}
async function requestClear(cmd, reply) {
  const current = lib;
  const owner = win.webContents;
  const checkWindow = () =>
    ensure(
      !win.isDestroyed() &&
        owner === win.webContents &&
        !owner.isDestroyed() &&
        !owner.isCrashed(),
      "窗口已中断，请重开核对待确认清理",
    );
  const bound = await clearBinding(current);
  const disable = () => {
    models.cancel();
    content.suspend();
    // 通知和请求应答可能先后颠倒。两路都带撤权当刻的会话和代次，不能在收尾后重取。
    reply.disabled = { token: accessToken, generation: content.generation };
    if (!win.isDestroyed() && !owner.isDestroyed())
      owner.send("indexDisabled", reply.disabled);
  };
  const cancel = async (token) => {
    const warning = content.cancelClear(current, token);
    if (warning)
      await dialog.showMessageBox(win, {
        type: "warning",
        message: "取消已提交",
        detail: warning,
        buttons: ["知道了"],
      });
  };
  if (cmd === "cancelPending") {
    const token = content.cancelToken(current);
    if (
      !(await confirm(
        "取消待确认清理？",
        "将恢复此前的索引设置，可能重新读取旧缓存。",
      ))
    )
      return false;
    await clearBinding(current, bound);
    checkWindow();
    await cancel(token);
    return true;
  }
  let token;
  try {
    token = content.prepareClear(current);
  } catch (e) {
    // 原生独占改名可能已经生效，不能等 IPC 收尾关线程才让旧视图和模型任务失效。
    const blocked = content.blocked(current);
    if (blocked) disable();
    throw Error(
      "清理未受理，" +
        (blocked ? "保护状态待核对，已禁读。" : "") +
        "请核对权限和空间后重试 · " +
        e.message,
    );
  }
  disable();
  await clearBinding(current, bound);
  content.checkQuestion(current, token);
  checkWindow();
  if (
    !(await confirm(
      cmd === "clearIndex"
        ? "清空本库索引并停止建索引？"
        : "暂停建索引并清理本库缓存？",
      "原件与备份保留。显式重建后才恢复。",
    ))
  ) {
    await clearBinding(current, bound);
    checkWindow();
    if (token?.created) await cancel(token);
    return false;
  }
  await clearBinding(current, bound);
  content.checkQuestion(current, token);
  checkWindow();
  const key = content.paths(current).stop;
  handoffs.set(key, { current, bound, token });
  await content.stop(current, cmd === "clearIndex", token);
  handoffs.delete(key);
  return true;
}
async function finishClears() {
  await content.close();
  const errors = [];
  for (const [key, { current, bound, token }] of handoffs) {
    try {
      if (content.needsHandoff(current)) {
        await clearBinding(current, bound);
        content.handoff(current, token);
      }
      handoffs.delete(key);
    } catch (e) {
      errors.push(key + " · " + e.message);
    }
  }
  if (errors.length) throw Error(errors.join("\n"));
}
let closing = false,
  allowClose = false;
function closeWithIntent(e) {
  if (allowClose || !handoffs.size) return;
  e.preventDefault();
  if (closing || busy) return;
  closing = busy = true;
  models.cancel();
  finishClears()
    .catch((error) => {
      dialog.showErrorBox(
        "清理未完成，缓存可能残留",
        "请重开原库核对待确认状态并重试清理。" + error.message,
      );
    })
    .finally(() => {
      allowClose = true;
      if (win.isDestroyed()) app.quit();
      else win.close();
    });
}
ipcMain.handle("library", async (e, cmd, arg, session) => {
  ensure(
    e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame,
    "窗口无效",
  );
  const transition = ["start", "create", "open", "recover"].includes(cmd);
  // 旧窗口仍可发出命令，必须在读索引、取消任务和 finally 的同步之前拒绝。
  if (
    !currentSession(session) &&
    !(
      !lib &&
      !switchingLibrary &&
      session === undefined &&
      (transition || cmd === "choose")
    )
  )
    return { error: sessionError };
  // 原生选择框可能在收集页仍有未保存内容时被触发，激活前必须保留原会话。
  if (transition && lib && dirty) return { error: "请先保存或取消当前收集" };
  if (cmd === "contentQuery") {
    const data = await content.query(arg);
    return currentSession(session) ? { data } : { error: sessionError };
  }
  if (cmd === "indexStatus") {
    const rec = (await protection.load(config)).roots[lib.db.id]?.retired;
    if (!currentSession(session)) return { error: sessionError };
    const status = await content.query("");
    if (!currentSession(session)) return { error: sessionError };
    return {
      data: {
        ...status,
        snapshot: rec?.snapshot,
        snapshotBytes: rec?.bytes,
        snapshotUsage: rec?.usage,
        time: rec?.time,
      },
    };
  }
  const readOnly = ["preview", "describe", "release"].includes(cmd);
  if (busy && !readOnly) return { error: "请等待当前任务结束" };
  if (!readOnly) {
    busy = true;
    cancelled = false;
  }
  if (transition) switchingLibrary = true;
  const reply = {};
  try {
    if (["clearIndex", "pauseIndex", "cancelPending"].includes(cmd)) {
      reply.data = await requestClear(cmd, reply);
      if (cmd === "cancelPending" && reply.data)
        reply.indexGeneration = content.generation;
      return reply;
    }
    if (cmd === "rebuildIndex" || cmd === "retryIndex") {
      content.sync(lib, cmd === "rebuildIndex" ? "rebuild" : "retry");
      return { data: true, indexGeneration: content.generation };
    }
    // 写入尚未落盘时就撤销旧任务的提交权，失败后也按当前清单重新建立会话。
    if (
      !readOnly &&
      !transition &&
      ![
        "backup",
        "choose",
        "export",
        "reveal",
        "revealLib",
        "openFile",
        "source",
      ].includes(cmd)
    ) {
      models.cancel();
      content.suspend();
    }
    const currentLib = lib,
      before = lib?.db;
    const data = await dispatch(cmd, arg);
    if (lib && lib === currentLib && before !== lib.db)
      await protection.bind(config, lib);
    return { data };
  } catch (error) {
    return { ...reply, error: message(error) };
  } finally {
    if (!readOnly) {
      if (transition) switchingLibrary = false;
      busy = false;
      // 索引是派生数据，失败不能改变已提交的资料操作结果。
      try {
        if (!transition || (lib && session !== accessToken))
          content.sync(lib, cmd === "relink" ? "refresh" : undefined);
      } catch {
        content.close();
      }
    }
  }
});
app.commandLine.appendSwitch("disable-background-networking");
if (!app.requestSingleInstanceLock()) app.quit();
else
  app.whenReady().then(async () => {
    content = new ContentIndex(app.getPath("userData"));
    config = app.getPath("userData");
    models = new Providers(
      join(app.getPath("userData"), "models.json"),
      safeStorage,
      45000,
      (url) => session.defaultSession.resolveProxy(url),
    );
    await models.load();
    defaultPath = join(app.getPath("home"), "拾页资料库");
    protocol.handle("asset", async (req) => {
      try {
        const url = new URL(req.url),
          token = url.searchParams.get("token"),
          rev = Number(url.searchParams.get("rev"));
        const f = activeFile(url.hostname, token, rev);
        ensure(
          /\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i.test(f.name),
          "无效图片",
        );
        const data = guard.bytes(lib.root, f);
        ensure(activeFile(url.hostname, token, rev) === f, "附件已变化");
        const type = f.name.split(".").at(-1).toLowerCase();
        return new Response(data, {
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": "image/" + (type === "jpg" ? "jpeg" : type),
          },
        });
      } catch {
        return new Response("", { status: 404 });
      }
    });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
        { role: "editMenu" },
        { role: "windowMenu" },
      ]),
    );
    win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 620,
      minHeight: 600,
      title: "拾页",
      autoHideMenuBar: true,
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 14, y: 17 },
      titleBarOverlay:
        process.platform === "win32" ? { color: "#e9edf3", height: 46 } : false,
      webPreferences: {
        preload: join(__dirname, "preload.js"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.webContents.on("destroyed", () => {
      cancelMigration();
      models.cancel();
    });
    win.webContents.on("render-process-gone", () => {
      cancelMigration();
      models.cancel();
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    // 正常退出会经过窗口关闭。窗口已销毁时，退出事件是最后一次受控补交机会。
    app.on("before-quit", (e) => {
      if (win.isDestroyed()) closeWithIntent(e);
    });
    win.on("close", (e) => {
      if (allowClose) return;
      if (busy) {
        cancelMigration();
        e.preventDefault();
        return;
      }
      if (
        dirty &&
        dialog.showMessageBoxSync(win, {
          message: "放弃未保存的更改？",
          buttons: ["继续编辑", "放弃更改"],
          defaultId: 0,
          cancelId: 0,
        }) === 0
      )
        return e.preventDefault();
      closeWithIntent(e);
    });
    await win.loadFile("index.html");
  });
app.on("window-all-closed", () => app.quit());
