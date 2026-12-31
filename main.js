const {
  app,
  safeStorage,
  session,
  BrowserWindow,
  dialog,
  shell,
  ipcMain,
  Menu,
  nativeImage,
  protocol,
} = require("electron");
const { join, dirname, sep } = require("node:path");
const guard = require("./guard"),
  { hash } = require("./chunks");
const fs = require("node:fs/promises"),
  { randomUUID } = require("node:crypto");
const {
  Library,
  SaveUnconfirmed,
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
const organizeTemplates = require("./organize-templates");
const organizeEngine = require("./organize-engine");
const organizeAi = require("./organize-ai");
const organizeAiTokens = new organizeAi.OrganizeAiTokenStore();
let activeOrganizePlanCtl = null;
function abortOrganizePlan() {
  if (activeOrganizePlanCtl) {
    try { activeOrganizePlanCtl.abort(); } catch {}
    activeOrganizePlanCtl = null;
  }
}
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
async function confirm(message, detail, okLabel = "确认") {
  return (
    (
      await dialog.showMessageBox(win, {
        signal: require("./read-session").session.getStore()?.signal,
        message,
        detail,
        buttons: ["取消", okLabel],
        defaultId: 0,
        cancelId: 0,
      })
    ).response === 1
  );
}
async function activate(next, created, initial, origin) {
  if (protection.takeRelocation(next)) initial="relocate";
  if (protection.takeUpgrade(next)) initial="upgrade";
  if (protection.takeAdoption?.(next)) { created = next; initial = "adopt"; }
  let enabled = true;
  if (!next.bound) {
    try {
      await protection.bind(config, next);
    } catch (error) {
      // 建库、恢复或打开时的主清单可能已经写入。登记失败不能触发旧会话续投。
      // 普通登记已在放门前按原会话处理，迟到的异常不能再撤后继许可。
      throw Error((guard.orderBusy?.(error) ? "登记锁正忙。" : "登记未确认。") +
        "目标可能已写入，请先核对，勿重复操作。" + message(error));
    }
  } else {
    try {
      guard.requireOrder(config);
    } catch (error) {
      // 已绑定库仍可查看，当前激活不得因下一次 finally 预检通过而补发。
      enabled = false;
      next.warnings.push(error.message);
    }
  }
  models.cancel();
  tickets.clear();
  if (typeof abortOrganizePlan === "function") abortOrganizePlan();
  if (typeof organizeEngine !== "undefined") organizeEngine.clearSessionCache();
  if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
  await content.close();
  // 登记、根身份和迁移预检通过后才允许按库续清，失败仍可查看原件并重试。
  if (!content.publishing) {
    enabled = false;
    next.warnings.push("索引未获准继续，保留现场核对");
  }
  if (enabled) {
    try {
      await content.resume(next);
    } catch (error) {
      next.warnings.push(error.message);
    }
  } else content.lib = next;
  // 切换期间拒绝两边的普通请求，完成后一次交接库和会话。取消或预检失败仍保留原绑定。
  accessToken = randomUUID();
  dirty = false;
  lib = next;
  if (typeof bumpQuitDecision === "function") bumpQuitDecision();
  // 绑定激活时的会话；后继切库不能接管本轮索引许可。
  const token = accessToken, index = content, credential = next.secret;
  const session = (owner) =>
    index.publicationSession === session && enabled && !closing && !switchingLibrary && index.publishing &&
    !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed() &&
    owner === next && lib === next && next.secret === credential &&
    accessToken === token && content === index && index.profile === config &&
    !handoffs.has(index.paths(owner).stop);
  // 旧闭包即使被异步任务持有，也必须在撤销或完整交接后失效。
  index.publicationSession = session;
  if (created || initial) {
    try {
      ensure(enabled && index.publishing && !index.failures.has(index.paths(next).stop),"首库存前序不可用");
      if (initial === "adopt") {
        const { id: part, dir, stop } = index.paths(next), P = require("./private.cjs");
        const legacyPrefix = "content-v1-" + part + ".sqlite";
        ensure(
          !next.db.stage && !next.db.garbage && !next.db.pending && !next.db.tasks?.length &&
          !allFiles(next.db).some(f => f.pending || f.signature) &&
          guard.manifest(next.root, hash(next.db)) &&
          P.absent(stop) && P.absent(dir) &&
          !P.fs.readdirSync(config).some(n => n.startsWith(legacyPrefix)),
          "目标资料库存在历史索引残留或状态异常，已停止自动接入初始化，请保留现场核对",
        );
      }
      const genesis = origin && created === next && !initial ? protection.takeCreation(next,config,origin) : undefined;
      if (created) managementCall(index,next,"birthLibrary",{created,genesis});
      else ensure(next.bound && (initial==="upgrade" ? !!next.db.migration : initial==="relocate" && next.instance),
        "首库存登记未核实");
      // 升级和迁址的 W0/C0 已在登记事务内提交，不能借缺件重复创世。
      const {dir}=index.paths(next), F=require("node:fs");
      if (initial!=="relocate") { F.mkdirSync(dir,{mode:0o700}); guard.flush(config); }
      require("./private.cjs").directory(dir);
      ensure(!F.readdirSync(dir).length,"分区不是空目录");
      managementCall(index,next,"birth",{created:next});
    } catch (error) { index.publicationSession=null; throw error; }
  }
}
async function state() {
  ensure(!switchingLibrary, sessionError);
  return libraryState();
}
async function libraryState() {
  // 激活已交接新库，但普通请求仍须等切库结束。余量失败不能连带隐藏快照。
  const owner = lib,
    token = accessToken,
    transitioning = switchingLibrary,
    { root, db, secret } = owner,
    { id, rev } = db,
    stable = () =>
      lib === owner &&
      switchingLibrary === transitioning &&
      accessToken === token &&
      owner.root === root &&
      owner.secret === secret &&
      owner.db === db &&
      db.id === id &&
      db.rev === rev;
  let available = null,
    snapshotTime = null;
  try {
    available = await free(root);
  } catch {
    owner.warnings.push("无法取得剩余空间，请核对磁盘连接。");
  }
  ensure(stable(), sessionError);
  if (db.migration?.rule === 3) {
    const binding = await snapshotBinding(owner);
    ensure(stable(), sessionError);
    const record = snapshotInfo(owner, binding);
    if (record) snapshotTime = record.time || "时间未知";
    else owner.warnings.push(snapshotWarning);
  }
  return {
    accessToken,
    indexGeneration: content.generation,
    db,
    root,
    snapshotTime,
    free: available,
    warnings: owner.warnings.splice(0),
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
const snapshotWarning = "升级快照的来源未能确认，请重新打开当前资料库核对。";
async function snapshotBinding(owner, final = true) {
  try {
    // 退役目录可能在当前库外。以开库时核过的退役记录约束完整路径，不能只比目录名。
    const m = owner.db.migration;
    let receipt;
    if (final && m?.rule === 3) {
      if (!/^[a-f0-9-]{36}$/.test(m.id)) return null;
      const { readRecord } = require("./migration");
      receipt = await readRecord(join(config, m.id + ".retired"));
      // 不能让同改的登记和退役路径相互作证。解封阶段另存了原退役记录摘要。
      if (m.protocol === 4) {
        const phase = await readRecord(join(config, m.id + ".unseal"));
        if (
          phase.id !== m.id ||
          phase.seq !== 4 ||
          phase.stage !== "unsealing" ||
          phase.previous !== hash(receipt)
        )
          return null;
      }
    }
    const proof = {};
    const row = (await protection.load(config, proof)).roots[owner.db.id];
    return {
      registry: proof.identity,
      row,
      receipt,
      identity: m?.rule === 3 && (await protection.rootId(owner.root)),
    };
  } catch {
    return null;
  }
}
function snapshotInfo(owner, binding) {
  // 快照属于迁移时的版本，后续写入只改变当前登记。这里不授予回退资格。
  const { db, root, secret } = owner,
    m = db.migration,
    row = binding?.row,
    r = row?.retired,
    proof = binding?.receipt;
  if (
    !m?.id ||
    m.rule !== 3 ||
    !secret ||
    row?.root !== root ||
    row.secret !== secret ||
    !row.identity ||
    row.identity !== binding.identity ||
    row.rev !== db.rev ||
    r?.id !== m.id ||
    typeof r.snapshot !== "string" ||
    !r.snapshot.startsWith("/") ||
    proof?.id !== m.id ||
    proof.stage !== "complete" ||
    proof.seq !== 3 ||
    proof.targetId !== db.id ||
    !m.sourceId ||
    proof.sourceId !== m.sourceId ||
    !m.checksum ||
    proof.O !== m.checksum ||
    proof.N !== r.N ||
    proof.rev !== r.rev ||
    proof.snapshot !== r.snapshot ||
    typeof proof.parent !== "string" ||
    r.snapshot !== join(proof.parent, "snapshot-" + m.id) ||
    !Number.isSafeInteger(m.rev) ||
    r.rev !== m.rev + 1 ||
    r.rev > db.rev ||
    !r.N ||
    (db.rev === r.rev && row.checksum !== r.N) ||
    r.protocol !== m.protocol ||
    row.checksum !== hash(db) ||
    !guard.manifest(root, row.checksum)
  )
    return null;
  const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : undefined);
  const time =
    typeof r.time === "string" &&
    Number.isFinite(Date.parse(r.time)) &&
    new Date(r.time).toISOString() === r.time &&
    r.time === proof.time
      ? r.time
      : undefined;
  return {
    snapshot: r.snapshot,
    time,
    snapshotBytes: count(r.bytes),
    snapshotUsage: r.usage
      ? { logical: count(r.usage.logical), total: count(r.usage.total) }
      : undefined,
  };
}
function attachmentStates(inputs) {
  // 只按原提交组对位。空洞或缺失的附件描述不能作为对位证据。
  if (!Array.isArray(inputs)) return;
  let attached = false;
  for (const group of inputs) {
    if (!Array.isArray(group?.files)) return;
    for (const f of group.files) {
      if (!(typeof f?.key === "string" && f.key) &&
          !(typeof f?.ticket === "string" && f.ticket) &&
          !(f?.bytes instanceof Uint8Array)) return;
      attached = true;
    }
  }
  // 取消只在 errors 中记一项，未进入的整个尾段都要保留。
  if (attached) return Array(inputs.length).fill("unprocessed");
}
async function dispatch(cmd, a, states) {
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
          return await libraryState();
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
      guard.requireOrder(config);
      // 只有本次显式创建向原登记和初始控制行交接同一个来源，绝不从磁盘推测。
      const origin=Object.freeze({id:randomUUID()});
      const created=await protection.create(a ? chosen : defaultPath,origin);
      await activate(created,created,undefined,origin);
      return libraryState();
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
      return libraryState();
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
        await activate(next,undefined,"upgrade");
        return libraryState();
      }
      const space =
        process.platform === "darwin"
          ? await require("./capacity").capacity(dest, config, backup, 1)
          : undefined;
      guard.requireOrder(config);
      const next = await Library.restore(source, dir, space);
      if (
        !(await confirm(
          "已校验恢复 " + next.db.items.length + " 条资料，切换到恢复库？",
          dir + "\n原库保持不变。",
        ))
      )
        return null;
      await activate(next,next,"restore");
      return libraryState();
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
          if (states) states[index] = "saved";
        } catch (e) {
          // 先前已确认的项目仍在库中。当前项与剩余项均不能交给逐项重试。
          if (e instanceof SaveUnconfirmed) {
            // 累加前的 1 只证明本条最终记录已确认，不证明来源已移除。
            if (states) {
              if (e.savedCount === 1 && e.finalRecord === false) states[index] = "saved";
              else if (e.savedCount === 0 && typeof e.finalRecord === "boolean") states[index] = "unknown";
              else states[index] = null;
            }
            // 此前逐项成功与本项已确认入库分开计数，暂存和来源操作不计入。
            e.savedCount += result.length;
            throw e;
          }
          errors.push({ index, message: message(e) });
          if (states) states[index] = "failed";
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
    case "organizeTemplatesList":
      return organizeTemplates.listTemplates(config);
    case "organizeTemplatesSave":
      return organizeTemplates.saveCustomTemplate(config, a);
    case "organizeTemplatesDelete":
      return organizeTemplates.deleteCustomTemplate(config, typeof a === "string" ? a : a?.id);
    case "organizePreviewOffline": {
      ensure(a && typeof a === "object", "缺少整理预览参数");
      let templateFolders = a.templateFolders;
      let templateId = a.templateId || "";
      let templateName = a.templateName || "";
      if (!Array.isArray(templateFolders) || !templateFolders.length) {
        const tpl = await organizeTemplates.getTemplate(config, templateId || "general-5");
        templateFolders = tpl.folders;
        templateId = tpl.id;
        templateName = tpl.name;
      }
      if (typeof abortOrganizePlan === "function") abortOrganizePlan();
      const planCtl = new AbortController();
      activeOrganizePlanCtl = planCtl;
      let plan;
      try {
        plan = await organizeEngine.planOfflineOrganize(lib, {
          projectIndex: a.projectIndex,
          templateFolders,
          includeSubfolders: a.includeSubfolders === true,
          renameFiles: a.renameFiles !== false,
          renameCompositeFiles: a.renameCompositeFiles !== false,
          extractContent: a.extractContent !== false,
          signal: planCtl.signal,
        });
      } finally {
        if (activeOrganizePlanCtl === planCtl) activeOrganizePlanCtl = null;
      }
      return { ...plan, templateId, templateName };
    }
    case "autoOrganizeApply": {
      if (typeof abortOrganizePlan === "function") abortOrganizePlan();
      organizeEngine.clearSessionCache();
      let last;
      const result = await lib.applyAutoOrganize(a, {
        isCancelled: () => cancelled,
        progress: (name, x, total, idx, count) => {
          const status =
            `正在规范附件 (${idx}/${count}) · ${name} · ${Math.floor((x * 100) / (total || 1))}%`;
          if (status !== last && !win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send("progress", status);
            last = status;
          }
        },
      });
      return result;
    }
    case "autoOrganizeUndo": {
      if (typeof abortOrganizePlan === "function") abortOrganizePlan();
      organizeEngine.clearSessionCache();
      return lib.undoAutoOrganize(a?.batch);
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
    case "relink": {
      const f = findFile(a);
      const src = await select("选择内容与原件一致的文件", false);
      if (!src) return;
      ensure((await stream(src)) === f.hash, "文件内容不一致，无法关联");
      const dest = await lib.file(f).catch(async (e) => {
        if (e.code !== "ENOENT") throw e;
        return lib.file(f, true);
      });
      ensure(
        !(await exists(dest)),
        "库内已存在同名文件「" + f.name + "」，为防止覆盖已停止自动替换。请先在文件管理器中核对或移开该文件，再重试或重新导入。",
      );
      await fs.copyFile(src, dest, 1);
      await lib.verify(f);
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
      // 外层会先登记 sweep 后的最终版本，失败时不能发布未绑定状态。
      return;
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
        if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
        return { data: await models.save(mode, config, key) };
      }
      case "clear":
        if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
        return { data: await models.save("off", {}, "", true) };
      case "cancel":
        models.cancel();
        if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
        return { data: true };
      case "organizeAiTreePreview": {
        const current = lib,
          db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const includeContent = a.includeContent === true;
        if (includeContent && (content.blocked(current) || content.stopState(current))) {
          return { error: "索引已停用，请先重建" };
        }
        let excerpts;
        if (includeContent) {
          const targetItems = db.items.filter(
            (r) =>
              !r.deleted &&
              r.p === a.projectIndex &&
              (a.includeSubfolders === true || (r.dir || 0) === 0),
          );
          excerpts = await organizeAi.collectRedactedExcerpts(current, targetItems);
          if (!currentSession(session) || lib !== current || lib.db !== db) {
            return { error: sessionError };
          }
          if (content.blocked(current) || content.stopState(current)) {
            return { error: "附件授权已失效" };
          }
        }
        const preview = organizeAi.buildOrganizeTreePreview(db, a.projectIndex, {
          includeSubfolders: a.includeSubfolders === true,
          includeContent,
          includeNoteAndTags: a.includeNoteAndTags !== false,
          excerpts,
        });
        const confirmToken = organizeAiTokens.issue({
          kind: "tree",
          libraryId: db.id,
          rev: db.rev,
          session,
          projectIndex: a.projectIndex,
          payloadDigest: preview.payloadDigest,
          data: { preview },
        });
        return { data: { ...preview, confirmToken, modelMode: models.config.mode } };
      }
      case "organizeAiTreeRun": {
        const current = lib,
          db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const data = await organizeAi.runOrganizeAiTree({
          models,
          tokenStore: organizeAiTokens,
          confirmToken: a.confirmToken,
          libraryId: db.id,
          rev: db.rev,
          session,
          payloadDigest: a.payloadDigest,
        });
        if (!currentSession(session)) return { error: sessionError };
        if (lib !== current || lib.db !== db) {
          return { error: "资料已变化，请重新分析" };
        }
        return { data };
      }
      case "organizeAiClassifyPreview": {
        const current = lib,
          db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const includeContent = a.includeContent === true;
        if (includeContent && (content.blocked(current) || content.stopState(current))) {
          return { error: "索引已停用，请先重建" };
        }
        let templateFolders;
        let slots;
        if (Array.isArray(a.aiFolders) && a.aiFolders.length) {
          slots = organizeAi.resolveAiTreeSlots(a.aiFolders, db.folders, a.projectIndex);
          templateFolders = organizeAi.buildTemplateFoldersFromAiTree(
            a.aiFolders,
            db.folders,
            a.projectIndex,
          );
        } else if (Array.isArray(a.templateFolders) && a.templateFolders.length) {
          templateFolders = a.templateFolders;
          slots = organizeTemplates.resolveTemplateFolders(
            templateFolders,
            db.folders,
            a.projectIndex,
          );
        } else {
          const tpl = await organizeTemplates.getTemplate(
            config,
            a.templateId || "general-5",
          );
          if (!currentSession(session) || lib !== current || lib.db !== db) {
            return { error: sessionError };
          }
          templateFolders = tpl.folders;
          slots = organizeTemplates.resolveTemplateFolders(
            templateFolders,
            db.folders,
            a.projectIndex,
          );
        }
        const candidates = slots.map((s) => ({
          id: s.slotId,
          name: s.name,
          shortLabel: s.shortLabel,
        }));
        let excerpts;
        if (includeContent) {
          const idSet =
            Array.isArray(a.targetItemIds) && a.targetItemIds.length
              ? new Set(a.targetItemIds)
              : null;
          const targetItems = db.items.filter(
            (r) =>
              !r.deleted &&
              r.p === a.projectIndex &&
              (idSet
                ? idSet.has(r.id)
                : a.includeSubfolders === true || (r.dir || 0) === 0),
          );
          excerpts = await organizeAi.collectRedactedExcerpts(current, targetItems);
          if (!currentSession(session) || lib !== current || lib.db !== db) {
            return { error: sessionError };
          }
          if (content.blocked(current) || content.stopState(current)) {
            return { error: "附件授权已失效" };
          }
        }
        const preview = organizeAi.buildOrganizeClassifyPreview(
          db,
          a.projectIndex,
          candidates,
          a.targetItemIds,
          {
            includeSubfolders: a.includeSubfolders === true,
            includeContent,
            includeNoteAndTags: a.includeNoteAndTags !== false,
            excerpts,
          },
        );
        const confirmToken = organizeAiTokens.issue({
          kind: "classify",
          libraryId: db.id,
          rev: db.rev,
          session,
          projectIndex: a.projectIndex,
          payloadDigest: preview.payloadDigest,
          data: {
            preview,
            templateFolders,
            slots,
            options: {
              includeSubfolders: a.includeSubfolders === true,
              renameFiles: a.renameFiles !== false,
              renameCompositeFiles: a.renameCompositeFiles !== false,
              extractContent: a.extractContent !== false,
            },
          },
        });
        return { data: { ...preview, confirmToken, modelMode: models.config.mode } };
      }
      case "organizeAiClassifyRun": {
        const current = lib,
          db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const data = await organizeAi.runOrganizeAiClassify({
          lib: current,
          models,
          tokenStore: organizeAiTokens,
          confirmToken: a.confirmToken,
          libraryId: db.id,
          rev: db.rev,
          session,
          payloadDigest: a.payloadDigest,
          checkSession: () =>
            currentSession(session) && lib === current && lib.db === db,
          onBatchProgress: (idx, total) => {
            if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send(
                "progress",
                `正在 AI 分类 (${idx}/${total} 批)…`,
              );
            }
          },
        });
        if (!currentSession(session)) return { error: sessionError };
        if (lib !== current || lib.db !== db) {
          return { error: "资料已变化，请重新分析" };
        }
        return { data };
      }
      case "list":
      case "test":
      case "suggest": {
        const current = lib,
          db = current?.db;
        const generation = content.generation;
        const attachmentUse = cmd === "suggest" && a.includeText === true;
        // 已接管的本地许可不能开启原先由物理停建件挡住的模型摘录或直接重读路径。
        if (attachmentUse && (content.blocked(current) || content.stopState(current)))
          return { error: "索引已停用，请先重建" };
        const data = await models.run(cmd, a, db, (signal) =>
          prepareAttachments(
            current,
            content,
            tickets,
            a,
            signal,
            () => currentSession(session) && lib === current && lib.db === db &&
              (!attachmentUse || (!content.stopState(current) && !content.blocked(current))),
          ),
        );
        if (attachmentUse && (generation !== content.generation || content.blocked(current) ||
            content.stopState(current)))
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
  if (currentSender(e, session)) {
    cancelled = true;
    if (typeof abortOrganizePlan === "function") abortOrganizePlan();
    if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
  }
});
ipcMain.on("dirty", (e, v, session) => {
  if (currentSender(e, session)) {
    dirty = v;
    if (typeof bumpQuitDecision === "function") bumpQuitDecision();
  }
});
// 只有本进程明确确认过的分区才进补交表。切库、普通 close 和弹窗中断都不产生清理授权。
const handoffs = new Map();
async function clearBinding(current, expected, exclusive = false) {
  const { roots } = await protection.load(config),
    row = roots[current.db.id];
  ensure(
    row &&
      row.root === current.root &&
      row.secret &&
      row.secret === current.secret &&
      row.identity === (await protection.rootId(current.root)) &&
      (!expected || row.identity === expected) &&
      (!exclusive || !Object.entries(roots).some(([id, other]) =>
        id !== current.db.id && (other.root === row.root || other.identity === row.identity))) &&
      row.rev === current.db.rev &&
      row.checksum === hash(current.db) &&
      guard.manifest(current.root, row.checksum),
    "清理绑定已变化，请重开原库核对",
  );
  return row.identity;
}
// 显示序号仅用于识别陈旧按钮，不向窗口发送连接、凭据或内部投递标识。
let retrySerial = 0;
function currentRetry(index, r, e, session) {
  return !!r && r === index.interruptedRetry && !!r.origin &&
    r.session === session && r.frame === e.senderFrame && currentSender(e, session) &&
    !win.isDestroyed() && !e.sender.isDestroyed() && !e.sender.isCrashed() &&
    content === index && lib === r.scope.lib && config === index.profile &&
    !index.starting && !index.closing && index.sameQuery(r.scope) &&
    index.live === r.live && r.live.delivery === r.delivery &&
    index.epoch === r.live.epoch && Atomics.load(index.epoch, 0) === r.epoch &&
    !index.blocked(lib, true) && index.awaitingRetry.has(r.live.stop);
}
async function retryBinding(index, r, e, session) {
  try {
    if (!currentRetry(index, r, e, session)) return false;
    await clearBinding(lib, r.origin.root, true);
    return true;
  } catch {
    return false;
  }
}
// 只在原生确认后的本次同步栈交出清理事实。窗口参数不能指定意图、登记或完成落点。
let clearCall;
function withClear(intent, call) {
  ensure(!clearCall, "清理提交重入");
  clearCall = intent;
  try { return call(); }
  finally { clearCall = undefined; }
}
function recordClear(index, current, intent) {
  withClear(intent, () => guard.local.record(index.localScope(current), intent));
}
// 已核的活跃决定、已提交的清后终态均走原只读判断。重开只在清理完成后尝试收束停建。
function reviewClearOnOpen(index, owner) {
  if (!index.publicationSession?.(owner) || index.stopState(owner) !== "paused") return false;
  try {
    const route = index.rebuildRoute(owner);
    if (route === "managed" || route === "cleared") return false;
  } catch {
    // 未完会拒绝普通取证。只有下方独立确认的完整原操作才有资格补记。
  }
  const scope = Object.freeze({ ...index.localScope(owner), reviewing:true });
  return withClear(scope, () => guard.settleClear(scope));
}
function localContext(scope, intent) {
  const index = content, session = index.publicationSession, db = lib?.db;
  ensure(index.lib === lib && db && index.profile === config && scope.profile === config &&
    scope.root === lib.root && scope.partition === index.paths(lib).id &&
    (!scope.library || scope.library === db.id) && (!scope.session || scope.session === session) &&
    typeof session === "function" && !closing && !switchingLibrary && index.publishing &&
    !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed(), "当前库已变化");
  const key = index.paths(lib).stop;
  if (scope.reviewing) ensure(clearCall === scope && !intent && lib.bound === true &&
    !lib.priorRoots?.length && !db.stage && !db.garbage &&
    !index.worker && !index.live && !index.starting && !index.temporaryJobs.size &&
    !index.unavailable.has(key) && !index.awaitingRetry.has(key) &&
    index.stopState(lib) === "paused", "清理结果待核对");
  if (intent) ensure(clearCall === intent && intent.current() && intent.bound, "本次清理已失效");
  if (intent && intent.kind !== "cleared") {
    // 确认后的交接本来就要封住发布，只允许原问题的否决，不许借道读取。
    const pending = handoffs.get(key);
    if (intent.early) ensure(!pending && session(lib), "停建会话已变化");
    else ensure(pending && pending.current === lib && pending.token === intent.token &&
      pending.bound === intent.bound, "清理交接已变化");
    index.checkQuestion(lib, intent.token);
  } else {
    const dispute = index.disputes.get(scope.partition);
    ensure(session(lib) && !index.stopping && !index.closing && !index.failures.has(key) &&
      !index.isolated.has(key) && (!dispute || !Atomics.load(dispute, 0)), "本库当前不可发布");
    if (intent) ensure(!index.live && !index.worker && !index.temporaryJobs.size &&
      index.stopState(lib) === "paused" && intent.marker, "清理尚未确认");
  }
  if (scope.ticket) ensure(scope.ticket.gate === index.live?.gate && !scope.ticket.invalid &&
    (!scope.ticket.dispute || !Atomics.load(scope.ticket.dispute, 0)), "发布轮次已变化");
  return { key: session, lib, library: db.id, rev: db.rev, digest: hash(db) };
}
function localChoice(scope, ref, target) {
  localContext(scope);
  return content.localChoice(scope, ref, target);
}
// 管理凭据不进入普通访问栈，也不跨 await 保存。逐次从原窗口、实例、租约和退场槽重核。
const temporaryOwners = new WeakMap(), returning=new WeakMap(), leaseOwners=new WeakMap();
function releasable(ref) {
  const m=returning.get(ref);
  return !!m && m.released===ref && temporaryOwners.get(ref)===m.live && m.index.live===m.live &&
    m.live.owner===m.owner && !m.live.exited && m.op==="retireTemporary" && management.get(m.scope)===m;
}
const management = new WeakMap(), decisions = new WeakMap(), confirmations = new WeakMap();
const installer = require("./order-install.cjs"), inventory = require("./cleanup-inventory.cjs");
let deciding;
function managed(scope) { return management.has(scope); }
function managementSeat(scope, cause, event) {
  const m = management.get(scope);
  ensure(m && m.cause === cause && (m.event === event || (cause === "catalog" && m.op === event.op)) &&
    content === m.index && content.lib === lib && lib === m.owner && lib.db === m.db &&
    lib.secret === m.secret && (content.publicationSession === m.session ||
      (content.publicationSession===null && m.ending && leaseOwners.get(m.live)?.session===m.session)) && scope.session === m.pin &&
    accessToken === m.token && content.profile === config && scope.partition === content.paths(lib).id &&
    scope.root === lib.root && scope.library === lib.db.id && scope.digest === hash(lib.db), "管理持有已失效");
  if (m.event === undefined) m.event = event;
  ensure(m.event === event, "管理动作被替换");
  if (cause === "start" || cause === "revoke" || m.op === "temporary" || m.op === "create")
    localContext({...scope,session:m.session});
  return {key:m.session, lib, library:lib.db.id, rev:lib.db.rev, digest:scope.digest};
}
function orderEvidence(c,q) {
  const index = content, closed = !index.live && !index.worker && !index.closing && !index.temporaryJobs.size;
  if (c.purpose === "registry") return {closed};
  ensure(lib && index.lib === lib && lib.db.id === q.library && lib.root === q.root &&
    index.paths(lib).id === q.partition && index.profile === config, "当前登记不一致");
  const key=index.paths(lib).stop, h=handoffs.get(key);
  const e = {closed,instance:lib.instance,previous:lib.priorRoots?.map((root,i)=>[require("./private.cjs").hash(root),lib.priorInstances?.[i]??null])||[],oldRoots:!index.priorIntact(lib),
    conflict:!!lib.db.stage || !!lib.db.garbage, quarantine:index.isolated.has(key) ||
    !!Atomics.load(index.disputes.get(q.partition) || idleDispute,0),handoff:!!h};
  if (c.cause) {
    const m = management.get(c.scope);
    managementSeat(c.scope,c.cause,c.event);
    if (c.cause==="retire") {
      const l=m.live;
      ensure(l===index.live && l.owner===lib && !l.parsing.size && !index.temporaryJobs.size &&
        (m.event.unstarted ? !l.worker && !index.worker && !l.requested && !l.exited &&
          !l.epoch.some(Boolean) && !l.retire.some(Boolean) :
          l.requested && l.exited && l.exitCode===0 && Atomics.load(l.retire,0)===1 &&
          Atomics.load(l.retire,1)===1 && !Atomics.load(l.epoch,1)), "退场证明变化");
    }
    Object.assign(e,{event:m.event,lease:m.live?.lease,actor:m.live?.actor,released:m.released});
    if (m.cleaning) {
      ensure(h && h.token===m.cleaning && h.current===lib && h.sealed && closed &&
        index.stopping && h.cmd===m.command && index.priorIntact(lib) && !index.questionId(lib), "清理交接尚未收束");
      Object.assign(e,{cleaning:true,command:h.cmd,handoff:false,request:h.request,confirmation:h.confirmation,question:h.token.identity});
    }
  }
  if (c.early) {
    ensure(clearCall===c.intent && c.intent.current(), "确认已失效");
    e.intent=c.intent; e.confirmation=confirmations.get(c.intent);
  }
  if (c.action?.kind === "rebuild") {
    ensure(deciding?.action.current() && deciding.request===c.action.request, "重建决定已失效");
    Object.assign(e,{decision:deciding.decision,request:deciding.request,entry:deciding.entry});
  }
  return e;
}
const idleDispute=new Uint8Array(new SharedArrayBuffer(1));
function managementCall(index,owner,op,details={}) {
  // 超时可以先撤发布会话。只容原租约在同一窗口交回临时件和退出证明，不能借旧会话重启。
  const ending=op==="retire" || op==="retireTemporary", prior=ending && leaseOwners.get(details.live);
  if (ending) ensure(prior && prior.index===index && prior.owner===owner && prior.token===accessToken &&
    prior.lease===details.live.lease && prior.actor===details.live.actor && prior.secret===owner.secret &&
    (index.publicationSession===null || index.publicationSession===prior.session),"非原租约");
  ensure(index===content && owner===lib && index.lib===owner && index.publishing && (index.publicationSession || ending),
    "无管理会话");
  const pin=Object.freeze({});
  const scope=Object.freeze({...index.localScope(owner),session:pin}), {live, released, cleaning}=details;
  const cause=["start","retire","revoke","birthLibrary"].includes(op)?(op==="birthLibrary"?"birth":op):"catalog";
  const m={scope,command:details.command,pin,cause,op,owner,index,db:owner.db,secret:owner.secret,token:accessToken,ending,session:ending?prior.session:index.publicationSession,live,released,cleaning};
  if (cause==="birth") {
    ensure(details.created===owner && !owner.instance && !owner.priorRoots?.length && !index.live, "非本次新建");
    m.event=Object.freeze({fresh:true,noHistory:true,...(details.genesis ? {genesis:details.genesis} : {})});
  } else if (cause==="start") {
    ensure(!index.live && !index.worker && !index.closing && !index.temporaryJobs.size &&
      !switchingLibrary && !closing && !index.stopping && !handoffs.has(index.paths(owner).stop), "已有写者");
    m.event=Object.freeze({event:live.lease,actor:live.actor});
  } else if (cause==="retire") {
    const absent=details.unstarted===true && !live.worker && !index.worker && !live.requested && !live.exited &&
      !live.epoch.some(Boolean) && !live.retire.some(Boolean);
    ensure(index.live===live && live.owner===owner && (absent || (live.requested && live.exited && live.exitCode===0 &&
      Atomics.load(live.retire,0)===1 && Atomics.load(live.retire,1)===1 && !Atomics.load(live.epoch,1))) &&
      !index.temporaryJobs.size && !live.parsing.size, "写者尚未退场");
    m.event=Object.freeze({event:randomUUID(),lease:live.lease,actor:live.actor,closed:true,exited:!absent,unstarted:!!absent});
  } else if (cause==="revoke") {
    ensure(!index.live && !index.worker && !index.temporaryJobs.size && !index.closing, "撤权前须退场");
    m.event=Object.freeze({event:randomUUID()});
  } else if (["temporary","retireTemporary","create"].includes(op)) {
    ensure(index.live===live && live.owner===owner && !live.exited, "派生租约已失效");
    if (op==="retireTemporary") ensure(temporaryOwners.get(released)===live && details.args?.[0]===released,
      "临时件原持有已失效");
    if (op!=="retireTemporary") ensure(index.publicationSession(owner) && !index.stopping && !index.closing, "派生已关闭");
  } else if (op==="birth") {
    ensure(!index.stopping && !index.closing && !closing && !handoffs.size &&
      (details.created===owner || (index.live===live && live.owner===owner && index.publicationSession(owner))), "分区不可创建");
  } else if (op!=="next") {
    const h=handoffs.get(index.paths(owner).stop);
    ensure(cleaning && h?.current===owner && h.token===cleaning && h.sealed && index.stopping &&
      ["resumeFromPaused","drain","capture","remove","complete","verify"].includes(op), "非清理职责");
  }
  management.set(scope,m);
  try {
    if (cause!=="catalog") {
      const value=guard.manageOrder(scope,cause,m.event);
      if (cause==="start") leaseOwners.set(live,{index,owner,token:m.token,secret:m.secret,session:m.session,lease:live.lease,actor:live.actor});
      if (cause==="retire") leaseOwners.delete(live);
      return value;
    }
    if (op==="next") return installer.inventorySource().next(scope);
    if (op==="retireTemporary") {
      ensure(!returning.has(released),"重复退件");
      returning.set(released,m);
    }
    const answer=inventory[op](scope,...(details.args||[]));
    if (op==="temporary") temporaryOwners.set(answer,live);
    if (op==="retireTemporary") {
      ensure(answer===true && releasable(released),"退件未核回");
      temporaryOwners.delete(released);
    }
    return answer;
  } finally { if (released && returning.get(released)===m) returning.delete(released); management.delete(scope); }
}
function recordDecision(index,owner,intent) {
  const d=decisions.get(intent.action);
  ensure(!deciding && d && intent.current(), "重建决定未确认");
  deciding=d;
  try { guard.local.record(index.localScope(owner),intent); }
  finally { deciding=undefined; decisions.delete(intent.action); }
}
async function revokeIndex(session) {
  const owner=lib,index=content;
  ensure(currentSession(session) && index.publicationSession?.(owner), "会话失效");
  await index.close();
  ensure(currentSession(session) && content===index && lib===owner && index.publicationSession(owner), "撤权对象变化");
  managementCall(index,owner,"revoke");
  index.publicationSession=null;
  index.suspend();
  models.cancel();
  return true;
}
// 入口可能由 Electron 的装载器包装。只在模块求值时交出私有闭包，不经通用导出查找。
installer.bindMain(module,Object.freeze({orderEvidence,managed,releasable}));
guard.bindMain(module,Object.freeze({localContext,localChoice,managed,managementSeat}));
async function requestClear(cmd, reply, options = {}) {
  const skipConfirm = options?.skipConfirm === true;
  const current = lib;
  const owner = win.webContents;
  const index = content, db = current.db, session = index.publicationSession, access = accessToken;
  const same = () => content === index && current === lib && current.db === db &&
    index.lib === current && session === index.publicationSession && !switchingLibrary &&
    accessToken === access && win.webContents === owner;
  const checkWindow = () =>
    ensure(
      !win.isDestroyed() &&
        owner === win.webContents &&
        !owner.isDestroyed() &&
        !owner.isCrashed(),
      "窗口已中断，请重开核对待确认清理",
    );
  const bound = await clearBinding(current);
  await guard.orderTurn(undefined,true);
  ensure(same(), "清理会话已变化");
  const disable = () => {
    models.cancel();
    if (typeof abortOrganizePlan === "function") abortOrganizePlan();
    if (typeof organizeEngine !== "undefined") organizeEngine.clearSessionCache();
    if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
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
        "取消未完成的清理？",
        "将撤销上次未完成的清理请求，并恢复此前的索引设置。",
      ))
    )
      return false;
    await clearBinding(current, bound);
    checkWindow();
    ensure(same(), "清理会话已变化");
    await cancel(token);
    return true;
  }
  // 问题件在位后不能再推断此前状态。取不到独立初建依据时仍须走原否决路径。
  let first, enroll, token;
  ensure(cmd==="clearIndex" || cmd==="pauseIndex","清理命令错误");
  ensure(index.priorIntact(current), "历史分区未核清，不接受本次清理");
  ensure(index.stopState(current) !== "question", "请先取消待确认清理，再重新发起清理并确认");
  first = protection.firstClear(content, current);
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
  ensure(!token || token.created === true, "请先取消待确认清理，再重新发起清理并确认");
  disable();
  await content.drain();
  await clearBinding(current, bound);
  content.checkQuestion(current, token);
  checkWindow();
  ensure(same(), "清理会话已变化");
  // 询问只取前序，不改变决定。弹窗迟答不能交给后继。
  const request = randomUUID(), kind = cmd === "clearIndex" ? "clear" : "pause";
  const intent = Object.freeze({ early:true, kind, current:same, token, bound, request });
  let block;
  if (token) {
    try { block = withClear(intent, () => guard.prepareStop(index.localScope(current), intent)); }
    catch {} // 独立前序不可得仍保留原交接与清理，不借此声称停建。
  }
  if (
    !skipConfirm &&
    !(await confirm(
      cmd === "clearIndex"
        ? "清空本库缓存并停止建索引？"
        : "停止建索引并清空本库缓存？",
      cmd === "clearIndex"
        ? "清空后将停止建索引，重启不会自动恢复。原件与备份保留，不擦除系统快照。"
        : "将中断当前索引任务并删除本机缓存，重启不会自动恢复。原件与备份保留。",
    ))
  ) {
    await clearBinding(current, bound);
    checkWindow();
    ensure(same(), "清理会话已变化");
    if (token?.created) await cancel(token);
    return false;
  }
  // 原生确认只绑定本次在栈意图。提前否决失答不能再进入删除阶段。
  const confirmation=randomUUID();
  try {
    ensure(block && token?.created && same(), "无完整停建前序");
    confirmations.set(intent,confirmation);
    withClear(intent,block);
  } catch (error) { index.publicationSession=null; throw error; }
  finally { confirmations.delete(intent); }
  try {
    ensure(same(), "清理会话已变化");
    await clearBinding(current, bound);
    ensure(same(), "清理会话已变化");
    content.checkQuestion(current, token);
    checkWindow();
  } catch (error) {
    if (same()) index.publicationSession = null;
    throw error;
  }
  const key = content.paths(current).stop;
  // 发布会话在交接期必须为假。只在确认后、交接前同步核销首次资格，绝不把这段持有带进等待。
  // 用户已确认且原问题件仍在。否决先于清理，失败仍保留原请求和原收尾职责。
  let stopped = false;
  try {
    if (first) enroll=first(token,bound);
    const handoff={cmd,current,bound,token,request,confirmation,sealed:false};
    handoffs.set(key,handoff);
    if (first) ensure(typeof enroll==="function", "首次清理未确认");
    else recordClear(index,current,{kind,current:same,token,bound,request});
    handoff.sealed=true;
    await index.stop(current,cmd==="clearIndex",token);
    ensure(handoffs.get(key)===handoff && same(), "清理交接变化");
    handoffs.delete(key);
    stopped=true;
  } catch (error) { if (same()) index.publicationSession=null; throw error; }
  try {
    ensure(stopped && same() && !index.closing && !index.live && !index.worker &&
      !index.temporaryJobs.size && index.stopState(current) === "paused", "清理登记未确认");
    const marker = enroll ? enroll() : index.takeClearOrigin(current, token);
    ensure(marker, "清理回执失效");
    recordClear(index, current, { kind: "cleared", current: same, token, bound, marker,
      previous: enroll ? null : request, request: randomUUID() });
  } catch {
    if (same()) index.publicationSession = null;
    throw Error("索引缓存已清理，但停止记录尚未确认，请保留现场并核对，勿重复操作");
  }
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
  allowClose = false,
  quitDecisionGen = 0,
  quitDecisionPending = false;
