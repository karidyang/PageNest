"use strict";
const {fs,path,json,hash,need,same,id,hex,parse,entity,check,stat,absent,directory,file,inspect}=require("./private.cjs");
const barriers=["clear","question","cancel","oldRoots","conflict","quarantine","handoff"];
const plans=Object.freeze({
 found:["head.blocked","copy.sealed","copy.candidate","head.prepared","head.adopted","copy.sealed"],
 "first-stop":[],enroll:["head.blocked","copy.sealed"],
 clear:["head.blocked","copy.sealed"],pause:["head.blocked","copy.sealed"],
 cleared:["head.blocked","copy.sealed"],
 rebuild:["copy.candidate","head.prepared","head.adopted","copy.sealed"],
 "ordinary-binding":["copy.candidate","head.adopted","copy.sealed"]
});
const fields=w=>({version:w.version,history:w.history,pending:w.pending,head:w.head,copy:w.copy});
const site=f=>({profile:f.installation,library:f.library,root:f.root,entity:f.entity,partition:f.partition,lineage:f.lineage});
const bind=f=>({root:hash(f.root),entity:f.entity,partition:f.partition,lineage:f.lineage,access:f.access,cache:f.cache,registry:f.registry,before:f.before});
function here(f){
  const b=parse(f.before);
  need(Array.isArray(b)&&b.length===3&&hex(b[0])&&Number.isSafeInteger(b[1])&&b[1]>=0&&hex(b[2]));
  need([f.entity,f.library,f.installation,f.lineage,f.access,f.cache,f.session,f.registry,f.dirId].every(id)&&hex(f.partition));
  need(f.dirId===directory(f.dir)&&f.entity===directory(f.root));
  // 登记专用指纹的末三项是模式、本人和主组。不得误传把时间放在末尾的本地件长戳。
  need(/^\d+(?::\d+){8}$/.test(f.registry));
  const stamp=f.registry.split(":");
  need(stamp[6]===String(0o100600)&&stamp[7]===String(process.getuid())&&stamp[8]===String(process.getgid()));
  need(f.writer===null||id(f.writer));
  need(barriers.every(n=>Object.hasOwn(f.blocks,n)&&(f.blocks[n]===null||id(f.blocks[n]))));
}
// 线程只比本人所持票据、提交行和实体戳，不能打开登记文件读取密钥。
function registryStamp(profile){
  const s=check(stat(path.join(profile,"location-v2.json")),false);
  return [entity(s),s.size,s.ctimeNs,s.mtimeNs,s.mode,s.uid,s.gid].join(":");
}
// 只保存行摘要，不把登记密钥、文件名或主库内容复制到控制库。
// 迁移只认同一来源、退役回执与激活序列。未激活只在原迁移持有内允许核对，不能供发布。
const uuid=x=>typeof x==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const domain=(installation,instance)=>instance?hash(json([installation,instance])):installation;
const part=(root,library,instance)=>hash(json(instance?[root,library,instance]:[root,library]));
function upgradeEvidence(profile,library,row,allowIntent=false){
  const t=row.retired;
  if(!t)return null;
  need(uuid(t.id)&&uuid(library)&&t.id!==library&&t.protocol===4&&hex(t.proof));
  const at=suffix=>path.join(profile,t.id+"."+suffix);
  function log(suffix){
    const {data,checksum}=parse(file(at(suffix)).data);
    need(checksum===hash(json(data)));
    return data;
  }
  const done=log("retired"),prepared=log("prepared"),source=file(at("source")).data;
  const old=JSON.parse(source);
  need(hash(source)===done.raw&&old.checksum===done.O&&hash(json(old.db))===done.O&&
    old.db.id===done.sourceId&&old.db.version===1&&old.db.rev+1===t.rev&&
    done.id===t.id&&done.targetId===library&&done.sourceId!==library&&
    done.seq===3&&done.stage==="complete"&&done.N===t.N&&done.rev===t.rev&&
    done.snapshot===t.snapshot&&done.root===row.identity&&t.proof===hash(json(done))&&
    hex(done.S)&&hex(done.original)&&hex(done.evidence)&&done.seal?.source&&done.seal?.witness&&
    prepared.id===done.id&&prepared.seq===1&&prepared.stage==="prepared"&&
    prepared.N===done.N&&prepared.S===done.S&&done.previous===hash(json(prepared))&&
    row.rev>=t.rev&&(row.rev!==t.rev||row.checksum===t.N));
  const active=absent(at("intent"));
  need(active||allowIntent);
  const action=log(active?"activated":"intent");
  need(action.stage==="intent"&&action.seq===2&&same({...action,stage:"complete",seq:3},done));
  if(active){
    const phase=log("unseal");
    need(phase.id===t.id&&phase.stage==="unsealing"&&phase.seq===4&&phase.previous===t.proof&&
      phase.root===done.root&&phase.N===done.N);
  }else need(absent(at("activated")));
  return {id:t.id,proof:t.proof,raw:done.raw,source:done.O,snapshot:done.S,target:done.N,receipt:hash(json(t))};
}
function describe(profile,library,item,allowIntent=false){
  const {rev,checksum:manifest,root,identity:object,...fixed}=item;
  need(id(library)&&Number.isSafeInteger(rev)&&rev>=0&&hex(manifest)&&id(object)&&
    path.isAbsolute(root)&&path.resolve(root)===root&&typeof item.secret==="string"&&item.secret.length>0);
  const instance=item.instance??null,prior=item.priorRoots??[],past=item.priorInstances??[];
  need((instance===null||uuid(instance))&&Array.isArray(prior)&&Array.isArray(past)&&past.length===prior.length);
  const retired=prior.map((p,i)=>{
    need(path.isAbsolute(p)&&path.resolve(p)===p&&p!==root&&absent(p)&&
      (past[i]===null||uuid(past[i])),"旧根重现或沿革不明");
    return [hash(p),past[i]];
  });
  return {library,row:hash(json([library,item])),rev,manifest,entity:object,rootHash:hash(root),fixed:hash(json(fixed)),
    instance,retired,upgrade:upgradeEvidence(profile,library,item,allowIntent)};
}
function registration(profile,allowIntent=false){
  const p=path.join(profile,"location-v2.json");
  if(absent(p))return null;
  const stamp=registryStamp(profile),r=parse(file(p).data);
  need(registryStamp(profile)===stamp&&same(Object.keys(r),["data","checksum"]));
  const {data,checksum}=r;
  need(hex(checksum)&&hash(json(data))===checksum&&id(data.id)&&data.roots&&
    !Array.isArray(data.roots)&&Object.hasOwn(data.roots,data.id));
  const rows=Object.keys(data.roots).sort().map(k=>describe(profile,k,data.roots[k],allowIntent));
  return {stamp,activeId:data.id,checksum,rows};
}
const summary=row=>json([row.row,row.rev,row.manifest]);
const rowOf=(s,k)=>s?.rows.find(r=>r.library===k);
function target(prev,intent){
  const {activeId,rows,checksum,mode,operation}=intent;
  need(id(activeId)&&hex(checksum)&&Array.isArray(rows)&&rows.length>0&&id(intent.writer)&&id(intent.request)&&
    intent.prevStamp===(prev?.stamp??null)&&intent.prevChecksum===(prev?.checksum??null));
  const next={activeId,checksum,rows},old=rowOf(prev,activeId),now=rowOf(next,activeId);
  need(now&&rows.length===(prev?.rows.length??0)+(old?0:1)&&new Set(rows.map(r=>r.entity)).size===rows.length&&
    new Set(rows.map(r=>r.rootHash)).size===rows.length);
  for(const [i,r]of rows.entries()){
    need(id(r.library)&&(!i||rows[i-1].library<r.library)&&id(r.entity)&&Number.isSafeInteger(r.rev)&&r.rev>=0&&
      [r.row,r.rootHash,r.manifest,r.fixed].every(hex));
    if(r.library!==activeId)need(same(r,rowOf(prev,r.library)));
  }
  need(intent.kind===mode);
  if(!old){
    need(!now.instance&&!now.retired.length&&operation===null);
    if(mode==="upgrade"){
      need(now.upgrade&&uuid(now.upgrade.id)&&now.manifest===now.upgrade.target&&
        !prev?.rows.some(r=>r.upgrade?.id===now.upgrade.id));
    }else need(mode==="create"&&!now.upgrade);
  }else if(mode==="relocate"){
    // 同一实体移动后业务 ID 保留，控制代永久分离。退役的旧根不得再次成为目标。
    need(operation===null&&uuid(now.instance)&&!prev.rows.some(r=>r.instance===now.instance)&&
      now.instance!==old.instance&&old.rootHash!==now.rootHash&&old.entity===now.entity&&
      old.rev===now.rev&&old.manifest===now.manifest&&same(old.upgrade,now.upgrade)&&
      same(now.retired,[...old.retired,[old.rootHash,old.instance]])&&
      !now.retired.some(([root,inst])=>root===now.rootHash||inst===now.instance));
  }
  else if(mode==="restricted-binding"){
    // 仅替换已激活的同一实体的资料版本，不把等值重选扩展为写操作。
    need(prev.activeId===activeId&&operation===null&&old.rev<now.rev&&old.manifest!==now.manifest&&
      old.row!==now.row&&same({...old,rev:now.rev,row:now.row,manifest:now.manifest},now));
  }
  else if(mode==="ordinary-binding"){
    need(prev.activeId===activeId&&id(operation)&&old.rev<now.rev&&old.row!==now.row&&
      old.rootHash===now.rootHash&&old.entity===now.entity&&old.fixed===now.fixed&&old.instance===now.instance&&same(old.upgrade,now.upgrade)&&same(old.retired,now.retired));
  }else need(mode==="select"&&operation===null&&same(old,now));
  return next;
}
// 跨代只在独立控制库已完整核过的提交序列上比较。首次登记或持有中的旧票不能走此例外。
function continuity(f,reg,from,before=f.before,op=null){
  const chain=reg.commits,last=chain.at(-1),i=chain.findIndex(t=>t.stamp===from);
  need(i>=0&&last.stamp===f.registry&&last.activeId===f.library);
  const original=rowOf(chain[i],f.library);
  need(original&&original.instance===(f.instance??null)&&summary(original)===before&&original.entity===f.entity&&original.rootHash===hash(f.root));
  for(let j=i+1;j<chain.length;j++){
    const step=chain[j],row=rowOf(step,f.library);
    if(op&&j===chain.length-1){
      need(step.operation===op.id&&step.writer===op.writer&&step.activeId===f.library&&
        summary(row)===op.after&&op.after===f.before);
    }else need(same(original,row));
  }
  need(summary(rowOf(last,f.library))===f.before);
  return {installation:f.installation,dirId:f.dirId,library:f.library,from,to:last.stamp,
    first:i+1,last:chain.length,before,entity:f.entity,rootHash:original.rootHash,
    digest:hash(json(chain.slice(i)))};
}
function bound(f,w,advance,reg){
  need(w.key===json([f.installation,f.library]));
  const b=w.binding;
  if(same({...b,registry:f.registry},bind(f)))return continuity(f,reg,b.registry);
  const op=w.operation;
  need(advance&&op?.kind==="ordinary-binding"&&w.pending===op.id&&op.writer===f.writer&&op.session===f.session&&
    op.before===b.before&&op.after===f.before&&same({...b,registry:f.registry,before:op.after},bind(f)));
  return continuity(f,reg,b.registry,b.before,op);
}
function clearSite(f){
  need(f.exclusive===true&&f.retired===true&&f.closed===true&&f.permission===true&&
    barriers.every(n=>f.blocks[n]===null));
}
const folder=f=>path.join(f.dir,"index-"+f.partition);
// 只核对本程序的初始输出。形状只可否决，不能替代原创建者的登记和控制链。
function emptyLibrary(root,library,object){
  const P=require("./private.cjs"),folder=path.join(root,"files"),manifest=path.join(root,"library.json");
  const db={version:2,mapping:{},id:library,rev:0,seq:0,projects:[],folders:[],items:[],prefill:true,undo:null};
  function sample(){
    need(uuid(library)&&directory(root)===object&&same(fs.readdirSync(root).sort(),["files","library.json"]));
    const files=directory(folder),m=file(manifest);
    need(!fs.readdirSync(folder).length&&m.data===json({db,checksum:hash(json(db))}));
    return hash(json([P.stamp(stat(root)),files,P.stamp(stat(folder)),m.stamp,hash(m.data)]));
  }
  const value=sample();
  need(sample()===value);
  return value;
}
function foundingSite(f,w,reg){
  const g=w.genesis,b=w.binding,i=reg.commits.findIndex(x=>x.stamp===g.stamp),first=reg.commits[i];
  const row=rowOf(first,f.library);
  need(i>=0&&first.request===g.request&&uuid(g.request)&&first.activeId===f.library&&!first.operation&&
    !reg.commits.slice(0,i).some(x=>x.rows.some(y=>y.library===f.library||y.rootHash===b.root||y.entity===b.entity))&&
    row.row===g.row&&row.rev===0&&!row.instance&&!row.upgrade&&!row.retired.length&&
    b.registry===g.stamp&&b.before===summary(row)&&!f.instance&&same({...b,registry:f.registry},bind(f))&&
    g.disk===emptyLibrary(f.root,f.library,f.entity)&&same(f.partitions,[f.partition]));
  continuity(f,reg,g.stamp);
  const {writer,operation,request,...now}=first;
  return hash(json({key:reg.last.key,version:2*(i+1),now,pending:null}));
}
function firstStock(f,s,hasMarker){
  const w=s.w,a=s.control,t=readyStock(s),folderId=directory(folder(f));
  const key=[f.installation,f.library,hash(f.root),f.entity,f.dirId,folderId,f.partition,f.lineage,f.cache,1];
  need(!a.revoked&&!a.generation&&!a.active.length&&!a.fence&&!a.inventory&&!a.completion&&
    a.genesis===hash(json([w.key,w.genesis,w.binding,f.dirId,folderId]))&&
    a.version===(hasMarker?2:1)&&a.stock.event===(hasMarker?"found-marker":"birth")&&
    same(t,{v:1,key,version:hasMarker?1:0,phase:"open",items:hasMarker?[t.items[0]]:[],removed:[],pending:null}));
  if(hasMarker){
    const m=t.items[0];
    need(m.kind==="marker"&&m.founding===true&&m.intent===w.operation.id&&m.writer===w.operation.writer&&
      m.parent===f.dirId&&m.name===""&&m.stamp===w.marker&&m.entity===w.marker.split(":").slice(0,3).join(":")&&
      marker(f,true)===w.marker);
  }
  inspect(f.dir,f.partitions,[]);
  const names=fs.readdirSync(f.dir);
  need(!names.some(n=>n.startsWith(".resume-new-")||["index-","paused-",".paused-","content-v1-"].some(p=>
    n.startsWith(p+f.partition)&&n!=="index-"+f.partition&&!(hasMarker&&n==="paused-"+f.partition))));
  need(directory(folder(f))===folderId);
}
function founding(f,s,digest){
  const w=s.w,a=s.control;
  clearSite(f);
  need(f.side==="main"&&f.writer&&f.purpose==="found"&&!s.otherGeneration&&w.stage==="birth"&&
    w.genesis&&w.version===0&&!w.pending&&w.seq===0&&w.history==="untracked"&&!w.head&&!w.copy&&!w.operation&&
    Object.values(s.rows).every(m=>!m.size)&&!pair(f,w,digest)&&absent(path.join(f.dir,"paused-"+f.partition)));
  need(a.stock.g===foundingSite(f,w,s.reg)&&a.stock.w===hash(s.raw));
  firstStock(f,s,false);
  return hash(json([s.raw,s.other,s.reg.raw,s.stock,f.session]));
}
function marker(f,found=false){
  const dir=folder(f);
  directory(dir);
  for(const n of ["clear.pending","guard.pending","cancel.pending"])need(absent(path.join(dir,n)));
  const p=file(path.join(f.dir,"paused-"+f.partition));
  need(p.data===(found?"found-v1":"paused"));
  return p.stamp;
}
function question(f,q){
  const d=folder(f),p=path.join(d,"guard.pending");
  need(q===directory(d)+"/"+entity(check(stat(p),false))&&f.blocks.question!==null);
}
function evidenceFiles(f,w,digest,changed){
  const proofs={};
  for(const role of ["head","copy"]){
    const p=path.join(f.dir,(role==="head"?"resume-head-v1-":"resume-stop-v1-")+hash(w.key));
    const x=absent(p)?null:file(p);
    const h=x?digest([x.stamp,x.data]):null;
    need(h===null||hex(h));
    if(role!==changed)need(h===w[role],"本地件与顺序记录不一致");
    proofs[role]=x?{...x,h,packet:parse(x.data)}:null;
  }
  return proofs;
}
function pair(f,w,digest){
  const {head:h,copy:r}=evidenceFiles(f,w,digest);
  if(!h&&!r){need(w.seq===0&&w.history!=="tracked");return null}
  need(h&&r&&w.history==="tracked");
  const [v,role,k,n,body,stage,link]=h.packet;
  need(v===1&&role==="head"&&k===w.key&&n===w.seq&&h.packet.length===7&&
    same(r.packet,[1,"copy",k,n,body,"sealed",h.stamp]));
  if(n===0){need(body===null&&stage==="blocked"&&link===null);return null}
  const b=parse(body);
  need(b.v===1&&b.key===k&&b.id===json([k,n])&&b.previous===json([k,n-1])&&b.seq===n&&
    same(b.scope,site(f))&&id(b.request));
  if(b.op==="local")need(stage==="adopted"&&link===json([b.oldMarker,json([k,b.grant])]));
  else need(stage==="blocked"&&link===null&&(["clear","cleared","pause"].includes(b.op)||
    b.op==="found"&&n===1&&b.request===w.decision&&b.marker===w.marker&&b.genesis===w.proof));
  return b;
}
// 票据和临时件必须带同一个实例号。标记独立核验，不得进入删除清单。
function projection(item,part){
  need(item.digest===hash(json([item.key,item.origin,item.confirmation,item.binding,item.fence,item.captured])));
  const list=[];
  for(const x of item.captured){
    if(x.kind==="marker")continue;
    const [kind,suffix]=x.kind.split(".");
    if(kind==="cache"||kind==="legacy")list.push([[part,kind,0],x.stamp]);
    else{
      need(["parse","excerpt"].includes(kind)&&uuid(x.instance)&&(!suffix||suffix==="pending"));
      list.push([[part,suffix?"ticket":"temporary",kind,x.instance],x.stamp]);
    }
  }
  return list.sort((a,b)=>json(a)<json(b)?-1:1);
}
function receiptBound(s,r){
  const a=s.control,t=s.stock&&parse(s.stock),i=s.rows.inventory.get(a.inventory);
  need(t?.phase==="complete"&&!t.pending&&t.receipt.id===r.id&&t.digest===r.inventoryDigest&&
    t.marker.stamp===r.marker&&t.marker.entity===r.markerEntity&&t.receipt.removed===r.removed&&
    i?.inventoryDigest===t.digest&&r.inventory===a.inventory&&r.fence===a.fence&&r.generation===a.generation&&
    i.origin===r.origin&&i.fence===r.fence&&s.rows.fence.get(r.fence)?.origin===r.origin);
}
function readyStock(s){
  const t=s.stock&&parse(s.stock);
  need(t&&!t.pending&&(t.phase==="complete"||t.phase==="open"&&!t.activation),"分区清册未就绪");
  if(t.phase==="complete")receiptBound(s,s.rows.completion.get(s.control.completion));
  return t;
}
function latest(f,s,digest){
  const w=s.w;
  need(!w.pending&&!s.control.revoked&&f.permission===true);
  const b=pair(f,w,digest);
  if(!b){need(!w.head&&w.stage==="birth");return "untracked"}
  if(b.op==="local"){
    // 临时件、换代或删除的未决意图必须先封住发布。不能凭 H/R 仍配对绕过库存。
    const stock=readyStock(s),action=s.rows.actions.get(w.decision),found=action?.kind==="found";
    need(w.stage==="finish"&&["rebuild","ordinary-binding","found"].includes(w.operation.kind)&&
      b.oldMarker===marker(f,found)&&b.oldMarker===w.marker&&b.basis===f.before&&b.access===f.access&&b.cache===f.cache&&
      b.grant===w.grant&&action?.grant===w.grant&&b.request===w.decision&&b.origin===action.before&&b.notice===action.notice);
    if(found){
      const item=stock.items.find(x=>x.kind==="marker");
      need(w.grant===2&&hex(w.proof)&&w.proof===action.proof&&w.genesis&&action.creation===w.genesis.request&&
        b.genesis===w.proof&&item?.founding===true&&item.stamp===w.marker&&item.intent===action.operation&&
        item.parent===f.dirId&&action.notice==="338/e5175"&&["settingsRebuild","searchRebuild","createLibrary"].includes(action.entry));
    }else need(w.operation.kind!=="found"&&b.genesis===undefined);
    return "managed";
  }
  need(b.op==="cleared"&&b.marker===marker(f)&&w.marker===b.marker&&b.request===w.request&&
    (w.stage==="settled"||(w.stage==="finish"&&w.operation.kind==="cleared")));
  const origin=w.stage==="settled"?w.origin:w.origin.id;
  const receipt=s.rows.completion.get(s.control.completion);
  need(receipt?.origin===origin&&receipt.marker===w.marker&&s.rows.origin.has(origin));
  receiptBound(s,receipt);
  need(!s.control.active.length);
  inspect(f.dir,f.partitions,[]);
  return "cleared";
}
function original(f,s){
  const w=s.w,o=w.origin;
  need(o&&same(s.rows.origin.get(o.id),o)&&o.key===w.key&&o.before===f.before&&
    o.dirId===f.dirId&&o.access===f.access&&o.cache===f.cache&&
    same(o.scope,{...site(f),root:hash(f.root)}));
  continuity(f,s.reg,o.registry,o.before);
  return o;
}
function completion(f,s){
  const o=original(f,s),a=s.control,r=s.rows.completion.get(a.completion);
  const g=s.rows.fence.get(a.fence),i=s.rows.inventory.get(a.inventory);
  clearSite(f);
  need(!a.active.length&&!a.revoked&&g&&i&&r&&r.generation===a.generation&&g.generation===a.generation&&
    g.origin===o.id&&i.origin===o.id&&r.origin===o.id&&i.fence===a.fence&&r.inventory===a.inventory&&
    same(f.partitions,i.partitions)&&f.partitions[0]===f.partition&&i.folder===directory(folder(f))&&
    r.marker===marker(f)&&r.id!==o.confirmation&&f.fence===a.fence&&f.clearance===r.id);
  receiptBound(s,r);
  inspect(f.dir,i.partitions,[]);
  return r;
}
// 路径仅在本次受信会话中还原。磁盘上只留根摘要和不透明实体，不保存临时明文文件名。
function review(f,s,digest){
  const w=s.w,a=s.control;
  bound(f,w,false,s.reg);
  if(w.stage==="settled"){
    need(latest(f,s,digest)==="cleared");
    return {previous:s.raw,survey:null};
  }
  const r=completion(f,s),o=original(f,s),op=w.operation;
  need(o.cmd==="clearIndex"&&o.kind==="clear"&&o.session!==f.session&&o.question.startsWith(directory(folder(f))+"/"));
  need(op.origin===o.id&&op.session===o.session&&op.before===o.before&&op.writer!==f.writer);
  const first=o.basis==="first",stage=w.stage,kind=op.kind,sealed=kind==="cleared"&&stage==="sealed";
  need((first||o.basis==="registered")&&(stage==="finish"?w.pending===null:w.pending===op.id));
  if(stage==="block")need(kind==="clear"&&op.writer===null&&op.id===o.id);
  else need(id(op.writer)&&op.id!==o.id);
  if(stage==="block"||kind==="clear"||kind==="first-stop"){
    need(op.request===o.request&&op.question===o.question&&(stage==="block"||
      (first?kind==="first-stop"&&stage==="finish":kind==="clear"&&["begin","sealed","finish"].includes(stage))));
  }else need(op.marker===r.marker&&((kind==="enroll"&&first&&["begin","sealed","finish"].includes(stage))||
    (kind==="cleared"&&["begin","sealed"].includes(stage)&&op.previous===(first?null:o.request))));
  const prior=pair(f,w,digest);
  if(sealed)need(prior?.op==="cleared"&&prior.request===op.request&&prior.marker===r.marker&&(first?w.seq===1:w.seq>1));
  else if(first)need(!prior&&w.seq===0&&Boolean(w.head)===(kind==="cleared"||(kind==="enroll"&&stage!=="begin")));
  else if(stage==="block"||(kind==="clear"&&stage==="begin")){
    need(prior&&["local","clear","cleared"].includes(prior.op)&&prior.request===o.predecessor&&prior.request!==o.request&&
      prior.oldMarker!==r.marker&&prior.marker!==r.marker);
  }else need(prior?.op==="clear"&&prior.request===o.request);
  const origin={...o,scope:site(f)},previous=json({...w,origin});
  const registry=continuity(f,s.reg,o.registry,o.before);
  const survey=json({registry,installation:f.installation,lineage:f.lineage,access:f.access,cache:f.cache,
    fence:a.fence,inventory:a.inventory,completion:r.id,latest:"unchanged",marker:r.marker,folder:directory(folder(f)),
    original:json(origin),confirmation:o.confirmation,request:o.request,permission:"current",owner:"verified",
    writers:"retired",transactions:"closed",inventoryState:"empty-verified",result:"clear-complete",conflict:"none",
    exclusive:true,readers:[f.installation],blocks:f.blocks,prior:previous,pending:w.pending,operation:json(op),
    writer:f.writer,session:f.session});
  const seq=w.seq+(sealed?0:1),request=sealed?op.request:r.id;
  need(Number.isSafeInteger(seq)&&seq>0);
  const bytes=json({v:1,key:w.key,seq,id:json([w.key,seq]),previous:json([w.key,seq-1]),op:"cleared",marker:r.marker,scope:site(f),request});
  return {previous,survey,seq,request,bytes,marker:r.marker,sealed,registry};
}
module.exports=Object.freeze({emptyLibrary,foundingSite,firstStock,founding,projection,readyStock,uuid,domain,part,describe,registration,registryStamp,target,rowOf,summary,continuity,here,bind,bound,fields,site,barriers,plans,folder,marker,question,evidenceFiles,pair,latest,clearSite,original,completion,review});
