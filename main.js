"use strict";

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
const path = require("node:path");
const { join, dirname, sep } = path;
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const { randomUUID, createHash } = require("node:crypto");
const { hash } = require("./chunks");
const {
  Library,
  SaveUnconfirmed,
  read,
  free,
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

let models;
let selectedCLI;
let content;
let accessToken = randomUUID();
let lib;
let win;
let config;
let dirty = false;
let draftGeneration = 0;
let busy = false;
let organizePlanBusy = false;
let cancelled = false;
let closing = false;
let allowClose = false;
let quitDecision = null;
let quitGeneration = 0;
let pendingQuitIntent = false;
let switchingLibrary = false;
let chosen;
let defaultPath;

const tickets = new Map();
const rebuildTokens = new Map();
const sessionError = "资料库会话已变化或正在切换，请核对当前库后重试";
const originalChanged = "资料或文件状态已变化，请重新点开这条资料";

const message = (e) =>
  ({
    ENOENT: "未找到文件，请检查磁盘连接及原位置",
    ENOSPC: "磁盘空间不足",
    EPERM: "没有权限，请检查文件是否被占用",
    EACCES: "没有访问权限",
    EROFS: "磁盘只读",
    EBUSY: "文件正在使用",
    EEXIST: "已有同名文件，请更换位置",
  })[e?.code] || e?.message || "操作失败";

function currentSession(tok) {
  return (
    !switchingLibrary &&
    !!lib &&
    typeof tok === "string" &&
    !!tok &&
    tok === accessToken
  );
}

function currentSender(e, tok) {
  return (
    !!win &&
    !win.isDestroyed() &&
    e.sender === win.webContents &&
    e.senderFrame === e.sender.mainFrame &&
    currentSession(tok)
  );
}

const shellURL = require("node:url").pathToFileURL(join(__dirname, "index.html")).href;
let queryPage = Symbol();
let originalView;

function invalidateQueryPage() {
  queryPage = Symbol();
  originalView = undefined;
  rebuildTokens.clear();
}

function inShell(e, frame) {
  const sender = win?.webContents;
  return (
    !!sender &&
    !win.isDestroyed() &&
    !sender.isDestroyed() &&
    !sender.isCrashed() &&
    e.type === "frame" &&
    e.sender === sender &&
    !!frame &&
    frame === sender.mainFrame &&
    e.senderFrame === frame &&
    !frame.isDestroyed() &&
    !frame.detached &&
    frame.processId === e.processId &&
    frame.url === shellURL
  );
}

// 轻量本地库登记：读写 library-registry.json，冷开自动兼容读取历史 location-v2.json（含 data.id / roots / rev / 迁址沿革）。
function registryPath(cfgDir) {
  return join(cfgDir, "library-registry.json");
}

function parseRegistryFileSync(filePath) {
  try {
    const raw = JSON.parse(fsSync.readFileSync(filePath, "utf8"));
    const data = raw?.data && typeof raw.data === "object" ? raw.data : raw;
    if (!data || typeof data !== "object" || !data.roots || typeof data.roots !== "object" || Array.isArray(data.roots)) {
      return null;
    }
    const active =
      typeof data.current === "string" && data.current
        ? data.current
        : typeof data.id === "string" && data.id
          ? data.id
          : null;
    return {
      current: active,
      roots: { ...data.roots },
    };
  } catch {
    return null;
  }
}

function readRegistrySync(cfgDir) {
  const primary = parseRegistryFileSync(registryPath(cfgDir));
  const legacy = parseRegistryFileSync(join(cfgDir, "location-v2.json"));
  if (!primary) {
    return legacy ? { current: legacy.current, roots: { ...legacy.roots } } : { current: null, roots: {} };
  }
  const mergedRoots = { ...primary.roots };
  if (legacy?.roots) {
    for (const [id, legacyRow] of Object.entries(legacy.roots)) {
      if (!legacyRow || typeof legacyRow !== "object") continue;
      const curRow = mergedRoots[id];
      if (!curRow || typeof curRow !== "object") {
        mergedRoots[id] = { ...legacyRow };
      } else {
        const nextRow = { ...curRow };
        if (nextRow.instance === undefined && legacyRow.instance !== undefined) {
          nextRow.instance = legacyRow.instance;
        }
        if (!Array.isArray(nextRow.priorRoots) && Array.isArray(legacyRow.priorRoots)) {
          nextRow.priorRoots = [...legacyRow.priorRoots];
        }
        if (!Array.isArray(nextRow.priorInstances) && Array.isArray(legacyRow.priorInstances)) {
          nextRow.priorInstances = [...legacyRow.priorInstances];
        }
        if (typeof legacyRow.root === "string" && legacyRow.root && legacyRow.root !== nextRow.root) {
          const priors = Array.isArray(nextRow.priorRoots) ? [...nextRow.priorRoots] : [];
          const priorInsts = Array.isArray(nextRow.priorInstances) ? [...nextRow.priorInstances] : [];
          if (!priors.includes(legacyRow.root)) {
            priors.push(legacyRow.root);
            priorInsts.push(legacyRow.instance ?? null);
          }
          nextRow.priorRoots = priors;
          nextRow.priorInstances = priorInsts;
        }
        mergedRoots[id] = nextRow;
      }
    }
  }
  return {
    current: primary.current || legacy?.current || null,
    roots: mergedRoots,
  };
}

function writeRegistrySync(cfgDir, reg) {
  fsSync.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const target = registryPath(cfgDir);
  const tmp = target + "." + randomUUID() + ".tmp";
  try {
    fsSync.writeFileSync(tmp, JSON.stringify(reg, null, 2), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    fsSync.renameSync(tmp, target);
  } catch (err) {
    try { fsSync.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function saveLibraryRecord(cfgDir, owner) {
  const reg = readRegistrySync(cfgDir);
  const prev = reg.roots[owner.db.id] && typeof reg.roots[owner.db.id] === "object"
    ? reg.roots[owner.db.id]
    : {};
  const priorRoots = Array.isArray(prev.priorRoots) ? [...prev.priorRoots] : [];
  const priorInstances = Array.isArray(prev.priorInstances) ? [...prev.priorInstances] : [];
  while (priorInstances.length < priorRoots.length) priorInstances.push(null);
  if (typeof prev.root === "string" && prev.root && prev.root !== owner.root && !priorRoots.includes(prev.root)) {
    priorRoots.push(prev.root);
    priorInstances.push(prev.instance ?? null);
  }
  const entry = {
    root: owner.root,
    secret: owner.secret,
    rev: owner.db.rev,
    updatedAt: new Date().toISOString(),
  };
  const instance = owner.instance ?? prev.instance ?? null;
  if (instance) entry.instance = instance;
  if (priorRoots.length) {
    entry.priorRoots = priorRoots;
    entry.priorInstances = priorInstances;
  }
  reg.current = owner.db.id;
  reg.roots[owner.db.id] = entry;
  writeRegistrySync(cfgDir, reg);
}

async function openRegisteredLibrary(cfgDir, explicitRoot) {
  const reg = readRegistrySync(cfgDir);
  if (explicitRoot) {
    const realRoot = await fs.realpath(explicitRoot);
    const existing = Object.values(reg.roots).find((r) => r?.root === realRoot);
    const opened = await Library.open(realRoot, existing?.secret);
    const byId = reg.roots[opened.db.id];
    if (existing?.instance || byId?.instance) {
      opened.instance = existing?.instance || byId?.instance;
    }
    saveLibraryRecord(cfgDir, opened);
    return opened;
  }
  const activeId = reg.current;
  const entry = activeId && Object.hasOwn(reg.roots, activeId) ? reg.roots[activeId] : null;
  if (!entry || typeof entry.root !== "string" || !entry.root) return null;
  const opened = await Library.open(entry.root, entry.secret, activeId);
  if (entry.instance) opened.instance = entry.instance;
  saveLibraryRecord(cfgDir, opened);
  return opened;
}

// 严格只读原件校验：拒绝符号链接、目录逃逸、多硬链接，并核对大小与 SHA-256。
function readLibraryBytes(root, f) {
  ensure(
    typeof f?.key === "string" &&
      f.key.length > 0 &&
      !/[/\\\0]/.test(f.key) &&
      typeof f?.name === "string" &&
      f.name.length > 0 &&
      !/[/\\\0]/.test(f.name),
    "附件路径无效",
  );
  const filesBase = fsSync.realpathSync(join(root, "files"));
  const dir = join(root, "files", f.key);
  const dStat = fsSync.lstatSync(dir);
  ensure(!dStat.isSymbolicLink() && dStat.isDirectory(), "附件目录无效");
  const filePath = join(dir, f.name);
  const stat = fsSync.lstatSync(filePath, { bigint: true });
  ensure(!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n, "附件类型无效");
  const realPath = fsSync.realpathSync(filePath);
  ensure(realPath.startsWith(filesBase + sep), "拒绝跨目录读取");
  const fd = fsSync.openSync(filePath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW || 0));
  let bytes;
  try {
    const fstat = fsSync.fstatSync(fd, { bigint: true });
    ensure(
      fstat.dev === stat.dev &&
        fstat.ino === stat.ino &&
        fstat.size === stat.size &&
        Number(fstat.size) === f.size,
      "附件已变化",
    );
    bytes = fsSync.readFileSync(fd);
  } finally {
    fsSync.closeSync(fd);
  }
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  ensure(bytes.length === f.size && actualHash === f.hash, "附件内容校验未通过");
  return bytes;
}

function sourceIdentitySync(root, key, name, expectedSize) {
  const filesBase = fsSync.realpathSync(join(root, "files"));
  const p = join(root, "files", key, name);
  const s = fsSync.lstatSync(p, { bigint: true });
  ensure(!s.isSymbolicLink() && s.isFile() && s.nlink === 1n, "附件类型无效");
  const real = fsSync.realpathSync(p);
  ensure(real.startsWith(filesBase + sep), "附件位置无效");
  fsSync.accessSync(p, fsSync.constants.R_OK);
  if (expectedSize !== undefined) ensure(Number(s.size) === expectedSize, "附件大小已变化");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

async function exportFileSafe(src, dest, expectedHash) {
  const srcHandle = await fs.open(
    src,
    fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW || 0),
  );
  let outHandle;
  try {
    const s = await srcHandle.stat({ bigint: true });
    ensure(!s.isSymbolicLink() && s.isFile() && s.nlink === 1n, "原件身份异常");
    try {
      outHandle = await fs.open(dest, "wx", 0o600);
    } catch (e) {
      if (e?.code === "EEXIST") throw Error("另存位置已存在，拒绝覆盖");
      throw e;
    }
    const sha = createHash("sha256");
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await srcHandle.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      sha.update(chunk);
      await outHandle.writeFile(chunk);
    }
    if (expectedHash && sha.digest("hex") !== expectedHash) {
      throw Error("另存内容校验不一致");
    }
    await outHandle.sync();
  } catch (err) {
    if (outHandle) {
      await outHandle.close().catch(() => {});
      outHandle = null;
      await fs.unlink(dest).catch(() => {});
    }
    throw err;
  } finally {
    await srcHandle.close().catch(() => {});
    if (outHandle) await outHandle.close().catch(() => {});
  }
}

async function select(title, folder = true) {
  const res = await dialog.showOpenDialog(win, {
    title,
    properties: folder ? ["openDirectory", "createDirectory"] : ["openFile"],
  });
  return res.filePaths[0];
}

async function confirm(msg, detail, okLabel = "确认") {
  return (
    (
      await dialog.showMessageBox(win, {
        message: msg,
        detail,
        buttons: ["取消", okLabel],
        defaultId: 0,
        cancelId: 0,
      })
    ).response === 1
  );
}

async function activate(next) {
  models.cancel();
  tickets.clear();
  abortOrganizePlan();
  organizeEngine.clearSessionCache();
  organizeAiTokens.clearAll();
  rebuildTokens.clear();
  await content.close(2000);
  accessToken = randomUUID();
  dirty = false;
  draftGeneration++;
  lib = next;
  content.lib = next;
  saveLibraryRecord(config, next);
}

async function state() {
  ensure(!switchingLibrary, sessionError);
  return libraryState();
}

async function libraryState() {
  const owner = lib;
  let available = null;
  try {
    available = await free(owner.root);
  } catch {
    owner.warnings.push("无法取得剩余空间，请核对磁盘连接。");
  }
  return {
    accessToken,
    indexGeneration: content.generation,
    db: owner.db,
    root: owner.root,
    snapshotTime: null,
    free: available,
    warnings: owner.warnings.splice(0),
  };
}

const findFile = (k) => {
  const f = allFiles(lib.db).find((item) => item.key === k);
  ensure(f, "附件不存在");
  return f;
};

function activeFile(key, token, rev) {
  ensure(
    lib && !switchingLibrary && accessToken === token && lib.db.rev === rev,
    "资料库或权限已变化",
  );
  const f = lib.db.items
    .filter((r) => !r.deleted)
    .flatMap((r) => r.files)
    .find((item) => item.key === key);
  ensure(f, "附件已失效");
  return f;
}

function attachmentStates(inputs) {
  if (!Array.isArray(inputs)) return;
  let attached = false;
  for (const group of inputs) {
    if (!Array.isArray(group?.files)) return;
    for (const f of group.files) {
      if (
        !(typeof f?.key === "string" && f.key) &&
        !(typeof f?.ticket === "string" && f.ticket) &&
        !(f?.bytes instanceof Uint8Array)
      ) {
        return;
      }
      attached = true;
    }
  }
  if (attached) return Array(inputs.length).fill("unprocessed");
}

async function dispatch(cmd, a, states) {
  switch (cmd) {
    case "start": {
      let error = "";
      try {
        const next = await openRegisteredLibrary(config);
        if (next) {
          await activate(next);
          return await libraryState();
        }
      } catch (e) {
        error = "无法载入上次的资料库，请重连或重新定位。" + message(e);
      }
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
    case "create": {
      const created = await Library.create(a ? chosen : defaultPath);
      await activate(created);
      return libraryState();
    }
    case "open": {
      const root = await select("打开已有的拾页资料库");
      if (!root) return null;
      if (lib && !(await confirm("切换资料库？", root))) return null;
      const opened = await openRegisteredLibrary(config, root);
      await activate(opened);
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
      ensure(backup.version === 2, "旧版备份请在对应版本中独立升级");
      const next = await Library.restore(source, dir);
      if (
        !(await confirm(
          "已校验恢复 " + next.db.items.length + " 条资料，切换到恢复库？",
          dir + "\n原库保持不变。",
        ))
      ) {
        return null;
      }
      await activate(next);
      return libraryState();
    }
    case "backup": {
      const dir = await select("选择资料库外的空目录");
      if (!dir) return;
      if (
        (await fs.stat(dir)).dev === (await fs.stat(lib.root)).dev &&
        !(await confirm("同盘备份无法抵御整盘故障，仍要继续？", dir))
      ) {
        return;
      }
      return (await lib.backup(dir)) + " 条资料已完整备份至 " + dir;
    }
    case "release":
      for (const ticket of a) tickets.delete(ticket);
      return;
    case "describe": {
      if (!a) return null;
      const tok = accessToken;
      const current = lib;
      const real = await fs.realpath(a);
      if (real.startsWith((await fs.realpath(app.getPath("temp"))) + sep)) return null;
      ensure(currentSession(tok), sessionError);
      const info = await current.describe(a);
      ensure(currentSession(tok), sessionError);
      if (info.owner) return info;
      const ticket = randomUUID();
      tickets.set(ticket, info);
      return { ...info, ticket };
    }
    case "save": {
      const result = [];
      const errors = [];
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
            if (f.bytes) return { name: f.name, size: f.bytes.length, bytes: f.bytes };
            const info = tickets.get(f.ticket);
            ensure(info, "请重新选择文件");
            return info;
          });
          const saved = await lib.save(input, (n, x, total) => {
            if (cancelled) throw Error("已取消");
            const status = n + " · " + Math.floor((x * 100) / (total || 1)) + "%";
            if (status !== last && !win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send("progress", status);
              last = status;
            }
          });
          for (const f of original) if (f.ticket) tickets.delete(f.ticket);
          result.push({ ...saved, index });
          if (states) states[index] = "saved";
        } catch (e) {
          if (e instanceof SaveUnconfirmed) {
            if (states) {
              if (e.savedCount === 1 && e.finalRecord === false) states[index] = "saved";
              else if (e.savedCount === 0 && typeof e.finalRecord === "boolean") states[index] = "unknown";
              else states[index] = null;
            }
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
      if (undo) ensure(lib.db.undo && a?.batch === lib.db.undo.batch, "撤销记录已变化");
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
      abortOrganizePlan();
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
      abortOrganizePlan();
      organizeEngine.clearSessionCache();
      let last;
      return lib.applyAutoOrganize(a, {
        isCancelled: () => cancelled,
        progress: (name, x, total, idx, count) => {
          const status = `正在规范附件 (${idx}/${count}) · ${name} · ${Math.floor((x * 100) / (total || 1))}%`;
          if (status !== last && !win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send("progress", status);
            last = status;
          }
        },
      });
    }
    case "autoOrganizeUndo": {
      abortOrganizePlan();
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
      return;
    }
    default:
      await lib.commit((db) => {
        if (cmd === "project" || cmd === "folder") {
          const { n, p, parent, k } = a;
          const project = cmd === "project";
          ensure(
            safeName(n) && n.length <= (project ? 32 : 48),
            "名称无效，请移除特殊字符或保留名称",
          );
          if (!project) ensure(p >= 0 && validDest(db, p, parent), "上级目录无效");
          const list = project
            ? db.projects
            : db.folders.filter((f) => f.p === p && f.parent === parent);
          ensure(
            !list.some((v) => v.n.normalize().toLowerCase() === n.normalize().toLowerCase()),
            "同级名称已存在",
          );
          if (project) db.projects.push({ n, k });
          else {
            db.folderSeq =
              Math.max(
                db.folderSeq || 0,
                db.folders.reduce((acc, f) => Math.max(acc, f.id), 0),
              ) + 1;
            db.folders.push({ id: db.folderSeq, n, p, parent });
          }
          return;
        }
        if (cmd === "prefill") {
          db.prefill = !db.prefill;
          return;
        }
        const r = db.items.find((item) => item.id === a.id);
        ensure(r && (cmd === "restore" ? r.deleted : !r.deleted), "资料状态已改变");
        if (cmd === "restore" && a.deleted !== undefined) {
          ensure(r.deleted === a.deleted && r.moveRev === a.moveRev, "回收记录已变化");
        }
        if (cmd === "fav") r.fav = !r.fav;
        else if (cmd === "del") {
          r.deleted = Date.now();
          r.moveRev++;
        } else if (cmd === "restore" || cmd === "move") {
          ensure(validDest(db, a.p, a.dir), "位置不可用，请重新选择");
          if (r.deleted || r.p !== a.p || r.dir !== a.dir) r.moveRev++;
          Object.assign(r, { deleted: false, p: a.p, dir: a.dir });
        } else if (cmd === "reattach") {
          const f = r.removed.find((item) => item.key === a.key);
          ensure(f, "附件不存在");
          r.files.push(f);
          r.removed = r.removed.filter((v) => v !== f);
          r.kind = classify(r.files, r.text, r.kind);
        } else {
          throw Error("操作无效");
        }
        r.updated = Date.now();
      });
      return lib.db;
  }
}

// ============================================================
// 模型与 AI 整理 IPC
// ============================================================
ipcMain.handle("models", async (e, cmd, a = {}, tok) => {
  if (!win || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame) {
    return { error: "窗口无效" };
  }
  if (!currentSession(tok) && !(cmd === "view" && !lib && !switchingLibrary && tok === undefined)) {
    return { error: sessionError };
  }
  try {
    switch (cmd) {
      case "view":
        return { data: models.view() };
      case "detect":
        return { data: await detect() };
      case "pick": {
        const file = await select("选择信任的模型可执行文件", false);
        if (!currentSession(tok)) return { error: sessionError };
        selectedCLI = file;
        return { data: selectedCLI };
      }
      case "save": {
        const { mode, config: modelCfg, key } = a;
        if (mode !== "off") {
          const c = validate(mode, modelCfg);
          if (mode === "cli") {
            const detected = await detect();
            if (!currentSession(tok)) return { error: sessionError };
            if (![selectedCLI, models.config.cli.file, detected[c.adapter]].includes(c.file)) {
              return { error: "请通过文件选择器指定程序" };
            }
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
            ) {
              return { error: "已取消启用" };
            }
          }
          if (
            mode === "api" &&
            !(await confirm(
              "允许向此接口发送所选资料？",
              c.url +
                "\n仅在主动请求时发送当前条目文本、附件名及候选目录。逐次勾选后还会发送附件正文和 OCR 摘录，可能产生费用。",
            ))
          ) {
            return { error: "已取消启用" };
          }
        }
        if (!currentSession(tok)) return { error: sessionError };
        organizeAiTokens.clearAll();
        return { data: await models.save(mode, modelCfg, key) };
      }
      case "clear":
        organizeAiTokens.clearAll();
        return { data: await models.save("off", {}, "", true) };
      case "cancel":
        models.cancel();
        organizeAiTokens.clearAll();
        return { data: true };
      case "organizeAiTreePreview": {
        const current = lib;
        const db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const includeContent = a.includeContent === true;
        if (includeContent && content.blocked(current)) {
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
          if (!currentSession(tok) || lib !== current || lib.db !== db) return { error: sessionError };
          if (content.blocked(current)) return { error: "附件授权已失效" };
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
          session: tok,
          projectIndex: a.projectIndex,
          payloadDigest: preview.payloadDigest,
          data: { preview },
        });
        return { data: { ...preview, confirmToken, modelMode: models.config.mode } };
      }
      case "organizeAiTreeRun": {
        const current = lib;
        const db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const data = await organizeAi.runOrganizeAiTree({
          models,
          tokenStore: organizeAiTokens,
          confirmToken: a.confirmToken,
          libraryId: db.id,
          rev: db.rev,
          session: tok,
          payloadDigest: a.payloadDigest,
        });
        if (!currentSession(tok)) return { error: sessionError };
        if (lib !== current || lib.db !== db) return { error: "资料已变化，请重新分析" };
        return { data };
      }
      case "organizeAiClassifyPreview": {
        const current = lib;
        const db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const includeContent = a.includeContent === true;
        if (includeContent && content.blocked(current)) {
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
          const tpl = await organizeTemplates.getTemplate(config, a.templateId || "general-5");
          if (!currentSession(tok) || lib !== current || lib.db !== db) return { error: sessionError };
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
              (idSet ? idSet.has(r.id) : a.includeSubfolders === true || (r.dir || 0) === 0),
          );
          excerpts = await organizeAi.collectRedactedExcerpts(current, targetItems);
          if (!currentSession(tok) || lib !== current || lib.db !== db) return { error: sessionError };
          if (content.blocked(current)) return { error: "附件授权已失效" };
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
          session: tok,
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
        const current = lib;
        const db = current?.db;
        if (!current || !db) return { error: "请先打开资料库" };
        const data = await organizeAi.runOrganizeAiClassify({
          lib: current,
          models,
          tokenStore: organizeAiTokens,
          confirmToken: a.confirmToken,
          libraryId: db.id,
          rev: db.rev,
          session: tok,
          payloadDigest: a.payloadDigest,
          checkSession: () => currentSession(tok) && lib === current && lib.db === db,
          onBatchProgress: (idx, total) => {
            if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
              win.webContents.send("progress", `正在 AI 分类 (${idx}/${total} 批)…`);
            }
          },
        });
        if (!currentSession(tok)) return { error: sessionError };
        if (lib !== current || lib.db !== db) return { error: "资料已变化，请重新分析" };
        return { data };
      }
      case "list":
      case "test":
      case "suggest": {
        const current = lib;
        const db = current?.db;
        const generation = content.generation;
        const attachmentUse = cmd === "suggest" && a.includeText === true;
        if (attachmentUse && content.blocked(current)) return { error: "索引已停用，请先重建" };
        const data = await models.run(cmd, a, db, (signal) =>
          prepareAttachments(
            current,
            content,
            tickets,
            a,
            signal,
            () =>
              currentSession(tok) &&
              lib === current &&
              lib.db === db &&
              (!attachmentUse || !content.blocked(current)),
          ),
        );
        if (attachmentUse && (generation !== content.generation || content.blocked(current))) {
          return { error: "附件授权已失效" };
        }
        if (!currentSession(tok)) return { error: sessionError };
        if (cmd === "suggest" && (lib !== current || lib.db !== db)) {
          return { error: "资料已变化，请重新分析" };
        }
        return { data };
      }
      default:
        return { error: "不支持的模型操作" };
    }
  } catch (err) {
    return {
      error: err instanceof ModelError ? err.message : "模型操作失败，请检查配置和本机权限",
    };
  }
});

