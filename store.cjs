"use strict";
const {DatabaseSync}=require("node:sqlite"),{randomUUID}=require("node:crypto");
const {fs,path,json,hash,need,same,parse,id,entity,stamp,user,stat,check,absent,directory,handle,file,create,flush}=require("./private.cjs");
const R=require("./records.cjs");
const schema=fs.readFileSync(path.join(__dirname,"schema.sql"),"utf8");
const tables=["origin","activity","fence","inventory","completion","actions"];
const CAS="UPDATE authority SET body=? WHERE k=? AND body=?";
const settings={journal_mode:"delete",synchronous:3,fullfsync:1,busy_timeout:0,temp_store:2,foreign_keys:1};
function one(db,sql){
  const row=db.prepare(sql).get();
  need(row&&Object.keys(row).length===1);
  return Object.values(row)[0];
}
function verify(db,reg,deep=false){
  need(one(db,"PRAGMA application_id")===1397248305&&one(db,"PRAGMA user_version")===4);
  const defs=db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
  need(defs.map(r=>r.sql+";").join("\n")+"\n"===schema);
  if(deep)need(one(db,"PRAGMA quick_check")==="ok"&&!db.prepare("PRAGMA foreign_key_check").get());
  const rows=db.prepare("SELECT id,body FROM identity").all();
  need(rows.length===1&&rows[0].id===reg.id&&rows[0].body===json(reg));
}
function layout(root,reg){
  const dir=path.join(root,reg.id),p=path.join(dir,"authority.sqlite");
  // directory(dir) 已核逐级规范路径。对根再核私有实体即可，无须在相邻两行重复整条遍历。
  need(directory(dir)===reg.dir&&entity(check(stat(root),true))===reg.root);
  need(entity(check(stat(p),false))===reg.db);
  return {dir,p};
}
function clean(dir){
  // 不以 immutable 绕过热日志，不让 SQLite 先打开、回放或删除陌生旁件。
  need(same(fs.readdirSync(dir),["authority.sqlite"]),"存在未核日志或旁件");
}
function registration(root,expected,adjacent=false){
  user();
  const identity=directory(root),entry=path.join(root,"installation");
  const r=parse(file(entry).data);
  need(r.state==="ready"&&r.root===identity&&/^[a-f0-9-]{36}$/.test(r.id)&&r.id===expected&&r.v===1);
  need(same(fs.readdirSync(root).sort(),[r.id,"installation"].sort()));
  // 短事务开关两侧由 connection 紧邻核布局，其他登记读取仍独立核验。
  if(!adjacent)layout(root,r);
  return r;
}
// 仅由当前写连接在成功 DML 后颁发短期见证。另开关库文件会释放本进程的 POSIX 锁。
let writer;
function wrote(db){
  const t=writer;
  need(t?.db===db&&db.isTransaction);
  const j=entity(check(stat(t.p+"-journal"),false));
  need(!t.journal||t.journal===j,"日志换件");
  t.journal=j;
}
function activeJournal(id,object,j){
  const t=writer;
  return !!t&&t.reg.id===id&&t.reg.db===object&&t.db.isTransaction===true&&
    typeof j==="string"&&j===t.journal&&j===entity(check(stat(t.p+"-journal"),false));
}
function bootstrap(db,reg){
  need(db.isTransaction&&one(db,"PRAGMA user_version")===4&&one(db,"PRAGMA application_id")===1397248305);
  need(db.prepare("INSERT INTO identity VALUES(?,?)").run(reg.id,json(reg)).changes===1);
  register(db,reg);
}
function verifyBootstrap(db,reg,fresh){
  verify(db,reg,true);
  const k=registryKey(reg),row=load(db,k);
  const zero=db.prepare("SELECT body,stage FROM history WHERE k=? AND version=0").get(k);
  need(zero?.stage==="genesis"&&zero.body===json(genesis(k))&&(!fresh||same(row,genesis(k))));
}
// 事件前驱与各自控制沿革互相钉住。W 及登记全串摘要取自同一写事务的前值。
function stock(db,w,a){
  const k=w.key,row=db.prepare("SELECT * FROM partition_stock WHERE k=?").get(k);
  if(!row){need(!a.stock);return null}
  need(a.stock&&row.c===a.key&&row.partition===w.binding.partition&&row.revision===a.stock.revision&&
    row.revision<=a.version&&row.f===a.fence&&row.i===a.inventory&&row.r===a.completion);
  const data=parse(row.body);
  need(data.version===a.stock.version&&a.stock.phase===data.phase&&hash(row.body)===a.stock.digest&&
    data.key[6]===row.partition&&json(data.key.slice(0,2))===k);
  const events=db.prepare("SELECT e.*,h.body,h.stage AS label FROM stock_events e JOIN history h ON e.c=h.k AND e.revision=h.version WHERE e.k=? ORDER BY e.version").all(k);
  need(events.length===data.version+1);
  let prev=hash("");
  for(const [version,e]of events.entries()){
    const point=parse(e.body).stock;
    need(e.version===version&&e.c===a.key&&e.prior===prev&&e.label==="stock-"+e.stage&&
      point?.version===version&&point.revision===e.revision&&point.digest===e.digest&&point.w===e.w&&point.g===e.g&&
      point.prior===prev&&point.event===e.stage);
    prev=e.digest;
  }
  need(prev===a.stock.digest&&same(parse(events.at(-1).body).stock,a.stock));
  return row.body;
}
function saveStock(db,s,n,x){
  const fields=[s.w.key,s.w.binding.partition,n.key,n.version,x.body,n.fence,n.inventory,n.completion];
  const r=x.old===null?db.prepare("INSERT INTO partition_stock VALUES(?,?,?,?,?,?,?,?)").run(...fields):
    db.prepare("UPDATE partition_stock SET revision=?,body=?,f=?,i=?,r=? WHERE k=? AND partition=? AND c=? AND body=?")
      .run(...fields.slice(3),...fields.slice(0,3),x.old);
  need(r.changes===1,"清册全前值冲突");
  const t=n.stock;
  need(db.prepare("INSERT INTO stock_events VALUES(?,?,?,?,?,?,?,?,?)").run(s.w.key,t.version,n.key,n.version,
    t.event,t.prior,t.digest,t.w,t.g).changes===1);
}
function connection(root,reg,writing,init,fn){
  need(!writer,"禁止在权威写段内嵌套开库");
  const {dir,p}=layout(root,reg);
  clean(dir);
  // 数据库连接在用时不另开关该文件的描述符，避免干扰同进程 POSIX 记录锁。
  const initial=stamp(check(stat(p),false));
  const db=new DatabaseSync(p,{readOnly:!writing,timeout:0,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  let out;
  try{
    need(stamp(check(stat(p),false))===initial);
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON");
    if(!writing){
      db.exec("PRAGMA query_only=ON");
      need(one(db,"PRAGMA query_only")===1&&one(db,"PRAGMA journal_mode")==="delete");
    }else{
      need(one(db,"PRAGMA journal_mode")==="delete");
      for(const [k,v] of Object.entries(settings)){
        db.exec("PRAGMA "+k+"="+v);
        need(one(db,"PRAGMA "+k)===v,"持久化参数不符");
      }
    }
    if(!init)verify(db,reg);
    if(writing){db.exec("BEGIN IMMEDIATE");writer={db,p,reg}}
    try{
      if(init){
        db.exec("PRAGMA application_id=1397248305; PRAGMA user_version=4;"+schema);
        bootstrap(db,reg);wrote(db);
      }
      out=fn(db);
      if(writing){
        layout(root,reg);
        if(writer.journal)wrote(db);else need(absent(p+"-journal"));
        if(!init)need(same(registration(root,reg.id),reg));
        db.exec("COMMIT");
      }
    }catch(e){
      if(writing&&db.isTransaction)db.exec("ROLLBACK");
      throw e;
    }
  }finally{if(writer?.db===db)writer=undefined;db.close()}
  layout(root,reg);clean(dir);
  if(writing)flush(dir);
  return out;
}
function install(root,profile,authorize){
  user();
  const rootId=directory(root),profileId=directory(profile);
  need(!profile.startsWith(root+"/")&&!root.startsWith(profile+"/")&&root!==profile);
  need(fs.readdirSync(root).length===0&&R.registration(profile)===null&&authorize()===true);
  const id=randomUUID(),entry=path.join(root,"installation"),dir=path.join(root,id);
  const first=create(entry,json({state:"initializing",root:rootId,id,profile:profileId}));
  flush(root);
  fs.mkdirSync(dir,{mode:0o700});
  const p=path.join(dir,"authority.sqlite");
  const reg={v:1,state:"ready",root:rootId,id,profile:profileId,dir:directory(dir),db:create(p,"").entity};
  flush(dir);flush(root);
  connection(root,reg,true,true,()=>{});
  connection(root,reg,false,false,db=>registry(db,reg,profile));
  const tmp=path.join(root,".ready-"+randomUUID());
  create(tmp,json(reg));
  need(authorize()===true&&same(file(entry),first)&&directory(profile)===profileId);
  fs.renameSync(tmp,entry);flush(root);
  need(same(registration(root,id),reg));
  return id;
}
function archive(db,k,body,label,prior){
  const row=parse(body);
  db.prepare("INSERT INTO history VALUES(?,?,?,?,?)").run(k,row.version,label,hash(prior),body);
}
function load(db,k){
  const raw=db.prepare("SELECT body FROM authority WHERE k=?").get(k)?.body;
  const a=parse(raw);
  need(a.key===k&&Number.isSafeInteger(a.version)&&a.version>=0);
  // 删除旧步骤也会断开证据链，不能仅凭末行与当前行相同就认可。
  const chain=db.prepare("SELECT version,prior,body FROM history WHERE k=? ORDER BY version").all(k);
  need(chain.length===a.version+1&&chain.at(-1).body===raw,"沿革不符");
  for(const [i,e] of chain.entries())need(e.version===i&&e.prior===hash(i?chain[i-1].body:""),"前序不符");
  return a;
}
// 配置级键使用独立三元空间。缺少创世行时不能从现有 JSON 认领新的历史。
function registryKey(reg){return json(["registration",reg.id,reg.profile])}
function genesis(key){return {key,version:0,now:null,pending:null}}
function register(db,reg){
  const key=registryKey(reg),zero=json(genesis(key));
  need(db.prepare("INSERT INTO authority VALUES(?,?)").run(key,zero).changes===1);
  archive(db,key,zero,"genesis","");
}
function registry(db,reg,profile,requireDisk=true,worker=false){
  const key=registryKey(reg),last=load(db,key);
  const history=db.prepare("SELECT version,stage,body FROM history WHERE k=? ORDER BY version").all(key);
  const steps=db.prepare("SELECT version,body FROM registry_steps WHERE k=? ORDER BY version").all(key);
  let prev=genesis(key);
  need(history[0].body===json(prev)&&history[0].stage==="genesis"&&steps.length===last.version);
  const retired=[],commits=[],stamps=new Set(),requests=new Set();
  for(const [i,r] of steps.entries()){
    const e=history[i+1],state=parse(e.body);
    need(r.version===i+1&&r.body===e.body&&state.version===r.version&&state.key===key);
    if(!prev.pending){
      const x=state.pending;
      need(same(state,{key,version:r.version,now:prev.now,pending:x})&&x?.dirId===reg.profile&&e.stage==="registry-prepare"&&same(prev.now,state.now)&&x&&!requests.has(x.request));
      requests.add(x.request);
      R.target(prev.now,x);
    }else{
      const x=prev.pending,t=R.target(prev.now,x),now=state.now;
      need(same(state,{key,version:r.version,now,pending:null})&&e.stage==="registry-commit"&&id(now.stamp)&&/^\d+(?::\d+){8}$/.test(now.stamp)&&!stamps.has(now.stamp)&&
        same(now,{stamp:now.stamp,...t}));
      if(x.mode==="relocate"){
        const v=x.initial.retirement;
        const [wk,ck]=keysFor(reg,x.activeId,R.rowOf(prev.now,x.activeId));
        need(wk===v.key&&v.w===hash(json(load(db,wk)))&&v.c===hash(json(load(db,ck))));
        // 旧实例仍独立存在。只接受持续静止且原实体未换的空分区，不借新代收据证明旧代清理。
        const folder=path.join(profile,"index-"+v.partition), marker=path.join(profile,"paused-"+v.partition);
        need(v.partition===load(db,wk).binding.partition && directory(folder)===v.folder &&
          !fs.readdirSync(folder).length && (v.marker ? file(marker).stamp===v.marker : absent(marker)) &&
          !fs.readdirSync(profile).some(n=>n.startsWith("content-v1-"+v.partition+".sqlite")));
        retired.push({k:wk,version:r.version,body:json(v)});
      }
      stamps.add(now.stamp);commits.push({...now,writer:x.writer,operation:x.operation,request:x.request});
    }
    prev=state;
  }
  need(same(retired,db.prepare("SELECT k,version,body FROM retired_instances WHERE g=? ORDER BY version").all(key)));
  if(requireDisk)need(!last.pending&&(worker?R.registryStamp(profile)===last.now.stamp:
    same(R.registration(profile),last.now)),"登记未提交或当前文件不符");
  return {raw:json(last),last,commits};
}
function keysFor(reg,library,row){
  need(row&&row.library===library);
  const profile=R.domain(reg.id,row.instance);
  return [json([profile,library]),json(["control",profile,library])];
}
// 预记前用旧实例全前值和已排空证据核资格。迁址不触碰旧索引，不把旧许可复制到新实例。
function initialState(db,reg,profile,x,prior,f,prev,target){
  const i=x.intent,library=i.activeId,row=R.rowOf(target,library),old=R.rowOf(prev.now,library);
  need(f.approved&&f.owner&&f.closed===true&&f.retired===true&&f.fresh===true&&
    [f.lineage,f.cache,f.access].every(id)&&f.source===i.request&&f.mode===i.kind&&
    f.manifest===row.manifest&&f.entity===row.entity&&f.rootHash===row.rootHash&&
    hash(x.root)===row.rootHash&&directory(x.root)===row.entity);
  const doc=JSON.parse(file(path.join(x.root,"library.json")).data),b=doc.db;
  need(doc.checksum===hash(json(b))&&doc.checksum===row.manifest&&b.id===library&&b.rev===row.rev);
  const [k,c]=keysFor(reg,library,row);
  need(!db.prepare("SELECT 1 FROM authority WHERE k IN (?,?)").get(k,c));
  for(const slot of ["resume-head-v1-","resume-stop-v1-"])need(absent(path.join(profile,slot+hash(k))));
  const partition=R.part(x.root,library,row.instance);
  const marker=path.join(profile,"paused-"+partition);
  need(absent(path.join(profile,"index-"+partition))&&absent(marker)&&
    !fs.readdirSync(profile).some(n=>n.startsWith("content-v1-"+partition+".sqlite")));
  let retirement=null;
  if(i.kind==="relocate"){
    need(f.confirmed===true&&id(f.confirmation)&&old&&hash(x.previousRoot)===old.rootHash&&absent(x.previousRoot));
    const [wk,ck]=keysFor(reg,library,old),s=snapshot(db,wk,ck,reg,profile,false,prior);
    const w=s.w,a=s.control;
    if(s.stock)R.readyStock(s);
    need(!w.pending&&!a.revoked&&!a.active.length&&w.binding.root===old.rootHash&&w.binding.entity===old.entity&&
      w.binding.before===R.summary(old)&&w.binding.partition===R.part(x.previousRoot,library,old.instance));
    const index=path.join(profile,"index-"+w.binding.partition);
    for(const n of ["guard.pending","clear.pending","cancel.pending"])need(absent(path.join(index,n)));
    const oldMarker=path.join(profile,"paused-"+w.binding.partition);
    const m=absent(oldMarker)?null:file(oldMarker);
    need(!m||m.data==="paused"||m.data==="found-v1"&&w.marker===m.stamp&&R.readyStock(s).items.some(x=>x.founding&&x.stamp===m.stamp));
    const prevRow={...w.binding,library,root:x.previousRoot,dir:profile,installation:parse(wk)[0]};
    R.pair(prevRow,w,v=>hash(json(v)));
    const stock=R.readyStock(s);
    need(!fs.readdirSync(index).length && !stock.items.some(x=>x.kind!=="marker") &&
      (m?.stamp??null)===(w.marker??w.initialMarker??null) &&
      !fs.readdirSync(profile).some(n=>n.startsWith("content-v1-"+w.binding.partition+".sqlite")));
    retirement={key:wk,partition:w.binding.partition,folder:directory(index),root:old.rootHash,entity:old.entity,instance:old.instance,marker:m?.stamp??null,
      w:hash(s.raw),c:hash(s.other),confirmation:f.confirmation};
  }else{
    const t=row.upgrade;
    need(i.kind==="upgrade"&&f.holder===true&&t&&t.proof===f.receipt&&f.migration===t.id&&
      b.migration?.id===t.id&&b.migration.checksum===t.source&&b.migration.protocol===4&&b.migration.rule===3&&
      !old&&x.previousRoot===null);
  }
  return {k,c,retirement,markerHash:hash(marker),partition,lineage:f.lineage,cache:f.cache,access:f.access};
}
function createInitial(db,reg,profile,first,row,stamp,version){
  const {k,c,retirement,markerHash,partition,lineage,cache,access}=first,empty=hash("[]");
  const binding={root:row.rootHash,entity:row.entity,partition,lineage,access,cache,registry:stamp,before:R.summary(row)};
  const w={key:k,version:0,stage:"birth",seq:0,head:null,copy:null,pending:null,history:"untracked",
    binding,seals:{origin:empty,actions:empty}};
  const a={key:c,version:0,generation:0,active:[],fence:null,inventory:null,completion:null,revoked:false,
    seals:{activity:empty,fence:empty,inventory:empty,completion:empty}};
  if(retirement){
    const p=path.join(profile,"paused-"+partition);
    need(hash(p)===markerHash);
    // 先有持久禁读件再提交新代。若随后中断，预记继续阻断，不以孤件推断清理完成。
    const folder=path.join(profile,"index-"+partition);
    fs.mkdirSync(folder,{mode:0o700});
    const object=directory(folder);
    flush(folder);
    w.initialMarker=create(p,"paused").stamp;flush(profile);
    need(directory(folder)===object&&!fs.readdirSync(folder).length&&file(p).data==="paused");
    need(db.prepare("INSERT INTO retired_instances VALUES(?,?,?,?)").run(retirement.key,registryKey(reg),version,json(retirement)).changes===1);
  }
  for(const value of [w,a]){
    const raw=json(value);
    need(db.prepare("INSERT INTO authority VALUES(?,?)").run(value.key,raw).changes===1);
    archive(db,value.key,raw,"birth","");
  }
}
function registryChange(db,reg,profile,x,prior,verify,record,f){
  verify();
  const before=registry(db,reg,profile,!prior),prev=before.last;
  const {dir,...intent}=x.intent;need(dir===profile&&intent.dirId===reg.profile);
  const target=R.target(prev.now,intent),op=intent.operation;
  if(intent.kind==="upgrade"||intent.kind==="relocate")
    intent.initial=initialState(db,reg,profile,x,!!prior,f,prev,target);
  // 代际提交不能替代普通改登。必须由同一 pending 原写者持有，且前后行均已在改名前固定。
  if(op!==null){
    const w=load(db,keysFor(reg,intent.activeId,R.rowOf(prev.now,intent.activeId))[0]),o=w.operation;
    need(w.stage==="begin"&&w.pending===op&&o.id===op&&o.kind==="ordinary-binding"&&
      o.writer===intent.writer&&o.before===R.summary(R.rowOf(prev.now,intent.activeId))&&
      o.after===R.summary(R.rowOf(target,intent.activeId)));
  }
  let advanceRestricted;
  if(intent.kind==="restricted-binding"){
    const old=R.rowOf(prev.now,intent.activeId),row=R.rowOf(target,intent.activeId);
    const [wk,ck]=keysFor(reg,intent.activeId,old),w=load(db,wk),ctrl=load(db,ck);
    // 正向决定永远不能走无沿革的改登。仅保持原有禁读，禁止据改版新造停建或授权。
    need(!w.pending && !ctrl.active.length && !ctrl.revoked && w.binding.before===R.summary(old) &&
      w.binding.entity===row.entity && (w.stage==="birth"&&w.history==="untracked"&&!w.head&&!w.copy ||
        w.stage==="settled" || w.stage==="finish"&&w.operation?.kind==="cleared"));
    // 独立锚的写前末检必须在 SQLite 建立回滚日志之前，两个前值随后同事务推进。
    if(prior)advanceRestricted=()=>{
      const next={...w,version:w.version+1,binding:{...w.binding,before:R.summary(row),registry:x.stamp}};
      const body=json(next),before=json(w);
      need(db.prepare(CAS).run(body,wk,before).changes===1);
      archive(db,wk,body,"restricted-binding",before);
      need(same(load(db,wk),next));
    };
  }
  const version=prev.version+1,key=prev.key,label=prior?"registry-commit":"registry-prepare";
  need(Number.isSafeInteger(version));
  let next;
  if(prior){
    need(before.raw===prior&&same(prev.pending,intent)&&id(x.stamp)&&x.stamp!==intent.prevStamp&&x.stamp.split(":").slice(0,3).join(":")!==intent.prevStamp?.split(":").slice(0,3).join(":"));
    const now={stamp:x.stamp,...target};
    need(same(R.registration(profile,intent.kind==="upgrade"),now),"登记回读与预记不符");
    next={key,version,now,pending:null};
  }else{
    need(prev.pending===null&&x.stamp===null);
    next={key,version,now:prev.now,pending:intent};
  }
  verify();
  advanceRestricted?.();
  const body=json(next);
  const {changes}=db.prepare(CAS).run(body,key,before.raw);
  need(changes===1);
  archive(db,key,body,label,before.raw);
  need(db.prepare("INSERT INTO registry_steps VALUES(?,?,?)").run(key,version,body).changes===1);
  if(prior&&intent.initial)createInitial(db,reg,profile,intent.initial,R.rowOf(target,intent.activeId),x.stamp,version);
  need(registry(db,reg,profile,false).raw===body);
  wrote(db);verify();record(label,key,before.raw,body,changes);
  return body;
}
function snapshot(db,k,c,reg,profile,worker=false,changing=false,registered){
  need(!db.prepare("SELECT 1 FROM retired_instances WHERE k=?").get(k),"实例已退役");
  const w=load(db,k),control=load(db,c);
  const rows={};
  for(const t of tables){
    const a=db.prepare("SELECT id,body FROM "+t+" WHERE k=? ORDER BY id").all(k);
    const state=t==="origin"||t==="actions"?w:control;
    need(hash(json(a))===state.seals[t],"独立凭据缺失或更换");
    rows[t]=new Map(a.map(r=>[r.id,parse(r.body)]));
  }
  // 同一个业务库有过其它控制代，禁止再走空库创世特例。
  const otherGeneration=!!(w.genesis&&w.stage==="birth"&&db.prepare(
    "SELECT 1 FROM authority WHERE k<>? AND json_array_length(k)=2 AND json_extract(k,'$[1]')=?"
  ).get(k,parse(k)[1]));
  return {w,control,rows,otherGeneration,stock:stock(db,w,control),raw:json(w),other:json(control),reg:registered??registry(db,reg,profile,!changing,worker)};
}
function storage(root,installation,profile,record,side="main"){
  need(side==="main"||side==="worker");
  const reg=registration(root,installation);
  need(reg.profile===directory(profile));
  let section;
  function open(write,fn,mutex=false){
    // 线程仅能进入下方封闭的零 DML 互斥段，不给连接、写回调或通用写口。
    need(!section&&(!write||side==="main"||(mutex&&side==="worker")));
    need(same(registration(root,installation,true),reg)&&directory(profile)===reg.profile);
    const ans=connection(root,reg,write,false,fn);
    need(same(registration(root,installation,true),reg)&&directory(profile)===reg.profile);
    return ans;
  }
  // 建立独立宿主时深核整库。短事务继续核对模式、登记、全史及前值。
  open(false,db=>verify(db,reg,true));
  function current(db,library,allowUninitialized=false){
    const g=registry(db,reg,profile,true,side==="worker");
    need(g.last.now.activeId===library);
    const row=R.rowOf(g.last.now,library),[k,c]=keysFor(reg,library,row);
    // 仅主侧只读探测可识别“仅有登记、尚无任何控制行与历史”的干净未完成接入态。
    if(allowUninitialized===true&&side==="main"&&!row.instance&&!row.upgrade&&
      !db.prepare("SELECT 1 FROM retired_instances WHERE k=?").get(k)&&
      !db.prepare("SELECT 1 FROM authority WHERE k IN (?,?)").get(k,c)&&
      !db.prepare("SELECT 1 FROM history WHERE k IN (?,?)").get(k,c)&&
      tables.every(t=>!db.prepare("SELECT 1 FROM "+t+" WHERE k=?").get(k))&&
      !db.prepare("SELECT 1 FROM partition_stock WHERE k=?").get(k)&&
      !db.prepare("SELECT 1 FROM stock_events WHERE k=?").get(k))
      return {uninitialized:true,key:k,reg:g};
    return snapshot(db,k,c,reg,profile,side==="worker",false,g);
  }
  function publish(library,run){
    need(side==="worker"&&!section&&typeof run==="function");
    return open(true,db=>{
      const start=one(db,"SELECT total_changes()");
      const s=current(db,library);
      need(s.w.pending===null&&!s.control.revoked,"发布前已有否决");
      need(R.readyStock(s).phase==="open","线程发布未登记清册");
      section={library,s};
      try{
        const result=run();
        need(typeof result==="boolean"&&db.isTransaction===true);
        const t=current(db,library);
        need(t.raw===s.raw&&t.other===s.other&&t.reg.raw===s.reg.raw&&one(db,"SELECT total_changes()")===start);
        return result;
      }finally{section=undefined}
    },true);
  }
  function read(library,allowUninitialized=false){
    if(section){need(!allowUninitialized&&section.library===library);return section.s}
    return open(false,db=>{
    db.exec("BEGIN");
    try{return current(db,library,allowUninitialized===true&&side==="main")}finally{db.exec("ROLLBACK")}
  })}
  function transition(x,prior,verify,f){
    const i=x.intent;
    if(x.stage==="verify"){
      need(!prior&&i.kind==="upgrade"&&f.holder===true);
      return open(false,db=>{
        db.exec("BEGIN");
        try{
          const g=registry(db,reg,profile,false),r=g.last.now;
          need(!g.last.pending&&same(r,R.registration(profile,true))&&r.stamp===x.stamp&&
            r.activeId===i.activeId&&same(i.rows,r.rows)&&r.checksum===i.checksum&&
            f.receipt===R.rowOf(r,i.activeId).upgrade.proof);
          const w=load(db,keysFor(reg,i.activeId,R.rowOf(r,i.activeId))[0]);
          need(w.stage==="birth"&&!w.pending&&w.history==="untracked"&&w.binding.registry===r.stamp);
          return g.raw;
        }finally{db.exec("ROLLBACK")}
      });
    }
    const body=open(true,db=>registryChange(db,reg,profile,x,prior,verify,record,f));
    verify();
    open(false,db=>{
      db.exec("BEGIN");
      try{
        const now=registry(db,reg,profile,false);
        need(now.raw===body&&same(R.registration(profile,i.kind==="upgrade"),now.last.now));
        if(prior&&["relocate","upgrade"].includes(i.kind)){
          const row=R.rowOf(now.last.now,i.activeId),[k,c]=keysFor(reg,i.activeId,row);
          const w=load(db,k),a=load(db,c);
          need(w.version===0&&a.version===0&&w.history==="untracked"&&w.binding.registry===x.stamp&&
            !w.pending&&!w.head&&!w.copy&&!a.active.length);
          if(i.kind==="relocate"){
            const folder=path.join(profile,"index-"+w.binding.partition);
            need(directory(folder)&&!fs.readdirSync(folder).length&&file(path.join(profile,"paused-"+w.binding.partition)).data==="paused");
          }
        }
      }finally{db.exec("ROLLBACK")}
    });
    verify();return body;
  }
  function birth(library,first,verify,f){
    const [k,c]=keysFor(reg,library,{library,instance:f.instance}),empty=hash("[]");
    const w={key:k,version:0,stage:"birth",seq:0,head:null,copy:null,pending:null,history:"untracked",...first,seals:{origin:empty,actions:empty}};
    const control={key:c,version:0,generation:0,active:[],fence:null,inventory:null,completion:null,revoked:false,
      seals:{activity:empty,fence:empty,inventory:empty,completion:empty}};
    open(true,db=>{
      verify();
      const g=registry(db,reg,profile);
      R.continuity(f,g,f.registry);
      if(w.genesis){
        need(R.foundingSite(f,w,g)===hash(g.raw)&&!f.instance);
        control.creation=hash(json([w.key,w.genesis,w.binding,f.dirId]));
      }
      // 第二个库 ID 不可占用已有目录实体或规范根。
      for(const old of db.prepare("SELECT body FROM authority").all()){
        const b=parse(old.body).binding;
        if(b)need(b.root!==first.binding.root&&b.entity!==first.binding.entity,"库根已登记");
      }
      for(const x of [w,control]){
        const body=json(x);
        need(db.prepare("INSERT INTO authority VALUES(?,?)").run(x.key,body).changes===1);
        archive(db,x.key,body,"birth","");
      }
      wrote(db);verify();
    });
    const s=read(library);
    need(s.raw===json(w)&&s.other===json(control));
    return s;
  }
  // 即使核验无 DML，也必须在同一互斥段复比读段前值，不能借旧检查删除新件。
  function guarded(library,prior,verify,work){
    return open(true,db=>{
      function locked(){
        verify();
        const s=current(db,library);
        need(s.raw===prior.raw&&s.other===prior.other&&s.reg.raw===prior.reg.raw&&s.stock===prior.stock);
      }
      locked();
      const n=one(db,"SELECT total_changes()"),result=work();
      need(typeof result==="boolean"&&result&&one(db,"SELECT total_changes()")===n);
      locked();return true;
    });
  }
  function advance(library,prior,side,label,verify,step,entry){
    const [k,c]=keysFor(reg,library,R.rowOf(prior.reg.last.now,library));
    const changed=open(true,db=>{
      verify();
      // 先比两行完整原串。不同即使同版本，也只允许旧串的零行条件写，禁止回调投影。
      for(const [key,body] of [[k,prior.raw],[c,prior.other]]){
        if(db.prepare("SELECT body FROM authority WHERE k=?").get(key)?.body!==body){
          const miss=db.prepare(CAS).run(body,key,body);
          need(miss.changes===0);record("conflict",key,body,body,0);
          throw Error("完整前值冲突");
        }
      }
      const s=snapshot(db,k,c,reg,profile);
      need(s.reg.raw===prior.reg.raw&&s.stock===prior.stock,"操作跨越登记代或清册版本");
      const original=side==="w"?s.w:s.control;
      const next=structuredClone(original);
      function append(t,id,data){
        need(tables.includes(t)&&Object.hasOwn(next.seals,t));
        need(db.prepare("INSERT INTO "+t+" VALUES(?,?,?)").run(k,id,json(data)).changes===1);
        wrote(db);next.seals[t]=hash(json(db.prepare("SELECT id,body FROM "+t+" WHERE k=? ORDER BY id").all(k)));
      }
      need(step(s,next,append)===undefined,"推进必须同步且无返回值");
      if(entry){
        const data=parse(entry.body);
        need(side==="control"&&label==="stock-"+entry.event&&s.stock===entry.old&&
          data.version===(original.stock?.version??-1)+1&&data.key[6]===s.w.binding.partition);
        next.stock={version:data.version,revision:original.version+1,phase:data.phase,event:entry.event,
          prior:hash(entry.old??""),digest:hash(entry.body),w:hash(s.raw),g:hash(s.reg.raw)};
      }else need(json(next.stock)===json(original.stock));
      need(next.key===original.key&&next.version===original.version&&Number.isSafeInteger(++next.version));
      const before=side==="w"?prior.raw:prior.other,body=json(next);
      verify();
      const {changes}=db.prepare(CAS).run(body,next.key,before);
      need(changes===1);archive(db,next.key,body,label,before);
      if(entry)saveStock(db,s,next,entry);
      wrote(db);
      const after=snapshot(db,k,c,reg,profile);
      need(after[side].version===original.version+1&&json(after[side])===body);
      verify();record(label,next.key,before,body,changes);
      return after;
    });
    verify();
    const actual=read(library);
    need(actual.raw===changed.raw&&actual.other===changed.other&&actual.reg.raw===changed.reg.raw,"提交回读不符");
    verify();
    return actual;
  }
  return Object.freeze(side==="worker"?{read,publish,profileId:reg.profile}:{read,birth,advance,transition,guarded,profileId:reg.profile});
}
// 在同一写段借原连接读撤权位，禁止为末检重开或关闭活动库。其它读段由原快照及跨段实体戳覆盖。
function activeControl(installation,instance,library,method) {
  if (!writer || method==="birth") return true;
  need(writer.reg.id===installation && writer.db.isTransaction);
  const key=json(["control",R.domain(installation,instance),library]);
  const row=parse(writer.db.prepare("SELECT body FROM authority WHERE k=?").get(key).body);
  return row.key===key && (row.revoked===false || (method==="revoke" && row.revoked===true));
}
module.exports=Object.freeze({install,storage,bootstrap,verifyBootstrap,activeJournal,activeControl});
