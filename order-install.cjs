"use strict";
const P = require("./private.cjs"), R = require("./records.cjs"), S = require("./store.cjs");
const { need, freeze, plain, hash, json, path, directory, absent, same, id } = P;
const { isMainThread, workerData } = require("node:worker_threads");
const anchor = require("./install-anchor.cjs");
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
// 签名构建必须静态绑定独立平台凭据。安装目录及相邻清单都不能给自己签发首装许可。
function issuer() {
  const team = "XXXXXXXXXX", authority = null;
  need(process.platform === "darwin" && process.arch === "arm64" && process.versions.electron === "45.8.2" &&
    !process.execArgv.includes("--no-addons") && team !== "XXXXXXXXXX" && /^[A-Z0-9]{10}$/.test(team) &&
    process.resourcesPath === path.dirname(__dirname) && authority && Object.isFrozen(authority), "缺少受核发行锚");
  return authority;
}
function anchorSource() {
  if (!provider) provider = issuer();
  return provider;
}
function boot(profile) {
  need(isMainThread && !attempted && !connection);
  attempted = true;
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