ipcMain.on("cancel", (e, tok) => {
  if (currentSender(e, tok)) {
    cancelled = true;
    abortOrganizePlan();
    organizeAiTokens.clearAll();
  }
});

ipcMain.on("dirty", (e, v, tok) => {
  if (currentSender(e, tok)) {
    dirty = !!v;
    draftGeneration++;
  }
});

// ============================================================
// 轻量重建手势令牌（与 preload.js bindRebuild 契约完全兼容）
// ============================================================
ipcMain.handle("local-rebuild-prepare", async (e, entry, tok, intent = "rebuild") => {
  const frame = e.senderFrame;
  if (
    !inShell(e, frame) ||
    !currentSession(tok) ||
    busy ||
    (entry !== "settingsRebuild" && entry !== "searchRebuild") ||
    !["rebuild", "refresh", "clearAndRebuild"].includes(intent)
  ) {
    return null;
  }
  const request = randomUUID();
  rebuildTokens.set(request, {
    entry,
    session: tok,
    intent,
    lib,
    rev: lib.db.rev,
    frameToken: frame.frameToken,
    createdAt: Date.now(),
  });
  if (rebuildTokens.size > 32) {
    const oldest = rebuildTokens.keys().next().value;
    if (oldest) rebuildTokens.delete(oldest);
  }
  return request;
});