function bumpQuitDecision() {
  quitDecisionGen++;
}
function closeWithIntent(e) {
  // 无清理意图也可能仍有后台提交。窗口关闭本身不能证明线程或摘录已退。
  if (allowClose || (!content.closeFailure && !handoffs.size && !content.live && !content.closing &&
      !content.temporaryJobs.size)) return;
  e.preventDefault();
  if (closing || busy || quitDecisionPending) return;
  bumpQuitDecision();
  closing = busy = true;
  models.cancel();
  if (typeof abortOrganizePlan === "function") abortOrganizePlan();
  if (typeof organizeEngine !== "undefined") organizeEngine.clearSessionCache();
  const currentDirty = () => typeof dirty === "boolean" && dirty;
  const currentLib = () => (typeof lib === "undefined" ? undefined : lib);
  const currentSessionToken = () => (typeof accessToken === "undefined" ? undefined : accessToken);
  const stillIsolated = () =>
    Boolean(
      content.closeFailure ||
        handoffs.size ||
        content.live ||
        content.closing ||
        content.temporaryJobs.size,
    );
  finishClears()
    .catch((error) => {
      // 原租约仍在时不伪造成功退出。异步告警不能封死窗口事件循环；
      // 通过单一决策锁与状态代次快照防止并发弹窗及状态漂移后绕过保护强关，显式次按钮仅保留隔离现场后退出。
      closing = busy = false;
      quitDecisionPending = true;
      const snap = {
        gen: quitDecisionGen,
        win,
        destroyed: !win || win.isDestroyed(),
        lib: currentLib(),
        live: content.live,
        session: currentSessionToken(),
      };
      void dialog
        .showMessageBox({
          type: "error",
          message: "索引收尾未完成，已隔离",
          detail: "请保留现场，核对原库和残留状态。" + error.message,
          buttons: ["保留窗口", "仍要退出（保留隔离现场）"],
          defaultId: 0,
          cancelId: 0,
        })
        .then((res) => {
          quitDecisionPending = false;
          if (res?.response !== 1) return;
          const sameWindow =
            !!win &&
            win === snap.win &&
            (snap.destroyed ? win.isDestroyed() : !win.isDestroyed());
          const unchanged =
            snap.gen === quitDecisionGen &&
            sameWindow &&
            currentLib() === snap.lib &&
            content.live === snap.live &&
            currentSessionToken() === snap.session &&
            !busy &&
            !currentDirty() &&
            !closing &&
            stillIsolated();
          if (unchanged) {
            allowClose = true;
            if (win.isDestroyed()) app.quit();
            else win.close();
            return;
          }
          // 旧确认已过期：严禁绕过保护强关；若当前 busy 则不打断正在进行的工作；
          // 若 !busy 且状态已变化，则对当前活动状态重新走正常受控退租流程。
          if (busy || closing) return;
          if (win && !win.isDestroyed()) {
            if (
              currentDirty() &&
              typeof dialog.showMessageBoxSync === "function" &&
              dialog.showMessageBoxSync(win, {
                message: "放弃未保存的更改？",
                buttons: ["继续编辑", "放弃更改"],
                defaultId: 0,
                cancelId: 0,
              }) === 0
            ) {
              return;
            }
            closeWithIntent({ preventDefault() {} });
          } else if (win && win.isDestroyed()) {
            closeWithIntent({ preventDefault() {} });
          }
        })
        .catch(() => {
          quitDecisionPending = false;
        });
    })
    .finally(() => {
      if (!closing || content.closeFailure || content.live || content.closing || content.temporaryJobs.size) return;
      allowClose = true;
      if (win.isDestroyed()) app.quit();
      else win.close();
    });
}
const userRebuild = require("./rebuild-action.cjs").create();
const shellURL = require("node:url").pathToFileURL(join(__dirname, "index.html")).href;
// 帧令牌不能独自证明文档没换过。导航即撤销在途查询，同页并发共享这一个标记。
let queryPage = Symbol();
function invalidateQueryPage() { queryPage = Symbol(); originalView = undefined; }
function inShell(e, frame) {
  const sender = win?.webContents;
  return !!sender && !win.isDestroyed() && !sender.isDestroyed() && !sender.isCrashed() &&
    e.type === "frame" && e.sender === sender && !!frame && frame === sender.mainFrame &&
    e.senderFrame === frame && !frame.isDestroyed() && !frame.detached &&
    frame.processId === e.processId && frame.url === shellURL;
}
ipcMain.handle("local-rebuild-prepare", async (e, entry, session, intent = "rebuild") => {
  try {
    const frame = e.senderFrame;
    if (!inShell(e, frame) || !currentSession(session) || busy ||
        (entry !== "settingsRebuild" && entry !== "searchRebuild") ||
        !["rebuild", "refresh", "clearAndRebuild"].includes(intent)) return null;
    const index = content, owner = lib, db = owner.db, rev = db.rev, window = win;
    const publish = index.publicationSession, frameToken = frame.frameToken;
    const present = () => win === window && inShell(e,frame) && !!frameToken &&
      frame.frameToken === frameToken && currentSession(session) && !closing &&
      lib === owner && owner.db === db && db.rev === rev && content === index &&
      index.lib === owner && config === index.profile && index.publicationSession === publish &&
      publish?.(owner) === true && !handoffs.has(index.paths(owner).stop);
    await guard.orderTurn();
    if (!present()) return null;
    const scope = index.localScope(owner);
    if (intent === "clearAndRebuild") {
      const { stop } = index.paths(owner);
      const st = index.stopState(owner);
      if (index.stopping || index.closing || index.failures.has(stop) || index.isolated.has(stop) ||
          !index.priorIntact(owner) || st === "question" || st === "clearing") return null;
      let eligible = false;
      try {
        if (!st && guard.local.untracked(scope)) eligible = true;
        else {
          const r = guard.local.route(scope);
          eligible = r === "managed" || r === "ordinary";
        }
      } catch { eligible = false; }
      if (!eligible) return null;
      return userRebuild.prepare(entry, session, frame, present, "clearAndRebuild", undefined, undefined, "clearAndRebuild");
    }
    const { mode, proof } = guard.local.prepareAction(scope);
    if (intent === "refresh" && mode !== "managed" && mode !== "ordinary") return null;
    // 只在受管重建投递前核原轮。送出本轮后代次必须改变，不能把旧票当作新票的授权。
    if (mode !== "managed") return userRebuild.prepare(entry,session,frame,present,mode,proof,undefined,intent);
    const origin = index.queryScope(), live = index.live, ticket = index.publication;
    const epoch = live && Atomics.load(live.epoch, 0);
    return userRebuild.prepare(entry,session,frame,present,mode,proof, () =>
      index.sameQuery(origin) && index.live === live && index.publication === ticket &&
      (!live ? !index.worker && !ticket :
        index.maintained && live.worker === index.worker && live.epoch === index.epoch && !live.exited &&
        Atomics.load(live.epoch, 0) === epoch && Atomics.load(live.epoch, 2) === 1 &&
        !Atomics.load(live.retire, 0) && !Atomics.load(live.retire, 1) &&
        ticket?.start && Atomics.load(ticket.start, 0) === 1 && index.canPublish()), intent);
  } catch { return null; }
});
ipcMain.handle("local-rebuild-activate", (e, entry, session, request, notice, intent = "rebuild") => {
  try {
    if (!inShell(e,e.senderFrame) || busy || !currentSession(session) ||
        !["rebuild", "refresh", "clearAndRebuild"].includes(intent)) throw Error();
    return userRebuild.invoke(e,entry,session,request,notice,
      action => {
        decisions.set(action,Object.freeze({entry,request,action,decision:randomUUID()}));
        return libraryRequest(e,"rebuildIndex",undefined,session,action);
      }, intent);
  } catch { return { error:"重建入口已失效，请核对当前库和索引状态" }; }
});
// 仅对本次显式新建且尚无任何资料的空库在激活后执行创世托管初始化；外部/恢复/升级/迁址库绝不进入此路径。
function autoFoundNewLibrary(e, owner) {
  const index = content, frame = e?.senderFrame;
  if (!frame || !inShell(e, frame) || !owner || lib !== owner || index.lib !== owner ||
      owner.db.rev !== 0 || owner.db.items.length !== 0 ||
      owner.db.migration || owner.instance || owner.priorRoots?.length ||
      index.foundingRoute(owner) !== "found") return false;
  const scope = index.localScope(owner);
  if (!guard.local.canFound(scope)) return false;
  const { mode, proof } = guard.local.prepareAction(scope);
  if (mode !== "found" || !proof?.genesis) return false;
  const db = owner.db, activeSession = index.publicationSession, session = accessToken;
  const frameToken = frame.frameToken, window = win;
  const present = () => win === window && inShell(e, frame) && !!frameToken &&
    frame.frameToken === frameToken && currentSession(session) && !closing &&
    lib === owner && owner.db === db && db.rev === 0 && content === index &&
    index.lib === owner && config === index.profile && index.publicationSession === activeSession &&
    activeSession?.(owner) === true && !handoffs.has(index.paths(owner).stop);
  const request = userRebuild.prepare("createLibrary", session, frame, present, "found", proof);
  return userRebuild.invoke(e, "createLibrary", session, request, "338/e5175", (action) => {
    decisions.set(action, Object.freeze({ entry: "createLibrary", request, action, decision: randomUUID() }));
    try {
      recordDecision(index, owner, {
        kind: "rebuild", notice: "338/e5175", event: e, frame, current: present, action,
      });
      return index.localMode(owner) === "managed";
    } finally {
      decisions.delete(action);
    }
  });
}
// 只有隔离预加载在原卡片的真实点击中发起查询。许可只归当前窗口的
// 这一份详情，不能把路径、清单或排序持有交给页面，也不能跨等待借用持有。
let originalView;
const originalChanged = "资料或文件状态已变化，请重新点开这条资料";
function denyReason(reason, text = originalChanged) {
  const err = Error(text);
  err.reason = reason;
  return err;
}
function checkOriginalView(view, e) {
  const { owner, db, index, frame, session, registration, route } = view;
  if (originalView !== view || closing || win !== view.window || !inShell(e, frame) ||
      typeof view.frameToken !== "string" || !view.frameToken.trim() ||
      frame.frameToken !== view.frameToken || queryPage !== view.page ||
      !currentSession(session) || lib !== owner || owner.root !== view.root || owner.db !== db ||
      owner.secret !== view.secret || db.rev !== view.rev || content !== index || index.profile !== config ||
      index.publicationSession !== view.publish || !index.sameQuery(view.round) ||
      index.publication !== view.publication)
    throw denyReason("view-changed");
  if (handoffs.has(index.paths(owner).stop)) throw denyReason("index-pending-clear");
  try { guard.requireOrder(config); }
  catch (err) {
    throw denyReason(guard.orderBusy?.(err) || guard.localYield?.(err) ? "lock-busy" : "index-quarantined");
  }
  let now;
  try { now = hash(guard.registration(config, owner)); }
  catch { throw denyReason("manifest-changed"); }
  const status = typeof index.originalStatus === "function"
    ? index.originalStatus(owner)
    : { route: index.originalRoute(owner) };
  const policy = status?.route;
  if (!["untracked", "cleared", "unsynced", "preview"].includes(policy))
    throw denyReason(status?.reason || "index-quarantined");
  if (route && (route !== policy || registration !== now))
    throw denyReason("view-changed");
  return { route: policy, registration: now };
}
function originalIdentity(view, f) {
  const { record, db, owner } = view;
  if (record.deleted || !db.items.includes(record) || !record.files.includes(f) ||
      !/^[a-f0-9]{64}$/.test(f.hash) || !Number.isSafeInteger(f.size) || f.size < 0)
    throw denyReason("view-changed");
  if (!lib || switchingLibrary || accessToken !== view.session || lib.db.rev !== view.rev)
    throw denyReason("view-changed");
  if (!guard.manifest(lib.root, hash(lib.db)))
    throw denyReason("manifest-changed");
  if (activeFile(f.key, view.session, view.rev) !== f)
    throw denyReason("view-changed");
  try {
    return guard.sourceIdentity(owner.root, f.key, f.name, f.size);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw denyReason("file-missing");
    if (err?.code === "EACCES" || err?.code === "EPERM") throw denyReason("file-unreadable");
    throw denyReason("file-modified");
  }
}
function beginOriginalView(e, arg, session) {
  const owner = lib, index = content, db = owner.db, frame = e.senderFrame;
  const record = db.items.find(r => r.id === arg.id);
  if (busy) throw denyReason("lock-busy");
  if (!currentSession(session) || !inShell(e, frame) || !record || record.deleted ||
      arg.rev !== db.rev || !record.files.length || !Array.isArray(arg.files) ||
      arg.files.length !== record.files.length ||
      !record.files.every((f, i) => f.key === arg.files[i].key && f.hash === arg.files[i].hash))
    throw denyReason("view-changed");
  return originalView = {
    owner, db, record, index, frame, session, window: win, frameToken: frame.frameToken,
    page: queryPage, root: owner.root, secret: owner.secret, rev: db.rev, round: index.queryScope(),
    publish: index.publicationSession, publication: index.publication,
    ticket: randomUUID(), files: new Map(),
  };
}
// 收藏会更新版次和登记，旧票立即失效。连续性摘要只能进一步否决换件或策略改变，
// 不能拿它代替新一轮登记、发布与节点检查，也不能凭它执行系统动作。
function originalEntry(view, f, prior) {
  const identity = originalIdentity(view, f);
  const stamp = hash([view.session, view.frameToken, view.route, view.record.id, f.key, f.hash, identity]);
  if (prior !== undefined && prior !== stamp) throw denyReason("file-modified");
  return { f, identity, stamp };
}
async function fileAccess(e, arg, session) {
  originalView = undefined;
  try {
    const view = beginOriginalView(e, arg, session);
    try { await guard.orderTurn(); }
    catch (err) {
      throw denyReason(guard.orderBusy?.(err) || guard.localYield?.(err) ? "lock-busy" : "index-quarantined");
    }
    if (busy) throw denyReason("lock-busy");
    Object.assign(view, checkOriginalView(view, e));
    const files = view.record.files.map((f, i) => {
      try {
        const entry = originalEntry(view, f, arg.files[i].prior);
        view.files.set(f.key, entry);
        return { key: f.key, stamp: entry.stamp, mode: view.route === "preview" ? "preview" : "file-actions-only" };
      } catch (err) { return { key: f.key, mode: "deny", reason: err?.reason || "file-modified" }; }
    });
    checkOriginalView(view, e);
    return { data: { ticket: view.ticket, files } };
  } catch (err) { return { data: { mode: "deny", reason: err?.reason || "index-quarantined" } }; }
}
// 搜索没有仅操作模式。先保留这一面板的身份，再走原预览的完整读取核验。
// 未展开、已撤回、失败或乱序答复的附件均不写入可操作集合。
async function searchPreview(e, arg, session) {
  const denied = { error: "索引已停用，不能读取附件预览" };
  try {
    const { key, token, rev, search } = arg;
    ensure(token === session && rev === search.rev && typeof search.panel === "string" &&
      search.panel.length === 36, originalChanged);
    let view = originalView;
    if (!view || view.search !== search.panel) {
      view = beginOriginalView(e, search, session);
      view.search = search.panel;
      view.previews = new Map();
    }
    const { record } = view;
    ensure(view.session === session && view.rev === rev && record.id === search.id, originalChanged);
    const i = record.files.findIndex(f => f.key === key);
    ensure(i >= 0 && search.files[i].key === key && search.files[i].hash === record.files[i].hash, originalChanged);
    // 同件上的后发否决不能被旧预览的迟到成功覆盖。
    const f = record.files[i], attempt = Symbol();
    view.previews.set(key, attempt);
    view.files.delete(key);
    await guard.orderTurn();
    if (view.previews.get(key) !== attempt) return { error: "附件已变化", reason: "view-changed" };
    Object.assign(view, checkOriginalView(view, e));
    if (view.route !== "preview") return denied;
    const entry = originalEntry(view, f, search.files[i].prior);
    const reply = await libraryRequest(e, "preview", { key, token, rev }, session);
    if (reply.error) return reply;
    checkOriginalView(view, e);
    if (view.previews.get(key) !== attempt || originalIdentity(view, f) !== entry.identity)
      return { error: "附件已变化", reason: "view-changed" };
    view.files.set(key, entry);
    return { data: reply.data, ticket: view.ticket, stamp: entry.stamp };
  } catch { return denied; }
}
async function useOriginal(e, cmd, arg, session) {
  const view = originalView;
  const entry = view?.files.get(arg?.key);
  if (!entry || !view.route || view.ticket !== arg.ticket || session !== view.session)
    return { error: originalChanged };
  if (busy) return { error: "请等待当前任务结束" };
  busy = true;
  if (typeof bumpQuitDecision === "function") bumpQuitDecision();
  const { f, identity } = entry;
  const check = () => {
    checkOriginalView(view, e);
    ensure(view.files.get(f.key) === entry && originalIdentity(view, f) === identity, originalChanged);
  };
  let verifying = false;
  try {
    await guard.orderTurn();
    check();
    let target;
    if (cmd === "export") {
      target = (await dialog.showSaveDialog(win, { defaultPath: f.name })).filePath;
      if (!target) return { data: undefined };
    }
    if (cmd === "openFile") {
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
        return { data: undefined };
      ensure(!/\.(doc|xls)$/i.test(f.name), "请用可信软件另存为 DOCX 或 XLSX");
    }
    // 确认框和另存选择都可能跨越换件。先重验，再整读，最后同步核回
    // 主帧、清单、代次和同一节点，才允许把路径交给系统。
    check();
    verifying = true;
    const p = await view.owner.verify(f);
    verifying = false;
    check();
    if (cmd === "reveal") shell.showItemInFolder(p);
    else if (cmd === "export") await protection.exportFile(p, target, f.hash, check);
    else {
      const header = await fs.open(p, "r");
      try {
        const buf = Buffer.alloc(8);
        const { bytesRead } = await header.read(buf);
        ensure(bytesRead === Math.min(8, f.size), originalChanged);
        ensure(buf.toString("hex") !== "d0cf11e0a1b11ae1", "旧版文档请先转换");
      } finally {
        await header.close();
      }
      check();
      const error = await shell.openPath(p).catch(() => true);
      ensure(!error, "无法打开文件，请检查默认应用或在文件管理器中显示");
    }
    return { data: undefined };
  } catch (error) {
    // 单件内容异常只撤本件。同一资料的其他文件仍须各自核回，整库失权优先。
    try { checkOriginalView(view, e); }
    catch { return { error: originalChanged }; }
    try {
      if (verifying || originalIdentity(view, f) !== identity) throw Error();
    } catch {
      view.files.delete(f.key);
      return { error: "附件已变化，请重新检查后再打开" };
    }
    const reason = [
      "无法打开文件，请检查默认应用或在文件管理器中显示",
      "请用可信软件另存为 DOCX 或 XLSX", "旧版文档请先转换",
      "为安全起见，该类型请在文件管理器中核对", "另存位置已存在，拒绝覆盖",
    ].includes(error?.message) ? error.message : "文件操作失败，请检查附件或目标位置";
    return { error: reason };
  } finally {
    busy = false;
  }
}
// 普通桥只转原三个参数，页面不能自行提交重建，也无法把动作塞进附加参数。
ipcMain.handle("library", (e, cmd, arg, session) =>
  cmd === "revokeIndex" ? {error:"无此用户操作"} :
  cmd === "rebuildIndex" || cmd === "clearAndRebuild" ? { error:"请从当前重建入口操作" } :
  cmd === "preview" && arg?.search ? searchPreview(e, arg, session) : libraryRequest(e,cmd,arg,session));
