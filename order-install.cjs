"use strict";
const fs = require("node:fs"), os = require("node:os"), { execFileSync } = require("node:child_process");
const P = require("./private.cjs"), R = require("./records.cjs"), S = require("./store.cjs");
const { need, freeze, plain, hash, json, path, directory, absent, same, id } = P;
const { isMainThread, workerData } = require("node:worker_threads");
const anchor = require("./install-anchor.cjs");
const TEAM = "XXXXXXXXXX", AUTHORITY = null;
// 构建期由 build.js 写入 46 件运行文件摘要并由 codesign 封签；未经构建的源码树保持 null 默认拒启。
const SELF_BUILD_MANIFEST = null;
const SELF_BUILD_REQUIRED = Object.freeze([
  "schema.sql", "index-worker.js", "extract.bundle.js", "recognize",
  "dist/publish", "dist/order-native.node", "main.js",
  "install-anchor.cjs", "cleanup-inventory.cjs", "order-wiring.cjs",
]);
const SELF_BUILD_EXECUTABLES = new Set(["recognize", "dist/publish", "dist/order-native.node"]);
let provider, connection, attempted = false;
const frames = new WeakMap();
let mainPort, mainEntry;
function bindMain(entry,port) {
  const file=path.join(__dirname,"main.js");
  need(isMainThread && !mainPort && !attempted && require.cache[file]===entry && entry.filename===file &&
    !entry.loaded && Object.isFrozen(port) && ["orderEvidence","managed","releasable"].every(k=>typeof port[k]==="function"));
  mainEntry=entry;mainPort=port;
}
function entrance() {
  need(isMainThread && mainPort && mainEntry===require.cache[path.join(__dirname,"main.js")] && mainEntry.loaded);
  return mainPort;
}
function canonicalPath(p) {
  return typeof p === "string" && path.isAbsolute(p) && p !== "/" && path.resolve(p) === p;
}
function supportEntity(p) {
  need(canonicalPath(p) && fs.realpathSync.native(p) === p, "系统支持目录不规范");
  const s = P.stat(p);
  need(s.isDirectory() && (s.uid === 0n || s.uid === BigInt(process.getuid())) && !(s.mode & 0o022n) &&
    s.birthtimeNs > 0n && s.ino > 0n, "系统支持目录属性异常");
  return P.entity(s);
}
function inspectRuntimeFile(file, expected, executable = false) {
  need(P.hex(expected) && fs.realpathSync.native(file) === file, "运行文件实路径异常");
  const s = P.stat(file), owner = BigInt(process.getuid());
  need(s.isFile() && s.nlink === 1n && s.size > 0n && s.birthtimeNs > 0n &&
    ((s.uid === owner && s.gid === BigInt(process.getgid())) || (s.uid === 0n && s.gid === 0n)) &&
    !(s.mode & 0o7022n), "运行文件属性异常");
  if (executable) need((s.mode & 0o7777n) === 0o755n, "运行助手权限异常");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const verify = () => need(P.stamp(fs.fstatSync(fd, { bigint: true })) === P.stamp(s) &&
      P.stamp(P.stat(file)) === P.stamp(s), "运行文件变化");
    verify(); need(hash(fs.readFileSync(fd)) === expected, "运行文件摘要不符"); verify();
    return P.stamp(s);
  } finally { fs.closeSync(fd); }
}
function verifyCodesign(targetPath, deep = false) {
  const args = deep ? ["--verify", "--deep", "--strict", targetPath] : ["--verify", "--strict", targetPath];
  execFileSync("/usr/bin/codesign", args, { stdio: "ignore", timeout: 15000 });
}
function readPrivateJson(file) {
  const s = P.check(P.stat(file), false);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const verify = () => need(P.stamp(fs.fstatSync(fd, { bigint: true })) === P.stamp(s) &&
      P.stamp(P.stat(file)) === P.stamp(s), "安装凭据变化");
    verify();
    need(s.size > 0n && s.size < 16384n, "安装凭据长度异常");
    const raw = fs.readFileSync(fd, "utf8");
    verify();
    return { data: P.parse(raw), stamp: P.stamp(s) };
  } finally { fs.closeSync(fd); }
}
function writeExclusivePrivate(dir, file, body) {
  const dirId = directory(dir);
  const dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    need(P.entity(P.check(fs.fstatSync(dirFd, { bigint: true }), true)) === dirId, "凭据目录变化");
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const first = P.check(fs.fstatSync(fd, { bigint: true }), false);
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
      const after = P.check(fs.fstatSync(fd, { bigint: true }), false);
      need(P.entity(first) === P.entity(after) && P.stamp(after) === P.stamp(P.check(P.stat(file), false)), "凭据落盘换件");
      return P.stamp(after);
    } finally { fs.closeSync(fd); }
  } finally {
    fs.fsyncSync(dirFd);
    fs.closeSync(dirFd);
  }
}
function tightenSelfBuildEnv(profile) {
  process.umask(0o077);
  const home = process.env.HOME || os.homedir();
  need(canonicalPath(home) && fs.realpathSync.native(home) === home, "用户主目录不规范");
  const support = path.join(home, "Library", "Application Support");
  const expectedProfile = path.join(support, "拾页");
  need(profile === expectedProfile, "配置目录不符");
  supportEntity(support);
  const existing = fs.lstatSync(profile, { throwIfNoEntry: false, bigint: true });
  if (!existing) {
    fs.mkdirSync(profile, { mode: 0o700 });
    return;
  }
  need(existing.isDirectory() && existing.uid === BigInt(process.getuid()) &&
    existing.gid === BigInt(process.getgid()) && fs.realpathSync.native(profile) === profile, "配置目录属性异常");
  if ((existing.mode & 0o7777n) !== 0o700n) {
    const fd = fs.openSync(profile, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      need(P.entity(before) === P.entity(existing), "配置目录变化");
      fs.chmodSync(profile, 0o700);
      const after = fs.fstatSync(fd, { bigint: true });
      need(P.entity(after) === P.entity(existing) && (after.mode & 0o7777n) === 0o700n &&
        (P.stat(profile).mode & 0o7777n) === 0o700n, "配置目录收紧失败");
    } finally { fs.closeSync(fd); }
  }
}
function selfBuildAuthority() {
  need(SELF_BUILD_MANIFEST && Object.isFrozen(SELF_BUILD_MANIFEST) && SELF_BUILD_MANIFEST.version === 1 &&
    SELF_BUILD_MANIFEST.mode === "oss-self-build" && SELF_BUILD_MANIFEST.appId === "local.shiye.desktop" &&
    SELF_BUILD_MANIFEST.electron === "45.8.2" && SELF_BUILD_MANIFEST.files &&
    Object.isFrozen(SELF_BUILD_MANIFEST.files), "缺少自构建清单或受核发行锚");
  const entries = Object.entries(SELF_BUILD_MANIFEST.files);
  need(entries.length === 50 && SELF_BUILD_REQUIRED.every(k => P.hex(SELF_BUILD_MANIFEST.files[k])), "自构建清单不完整");
  need(process.platform === "darwin" && process.arch === "arm64" && process.versions.electron === "45.8.2" &&
    !process.execArgv.includes("--no-addons") && process.resourcesPath === path.dirname(__dirname), "运行环境不符");
  const appDir = fs.realpathSync.native(__dirname);
  const resources = fs.realpathSync.native(path.dirname(appDir));
  need(appDir === __dirname && resources === path.dirname(__dirname) &&
    resources.endsWith(".app/Contents/Resources") && path.join(resources, "app") === appDir, "发行目录异常");
  const bundle = path.dirname(path.dirname(resources));
  verifyCodesign(bundle, true);
  for (const rel of SELF_BUILD_EXECUTABLES) verifyCodesign(path.join(appDir, rel), false);
  const fileStamps = new Map();
  for (const [rel, expected] of entries) {
    need(typeof rel === "string" && rel.length > 0 && !rel.startsWith("/") && !rel.includes(".."), "清单路径异常");
    fileStamps.set(path.join(appDir, rel), inspectRuntimeFile(path.join(appDir, rel), expected, SELF_BUILD_EXECUTABLES.has(rel)));
  }
  const env = process.env;
  const home = env.HOME || os.homedir();
  need(canonicalPath(home) && fs.realpathSync.native(home) === home, "用户主目录不规范");
  need((!env.CFFIXED_USER_HOME || env.CFFIXED_USER_HOME === home) &&
    !["XDG_CONFIG_HOME", "SHIYE_ORDER_ROOT", "SHIYE_PROFILE", "SHIYE_APP_SUPPORT", "ELECTRON_USER_DATA_DIR"]
      .some(k => Object.hasOwn(env, k)), "环境改向");
  const support = path.join(home, "Library", "Application Support");
  const profile = path.join(support, "拾页");
  const supportId = supportEntity(support);
  const profileId = directory(profile);
  const anchorDigest = hash(json(SELF_BUILD_MANIFEST));
  const sealDir = path.join(support, "local.shiye.desktop.identity");
  const reserveFile = path.join(sealDir, "v1.reserve");
  const sealFile = path.join(sealDir, "v1.seal");
  const lockFile = path.join(sealDir, "v1.lock");
  const orderBase = path.join(support, "local.shiye.desktop.order");
  const release = freeze({
    packaged: true,
    signed: true,
    selfBuild: true,
    appId: "local.shiye.desktop",
    anchor: anchorDigest,
    uid: process.getuid(),
    gid: process.getgid(),
    home,
    support,
    supportId,
    profile,
    profileId,
    resources,
    libraries: [],
    oldProfiles: [],
    digests: SELF_BUILD_MANIFEST.files,
  });
  const nativeDigest = SELF_BUILD_MANIFEST.files["dist/order-native.node"];
  const holds = new WeakMap();
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  function current(r) {
    if (r !== release) return false;
    try {
      if (process.getuid() !== release.uid || process.getgid() !== release.gid) return false;
      if (supportEntity(support) !== supportId || directory(profile) !== profileId) return false;
      for (const [p, expectedStamp] of fileStamps) {
        if (P.stamp(P.stat(p)) !== expectedStamp) return false;
      }
      return true;
    } catch { return false; }
  }
  function pinned(r) {
    need(current(r) === true, "自构建锚点失效");
    if (absent(sealDir) || absent(sealFile)) return null;
    directory(sealDir);
    const { data } = readPrivateJson(sealFile);
    need(data && data.v === 1 && R.uuid(data.id) && data.pin && data.pin.id === data.id &&
      typeof data.pin.base === "string" && typeof data.pin.root === "string" &&
      P.hex(data.pin.digest) && typeof data.pin.entry === "string", "安装封签损坏");
    return freeze({
      id: data.pin.id,
      base: data.pin.base,
      root: data.pin.root,
      digest: data.pin.digest,
      entry: data.pin.entry,
    });
  }
  function admission(r) {
    need(isMainThread && current(r) === true, "自构建准入失败");
    if (absent(sealDir)) {
      need(absent(orderBase) && absent(path.join(profile, "location-v2.json")), "已有安装根或登记");
      return "initialize";
    }
    directory(sealDir);
    if (!absent(sealFile)) {
      need(pinned(r) !== null, "安装封签无效");
      return "open";
    }
    need(absent(reserveFile), "首装未完成且不可复用");
    need(absent(orderBase) && absent(path.join(profile, "location-v2.json")), "已有安装根或登记");
    return "initialize";
  }
  function ensureSealDir() {
    if (absent(sealDir)) {
      fs.mkdirSync(sealDir, { mode: 0o700 });
      const fd = fs.openSync(support, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    directory(sealDir);
  }
  function enter(r, mode) {
    need(current(r) === true && (mode === "initialize" || mode === "inspect"), "启动排他参数不符");
    if (mode === "initialize") ensureSealDir();
    else directory(sealDir);
    const payload = json({ pid: process.pid, mode, side: isMainThread ? "main" : "worker" });
    let lockStamp;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        lockStamp = writeExclusivePrivate(sealDir, lockFile, payload);
        break;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        if (attempt === 39) {
          let stale = false, staleStamp;
          try {
            const existing = readPrivateJson(lockFile);
            staleStamp = existing.stamp;
            if (Number.isInteger(existing.data?.pid) && existing.data.pid > 0) {
              try { process.kill(existing.data.pid, 0); }
              catch (ke) { if (ke.code === "ESRCH") stale = true; }
            }
          } catch {}
          if (stale && P.stamp(P.stat(lockFile)) === staleStamp) {
            fs.unlinkSync(lockFile);
            lockStamp = writeExclusivePrivate(sealDir, lockFile, payload);
            break;
          }
          throw Error("启动排他冲突");
        }
        Atomics.wait(waitBuf, 0, 0, 50);
      }
    }
    const token = Object.freeze({ mode });
    holds.set(token, { stamp: lockStamp });
    return token;
  }
  function leave(hold) {
    const info = holds.get(hold);
    need(info, "启动排他令牌无效");
    holds.delete(hold);
    directory(sealDir);
    need(P.stamp(P.check(P.stat(lockFile), false)) === info.stamp, "启动排他锁变化");
    fs.unlinkSync(lockFile);
    const fd = fs.openSync(sealDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return true;
  }
  function reserve(r, installId) {
    need(isMainThread && current(r) === true && R.uuid(installId), "首装预约无效");
    ensureSealDir();
    need(absent(sealFile), "安装已封签");
    writeExclusivePrivate(sealDir, reserveFile, json({ v: 1, id: installId, anchor: anchorDigest, profile: profileId }));
    return true;
  }
  function seal(r, installId, pin) {
    need(isMainThread && current(r) === true && R.uuid(installId), "封签条件不符");
    plain(pin);
    need(pin.id === installId, "封签身份不符");
    directory(sealDir);
    const reserved = readPrivateJson(reserveFile);
    need(reserved.data.v === 1 && reserved.data.id === installId && reserved.data.anchor === anchorDigest &&
      reserved.data.profile === profileId, "首装预约不符");
    writeExclusivePrivate(sealDir, sealFile, json({ v: 1, id: installId, pin }));
    return true;
  }
  function attestNative(core) {
    return current(release) === true && !!core && Object.isFrozen(core) && core.abi === 8 &&
      ["directory", "openDir", "release", "verifyHeld", "unlinkHeld", "publishHeld", "attest"]
        .every(k => typeof core[k] === "function");
  }
  function verifyRelease(r, core) {
    need(r === release && attestNative(core) === true, "自构建原生模块核验失败");
    verifyCodesign(bundle, true);
    for (const rel of SELF_BUILD_EXECUTABLES) verifyCodesign(path.join(appDir, rel), false);
    for (const [rel, expected] of entries) {
      need(inspectRuntimeFile(path.join(appDir, rel), expected, SELF_BUILD_EXECUTABLES.has(rel)) ===
        fileStamps.get(path.join(appDir, rel)), "自构建文件变化");
    }
    return true;
  }
  return Object.freeze({
    nativeDigest,
    attest: () => release,
    current,
    admission,
    pinned,
    reserve,
    seal,
    enter,
    leave,
    attestNative,
    verifyRelease,
  });
}
// 注入真实 Apple Developer 团队号时严格走受核发行锚；开源自构建模式走构建期清单 + codesign 校验。
function issuer() {
  if (TEAM !== "XXXXXXXXXX") {
    need(process.platform === "darwin" && process.arch === "arm64" && process.versions.electron === "45.8.2" &&
      !process.execArgv.includes("--no-addons") && /^[A-Z0-9]{10}$/.test(TEAM) &&
      process.resourcesPath === path.dirname(__dirname) && AUTHORITY && Object.isFrozen(AUTHORITY), "缺少受核发行锚");
    return AUTHORITY;
  }
  return selfBuildAuthority();
}
function anchorSource() {
  if (!provider) provider = issuer();
  return provider;
}
function boot(profile) {
  need(isMainThread && !attempted && !connection);
  attempted = true;
  if (TEAM === "XXXXXXXXXX") tightenSelfBuildEnv(profile);
  const source = anchorSource(), release = plain(source.attest());
  need(source.current(release) === true && profile === release.profile);
  // 先取独立一次性状态。检查失败或冷开抛错绝不能转到首装。
  const mode = source.admission(release);
  if (mode === "initialize") anchor.initialize();
  else need(mode === "open", "安装历史未确认");
  connection = anchor.open();
  need(connection.attest().profile === profile && connection.current(connection.attest()));
}
function identity(r, library, instance, entity, part) {
  const domain = R.domain(r.installation, instance);
  const derive = role => hash(json([role, domain, library, entity, part, r.identity]));
  return { lineage:derive("lineage"), access:derive("access"), cache:derive("cache") };
}
function site(r, q) {
  need(q.dir === r.profile && q.dirId === r.identity && directory(q.root) === q.entity &&
    q.registry === R.registryStamp(r.profile));
}
function registry(r, c, q) {
  const i = c.intent, data = c.record.data, row = R.rowOf(i,i.activeId);
  need(isMainThread && q.intent === i && i.dir === r.profile && i.dirId === r.identity &&
    i.activeId === data.id && data.roots[data.id].root === q.root && hash(json(data)) === i.checksum &&
    c.record.checksum === i.checksum && same(row,R.describe(r.profile,i.activeId,data.roots[data.id],i.kind === "upgrade")) &&
    directory(q.root) === row.entity && hash(q.root) === row.rootHash);
  const source = c.source, migration = i.kind === "upgrade", relocation = i.kind === "relocate";
  const quiet = entrance().orderEvidence(c,q).closed;
  if (migration || relocation) need(quiet && source);
  return { ...identity(r,i.activeId,row.instance,row.entity,R.part(q.root,i.activeId,row.instance)),
    owner:true, approved:true, activeId:i.activeId, source:i.request, mode:i.kind, manifest:row.manifest,
    entity:row.entity, rootHash:row.rootHash, closed:quiet, retired:quiet, fresh:!row.instance || relocation || migration,
    holder:migration && source.id === row.upgrade?.id, migration:migration ? source.id : undefined,
    receipt:migration ? hash(json(source)) : undefined, confirmed:relocation && id(source.confirmed),
    confirmation:relocation ? source.confirmed : undefined };
}
const barriers = (q, extra) => {
  const d=R.folder(q), out=Object.fromEntries(R.barriers.map(k=>[k,null]));
  for (const [key,file] of [["question","guard"],["clear","clear"],["cancel","cancel"]]) {
    const name=path.join(d,file+".pending");
    if (!absent(name)) out[key]=hash(P.file(name).stamp);
  }
  for (const key of ["oldRoots","quarantine","conflict","handoff"]) if (extra[key]) out[key]=key;
  return out;
};
let inventoryReader;
function currentState(r, library) {
  need(isMainThread && connection?.current(r));
  // 仅供清册入口独立取样，不保留 SQLite 连接或旧快照。
  inventoryReader??=S.storage(r.root,r.installation,r.profile,()=>{});
  return inventoryReader.read(library);
}
function catalog(s, c, e) {
  const a=s.control, w=s.w, o=w.origin, op=c.event.op, ref=e.released;
  const closing=["drain","capture","remove","complete","verify","resumeFromPaused"].includes(op);
  const authorized=closing && (e.command==="clearIndex" ? o?.cmd==="clearIndex" && o.kind==="clear" :
    e.command==="pauseIndex" && o?.cmd==="pauseIndex" && o.kind==="pause");
  if (closing) need(authorized && e.closed && e.cleaning && !a.active.length && o && o.request === e.request &&
    o.confirmation === e.confirmation && o.question === e.question, "清理交接未核同");
  if (op === "retireTemporary") need(ref && inventorySource().releasable(ref,ref.instance,ref.id));
  if (op === "birth" && !s.stock) need(w.stage === "birth" && w.history==="untracked" && w.version===0 && a.version===0 && !a.generation && !a.active.length);
  return { approved:true, inventoryOp:op, fresh:!s.stock && w.stage==="birth", lease:e.lease, actor:e.actor,
    released:!!ref, temporaryId:ref?.instance, temporaryEntity:ref?.id, origin:o?.id, confirmation:o?.confirmation,
    prior:a.completion, nextGeneration:a.generation+1, authorized, command:e.command,
    quiescence:closing ? { admissionClosed:true,closed:true,exited:true,writers:a.active.length,
      transactions:0,jobs:0,handles:0 } : undefined };
}
function sample(r, method, c, q, view) {
  if (method === "registryUpdate") return registry(r,c,q);
  site(r,q);
  const e=isMainThread ? entrance().orderEvidence(c,q) : workerData;
  const instance=e.instance??null, part=R.part(q.root,q.library,instance);
  need(q.partition === part);
  if (isMainThread) {
    const g=R.registration(r.profile), row=R.rowOf(g,q.library);
    need(g.stamp===q.registry && g.activeId===q.library && row.instance===instance && row.entity===q.entity &&
      row.rootHash===hash(q.root) && same(row.retired,e.previous) && R.summary(row)===c.before);
  } else need(method==="localEvidence" && e.root===q.root && e.partition===part && id(e.lease) && id(e.actor));
  const f={...identity(r,q.library,instance,q.entity,part),owner:true,permission:true,
    before:c.before, root:q.root,library:q.library,partition:part,partitions:[part],instance,
    entity:q.entity,registry:q.registry,blocks:barriers(q,e),closed:!!e.closed,retired:!!e.closed,
    ordinary:["before","advance"].includes(c.phase?.kind),after:c.after,lease:e.lease,actor:e.actor};
  if (c.cause && c.cause!=="catalog") {
    need(method===c.cause && c.event===e.event);
    Object.assign(f,c.event);
  }
  if (method==="catalog" || ["localUpdate","readClear","settleClear"].includes(method)) {
    const s=view(q.library);
    f.fence=s.control.fence; f.clearance=s.control.completion;
    if (method==="catalog") Object.assign(f,catalog(s,c,e));
  }
  if (c.early) {
    need(c.intent===e.intent && (!c.confirmed || id(e.confirmation)));
    Object.assign(f,{confirmed:c.confirmed,confirmation:e.confirmation,cmd:c.intent.kind==="clear"?"clearIndex":"pauseIndex",request:c.intent.request});
  }
  if (c.action?.kind==="rebuild") {
    need(e.request===c.action.request && c.action.notice==="338/e5175" && id(e.decision));
    Object.assign(f,{explicit:true,notice:c.action.notice,entry:e.entry,request:e.request,decision:e.decision});
  }
  return f;
}
function inventorySource() {
  return Object.freeze({activeJournal:S.activeJournal,
    releasable:(ref,x,entity)=>isMainThread && !!ref && Object.isFrozen(ref) && ref.instance===x && ref.id===entity && R.uuid(x) && id(entity) && entrance().releasable(ref),
    next(scope) {
      need(isMainThread && Object.isFrozen(scope) && entrance().managed(scope));
      const r=connection.attest(), s=currentState(r,scope.library);
      need(s.w.binding.partition===scope.partition && !s.control.revoked);
      const t=s.stock && JSON.parse(s.stock);
      need(!t?.pending && (!t || ["open","complete"].includes(t.phase)), "清册有未决项");
      return freeze({phase:t?.phase??null,receipt:t?.previous??t?.receipt??null,stage:s.w.stage});
    }});
}
function controlStamp(r) {
  return P.stamp(P.check(P.stat(path.join(r.root,r.installation,"authority.sqlite")),false));
}
function connect(main) {
  need(isMainThread===main);
  if (main) entrance();
  if (!main) { need(!attempted); attempted=true; anchorSource(); connection=anchor.open(); }
  const a=connection, r=a.attest();
  need(a.current(r));
  const audit = new Map();
  return Object.freeze({attest:a.attest,current:a.current,
    record(event) {
      plain(event); need(event.changes===1 && event.version===event.prev+1 && P.hex(event.from) && P.hex(event.to));
      // 只留每条控制链最后一次尝试的摘要；是否提交仍以同库回读为准。
      audit.set(hash(event.key),Object.freeze({stage:event.stage,version:event.version,to:event.to}));
    },
    facts(method,c,q,view) {
      const readStamp=["localEvidence","readClear","confirmRegistry"].includes(method)?controlStamp(r):null;
      const f=plain(freeze(sample(r,method,c,q,view)));
      frames.set(q,{method,readStamp,
        early:c.early,confirmed:c.confirmed,purpose:c.purpose,event:c.event,intent:c.intent,action:c.action,scope:c.scope,before:c.before,source:c.source});
      return f;
    },
    forget:q=>{frames.delete(q)},
    active(f,c,q) {
      const x=frames.get(q);
      if (!x || x.event!==c.event || x.intent!==c.intent || x.scope!==c.scope || x.action!==c.action ||
          x.source!==c.source || x.before!==c.before || f.installation!==r.installation) return false;
      if (x.early!==c.early || x.confirmed!==c.confirmed || x.purpose!==c.purpose) return false;
      if (x.method==="registryUpdate") {
        const check=registry(r,c,q);
        return Object.keys(check).every(k=>check[k]===f[k]);
      }
      site(r,q);
      // 活动证明仅活在本次同步持有。撤权由宿主在同一事务按完整控制前值重核。
      const e=main ? entrance().orderEvidence(c,q) : workerData;
      if ((x.readStamp && x.readStamp!==controlStamp(r)) ||
          !S.activeControl(r.installation,f.instance,f.library,x.method) ||
          !same(f.blocks,barriers(q,e)) || (c.cause!=="retire" && !!e.closed!==f.closed) || (e.instance??null)!==f.instance ||
          (c.early && (e.intent!==c.intent || e.confirmation!==f.confirmation)) ||
          (e.decision && (f.decision!==e.decision || e.request!==f.request || f.entry!==e.entry)) ||
          (e.cleaning && (e.command!==f.command || e.confirmation!==f.confirmation)) ||
          (e.released && !entrance().releasable(e.released))) return false;
      return f.registry===q.registry && f.before===c.before && f.library===q.library;
    }});
}
module.exports=Object.freeze({bindMain,boot,main:Object.freeze(()=>connect(true)),worker:Object.freeze(()=>connect(false)),anchorSource,inventorySource});