const REBUILD_TOKEN_TTL_MS = 120000;

ipcMain.handle("local-rebuild-activate", async (e, entry, tok, request, _notice, intent = "rebuild") => {
  const record = typeof request === "string" ? rebuildTokens.get(request) : null;
  if (typeof request === "string") rebuildTokens.delete(request);
  const now = Date.now();
  const age = record && Number.isFinite(record.createdAt) ? now - record.createdAt : Infinity;
  if (
    !record ||
    !inShell(e, e.senderFrame) ||
    busy ||
    !currentSession(tok) ||
    record.entry !== entry ||
    record.session !== tok ||
    record.intent !== intent ||
    record.lib !== lib ||
    record.rev !== lib?.db?.rev ||
    age < 0 ||
    age > REBUILD_TOKEN_TTL_MS ||
    record.frameToken !== e.senderFrame?.frameToken
  ) {
    return { error: "重建入口已失效，请核对当前库和索引状态" };
  }
  return libraryRequest(e, "rebuildIndex", { intent }, tok);
});

// ============================================================
// 附件详情视图与系统动作（openFile / reveal / export / preview）
// ============================================================
function denyReason(reason, text = originalChanged) {
  const err = Error(text);
  err.reason = reason;
  return err;
}

function beginOriginalView(e, arg, tok) {
  const owner = lib;
  const db = owner?.db;
  const frame = e.senderFrame;
  if (busy) throw denyReason("lock-busy");
  const record = db?.items.find((r) => r.id === arg.id);
  if (
    !currentSession(tok) ||
    !inShell(e, frame) ||
    !record ||
    record.deleted ||
    arg.rev !== db.rev ||
    !record.files.length ||
    !Array.isArray(arg.files) ||
    arg.files.length !== record.files.length ||
    !record.files.every((f, i) => f.key === arg.files[i].key && f.hash === arg.files[i].hash)
  ) {
    throw denyReason("view-changed");
  }
  originalView = {
    owner,
    db,
    record,
    frame,
    session: tok,
    window: win,
    frameToken: frame.frameToken,
    page: queryPage,
    root: owner.root,
    rev: db.rev,
    ticket: randomUUID(),
    route: content.blocked(owner) ? "cleared" : "preview",
    files: new Map(),
  };
  return originalView;
}