let organizePlanBusy = false;
const INDEX_SYNC_POSIX_CODES = Object.freeze(
  new Set(
    Object.freeze([
      "EACCES",
      "EAGAIN",
      "EBADF",
      "EBUSY",
      "ECANCELED",
      "EEXIST",
      "EFBIG",
      "EINTR",
      "EINVAL",
      "EIO",
      "EISDIR",
      "ELOOP",
      "EMFILE",
      "ENAMETOOLONG",
      "ENFILE",
      "ENODEV",
      "ENOENT",
      "ENOMEM",
      "ENOSPC",
      "ENOTDIR",
      "ENOTEMPTY",
      "ENOTSUP",
      "ENXIO",
      "EOPNOTSUPP",
      "EPERM",
      "EPIPE",
      "EROFS",
      "ESPIPE",
      "ESTALE",
      "ETIMEDOUT",
      "EXDEV",
    ]),
  ),
);
const INDEX_SYNC_SQLITE_CODES = Object.freeze(
  new Set(
    Object.freeze([
      "SQLITE_BUSY",
      "SQLITE_LOCKED",
      "SQLITE_READONLY",
      "SQLITE_IOERR",
      "SQLITE_CORRUPT",
      "SQLITE_FULL",
      "SQLITE_CANTOPEN",
      "SQLITE_PROTOCOL",
      "SQLITE_NOMEM",
      "SQLITE_PERM",
      "SQLITE_ABORT",
      "SQLITE_NOTADB",
      "SQLITE_AUTH",
      "SQLITE_ERROR",
      "SQLITE_CONSTRAINT",
    ]),
  ),
);
const INDEX_SYNC_NODE_CODES = Object.freeze(
  new Set(
    Object.freeze([
      "ERR_INVALID_STATE",
      "ERR_OPERATION_ABORTED",
      "ABORT_ERR",
    ]),
  ),
);
function formatIndexSyncDiagnostic(error) {
  const code = error && typeof error.code === "string" ? error.code : "";
  const isPosix = INDEX_SYNC_POSIX_CODES.has(code);
  const isSqlite = !isPosix && INDEX_SYNC_SQLITE_CODES.has(code);
  const isNode = !isPosix && !isSqlite && INDEX_SYNC_NODE_CODES.has(code);
  const safeCode = isPosix || isSqlite || isNode ? code : "";
  const rawMsg = error && typeof error.message === "string" ? error.message : "";
  let category = "索引同步失败";
  if (
    safeCode === "EACCES" ||
    safeCode === "EPERM" ||
    safeCode === "SQLITE_PERM" ||
    safeCode === "SQLITE_AUTH" ||
    /权限|属主|归属|校验|核验|签名|清单/.test(rawMsg)
  ) {
    category = "权限或归属校验未通过";
  } else if (/交接|清理登记|停止记录|残留|未核实|隔离/.test(rawMsg)) {
    category = "索引交接待核对";
  } else if (/会话|未就绪|撤权|失配|停用|停建|受管/.test(rawMsg)) {
    category = "管理会话未就绪";
  } else if (isSqlite) {
    category = "索引数据库异常";
  } else if (isPosix) {
    category = "文件系统读写异常";
  }
  return safeCode ? `${category}（${safeCode}）` : category;
}
async function libraryRequest(e, cmd, arg, session, action) {
  // 设置快照也含本库位置和进度，等待期间换文档后不能交给后继页面。
  const querying = cmd === "contentQuery" || cmd === "indexStatus";
  if (!querying) ensure(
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
  // 原件操作不能进入通用 finally，避免只读动作触发同步或续建。
  if (cmd === "fileAccess") return fileAccess(e, arg, session);
  if (cmd === "fileDismiss") {
    if (originalView?.ticket === arg && originalView?.session === session)
      originalView = undefined;
    return { data: undefined };
  }
  if (cmd === "openFile" || cmd === "reveal" || cmd === "export")
    return useOriginal(e, cmd, arg, session);
  // 原生选择框可能在收集页仍有未保存内容时被触发，激活前必须保留原会话。
  if (transition && lib && dirty) return { error: "请先保存或取消当前收集" };
  if (querying) try {
    // 同一个窗口可跨文档复用，必须在首次等待前留住发起页，不能在恢复时重新认领。
    const page = queryPage, window = win;
    const sender = e.sender, frame = e.senderFrame;
    const token = frame?.frameToken;
    const samePage = () => (
      !closing && win === window && e.sender === sender && window.webContents === sender &&
      typeof token === "string" && token.trim().length > 0 && inShell(e, frame) &&
      frame.detached === false && frame.frameToken === token && queryPage === page
    );
    // 登记读取与查询本身都可能跨越同会话撤权。不能把旧请求转交给新代。
    const owner = lib,
      partition = content.paths(owner).id,
      round = content.starting,
      sameLibrary = () =>
        currentSession(session) &&
        lib === owner &&
        content.lib === owner &&
        content.paths(owner).id === partition && samePage();
    // 命中、空结果与重试提示都属于原页。保留原结果引用，末检后直接交付。
    function deliver(data) {
      // 只给界面一个提示。禁读结果仍为空，按钮须在原生点击时重新取得独立证明。
      if (sameLibrary() && !busy && data?.paused && !data.residual && !data.awaiting && !data.manualRetry) {
        try {
          if (owner.db.rev === 0 && !owner.db.migration && !owner.instance && !owner.priorRoots?.length &&
              content.foundingRoute(owner) === "found" &&
              guard.local.canFound(content.localScope(owner)))
            data = { ...data, firstIndex: true };
          else if (!content.stopState(owner) && guard.local.untracked(content.localScope(owner)))
            data = { ...data, untracked: true };
          else if (content.stopState(owner) === "paused" && content.rebuildRoute(owner) === "cleared")
            data = { ...data, cleared: true };
        } catch {}
      }
      return !sameLibrary() ? { error: sessionError } : { data };
    }
    if (!sameLibrary()) return { error: sessionError };
    const queryUntil=round?.until ?? (process.hrtime.bigint()+15000000000n);
    await guard.orderTurn(queryUntil);
    if (!sameLibrary()) return {error:sessionError};
    // 先固定会话和逻辑轮，旧句柄退出后才知道本轮实际线程。
    if (round && !content.blocked(owner)) {
      const ready = await round.promise;
      await guard.orderTurn(queryUntil);
      if (!sameLibrary()) return { error: sessionError };
      if (!ready || !content.ready(round))
        return deliver(content.queryStatus());
    }
    if (
      cmd === "indexStatus" &&
      arg?.recover === true &&
      !busy &&
      !organizePlanBusy &&
      !content.worker &&
      !content.starting &&
      !content.closing &&
      !content.blocked(owner) &&
      content.coldReady(owner) === true
    ) {
      let localMode = "";
      try {
        guard.requireOrder(config);
        localMode = content.localMode(owner);
      } catch {}
      if (localMode === "managed") {
        try {
          await content.sync(owner, undefined, true);
        } catch (syncErr) {
          const diag = formatIndexSyncDiagnostic(syncErr);
          try {
            process.stderr.write(`[拾页索引] 核对续建未完成：${diag}\n`);
          } catch {}
          try {
            content.close();
          } catch {}
        }
        await guard.orderTurn(queryUntil);
        if (!sameLibrary()) return { error: sessionError };
      }
    }
    const scope = content.queryScope();
    const index = content, retry = index.interruptedRetry;
    if (cmd === "contentQuery" && retry) {
      // 只在禁读状态给出重新尝试的提示，绝不把上轮正文、错误件或内部凭据带回。
      const bound = !busy && await retryBinding(index, retry, e, session);
      if (!sameLibrary()) return { error: sessionError };
      const data = content.queryStatus();
      if (bound && !busy && Number.isSafeInteger(retry.serial) && retry.serial > 0 &&
          data.paused && !data.residual && !data.awaiting &&
          currentRetry(index, retry, e, session) && index.sameRetryOrigin(retry))
        data.manualRetry = retry.serial;
      return deliver(data);
    }
    let binding, paused;
    if (cmd === "indexStatus") {
      paused = content.blocked(owner);
      binding = await snapshotBinding(owner, paused);
      await guard.orderTurn(queryUntil);
      if (!sameLibrary()) return { error: sessionError };
      if (!content.sameQuery(scope) || content.blocked(owner) !== paused)
        return deliver(content.queryStatus());
    }
    // 稳定停建仅允许读取独立登记，绝不向线程请求索引正文。
    const data = paused
      ? null
      : await content.query(cmd === "indexStatus" ? "" : arg,queryUntil);
    await guard.orderTurn(queryUntil);
    if (!sameLibrary()) return { error: sessionError };
    if (!content.sameQuery(scope) || content.blocked(owner) !== !!paused)
      return deliver(content.queryStatus());
    if (cmd === "indexStatus" && !paused && owner.db.migration?.rule === 3) {
      // 查询等待期间可能撤登记或同路径换根。只重取小登记与根身份，清单在返回前核一次。
      const latest = await snapshotBinding(owner);
      await guard.orderTurn(queryUntil);
      if (!sameLibrary()) return { error: sessionError };
      if (!content.sameQuery(scope) || content.blocked(owner))
        return deliver(content.queryStatus());
      binding =
        binding &&
        latest &&
        binding.registry === latest.registry &&
        binding.identity === latest.identity &&
        JSON.stringify(binding.row) === JSON.stringify(latest.row)
          ? latest
          : null;
    }
    const checked = paused ? content.queryStatus() : content.consumeQuery(data);
    // 提示不携带快照或路径，且不能覆盖换库、写操作、登记异常或截止点。
    if (checked.reason === "index-updating")
      return deliver(busy || (cmd === "indexStatus" && owner.db.migration?.rule === 3 && !binding) ||
        process.hrtime.bigint() >= queryUntil ? content.queryStatus() : checked);
    if (cmd === "contentQuery" || owner.db.migration?.rule !== 3)
      return deliver(checked);
    const info = snapshotInfo(owner, binding);
    if (info) return deliver({ ...checked, ...info });
    return deliver({
      ...checked,
      residual: [
        checked.residual || (checked.paused ? "已停建" : ""),
        snapshotWarning,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  } catch {
    // 原生帧可能在取属性时已销毁，无法证明归属时整件拒绝。
    return { error: sessionError };
  }
  const readOnly = ["preview", "describe", "release", "organizeTemplatesList"].includes(cmd);
  const isOrganizePlan = cmd === "organizePreviewOffline";
  const nonLibraryWrite = [
    "organizeTemplatesSave",
    "organizeTemplatesDelete",
    "organizePreviewOffline",
  ].includes(cmd);
  if ((busy || organizePlanBusy) && !readOnly) return { error: "请等待当前任务结束" };
  if (isOrganizePlan) {
    organizePlanBusy = true;
  } else if (!readOnly) {
    busy = true;
    cancelled = false;
    if (typeof bumpQuitDecision === "function") bumpQuitDecision();
  }
  const previous = transition && lib && { owner:lib, db:lib.db, secret:lib.secret,
    index:content, session:content.publicationSession, token:accessToken, root:lib.root,
    resume:!!content.live && content.publicationSession?.(lib) === true };
  if (transition) {
    switchingLibrary = true;
    invalidateQueryPage();
    if (typeof bumpQuitDecision === "function") bumpQuitDecision();
  }
  const reply = {};
  const saveOwner = cmd === "save" ? lib : null;
  let states;
  function attachReview(phase, savedCount) {
    // 排空和登记都可能跨越会话，不能向后继窗口或库补发本轮的逐项结论。
    if (!states || states[0] === "unprocessed" || states.includes(null) ||
        states.filter(s => s === "saved").length !== savedCount ||
        lib !== saveOwner || closing || win.isDestroyed?.() ||
        e.sender.isDestroyed?.() || e.sender.isCrashed?.() ||
        !e.senderFrame || !currentSender(e, session)) return;
    reply.saveReview = { phase, states, savedCount };
  }
  let reconcile = false, skipSync = false, trash;
  try {
    if (transition && content.live) await content.close();
    const actionUntil = action && (process.hrtime.bigint()+15000000000n);
    if (!transition && (!action || action.mode==="managed")) {
      await guard.orderTurn(actionUntil || undefined,["clearIndex","pauseIndex","cancelPending"].includes(cmd));
      ensure(currentSession(session) || !lib, sessionError);
    }
    if (cmd === "preview") {
      // 在最终答复层等本次选择。若先从 dispatch 返回正文，外层 await 恢复时可能已撤权。
      const window = win, frame = e.senderFrame, frameToken = frame?.frameToken;
      const index = content, owner = lib, { key, token, rev } = arg;
      const senderCurrent = () => win === window && !closing && inShell(e, frame) &&
        !!frameToken && frame.frameToken === frameToken && currentSession(session);
      ensure(senderCurrent(), sessionError);
      const f = activeFile(key, token, rev);
      ensure(index.rev !== null && !index.blocked(owner), "索引已停用，不能读取附件预览");
      if (!/\.(txt|md|markdown)$/i.test(f.name)) return { data: null };

      const scope = index.localScope(owner), round = index.queryScope();
      const managed = index.localMode(owner) === "managed";
      const current = () => senderCurrent() && content === index && lib === owner &&
        index.lib === owner && index.publicationSession === scope.session &&
        index.sameQuery(round) && activeFile(key, token, rev) === f && !index.blocked(owner);
      const previewHints = new Set(["preview-indexing", "preview-encoding", "preview-index-stale"]);
      const revokeOriginal = () => {
        if (originalView?.owner === owner && originalView.session === session && originalView.rev === rev)
          originalView.files.delete(key);
      };
      const stoppedReply = () =>
        senderCurrent() && content === index && lib === owner &&
        (index.rev === null || index.blocked(owner))
          ? { error: "索引已停用，不能读取附件预览" }
          : { error: "附件已变化", reason: "view-changed" };
      const physicalFail = (err) => {
        revokeOriginal();
        const reason = err?.code === "ENOENT" || err?.code === "ENOTDIR"
          ? "file-missing"
          : err?.code === "EACCES" || err?.code === "EPERM"
            ? "file-unreadable"
            : "file-modified";
        return { error: "附件已变化", reason };
      };
      // 仅在 current() 为真且主进程独立通过 guard.bytes 完整 SHA-256 核验后，才保留原件三按钮并返回白名单文案码；绝不透出未验正文。
      const managedFallback = (hint) => {
        if (!current()) { revokeOriginal(); return stoppedReply(); }
        try { guard.bytes(owner.root, f); } catch (err) { return physicalFail(err); }
        if (!current()) { revokeOriginal(); return stoppedReply(); }
        return { error: "附件已变化", reason: previewHints.has(hint) ? hint : "preview-indexing" };
      };
      let result;
      if (managed) {
        // 单件答复可能早于工作线程退持。共用原请求期限，等目录让出后仍用原回执同步重核。
        const until = process.hrtime.bigint() + 15000000000n;
        result = await index.request({ validate: key }, undefined, undefined, until);
        try {
          await guard.orderTurn(until);
        } catch (err) {
          if (guard.orderBusy?.(err) || guard.localYield?.(err))
            return managedFallback("preview-indexing");
          revokeOriginal();
          if (senderCurrent() && content === index && lib === owner &&
              (index.rev === null || index.blocked(owner)))
            return { error: "索引已停用，不能读取附件预览" };
          throw err;
        }
      }
      if (!current()) { revokeOriginal(); return stoppedReply(); }
      if (managed && result?.valid !== true) return managedFallback(result?.reason);
      let bytes;
      try {
        bytes = index.preview(scope, f, result);
      } catch (err) {
        return physicalFail(err);
      }
      if (!bytes) {
        if (managed) return managedFallback("preview-indexing");
        try { guard.bytes(owner.root, f); } catch (err) { return physicalFail(err); }
        revokeOriginal();
        return { error: "附件已变化", reason: "view-changed" };
      }
      const data = bytes.toString("utf8", 0, 2097152) +
        (bytes.length > 2097152 ? "\n… 内容较长，请另存查看全文" : "");
      if (!current()) { revokeOriginal(); return stoppedReply(); }
      if (managed && !index.accepts(result, key)) return managedFallback("preview-indexing");
      return { data };
    }
    if (["clearIndex", "pauseIndex", "cancelPending"].includes(cmd)) {
      reply.data = await requestClear(cmd, reply);
      if (cmd === "cancelPending" && reply.data)
        reply.indexGeneration = content.generation;
      return reply;
    }
    if (cmd === "retryIndex" || cmd === "rebuildIndex") {
      guard.requireOrder(config);
      ensure(content.publishing && content.publicationSession?.(lib), "索引已停发，请先核对");
    }
    if (cmd === "retryIndex") {
      const index = content,
        owner = lib,
        current = () =>
          !cancelled &&
          !win.isDestroyed() &&
          !e.sender.isDestroyed() &&
          !e.sender.isCrashed() &&
          currentSender(e, session) &&
          content === index &&
          lib === owner &&
          index.lib === owner &&
          !index.blocked(owner, true);
      ensure(current(), "当前不能重试索引，请核对资料库和索引状态");
      const retry = index.interruptedRetry,
        changed = "重试条件已变化，请核对后重试";
      if (arg !== undefined)
        ensure(retry && Number.isSafeInteger(arg?.manualRetry) && arg.manualRetry > 0 &&
          arg.manualRetry === retry.serial, changed);
      // 此次未发早已撤代。再次撤代会把待复核的原因与真实外部失效混为一谈。
      const waiting = index.awaitingRetry.has(index.paths(owner).stop);
      if (retry) ensure(currentRetry(index, retry, e, session), changed);
      else if (!waiting) index.suspend();
      const scope = index.queryScope();
      // 保存和撤代会撤掉旧按钮，但不能撤掉分区禁读。按当前版本重新固定登记与连接。
      let recovery;
      if (waiting) {
        const live = index.live, frame = e.senderFrame;
        ensure(live && index.worker && index.epoch === live.epoch &&
          !index.starting && !index.closing, changed);
        let origin;
        try {
          origin = retry ? retry.origin : index.retryOrigin(owner);
        } catch {
          throw Error(changed);
        }
        const proof = { scope, live, origin, digest: hash(owner.db) },
          epoch = Atomics.load(live.epoch, 0);
        recovery = {
          delivery: live.delivery,
          valid: (advance) => current() && frame === e.senderFrame &&
            config === index.profile && !index.closing &&
            index.generation === scope.generation + advance &&
            Atomics.load(live.epoch, 0) === epoch + advance &&
            live.delivery === recovery.delivery && index.sameRetryOrigin(proof),
          async bound() {
            try {
              await clearBinding(owner, origin.root, true);
              return true;
            } catch {
              return false;
            }
          },
        };
      }
      const until=process.hrtime.bigint()+15000000000n;
      // 旧线程正在关闭时没有事务槽，排空会等待关闭本身。超时只放弃本次命令。
      if (index.closing) {
        const timeout = Promise.withResolvers();
        const cancel = index.deadline(() =>
          timeout.reject(Error("索引关闭未确认，请稍后重试")),15000,until);
        try {
          await Promise.race([index.drain(index.epoch,15000,until), timeout.promise]);
        } finally {
          cancel();
        }
      } else await index.drain(index.epoch,15000,until);
      // 显示提示不授予投递权。排空后重新核登记与根，异步返回后同步核原因及连接。
      if (recovery) ensure(
        await recovery.bound() && recovery.valid(0) &&
          (!retry || currentRetry(index, retry, e, session)), changed);
      // 只允许在本次复核后同步投递，不能把旧请求留给换库后的关闭续调。
      ensure(
        current() &&
          index.sameQuery(scope) &&
          !index.closing &&
          (!index.worker || index.live?.stop === index.paths(owner).stop),
        "重试条件已变化，请核对后重试",
      );
      const pending = index.sync(owner, "retry", true, null, recovery,undefined,until),
        round = index.starting;
      const interrupted = index.interruptedRetry;
      if (interrupted && interrupted !== retry && current()) {
        // 只给触发撤回的这一窗口留提示。无法取证时保持禁读，查询仍可返回保护状态。
        try {
          interrupted.session = session;
          interrupted.frame = e.senderFrame;
          interrupted.origin = index.retryOrigin(owner);
          interrupted.serial = ++retrySerial;
        } catch {
          interrupted.origin = null;
        }
      }
      // 维护回执只能确认当轮清单已受理，后台提取可能仍在进行或再次失败。
      if (
        !round ||
        pending !== round.promise ||
        (await pending) !== true ||
        (recovery && (round.recovery !== recovery || !recovery.sent ||
          !(await recovery.bound()) || !recovery.valid(1))) ||
        !current() ||
        (!recovery && index.awaitingRetry.has(round.stop)) ||
        !index.ready(round, true) ||
        !index.allowPublication(round)
      ) {
        // 投递后失效只能撤本轮，不能误撤后继轮，也不能据此断定没有写入。
        if (
          round &&
          pending === round.promise &&
          index.generation === round.scope.generation
        )
          index.suspend();
        throw Error("索引重试未获确认，请核对当前状态");
      }
      // 只有本轮回执和当前会话同时成立，才能结束未发后的禁读。
      index.awaitingRetry.delete(round.stop);
      return { data: true, indexGeneration: index.generation };
    }
    if (cmd === "rebuildIndex") {
      const index = content, owner = lib, frame = e.senderFrame;
      const current = () =>
        !closing && !cancelled && !win.isDestroyed() &&
        !e.sender.isDestroyed() && !e.sender.isCrashed() &&
        e.senderFrame === frame && currentSender(e, session) && action?.current() === true &&
        content === index && config === index.profile && lib === owner;
      const activeSession = index.publicationSession;
      let reset, renewal, submitted = false;
      try {
        const db = owner.db, rev = db.rev;
        const bound = () => current() && !!frame && index.lib === owner &&
          owner.db === db && db.rev === rev && index.publicationSession === activeSession &&
          activeSession(owner) && !handoffs.has(index.paths(owner).stop);
        ensure(arg === undefined && bound(), "重建命令已失效");
        if (action.mode === "clearAndRebuild") {
          const { stop } = index.paths(owner);
          const st = index.stopState(owner);
          ensure(index.priorIntact(owner) && st !== "question" && st !== "clearing" &&
            !index.failures.has(stop) && !index.isolated.has(stop), "当前状态需先核对，不能合并重建");
          let isUntracked = false;
          try { isUntracked = !st && guard.local.untracked(index.localScope(owner)); } catch {}
          if (!isUntracked) {
            const curRoute = index.rebuildRoute(owner);
            ensure(curRoute === "managed" || curRoute === "ordinary", "重建条件已变化");
          }
          const ok = await confirm(
            isUntracked ? "开启并建立本库搜索索引？" : "清空缓存并重新建立索引？",
            isUntracked
              ? "将先清理本库旧缓存记录，再在本机离线解析资料用于搜索（重开自动续建）。原件与备份不变；向 AI 发送内容仍需单独勾选。"
              : "将先清除本机索引缓存，再按当前资料重新建立离线索引（重开自动续建）。原件与备份保留；向 AI 发送内容仍需单独勾选。",
            isUntracked ? "开启并建立" : "清空并重建",
          );
          if (!ok) return { data: false };
          ensure(bound(), "重建会话已变化");
          // 阶段 1：严格复用 requestClear 完整落盘与零残留校验；任一步失败立即中止，绝不进入阶段 2。
          const stage1 = await requestClear("clearIndex", reply, { skipConfirm: true });
          ensure(stage1 === true && bound() && index.stopState(owner) === "paused" &&
            !handoffs.has(stop), "清理未完成，重建已中止");
          const stageUntil = process.hrtime.bigint() + 15000000000n;
          await guard.orderTurn(stageUntil);
          ensure(bound() && process.hrtime.bigint() < stageUntil &&
            index.stopState(owner) === "paused" && index.rebuildRoute(owner) === "cleared", "清理后顺位已变化");
          const next = guard.local.prepareAction(index.localScope(owner));
          ensure(next.mode === "cleared" && next.proof, "清理后顺位未就绪");
          userRebuild.escalate(action, next.proof);
          // 阶段 2：同事务写入重建授权并启动索引发布。
          submitted = true;
          recordDecision(index, owner, {
            kind: "rebuild", notice: "338/e5175", event: e, frame, current: bound, action,
          });
          ensure(bound() && index.localMode(owner) === "managed", "授权已失效");
          const pending = index.sync(owner, undefined, true, null, undefined, undefined, stageUntil);
          const scope = index.queryScope(), managedRound = index.starting;
          ensure(pending && managedRound && managedRound.promise === pending, "未取得本轮清单");
          managedRound.explicit = true;
          ensure((await pending) === true && bound() &&
            index.sameQuery(scope) && index.canPublish() && index.maintained &&
            !index.blocked(owner) && index.localMode(owner) === "managed" &&
            process.hrtime.bigint() < stageUntil &&
            (!managedRound.ticket || index.allowPublication(managedRound)), "索引未就绪");
          delete reply.disabled;
          return { data: true, indexGeneration: index.generation };
        }
        const until=actionUntil;
        ensure(process.hrtime.bigint()<until, "重建命令已失效");
        const route = action.mode === "found" ? index.foundingRoute(owner) : index.rebuildRoute(owner);
        ensure(route === action.mode, "重建条件已变化");
        if (route !== "ordinary") {
          // 原 P 始终在位。只接收受信宿主对本框架一次真实操作的核验，拒绝从无参 IPC 推断手势。
          if (route === "cleared" || route === "found") {
            submitted = true;
            recordDecision(index,owner,{
              kind: "rebuild", notice: "338/e5175", event: e, frame, current: bound, action,
            });
          } else ensure(route === "managed", "尚未确认授权");
          // 决定落盘与清单维护互不替代。重开和已接管的重建请求都不能借此发送 reset。
          ensure(bound() && index.localMode(owner) === "managed", "授权已失效");
          // 同版普通同步允许幂等返回。显式重建须重新交付完整清单，但绝不发送清空式 reset。
          const refresh = route === "managed", previous = index.publication, generation = index.generation;
          if (refresh) ensure(!index.blocked(owner) && action.unchanged() && bound(), "重建原轮已失效");
          const pending = index.sync(owner, refresh ? "refresh" : undefined, true,null,undefined,undefined,until);
          const scope = index.queryScope(), managedRound = index.starting;
          ensure(pending && managedRound && managedRound.promise === pending, "未取得本轮清单");
          if (refresh) renewal = { ticket: managedRound.ticket, scope, delivery: managedRound.delivery };
          managedRound.explicit = true;
          if (refresh) ensure(managedRound.until === until && managedRound.ticket &&
            managedRound.ticket !== previous && managedRound.ticket === index.publication &&
            scope.generation === generation + 1 && managedRound.delivery &&
            managedRound.delivery === index.live?.delivery, "本轮清单已失效");
          ensure((await pending) === true && bound() &&
            index.sameQuery(scope) && index.canPublish() && index.maintained &&
            !index.blocked(owner) && index.localMode(owner) === "managed" && process.hrtime.bigint()<until &&
            (!refresh || (index.live?.delivery === renewal.delivery && managedRound.ticket === renewal.ticket &&
              renewal.ticket === index.publication)) &&
            (!managedRound.ticket || index.allowPublication(managedRound)), "索引未就绪");
          return { data: true, indexGeneration: index.generation };
        }
        reset = index.prepareRebuild(owner, current);
        if (!reset) throw Error();
        // 排空只报告旧事务状态。命令放弃等待后，迟到的完成通知不能续投。
        const limit = Promise.withResolvers();
        const cancel = index.deadline(() => limit.reject(Error()),15000,until);
        try {
          await Promise.race([index.drain(index.epoch,15000,until), limit.promise]);
        } finally {
          cancel();
        }
        if (!reset.valid(0) || index.starting) throw Error();
        const pending = index.sync(owner, "rebuild", true, null, null, reset,until),
          round = index.starting;
        // 只有本轮编号维护答和末检同时通过才能打开提取门。受理不表示内容已经完成。
        if (!round || round.reset !== reset || pending !== round.promise ||
            (await pending) !== true || !round.sent || !index.ready(round, true) ||
            !index.allowPublication(round)) throw Error();
        index.awaitingRetry.delete(round.stop);
        index.unavailable.delete(round.stop);
        index.maintained = true;
        index.resetting = null;
        return { data: true, indexGeneration: index.generation };
      } catch (err) {
        decisions.delete(action);
        // 投后失败不表示没有维护写入。只撤自己的票，不能收走同线程的后继。
        reset?.retire();
        if (renewal?.ticket && index.publication === renewal.ticket && index.sameQuery(renewal.scope))
          index.suspend();
        if (submitted && content === index && lib === owner && index.publicationSession === activeSession) {
          index.publicationSession = null;
          index.suspend();
        }
        return {
          ...(reply.disabled ? { disabled: reply.disabled } : {}),
          error: action.mode === "clearAndRebuild" && err?.message ? err.message : "重建未获确认，请核对当前库和索引状态",
        };
      } finally {
        decisions.delete(action);
      }
    }
    // 只给这次回收的原窗口补充提示。资料结果与索引状态分开，不改变只读调用的返回时机。
    if (cmd === "del") trash = {
      owner: lib, db: lib.db, index: content, publish: content.publicationSession,
      window: win, frame: e.senderFrame, frameToken: e.senderFrame?.frameToken,
    };
    // 写入尚未落盘时就撤销旧任务的提交权，失败后也按当前清单重新建立会话。
    if (
      !readOnly &&
      !nonLibraryWrite &&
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
      await content.drain();
      await guard.orderTurn();
      // 只有这里能确定本轮还没进 dispatch。排空失败、会话变化都不能据此报未写。
      try {
        guard.requireOrder(config);
      } catch (error) {
        skipSync = true;
        if (cmd === "save" && currentSender(e, session))
          reply.saveOutcome = { state: "notStarted" };
        throw error;
      }
      reconcile = true;
    }
    if (nonLibraryWrite) skipSync = true;
    const currentLib = lib,
      before = lib?.db;
    if (saveOwner && lib === saveOwner) states = attachmentStates(arg);
    // 只在原编辑调用栈取前证，恢复、清理、迁址和重新激活不能借版号差续签。
    let update;
    if (reconcile && lib && ["save", "fav", "project", "folder", "move", "prefill",
        "organize", "undo", "autoOrganizeApply", "autoOrganizeUndo",
        "merge", "undoMerge", "split", "undoSplit",
        "del", "restore", "reattach", "purge", "retry"].includes(cmd)) {
      const index = content;
      if (cmd === "del" || cmd === "restore") {
        const row = lib.db.items.find(x => x.id === arg.id);
        ensure(row && !!row.deleted === (cmd === "restore") && !lib.db.stage && !lib.db.garbage &&
          !handoffs.has(index.paths(lib).stop) && !index.closing && !index.stopping, "回收关联或清理状态待核");
        models.cancel();
      }
      // 先撤旧选择，等原临时读取退件后再固定当前清单的唯一登记路径。
      if (index.live?.parsing.size || index.temporaryJobs.size) await index.close();
      update = protection.update(index, lib, () => lib === currentLib && content === index &&
        currentSender(e, session) && !closing);
      ensure(typeof update === "function", "未取得本次改版的登记前证");
    }
    let data;
    try {
      data = await dispatch(cmd, arg, states);
    } catch (dispatchError) {
      // 批量整理/撤销中途回退 clearStage 后若 rev 已推进且无残留 stage/garbage，需同步登记避免 rev 脱节。
      if (
        (cmd === "autoOrganizeApply" || cmd === "autoOrganizeUndo") &&
        lib &&
        lib === currentLib &&
        before !== lib.db &&
        !lib.db.stage &&
        !lib.db.garbage &&
        update
      ) {
        await update().catch(() => {
          skipSync = true;
        });
      }
      throw dispatchError;
    }
    if (lib && lib === currentLib && before !== lib.db) {
      try {
        if (update) await update();
        else throw Error("没有本次改版的登记前证");
      } catch (error) {
        // 主库可能已经落盘。只计逐项明确返回的成功，不重放，也不为未确认版本续投。
        skipSync = true;
        // 明确忙也只能说明本次没取得登记锁，不能说明此前的主库保存未写。
        if (cmd !== "save") throw error;
        if (lib === currentLib && currentSender(e, session) && data.result.length)
          reply.saveOutcome = { state: "registrationPending", savedCount: data.result.length };
        attachReview("registration", reply.saveOutcome?.savedCount ?? 0);
        return { ...reply, error: "资料库登记未确认，请先核对已保存的资料，勿重复提交" };
      }
    }
    // 新建空库在确认创建并完成创世登记后立即自动启用本机离线索引，避免首存资料后退化为未纳管状态。
    if (cmd === "create" && lib && lib !== currentLib &&
        data?.db === lib.db && data.root === lib.root && data.accessToken === accessToken &&
        lib.db.rev === 0 && lib.db.items.length === 0 &&
        !lib.db.migration && !lib.instance && !lib.priorRoots?.length) {
      switchingLibrary = false;
      try { autoFoundNewLibrary(e, lib); }
      catch {}
    }
    // 仅成功激活的新登记会话可进入。此后同步结束切库，不把授权动作放进 finally。
    if ((cmd === "start" || cmd === "open") && lib && lib !== currentLib &&
        data?.db === lib.db && data.root === lib.root && data.accessToken === accessToken) {
      switchingLibrary = false;
      try { if (reviewClearOnOpen(content, lib)) skipSync = true; }
      catch {
        skipSync = true;
        content.publicationSession = null;
        data.warnings.push("上次清理或停止记录尚未确认，已暂时停用搜索索引，请保留现场核对。");
      }
    }
    if (cmd === "purge") {
      ensure(lib === currentLib && currentSession(session), sessionError);
      return { data: await state() };
    }
    if (trash && currentLib === trash.owner && before === trash.db &&
        lib === currentLib && data === lib.db && data.rev === before.rev + 1) {
      // 必须已经经过资料提交与登记，finally 才能给同一返回对象追加索引状态。
      reply.data = data;
      return reply;
    }
    return { data };
  } catch (error) {
    if (cmd === "save" && error instanceof SaveUnconfirmed) {
      // 内存版可能落后于目标，不能用它更新登记或续投索引。
      skipSync = true;
      content.publicationSession = null;
      content.suspend();
      attachReview("save", error.savedCount);
      if (!error.finalRecord) {
        const confirmed = error.savedCount ? "本批已确认入库 " + error.savedCount + " 项。" : "";
        return { ...reply, error: confirmed + "保存步骤未确认，请先重新打开资料库核对资料和来源状态，不要重复提交" };
      }
      // 前项可能有失败，兼容文案只报告已确认的总数。
      if (Number.isSafeInteger(error.savedCount) && error.savedCount > 0)
        return { ...reply, error: "本批已确认入库 " + error.savedCount + " 项。请先重新打开资料库核对本批其余保存结果，不要重复提交" };
      return { ...reply, error: "保存结果未确认，请先重新打开资料库核对，不要重复提交" };
    }
    // 只有仍能独立核到原登记和原窗口时，才能向该窗口承认未交接。
    if (transition && previous && lib === previous.owner && lib.db === previous.db &&
        content === previous.index && content.publicationSession === previous.session &&
        session === previous.token && session === accessToken && !closing &&
        !content.closeFailure && !content.live && !content.closing && lib.secret===previous.secret) {
      try {
        guard.requireOrder(config);
        const prior = guard.registration(config,lib);
        if (prior.rev===lib.db.rev && prior.digest===hash(lib.db) && inShell(e,e.senderFrame))
          reply.retainedSession = session;
      } catch {}
    }
    // 只有附件检查传递固定分类，不透传路径、系统错误码或其他调用的附加字段。
    if (cmd === "describe" &&
        ["inside-library", "library-marker", "suspect-marker"].includes(error.attachmentReason))
      reply.attachmentReason = error.attachmentReason;
    return { ...reply, error: message(error) };
  } finally {
    if (isOrganizePlan) {
      organizePlanBusy = false;
    } else if (!readOnly) {
      if (transition) switchingLibrary = false;
      // 索引是派生数据，失败不能改变已提交的资料操作结果。
      try {
        // 旧请求已失效或未获确认时，普通同步会绕过重试检查另启线程。
        if (
          !skipSync && content.publishing && content.publicationSession?.(lib) &&
          cmd !== "retryIndex" && cmd !== "rebuildIndex" &&
          (!transition || (lib && session !== accessToken) ||
            (previous?.resume && previous.owner === lib && previous.db === lib.db &&
             previous.root === lib.root && previous.secret === lib.secret && previous.index === content &&
             previous.token === accessToken && previous.session === content.publicationSession &&
             currentSender(e, session) && !closing && !content.live && !content.closing))
        ) {
          // 等值打开不需改登记，但缺件时连首次建表也不应发生。
          if (lib) {
            try {
              guard.requireOrder(config);
            } catch {
              skipSync = true;
              if (content.worker) content.suspend();
            }
          }
          // 重开只准按当前证据补缺，不得从旧回执恢复重置或重试参数。
          if (!skipSync && transition && !content.coldReady(lib)) skipSync = true;
          if (!skipSync) {
            // 取消仅触发当代重新取证。不能将旧票或旧请求带过选择器。
            if (transition && previous?.owner === lib && previous.token === accessToken)
              reconcile = true;
            const prior = content.starting;
            const pending = content.sync(lib, cmd === "relink" ? "refresh" : undefined, true);
            const round = content.starting;
            const ready = await pending;
            // false 也可能来自预检或撤代。只用本动作独有的轮次和收尾证据，不从通知猜资料结果。
            if (trash && reply.data && ready === false && round && round !== prior &&
                round.promise === pending) {
              try {
                if (!closing && win === trash.window && trash.frameToken && inShell(e, trash.frame) &&
                    trash.frame.frameToken === trash.frameToken && currentSession(session) &&
                    lib === trash.owner && lib.db === reply.data && content === trash.index &&
                    content.publicationSession === trash.publish && content.cleanupUnconfirmed(round, lib))
                  reply.recycleCleanup = { state: "unconfirmed", token: session,
                    generation: content.generation, id: arg.id, rev: lib.db.rev };
              } catch {
                // 旧窗口已销毁时只放弃附加提示，不能因读不到旧帧再关掉后继连接。
              }
            }
          }
        }
      } catch (syncErr) {
        const diag = formatIndexSyncDiagnostic(syncErr);
        try {
          process.stderr.write(`[拾页索引] 后台同步未完成：${diag}\n`);
        } catch {}
        content.close();
      } finally {
        busy = false;
      }
    }
  }
}
/* BOOT_ERROR_HELPERS_START */
function sanitizeBootReason(error) {
  const raw = String(error?.message || error || "")
    .split(/\r?\n/)[0]
    .trim();
  if (!raw) return "";
  if (/codesign/i.test(raw)) return "代码签名校验未通过";
  const cleaned = raw
    .replace(/\/[^\s"'<>|()（）]+/g, "")
    .replace(/\b[a-f0-9]{32,}\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > 80 ? cleaned.slice(0, 80) + "…" : cleaned;
}
function formatBootError(error) {
  const raw = String(error?.message || error || "").split(/\r?\n/)[0].trim();
  const brief = sanitizeBootReason(error);
  const title = "拾页无法启动";
  if (/拒绝不完整证明|配置目录|配置身份|系统支持目录|用户主目录|类型、链接或权限不符|派生实体不安全|私有实体|属主或主组|环境改向|用户或掩码/i.test(raw)) {
    return {
      category: "profile",
      title,
      detail:
        "个人用户目录或配置目录（~/Library/Application Support/拾页）及其上级目录权限未通过本地安全核验" +
        (brief ? "（" + brief + "）" : "") +
        "。\n\n请检查当前用户主目录及 ~/Library/Application Support 的归属与权限（上级目录不可同组或所有人可写，配置目录须仅本人可读写 0700），并避免改向 HOME/XDG 等配置环境变量后重试。",
    };
  }
  if (/目录核验|控制根冲突|路径不规范|发行目录|权限|目录参数|目录锚|祖先实体|EACCES|EPERM/i.test(raw)) {
    return {
      category: "path",
      title,
      detail:
        "应用安装路径未通过本地安全核验" +
        (brief ? "（" + brief + "）" : "") +
        "。\n\n请将「拾页.app」移至「应用程序」（/Applications）或个人目录 ~/Applications，避免放在所有人可写（如 0777）目录或放宽应用包自身权限后重试。",
    };
  }
  if (/清单|摘要|签名|原生模块|发行身份|发行锚|自构建|封签|凭据|安装历史|模式异常|固定模式|数据库核验|控制库|安装未就绪|登记失配|codesign|ORDER_NATIVE|安装证明/i.test(raw)) {
    return {
      category: "integrity",
      title,
      detail:
        "应用文件完整性或代码签名校验未通过" +
        (brief ? "（" + brief + "）" : "") +
        "，安装包可能不完整、被修改或损坏。\n\n请重新解压或按 README.md 重新构建「拾页.app」后再打开。",
    };
  }
  return {
    category: "generic",
    title,
    detail:
      "启动安全初始化失败" +
      (brief ? "（" + brief + "）" : "") +
      "。\n\n请检查应用安装路径与个人配置目录权限，或重新解压「拾页.app」后再试。",
  };
}
function handleBootFailure(error, deps = {}) {
  const formatted = formatBootError(error);
  const ppid = deps.ppid !== undefined ? deps.ppid : process.ppid;
  const env = deps.env !== undefined ? deps.env : process.env;
  const stderrWrite =
    deps.stderrWrite ||
    ((msg) => {
      try {
        process.stderr.write(msg);
      } catch {}
    });
  const showErrorBox =
    deps.showErrorBox ||
    ((t, d) => {
      try {
        dialog.showErrorBox(t, d);
      } catch {}
    });
  const exitFn = deps.exit || ((code) => app.exit(code));
  stderrWrite(
    `[拾页启动失败] ${formatted.title}：${formatted.detail.replace(/\n+/g, " ")}\n`,
  );
  if (ppid === 1 && !env?.ELECTRON_RUN_AS_NODE) {
    showErrorBox(formatted.title, formatted.detail);
  }
  exitFn(1);
  return formatted;
}
/* BOOT_ERROR_HELPERS_END */
app.commandLine.appendSwitch("disable-background-networking");
if (!app.requestSingleInstanceLock()) app.quit();
else
  app.whenReady().then(async () => {
    content = new ContentIndex(app.getPath("userData"));
    config = app.getPath("userData");
    try { installer.boot(config); }
    catch (err) { handleBootFailure(err); return; }
    content.installPublisher(() => {
      models?.cancel();
      if (lib && win && !win.isDestroyed() && !win.webContents.isDestroyed())
        win.webContents.send("indexDisabled", { token: accessToken, generation: content.generation });
    }, managementCall);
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
    const appIcon = nativeImage.createFromPath(
      join(__dirname, "assets", "png", "pagenest-icon-512.png"),
    );
    if (process.platform === "darwin" && app.dock && !appIcon.isEmpty())
      app.dock.setIcon(appIcon);
    win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 620,
      minHeight: 600,
      title: "拾页",
      ...(!appIcon.isEmpty() ? { icon: appIcon } : {}),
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
    // 窗口失联后不能让旧 IPC 的 finally 再启动后台任务。
    const disconnect = () => {
      if (typeof bumpQuitDecision === "function") bumpQuitDecision();
      content.publicationSession = null;
      if (typeof abortOrganizePlan === "function") abortOrganizePlan();
      if (typeof organizeEngine !== "undefined") organizeEngine.clearSessionCache();
      if (typeof organizeAiTokens !== "undefined") organizeAiTokens.clearAll();
      if (content.live || content.temporaryJobs.size) content.close();
      cancelMigration();
      models.cancel();
    };
    // 同一框架可在导航后继续存在，不能仅按 URL 或进程号辨认旧文档。
    win.webContents.on("did-start-navigation", details => {
      if (details.isMainFrame !== false) {
        invalidateQueryPage();
        userRebuild.invalidate();
      }
    });
    // 开始与提交之间旧文档仍可能发起查询，提交时再作废一次。
    win.webContents.on("did-navigate", invalidateQueryPage);
    win.webContents.on("render-process-gone", invalidateQueryPage);
    win.webContents.on("destroyed", userRebuild.invalidate);
    win.webContents.on("render-process-gone", userRebuild.invalidate);
    win.webContents.on("destroyed", disconnect);
    win.webContents.on("render-process-gone", disconnect);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    // 正常退出会经过窗口关闭。窗口已销毁时，退出事件是最后一次受控补交机会。
    app.on("before-quit", (e) => {
      if (win.isDestroyed()) closeWithIntent(e);
    });
    win.on("close", (e) => {
      if (allowClose) return;
      if (busy || quitDecisionPending) {
        if (busy) cancelMigration();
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