function checkOriginalView(view, e) {
  if (
    originalView !== view ||
    closing ||
    win !== view.window ||
    !inShell(e, view.frame) ||
    view.frame.frameToken !== view.frameToken ||
    queryPage !== view.page ||
    !currentSession(view.session) ||
    lib !== view.owner ||
    view.owner.db !== view.db ||
    view.db.rev !== view.rev
  ) {
    throw denyReason("view-changed");
  }
}

function originalEntry(view, f, prior) {
  let id;
  try {
    id = sourceIdentitySync(view.owner.root, f.key, f.name, f.size);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw denyReason("file-missing");
    if (err?.code === "EACCES" || err?.code === "EPERM") throw denyReason("file-unreadable");
    throw denyReason("file-modified");
  }
  const stamp = hash([view.session, view.frameToken, view.route, view.record.id, f.key, f.hash, id]);
  if (prior !== undefined && prior !== stamp) throw denyReason("file-modified");
  return { f, identity: id, stamp };
}

async function fileAccess(e, arg, tok) {
  originalView = undefined;
  try {
    const view = beginOriginalView(e, arg, tok);
    checkOriginalView(view, e);
    const files = view.record.files.map((f, i) => {
      try {
        const entry = originalEntry(view, f, arg.files[i].prior);
        view.files.set(f.key, entry);
        return {
          key: f.key,
          stamp: entry.stamp,
          mode: view.route === "preview" ? "preview" : "file-actions-only",
        };
      } catch (err) {
        return { key: f.key, mode: "deny", reason: err?.reason || "file-modified" };
      }
    });
    return { data: { ticket: view.ticket, files } };
  } catch (err) {
    return { data: { mode: "deny", reason: err?.reason || "view-changed" } };
  }
}

async function searchPreview(e, arg, tok) {
  const denied = { error: "索引已停用，不能读取附件预览" };
  try {
    const { key, token, rev, search } = arg;
    ensure(
      token === tok &&
        rev === search.rev &&
        typeof search.panel === "string" &&
        search.panel.length === 36,
      originalChanged,
    );
    let view = originalView;
    if (!view || view.search !== search.panel) {
      view = beginOriginalView(e, search, tok);
      view.search = search.panel;
    }
    checkOriginalView(view, e);
    if (content.blocked(view.owner)) return denied;
    const i = view.record.files.findIndex((f) => f.key === key);
    ensure(
      i >= 0 && search.files[i].key === key && search.files[i].hash === view.record.files[i].hash,
      originalChanged,
    );
    const f = view.record.files[i];
    const entry = originalEntry(view, f, search.files[i].prior);
    const reply = await libraryRequest(e, "preview", { key, token, rev }, tok);
    if (reply.error) return reply;
    view.files.set(key, entry);
    return { data: reply.data, ticket: view.ticket, stamp: entry.stamp };
  } catch {
    return denied;
  }
}

async function useOriginal(e, cmd, arg, tok) {
  const view = originalView;
  const entry = view?.files.get(arg?.key);
  if (!entry || view.ticket !== arg.ticket || tok !== view.session) {
    return { error: originalChanged };
  }
  if (busy) return { error: "请等待当前任务结束" };
  busy = true;
  const { f, identity } = entry;
  const verifySame = () => {
    checkOriginalView(view, e);
    ensure(
      view.files.get(f.key) === entry &&
        sourceIdentitySync(view.owner.root, f.key, f.name, f.size) === identity,
      originalChanged,
    );
  };
  let verifying = false;
  try {
    verifySame();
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
      ) {
        return { data: undefined };
      }
      ensure(!/\.(doc|xls)$/i.test(f.name), "请用可信软件另存为 DOCX 或 XLSX");
    }
    verifySame();
    verifying = true;
    const p = await view.owner.verify(f);
    verifying = false;
    verifySame();
    if (cmd === "reveal") {
      shell.showItemInFolder(p);
    } else if (cmd === "export") {
      await exportFileSafe(p, target, f.hash);
    } else {
      const header = await fs.open(p, "r");
      try {
        const buf = Buffer.alloc(8);
        const { bytesRead } = await header.read(buf);
        ensure(bytesRead === Math.min(8, f.size), originalChanged);
        ensure(buf.toString("hex") !== "d0cf11e0a1b11ae1", "旧版文档请先转换");
      } finally {
        await header.close();
      }
      verifySame();
      const err = await shell.openPath(p).catch(() => true);
      ensure(!err, "无法打开文件，请检查默认应用或在文件管理器中显示");
    }
    return { data: undefined };
  } catch (error) {
    try {
      checkOriginalView(view, e);
    } catch {
      return { error: originalChanged };
    }
    try {
      if (verifying || sourceIdentitySync(view.owner.root, f.key, f.name, f.size) !== identity) {
        throw Error();
      }
    } catch {
      view.files.delete(f.key);
      return { error: "附件已变化，请重新检查后再打开" };
    }
    const reason = [
      "无法打开文件，请检查默认应用或在文件管理器中显示",
      "请用可信软件另存为 DOCX 或 XLSX",
      "旧版文档请先转换",
      "为安全起见，该类型请在文件管理器中核对",
      "另存位置已存在，拒绝覆盖",
    ].includes(error?.message)
      ? error.message
      : "文件操作失败，请检查附件或目标位置";
    return { error: reason };
  } finally {
    busy = false;
  }
}

// ============================================================
// 主资料库与索引 IPC 分发
// ============================================================
ipcMain.handle("library", (e, cmd, arg, tok) =>
  cmd === "revokeIndex"
    ? { error: "无此用户操作" }
    : cmd === "rebuildIndex" || cmd === "clearAndRebuild"
      ? { error: "请从当前重建入口操作" }
      : cmd === "preview" && arg?.search
        ? searchPreview(e, arg, tok)
        : libraryRequest(e, cmd, arg, tok),
);

async function libraryRequest(e, cmd, arg, tok) {
  const querying = cmd === "contentQuery" || cmd === "indexStatus";
  ensure(
    !!win &&
      !win.isDestroyed() &&
      e.sender === win.webContents &&
      e.senderFrame === win.webContents.mainFrame,
    "窗口无效",
  );
  const transition = ["start", "create", "open", "recover"].includes(cmd);
  if (
    !currentSession(tok) &&
    !(!lib && !switchingLibrary && tok === undefined && (transition || cmd === "choose"))
  ) {
    return { error: sessionError };
  }
  if (cmd === "fileAccess") return fileAccess(e, arg, tok);
  if (cmd === "fileDismiss") {
    if (originalView?.ticket === arg && originalView?.session === tok) originalView = undefined;
    return { data: undefined };
  }
  if (cmd === "openFile" || cmd === "reveal" || cmd === "export") {
    return useOriginal(e, cmd, arg, tok);
  }
  if (transition && lib && dirty) return { error: "请先保存或取消当前收集" };

  if (querying) {
    if (cmd === "contentQuery" && arg !== undefined && typeof arg !== "string") {
      return { error: "检索参数无效" };
    }
    if (
      cmd === "indexStatus" &&
      arg !== undefined &&
      arg !== null &&
      (typeof arg !== "object" ||
        Array.isArray(arg) ||
        (arg.recover !== undefined && typeof arg.recover !== "boolean"))
    ) {
      return { error: "索引状态参数无效" };
    }
    try {
      const owner = lib;
      if (!owner || !currentSession(tok) || closing) return { error: sessionError };
      if (
        cmd === "indexStatus" &&
        arg?.recover === true &&
        !busy &&
        !organizePlanBusy &&
        !content.worker &&
        !content.isPaused(owner)
      ) {
        await content.sync(owner).catch(() => {});
      }
      if (!currentSession(tok) || lib !== owner || closing) return { error: sessionError };
      const data = await content.query(cmd === "indexStatus" ? "" : (arg ?? ""));
      if (!currentSession(tok) || lib !== owner || closing) return { error: sessionError };
      return { data };
    } catch {
      return { error: sessionError };
    }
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
  }

  const previousLib = lib;
  if (transition) {
    switchingLibrary = true;
    invalidateQueryPage();
  }

  const reply = {};
  const saveOwner = cmd === "save" ? lib : null;
  let states;
  function attachReview(phase, savedCount) {
    if (
      !states ||
      states[0] === "unprocessed" ||
      states.includes(null) ||
      states.filter((s) => s === "saved").length !== savedCount ||
      lib !== saveOwner ||
      closing ||
      win.isDestroyed?.() ||
      !currentSender(e, tok)
    ) {
      return;
    }
    reply.saveReview = { phase, states, savedCount };
  }

  let skipSync = nonLibraryWrite;
  try {
    if (cmd === "preview") {
      const owner = lib;
      const { key, token, rev } = arg || {};
      const f = activeFile(key, token, rev);
      if (content.blocked(owner)) return { error: "索引已停用，不能读取附件预览" };
      if (!/\.(txt|md|markdown)$/i.test(f.name)) return { data: null };
      let bytes;
      try {
        bytes = readLibraryBytes(owner.root, f);
      } catch (err) {
        const reason =
          err?.code === "ENOENT" || err?.code === "ENOTDIR"
            ? "file-missing"
            : err?.code === "EACCES" || err?.code === "EPERM"
              ? "file-unreadable"
              : "file-modified";
        return { error: "附件已变化", reason };
      }
      const text =
        bytes.toString("utf8", 0, 2097152) +
        (bytes.length > 2097152 ? "\n… 内容较长，请另存查看全文" : "");
      return { data: text };
    }

    if (cmd === "clearIndex" || cmd === "pauseIndex") {
      skipSync = true;
      const owner = lib;
      const ok = await confirm(
        cmd === "pauseIndex" ? "停止建索引并清空缓存？" : "清空搜索索引缓存并停止建索引？",
        "将删除本机搜索索引缓存并保持暂停状态（重开不会自动恢复）。你的原件、笔记和备份不会受任何影响。",
        "清空并暂停",
      );
      if (!ok) return { data: false };
      ensure(currentSession(tok) && lib === owner, sessionError);
      models.cancel();
      try {
        await content.clearIndex(owner);
      } catch (clearErr) {
        if (clearErr?.paused === true) {
          const disabled = { token: accessToken, generation: content.generation };
          if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send("indexDisabled", disabled);
          }
          return {
            error: clearErr.message || "索引已停建，但存在未清理缓存残留，请检查权限后重试清空",
            indexGeneration: content.generation,
            disabled,
            partialClear: true,
          };
        }
        throw clearErr;
      }
      const disabled = { token: accessToken, generation: content.generation };
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send("indexDisabled", disabled);
      }
      return { data: true, indexGeneration: content.generation, disabled };
    }

    if (cmd === "retryIndex") {
      skipSync = true;
      const owner = lib;
      ensure(owner && !content.isPaused(owner), "索引已暂停，请先在设置中重新建立索引");
      const ok = await content.sync(owner, "retry");
      ensure(ok, "索引重试未能启动，请稍后重试");
      return { data: true, indexGeneration: content.generation };
    }

    if (cmd === "rebuildIndex") {
      skipSync = true;
      const owner = lib;
      const intent = arg?.intent || "rebuild";
      if (intent === "clearAndRebuild" && !content.isPaused(owner)) {
        const ok = await confirm(
          "清空缓存并重新建立索引？",
          "将清除本机索引缓存并按当前资料重新建立离线索引。原件与备份保留；向 AI 发送内容仍需单独勾选。",
          "清空并重建",
        );
        if (!ok) return { data: false };
      }
      ensure(currentSession(tok) && lib === owner, sessionError);
      const action = intent === "refresh" ? "refresh" : "rebuild";
      const ok = await content.sync(owner, action);
      ensure(ok, "重建索引未能启动，请核对资料库状态");
      return { data: true, indexGeneration: content.generation };
    }

    if (
      !readOnly &&
      !nonLibraryWrite &&
      !transition &&
      !["backup", "choose", "export", "reveal", "revealLib", "openFile", "source"].includes(cmd)
    ) {
      models.cancel();
    }

    const beforeDb = lib?.db;
    if (saveOwner && lib === saveOwner) states = attachmentStates(arg);

    const data = await dispatch(cmd, arg, states);
    if (lib && lib === previousLib && beforeDb !== lib.db) {
      draftGeneration++;
      saveLibraryRecord(config, lib);
    }
    if (cmd === "purge") {
      ensure(lib === previousLib && currentSession(tok), sessionError);
      return { data: await state() };
    }
    return { data };
  } catch (error) {
    if (cmd === "save" && error instanceof SaveUnconfirmed) {
      skipSync = true;
      attachReview("save", error.savedCount);
      if (!error.finalRecord) {
        const confirmed = error.savedCount ? "本批已确认入库 " + error.savedCount + " 项。" : "";
        return {
          ...reply,
          error: confirmed + "保存步骤未确认，请先重新打开资料库核对资料和来源状态，不要重复提交",
        };
      }
      if (Number.isSafeInteger(error.savedCount) && error.savedCount > 0) {
        return {
          ...reply,
          error: "本批已确认入库 " + error.savedCount + " 项。请先重新打开资料库核对本批其余保存结果，不要重复提交",
        };
      }
      return { ...reply, error: "保存结果未确认，请先重新打开资料库核对，不要重复提交" };
    }
    if (
      transition &&
      previousLib &&
      lib === previousLib &&
      tok === accessToken &&
      !closing &&
      inShell(e, e.senderFrame)
    ) {
      reply.retainedSession = tok;
    }
    if (
      cmd === "describe" &&
      ["inside-library", "library-marker", "suspect-marker"].includes(error?.attachmentReason)
    ) {
      reply.attachmentReason = error.attachmentReason;
    }
    return { ...reply, error: message(error) };
  } finally {
    if (isOrganizePlan) {
      organizePlanBusy = false;
    } else if (!readOnly) {
      if (transition) switchingLibrary = false;
      try {
        if (!skipSync && lib && !closing && !content.isPaused(lib)) {
          await content.sync(lib, cmd === "relink" ? "refresh" : undefined);
        }
      } catch (syncErr) {
        try {
          process.stderr.write(`[拾页索引] 后台同步未完成：${syncErr?.message || syncErr}\n`);
        } catch {}
      } finally {
        busy = false;
      }
    }
  }
}

// ============================================================
// 统一关闭与应用级退出决策（单决策锁 + 状态代次校验 + <=2s 优雅关库）
// ============================================================
function finishGracefulClose(quitApp) {
  if (closing) return;
  closing = true;
  quitDecision = null;
  pendingQuitIntent = false;
  abortOrganizePlan();
  organizeEngine.clearSessionCache();
  organizeAiTokens.clearAll();
  models?.cancel();
  return Promise.resolve()
    .then(() => content?.close(2000))
    .catch(() => {})
    .finally(() => {
      allowClose = true;
      if (!win || win.isDestroyed()) {
        app.quit();
      } else {
        win.close();
        if (quitApp) app.quit();
      }
    });
}

function closeWithIntent(e, source = "window") {
  if (allowClose) return;
  e.preventDefault();
  if (source === "app") pendingQuitIntent = true;
  if (closing || quitDecision) return;
  if (busy) {
    cancelled = true;
    pendingQuitIntent = false;
    return;
  }
  const gen = ++quitGeneration;
  if (dirty) {
    const snapshot = {
      dirty,
      draftGeneration,
      libId: lib?.db?.id ?? null,
      sessionToken: accessToken,
      rev: lib?.db?.rev ?? null,
    };
    const decision = { gen, source, snapshot };
    quitDecision = decision;
    const targetWin = win && !win.isDestroyed() ? win : undefined;
    Promise.resolve(
      dialog.showMessageBox(targetWin, {
        message: "放弃未保存的更改？",
        detail: "当前有未保存的编辑内容，退出后将不会保存。",
        buttons: ["继续编辑", "放弃更改"],
        defaultId: 0,
        cancelId: 0,
      }),
    )
      .then((res) => {
        if (quitDecision !== decision || gen !== quitGeneration || closing) return;
        quitDecision = null;
        if (!res || res.response !== 1) {
          pendingQuitIntent = false;
          return;
        }
        if (busy) {
          cancelled = true;
          pendingQuitIntent = false;
          return;
        }
        const curLibId = lib?.db?.id ?? null;
        const curRev = lib?.db?.rev ?? null;
        const contextChanged =
          curLibId !== snapshot.libId ||
          accessToken !== snapshot.sessionToken ||
          curRev !== snapshot.rev;
        const draftChanged =
          dirty !== snapshot.dirty || draftGeneration !== snapshot.draftGeneration;
        if (contextChanged) {
          // 弹窗等待期间发生换库、换会话或 rev 变更：作废旧确认，绝不关闭当前库。
          pendingQuitIntent = false;
          return;
        }
        if (draftChanged) {
          // 弹窗等待期间草稿状态发生翻转或新建草稿：作废旧确认，绝不设 allowClose=true，按最新状态重新判定。
          const reIntent = source === "app" || pendingQuitIntent ? "app" : "window";
          pendingQuitIntent = false;
          if (dirty) {
            closeWithIntent({ preventDefault() {} }, reIntent);
          }
          return;
        }
        finishGracefulClose(source === "app" || pendingQuitIntent);
      })
      .catch(() => {
        if (quitDecision === decision) quitDecision = null;
        pendingQuitIntent = false;
      });
    return;
  }
  finishGracefulClose(source === "app" || pendingQuitIntent);
}

function gracefulClose(e) {
  return closeWithIntent(e, "window");
}

// ============================================================
// 应用启动生命周期
// ============================================================
app.commandLine.appendSwitch("disable-background-networking");
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    config = app.getPath("userData");
    fsSync.mkdirSync(config, { recursive: true, mode: 0o700 });
    content = new ContentIndex(config);
    models = new Providers(
      join(config, "models.json"),
      safeStorage,
      45000,
      (url) => session.defaultSession.resolveProxy(url),
    );
    await models.load();
    defaultPath = join(app.getPath("home"), "拾页资料库");

    protocol.handle("asset", async (req) => {
      try {
        const url = new URL(req.url);
        const token = url.searchParams.get("token");
        const rev = Number(url.searchParams.get("rev"));
        const f = activeFile(url.hostname, token, rev);
        ensure(/\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i.test(f.name), "无效图片");
        const data = readLibraryBytes(lib.root, f);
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
    if (process.platform === "darwin" && app.dock && !appIcon.isEmpty()) {
      app.dock.setIcon(appIcon);
    }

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

    const disconnect = () => {
      draftGeneration++;
      abortOrganizePlan();
      organizeEngine.clearSessionCache();
      organizeAiTokens.clearAll();
      rebuildTokens.clear();
      models?.cancel();
      content?.close(2000).catch(() => {});
    };

    win.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame !== false) invalidateQueryPage();
    });
    win.webContents.on("did-navigate", invalidateQueryPage);
    win.webContents.on("render-process-gone", () => {
      invalidateQueryPage();
      disconnect();
    });
    win.webContents.on("destroyed", disconnect);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());

    app.on("before-quit", (e) => {
      closeWithIntent(e, "app");
    });
    win.on("close", (e) => {
      closeWithIntent(e, "window");
    });

    await win.loadFile("index.html");
  });
}

app.on("window-all-closed", () => app.quit());
