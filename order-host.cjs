"use strict";
const P=require("./private.cjs"), R=require("./records.cjs"), store=require("./store.cjs");
const {json,hash,need,plain,parse,hex,id,same,freeze,sync,directory,inspect}=P;
const keys=(o,names)=>need(same(Object.keys(o).sort(),names.split(" ").sort()));
const channels=new Set(["birth","start","retire","catalog","revoke"]);
const stopKind=k=>k==="clear"||k==="pause";
function publicPoint(s){return {history:s.history,version:s.version,pending:s.pending,head:s.head,copy:s.copy}}
function matches(a,b){return Object.keys(b).every(k=>Object.hasOwn(a,k)&&a[k]===b[k])}
function operation(o){return {id:o.id,writer:o.writer,session:o.session,kind:o.kind,request:o.request,
  before:o.before,question:o.question,marker:o.marker??null,previous:o.previous??null}}
function initial(root,profile,authorize){
  sync(authorize);
  return store.install(root,profile,authorize);
}
// 工厂、登记与清理入口只由受信启动栈持有，不能交给页面。持有来源与本次调用由私有回调独立取证。
function factory(options){
  const {root,installation,profile,side,paired,take,live,digest:given,helper,record}=options;
  sync(given);
  function digest(value){
    const bound=hash(json(value));
    need(given(value)===bound);
    return bound;
  }
  need(side==="main"||side==="worker");
  [paired,take,live,digest,helper,record].forEach(sync);
  const operations=new WeakMap(), refused=new WeakSet();
  const signal=options.onStop;
  if(signal!==undefined)sync(signal);
  const main=side==="main", prior=new WeakMap(), reviews=new WeakMap(), consumed=new WeakSet();
  let stopped=false,busy=false;
  let checking=false;
  // 先销毁本实例的发布能力，再通知原守卫。关退失败和重入不能在下一次配对时自动恢复。
  function stop(){
    if(stopped)return;
    stopped=true;
    if(signal)need(signal()===undefined);
  }
  function pairing(){
    if(stopped)return false;
    if(checking){stop();throw Error("配对重入")}
    checking=true;
    try{
      const answer=paired();
      if(answer!==true){stop();need(answer===false)}
      return !stopped;
    }catch(e){stop();throw e}
    finally{checking=false}
  }
  function exclusive(fn){
    if(busy){stop();throw Error("重入，停发")}
    busy=true;
    try{need(pairing());const result=fn();need(!stopped);return result}
    catch(e){stop();throw e}
    finally{busy=false}
  }
  function audit(stage,key,before,after,changes){
    const event=freeze({stage,key,sql:"UPDATE authority SET body=? WHERE k=? AND body=?",
      prev:parse(before).version,version:parse(after).version,from:hash(before),to:hash(after),changes});
    need(record(event)===undefined);
  }
  need(pairing());
  const db=exclusive(()=>store.storage(root,installation,profile,audit,side));
  let projecting=false,checkingHelper=false;
  function authority(p,h){
    // 回投时真实目录持有还要同步复核助手。只容许原只读证明，禁止再次进入任何状态操作。
    function proof(){
      need(!checkingHelper&&!stopped&&(!projecting||pairing()));
      checkingHelper=true;
      try{
      need(p===profile&&typeof h==="string");
      const a=plain(helper(p,h));
      need(a.profile===p&&a.helper===h&&a.ready===true&&a.command==="config-lock-v1"&&
        hex(a.sha256)&&a.identity===directory(profile)&&a.identity===db.profileId);
      need(!stopped);
      return a;
      }finally{checkingHelper=false}
    }
    if(projecting){
      try{return proof()}catch(error){stop();throw error}
    }
    return exclusive(proof);
  }
  const pendingRegistry=new WeakMap(),witnesses=new WeakMap();
  function registryUpdate(x){
    return exclusive(()=>{
      need(main&&x&&typeof x==="object"&&!consumed.has(x));plain(x);consumed.add(x);
      keys(x,"stage intent stamp root previousRoot");
      const frame=plain(take("registryUpdate",x)),{facts:f,pin}=frame;
      const i=x.intent;
      keys(i,"dir dirId writer request activeId kind mode operation prevStamp prevChecksum checksum rows");
      for(const row of i.rows)keys(row,"library row rev manifest entity rootHash fixed instance retired upgrade");
      need(pin&&typeof pin==="object"&&!refused.has(pin)&&frame.method==="registryUpdate"&&
        frame.input===x&&f.side==="main"&&f.owner===true&&f.held===true&&f.exclusive===true&&
        f.installation===installation&&f.dir===profile&&i.dir===profile&&f.dirId===db.profileId&&
        i.dirId===db.profileId&&f.writer===i.writer&&f.activeId===i.activeId&&f.cause===x.stage&&
        f.purpose==="registry"&&f.approved===true);
      const verify=()=>need(live(frame)===true&&pairing()&&!stopped&&directory(profile)===i.dirId);
      verify();
      const first=x.stage==="prepare",p=pendingRegistry.get(pin);
      need(first?!p:x.stage==="verify"?!p&&i.kind==="upgrade":x.stage==="commit"&&p?.intent===i);
      if(i.mode==="ordinary-binding")need(operations.get(pin)?.id===i.operation&&i.operation!==null);
      else need(!operations.has(pin)&&i.operation===null);
      const raw=db.transition(x,p?.raw,verify,f),now=parse(raw);
      if(first)pendingRegistry.set(pin,{intent:i,raw});
      else pendingRegistry.delete(pin);
      verify();
      return freeze({command:x,version:now.version,pending:now.pending?.request??null,stamp:now.now?.stamp??null});
    });
  }
  function confirmRegistry(x){
    return call("confirmRegistry",x,undefined,({pin,f})=>{
      const {query:q,proof}=x;
      need(f.reviewing===true&&q.purpose==="review-clear"&&witnesses.get(q)?.pin===pin);
      const token=witnesses.get(q);witnesses.delete(q);
      const review=token&&reviews.get(token.pin);
      need(main&&token&&token.proof===proof&&review?.q===q&&!review.twice&&!refused.has(token.pin));
      review.checked=true;
      return true;
    });
  }
  // 一次调用必须由 guard 把真实原引用放在当前栈内。回调不返回可复用的持有凭据。
  function call(name,x,project,run){
    return exclusive(()=>{
      need(x&&typeof x==="object"&&!consumed.has(x));
      plain(x);consumed.add(x);
      const write=!(name==="localEvidence"||name==="readClear"||name==="confirmRegistry");
      need(main||name==="localEvidence");
      if(project!==undefined)sync(project);
      // 只在同一同步取证栈中投影。控制前值来自原 pin 或当前读事务，写入仍由全前值 CAS 复核。
      let sampled,collecting=true,frame;
      function view(library,sourcePin){
        need(collecting&&main&&!sampled&&library===(x.query||x).library&&
          ["catalog","localUpdate","readClear","settleClear"].includes(name));
        sampled=name==="localUpdate"?prior.get(sourcePin):name==="settleClear"?reviews.get(sourcePin)?.s:db.read(library);
        need(sampled&&sampled.reg.last.now.activeId===library);
        const {control:a,w,stock}=sampled;
        return freeze({control:{version:a.version,fence:a.fence,completion:a.completion,generation:a.generation,active:[...a.active]},
          w:{version:w.version,history:w.history,stage:w.stage,origin:w.origin&&{...w.origin}},stock:!!stock});
      }
      try{frame=plain(take(name,x,project,view))}finally{collecting=false}
      const pin=frame.pin,source=frame.facts;
      // 原安装与实例域分别核验。新实例的读者和 H/R 不能因业务 ID 相同而复用旧域。
      const f={...source,installation:R.domain(installation,source.instance)};
      need(pin&&typeof pin==="object"&&!refused.has(pin)&&frame.input===x&&frame.method===name&&f.side===side&&
        source.installation===installation&&f.dir===profile&&f.dirId===db.profileId&&f.owner===true&&
        Array.isArray(f.partitions)&&f.partitions[0]===f.partition&&f.partitions.every(hex)&&
        new Set(f.partitions).size===f.partitions.length&&f.partition===R.part(f.root,f.library,f.instance)&&
        typeof f.permission==="boolean");
      const q=x.query||x;
      if(name==="localEvidence"||name==="readClear")need(q===x);
      if(name==="localEvidence")keys(q,"dir dirId library root partition entity registry side writer session pending"+
        (Object.hasOwn(q,"purpose")?" purpose":"")+(Object.hasOwn(q,"stop")?" stop":""));
      if(name==="readClear"||name==="confirmRegistry")keys(q,"dir dirId library root partition entity registry side writer session purpose");
      need(matches(q,{dir:f.dir,dirId:f.dirId,library:f.library,root:f.root,partition:f.partition,entity:f.entity,
         registry:f.registry,side,writer:f.writer,session:f.session}));
      function verify(){
        need(pairing()&&live(frame)===true&&!stopped);
        R.here(f);
        if(f.writer===null)need(main&&f.early===true&&((name==="localUpdate"&&x.stage==="block")||
          (name==="localEvidence"&&x.stop)));
        else need(f.held===true);
        if(write)need(f.exclusive===true||f.writer===null);
      }
      // 纯读取在 exclusive 入口刚核过配对，回交前再核。中间没有发布或外部投影。
      if(name==="localEvidence"){
        R.here(f);
        need(live(frame)===true&&!stopped&&(f.writer===null?main&&f.early===true&&q.stop:f.held===true));
      }else verify();
      const read=(allowUninitialized=false)=>{
        const permitMissing=allowUninitialized===true&&!sampled&&name==="localEvidence"&&main&&
          (f.purpose==="probe"||f.purpose==="publish")&&q.pending===null&&!q.stop&&!f.ongoing&&f.writer!==null;
        const s=sampled??db.read(f.library,permitMissing);
        sampled=undefined;
        if(permitMissing&&s.uninitialized===true)return s;
        const w=s.w,a=s.control;
        R.bound(f,w,true,s.reg);
        need(["birth","block","begin","pre","landed","sealed","finish","settled"].includes(w.stage)&&
          Number.isSafeInteger(w.seq)&&w.seq>=0&&typeof a.revoked==="boolean"&&Array.isArray(a.active)&&
          (w.history==="tracked"?hex(w.head):w.history==="untracked"&&w.head===null)&&
          (w.copy===null||hex(w.copy))&&(["birth","finish","settled"].includes(w.stage)?
            w.pending===null:id(w.pending)&&w.operation.id===w.pending));
        if(name!=="localEvidence")verify();
        return s;
      };
      function change(s,which,stage,step){
        const after=db.advance(f.library,s,which,stage,verify,step);
        prior.set(pin,after);
        return after;
      }
      // 拒绝只能消耗本次持有，不能携带前序或投影能力到后续操作。任何异常仍由外层隔离。
      function deny(s,reason){
        need(!write&&!operations.has(pin));
        prior.delete(pin);reviews.delete(pin);operations.delete(pin);refused.add(pin);
        return {type:"library-denied",reason,query:q,writer:f.writer,readers:[],...publicPoint(s.w)};
      }
      const result=run({f,pin,verify,read,change,deny});
      verify();
      return plain(freeze(result));
    });
  }
// 整个动作只借用原目录顺序。每个持久事件独立提交并核回，不把 SQL 写锁带过等待。
  function catalog(f,prior,verify){
    const token=f.catalogToken,op=token.op,dir=R.folder(f),part=f.partition;
    need(main&&f.approved===true&&f.inventoryOp===op&&id(token.id)&&
      f.permission===true&&!prior.control.revoked&&same(f.partitions,[part])&&
      R.barriers.every(k=>f.blocks[k]===null||(op==="retireTemporary"&&["question","handoff"].includes(k))));
    const w=prior.w,a=prior.control,indexId=directory(dir);
    let s=prior;
    // 库内仅存实例、扩展、用途和实体，不落业务名、原始路径或临时内容。
    function codec(text,encode){
      return json(JSON.parse(text,function(k,v){
        if(k==="marker"&&typeof v==="string"&&this.intent&&this.parent){
          const prefix=".paused-"+part+"-";
          if(encode){need(v.startsWith(prefix));return v.slice(prefix.length)}
          need(R.uuid(v));return prefix+v;
        }
        if(k!=="name"||typeof v!=="string")return v;
        const {kind,instance}=this;
        if(kind==="parse"||kind==="excerpt"){
          need(R.uuid(instance));
          const ext=encode?v.slice(37):v;
          need(/^[a-zA-Z0-9]{1,12}$/.test(ext));
          return encode?ext:instance+"."+ext;
        }
        if(encode)return "";
        need(v==="");
        if(kind==="marker")return "paused-"+part;
        if(kind==="cache")return "content.sqlite";
        if(kind==="legacy")return "content-v1-"+part+".sqlite";
        need(R.uuid(instance)&&["parse.pending","excerpt.pending"].includes(kind));
        return kind.split(".")[0]+"."+instance+".pending";
      }));
    }
    const read=()=>s.stock===null?null:codec(s.stock,false);
    const data=read()===null?null:parse(read());
    const writer=["birth","create","temporary","retireTemporary"].includes(op);
    const fresh=op==="birth"&&!data;
    const first=fresh&&w.stage==="birth"&&w.history==="untracked";
    const generation=data?.key.at(-1)??a.generation+1;
    need(Number.isSafeInteger(generation)&&generation>0);
    const p={profile:f.dir,profileId:f.dirId,root:f.root,entity:f.entity,library:f.library,
      installation:f.installation,instance:f.instance??null,index:dir,indexId,partition:part,lineage:f.lineage,cache:f.cache,
      generation,newGeneration:fresh,writer:writer?(first?f.writer:f.lease):null,accepting:writer,confirmed:!writer,
      initialMarker:first?w.initialMarker:undefined,prior:a.completion};
    let origin;
    const quiescent=()=>{
      const proof=f.quiescence;
      need(!s.control.active.length&&proof?.admissionClosed===true&&proof.closed===true&&proof.exited===true&&
        proof.handles===0&&proof.writers===0&&proof.transactions===0&&proof.jobs===0);
      return proof;
    };
    if(writer){
      const returning=op==="retireTemporary";
      need(!w.pending||returning);
      if(first)need(f.fresh===true&&!a.generation&&!a.active.length);
      else{
        const l=s.rows.activity.get(f.lease);
        need(a.active.includes(f.lease)&&l?.actor===f.actor&&l.type==="start"&&
          l.generation===a.generation);
        // 问题件封住新写入，但原租约仍须交还这一对临时件。不得借此打开读写资格。
        if (returning && f.blocks.question) {
          if (w.pending || w.operation?.kind==="pause" || w.operation?.kind==="clear") {
            const o=R.original(f,s);
            need(o.session===f.session && o.id===w.operation.origin && o.request===w.operation.request);
            R.question(f,o.question);
          } else need(w.stage==="finish" && ["rebuild","found","ordinary-binding"].includes(w.operation?.kind) &&
            R.pair(f,w,digest)?.op==="local" && !f.blocks.handoff);
        } else need(!f.blocks.handoff && R.latest(f,s,digest)==="managed");
        if(op==="retireTemporary")need(f.released===true&&R.uuid(f.temporaryId)&&id(f.temporaryEntity));
        if(op==="birth"){
          const last=s.rows.completion.get(a.completion);
          need(data?.phase==="complete"&&data.receipt.id===a.completion&&last&&
            data.receipt.marker===w.marker&&last.marker===w.marker&&a.generation===generation);
          p.origin=last.origin;
        }
      }
    }else{
      R.clearSite(f);quiescent();
      const resuming=op==="resumeFromPaused";
      const checking=op==="verify";
      if(!checking){
        origin=R.original(f,prior);
        const o=origin;
        need(o.id===f.origin&&f.confirmation===o.confirmation&&w.operation.origin===o.id&&
          (w.stage==="block"||(w.stage==="finish"&&["first-stop","clear","pause"].includes(w.operation.kind))||
          (o.basis==="registered"&&o.cmd==="clearIndex"&&w.operation.kind==="clear"&&
            ["begin","sealed"].includes(w.stage)&&w.pending===w.operation.id&&w.operation.session===o.session&&
            w.operation.request===o.request&&w.operation.question===o.question&&R.pair(f,w,digest))));
        if(!resuming){
          need(generation===a.generation+(op==="drain"?1:0));
          if(op==="drain")need(!a.fence||s.rows.fence.get(a.fence)?.origin!==o.id);
        }
      }
      const receipt=a.completion&&s.rows.completion.get(a.completion);
      const o=checking||resuming?s.rows.origin.get(receipt?.origin):origin;
      need(o&&o.key===w.key);
      Object.assign(p,{origin:o.id,confirmation:o.confirmation,binding:digest(o)});
      if(checking||resuming){
        const saved=data?.previous??data?.receipt;
        need(receipt&&saved&&receipt.id===saved.id&&receipt.marker===saved.marker&&receipt.markerEntity===saved.markerEntity&&
          receipt.inventoryDigest===saved.inventoryDigest&&a.generation===generation&&saved.generation===generation&&
          o.id===saved.origin&&receipt.generation===generation&&a.fence===saved.fence&&
          s.rows.inventory.get(a.inventory)?.inventoryDigest===saved.inventoryDigest);
        if(checking)need(f.origin===o.id&&f.confirmation===o.confirmation&&data.phase==="complete"&&
          (w.origin?.id??w.origin)===o.id);
        else{
          const command=f.command==="clearIndex" ? origin.cmd==="clearIndex" && origin.kind==="clear" :
            f.command==="pauseIndex" && origin.cmd==="pauseIndex" && origin.kind==="pause";
          const operation=w.operation;
          need(f.authorized===true && command && origin.basis==="registered" && !w.pending &&
            w.stage==="finish" && operation.kind===origin.kind && operation.session===origin.session &&
            operation.request===origin.request && operation.question===origin.question &&
            origin.id!==o.id&&f.prior===receipt.id&&
            f.nextGeneration===generation+1&&origin.oldMarker===receipt.marker);
          p.next={authorized:true,confirmed:true,prior:receipt.id,generation:generation+1,
            origin:origin.id,confirmation:origin.confirmation,binding:digest(origin)};
        }
      }
    }
    const held=Object.freeze({}),site=json(p);
    const live=()=>{verify();need(directory(dir)===indexId&&!s.control.revoked);return true};
    const native=Object.freeze({
      acquire:(scope,kind)=>{need(scope===token&&kind===op);live();return held},
      release:h=>h===held&&live(),
      site:h=>{need(h===held);return site},
      live:(h,q,k)=>h===held&&q===token&&k===op&&live(),
      releasable:(h,x,e)=>h===held&&f.released===true&&x===f.temporaryId&&e===f.temporaryEntity&&live(),
      effect:fn=>db.guarded(f.library,s,live,sync(fn)),
      read:h=>{need(h===held);return read()},
      quiescence(h){
        need(h===held);live();
        const b=s.control,g=s.rows.fence.get(b.fence),i=s.rows.inventory.get(b.inventory);
        const matches=g?.origin===p.origin;
        return json({...quiescent(),library:f.library,exclusive:true,origin:p.origin,generation,
          fence:matches?b.fence:null,inventoryDigest:matches&&i?i.inventoryDigest:null,completion:matches?b.completion:null});
      },
      advance(h,old,text,event){
        need(h===held&&read()===old&&token.op===op&&op!=="verify");
        const body=codec(text,true),item=parse(text);
        need(codec(body,false)===text&&item.key.at(-1)===(event==="resumed"?generation+1:generation));
        const entry={event,old:s.stock,body};
        s=db.advance(f.library,s,"control","stock-"+event,live,(state,n,add)=>{
          need(!n.revoked&&state.stock===entry.old);
          if(first&&state.w.genesis){
            // 控制链同时核回登记、原 W0/C0 和初次空库存。缺一项即不能取得首建资格。
            need(event==="birth"&&state.control.version===0&&state.w.version===0&&
              state.control.creation===hash(json([w.key,w.genesis,w.binding,f.dirId]))&&
              R.foundingSite(f,w,state.reg)===hash(state.reg.raw)&&!state.otherGeneration&&
              item.version===0&&!item.items.length&&!item.pending);
            n.genesis=hash(json([w.key,w.genesis,w.binding,f.dirId,indexId]));
          }
          if(writer)return;
          quiescent();
          const o=R.original(f,state);
          need(o.id===origin.id&&!n.active.length);
          if(event==="drain"){
            need(op==="drain"&&item.origin===o.id&&item.confirmation===o.confirmation&&
              ++n.generation===generation&&id(item.fence));
            n.fence=item.fence;n.inventory=n.completion=null;
            add("fence",n.fence,{origin:o.id,generation,writer:f.writer,retired:true,closed:true});
          }else if(event==="capture"){
            need(op==="capture"&&!n.inventory&&n.fence===item.fence&&state.rows.fence.get(n.fence)?.origin===o.id);
            const list=R.projection(item,part);
            inspect(profile,f.partitions,list);
            n.inventory=item.digest;
            add("inventory",n.inventory,{origin:o.id,fence:n.fence,partitions:f.partitions,folder:indexId,
              list,inventoryDigest:item.digest,generation});
            live();inspect(profile,f.partitions,list);
          }else if(event==="complete"){
            const i=state.rows.inventory.get(n.inventory),r=item.receipt;
            need(op==="complete"&&!n.completion&&n.fence===item.fence&&i?.origin===o.id&&i.fence===n.fence&&
              i.inventoryDigest===item.digest&&r.origin===o.id&&r.generation===generation&&r.inventoryDigest===item.digest&&
              r.marker===R.marker(f)&&r.marker!==o.oldMarker&&r.markerEntity===r.marker.split(":").slice(0,3).join(":")&&
              same(i.list,R.projection(item,part))&&same(item.removed,item.captured.filter(x=>x.kind!=="marker")));
            inspect(profile,f.partitions,[]);
            n.completion=r.id;
            add("completion",r.id,{...r,inventory:n.inventory});
          }
        },entry);
        need(s.stock===body);return true;
      }
    });
    const answer=require("./cleanup-inventory.cjs").execute(token,native);
    // 同库复用派生槽时可以没有新事件，仍须持互斥复比原串。
    if(op!=="verify")db.guarded(f.library,s,live,()=>true);
    return answer;
  }
  function manage(method,q){
    if(!main||!channels.has(method)){stop();throw Error("管理入口失效")}
    return call(method,q,undefined,({f,read,verify,change})=>{
      need(f.writer&&f.exclusive===true&&f.cause===method);
      if(method==="birth"){
        need(f.fresh===true&&f.permission===true&&f.noHistory===true&&R.barriers.every(n=>f.blocks[n]===null));
        const w={binding:R.bind(f)};
        if(f.genesis){
          keys(f.genesis,"request disk stamp row");
          need(f.closed&&f.genesis.stamp===f.registry&&R.uuid(f.genesis.request)&&hex(f.genesis.disk));
          w.genesis=f.genesis;
        }
        need(R.pair(f,{key:json([f.installation,f.library]),head:null,copy:null,seq:0,history:"untracked"},digest)===null);
        need(P.absent(P.path.join(f.dir,"paused-"+f.partition)));
        inspect(f.dir,f.partitions,[]);
        db.birth(f.library,w,verify,f);
        return {stage:"birth",history:"untracked"};
      }
      const old=read();
      if(method==="catalog")return catalog(f,old,verify);
      const result=change(old,"control",method,({w,control:a,rows},n,add)=>{
        need(id(f.event)&&!a.revoked);
        if(method==="revoke"){n.revoked=true;return}
        if(method==="start"){
          need(R.latest(f,old,digest)==="managed"&&R.barriers.every(k=>f.blocks[k]===null)&&id(f.actor));
          add("activity",f.event,{actor:f.actor,generation:a.generation,writer:f.writer,session:f.session,type:"start"});
          n.active.push(f.event);
          return;
        }
        if(method==="retire"){
          const l=rows.activity.get(f.lease);
          need(a.active.includes(f.lease)&&l?.actor===f.actor&&f.closed===true&&(f.unstarted===true ? f.exited===false : f.exited===true)&&l.generation===a.generation);
          add("activity",f.event,{type:"retire",...(f.unstarted?{unstarted:true}:{}),lease:f.lease,actor:f.actor,generation:a.generation});
          n.active=n.active.filter(v=>v!==f.lease);
          return;
        }
        throw Error("非受控管理动作");
      });
      return {stage:method,version:result.control.version,generation:result.control.generation};
    });
  }
  // 残留本身可以明确否决，读取目录、核归属或核前值失败不能被解释成普通残留。
  function remains(f){
    for(const part of f.partitions){
      const d=P.path.join(profile,"index-"+part), prefix="content-v1-"+part+".sqlite";
      if(!P.absent(d)){
        const identity=directory(d);
        const names=P.fs.readdirSync(d).sort();
        need(directory(d)===identity&&same(P.fs.readdirSync(d).sort(),names));
        if(names.length)return true;
      }
      if(P.fs.readdirSync(profile).some(n=>n.startsWith(prefix)))return true;
    }
    return false;
  }
  function localEvidence(q){
    return call("localEvidence",q,undefined,({f,pin,read,deny})=>{
      const probe=f.purpose==="probe";
      const ordinary=probe||f.purpose==="publish"||!main;
      need(["publish","probe","first","negative","enroll","cleared","update","found"].includes(f.purpose));
      // 仅主侧独立分类段允许询问未知前序。它不接受交接、动作、写请求或调用方自报的目的。
      if(probe)need(main&&f.writer&&q.purpose==="probe"&&q.pending===null&&!q.stop&&!f.ongoing);
      else need(q.purpose===undefined);
      const s=read(main&&(probe||f.purpose==="publish")&&q.pending===null&&!q.stop&&!f.ongoing&&f.writer!==null);
      if(s.uninitialized===true){
        need(main&&(probe||f.purpose==="publish")&&q.pending===null&&!q.stop&&!f.ongoing&&f.permission===true);
        need(R.barriers.every(k=>f.blocks[k]===null));
        need(P.absent(P.path.join(f.dir,"paused-"+f.partition)));
        need(P.absent(P.path.join(f.dir,"index-"+f.partition)));
        need(!P.fs.readdirSync(f.dir).some(n=>n.startsWith("content-v1-"+f.partition+".sqlite")));
        need(R.pair(f,{key:s.key,head:null,copy:null,seq:0,history:"untracked"},digest)===null);
        return deny({w:{history:"untracked",version:0,pending:null,head:null,copy:null}},"uninitialized");
      }
      const w=s.w,op=w.operation;
      if(!probe)need(q.pending===w.pending);
      if(!main){
        const actor=s.rows.activity.get(f.lease);
        need(f.purpose==="publish"&&!q.stop&&s.control.active.includes(f.lease)&&
          actor?.type==="start"&&actor.actor===f.actor&&actor.generation===s.control.generation);
      }
      if(q.stop){
        need(main&&stopKind(q.stop.kind)&&id(q.stop.id)&&id(q.stop.request)&&q.stop.before===f.before);
        R.question(f,q.stop.question);
      }
      if(ordinary){
        need(!q.stop);
        // 把可核实的中断和不确定写入分开。半件、错配、同值换实体仍是完整性故障。
        need(w.stage!=="pre"&&w.stage!=="landed");
        R.pair(f,w,digest);
      }
      if(s.control.revoked||(!f.permission&&f.purpose!=="negative"))return deny(s,"revoked");
      if(ordinary){
        if(w.pending!==null){
          need(probe&&op.id===w.pending);
          return deny(s,"pending-review");
        }
        if(w.stage==="birth")return deny(s,"untracked");
        if((w.stage==="finish"&&["clear","pause","first-stop","enroll"].includes(op?.kind))||
          R.barriers.some(k=>f.blocks[k]!==null)||
          ((w.stage==="settled"||op?.kind==="cleared")&&remains(f)))return deny(s,"blocked");
      }
      let route="hold",genesis;
      if(f.purpose==="found"){
        need(main&&f.writer&&!q.stop&&!probe);
        if(!w.pending&&w.stage==="birth"){
          // 缺少创世正证只拒绝此特例，仍保留原清理入口。
          try{genesis=R.founding(f,s,digest)}catch{genesis=null}
        }
      }
      if(w.pending!==null){
        need(main&&op.session===f.session&&(
          (w.stage==="block"&&q.stop?.id===op.id&&q.stop?.request===op.request&&q.stop.question===op.question)||
          (w.stage!=="block"&&op.writer===f.writer&&op.id===w.pending&&f.ongoing===op.id&&operations.get(pin)?.id===op.id)));
      }else if(ordinary){
        need(R.barriers.every(n=>f.blocks[n]===null));
        route=R.latest(f,s,digest);
        need(route!=="untracked");
      }else if(!q.stop&&f.purpose!=="negative"){
        need(f.permission===true&&!s.control.revoked&&
          (f.purpose==="first"||f.purpose==="found"||f.purpose==="enroll"||f.purpose==="cleared"||f.purpose==="update"));
        if(w.stage==="birth")R.pair(f,w,digest);
        else if(op?.kind==="first-stop"||op?.kind==="enroll"||stopKind(op?.kind)){
          need(op.session===f.session&&w.stage==="finish");
          R.pair(f,w,digest);
        }else route=R.latest(f,s,digest);
      }

      if(!probe)prior.set(pin,s);
      return {query:q,writer:f.writer,...(genesis!==undefined?{genesis}:{}),installation:f.installation,lineage:f.lineage,access:f.access,cache:f.cache,
        readers:f.permission&&!s.control.revoked?[f.installation]:[],blocks:f.blocks,...publicPoint(w)};
    });
  }
  function block(f,s,o,n,add,q){
    const w=s.w;
    need(!w.pending&&f.writer===null&&stopKind(o.kind)&&o.before===f.before&&o.session===f.session&&
      o.lineage===f.lineage&&o.cache===f.cache&&o.access===f.access&&o.key===w.key&&f.confirmed===true&&
      f.request===o.request&&id(o.request)&&id(o.id)&&id(f.confirmation)&&f.confirmation!==o.request&&
      f.cmd===(o.kind==="clear"?"clearIndex":"pauseIndex"));
    need(same(q.stop,{id:o.id,kind:o.kind,request:o.request,question:o.question,before:o.before}));
    R.question(f,o.question);
    const first=w.stage==="birth"&&!w.head&&!w.copy;
    const origin={id:o.id,cmd:f.cmd,kind:o.kind,key:w.key,dirId:f.dirId,registry:f.registry,before:f.before,
      scope:{...R.site(f),root:hash(f.root)},access:f.access,cache:f.cache,session:f.session,
      request:o.request,question:o.question,confirmation:f.confirmation,basis:first?"first":"registered",
      predecessor:w.request??null,oldMarker:w.marker??null};
    need(![...s.rows.origin.values()].some(v=>v.confirmation===f.confirmation||v.request===o.request));
    add("origin",o.id,origin);
    n.origin=origin;n.operation={...operation(o),origin:o.id};n.pending=o.id;n.stage="block";
    n.cursor=0;n.edge=null;n.intent=null;
  }
  function begin(f,s,o,n,add){
    const w=s.w,k=o.kind,p=w.operation;
    need(Object.hasOwn(R.plans,k)&&id(o.request)&&id(o.id)&&o.id!==p?.id&&o.key===w.key&&
      o.session===f.session&&o.writer===f.writer&&o.before===f.before&&o.lineage===f.lineage&&
      o.access===f.access&&o.cache===f.cache&&f.writer!==null&&f.purpose!=="publish");
    need((o.previous==null||id(o.previous))&&(o.marker==null||id(o.marker)));
    if(k!=="ordinary-binding")need(o.after==null);
    if(k!=="first-stop"&&!stopKind(k))need(o.question==null||o.question===w.origin?.question);
    let origin=null;
    if(k==="first-stop"||stopKind(k)){
      const a=R.original(f,s);
      need(w.stage==="block"&&w.pending===a.id&&p.writer===null&&o.request===a.request&&o.question===a.question&&
        a.session===o.session&&(k==="first-stop"?a.basis==="first":a.basis==="registered"&&k===a.kind));
      R.question(f,a.question);
      origin=a.id;
    }else{
      need(!w.pending&&!s.control.revoked&&f.permission===true&&R.barriers.every(n=>f.blocks[n]===null));
      if(k==="found"){
        need(main&&o.observed===0&&o.previous===null&&o.marker===null&&o.notice==="338/e5175"&&
          f.explicit===true&&f.notice===o.notice&&f.request===o.request&&R.uuid(f.decision)&&
          ["settingsRebuild","searchRebuild","createLibrary"].includes(f.entry)&&o.genesis===f.founding&&
          o.genesis===R.founding(f,s,digest)&&o.request!==w.genesis.request);
        n.grant=2;n.decision=o.request;n.proof=o.genesis;n.admission=f.registry;
        add("actions",o.request,{kind:k,decision:f.decision,entry:f.entry,session:f.session,
          notice:o.notice,before:f.before,grant:2,operation:o.id,creation:w.genesis.request,proof:o.genesis});
      }else if(k==="enroll"||k==="cleared"){
        const r=R.completion(f,s),a=w.origin;
        need(p.session===o.session&&p.origin===a.id&&r.marker===o.marker&&w.stage==="finish");
        if(k==="enroll")need(a.basis==="first"&&p.kind==="first-stop"&&!w.head&&!w.copy);
        else need(a.basis==="first"?p.kind==="enroll"&&o.previous===null:p.kind===a.kind&&o.previous===a.request);
        origin=a.id;
      }else{
        const route=R.latest(f,s,digest);
        need(o.observed===w.seq&&(k==='ordinary-binding'||o.marker===w.marker));
        if(k==="rebuild"){
          need(route==="cleared"&&f.explicit===true&&f.request===o.request&&f.notice==="338/e5175"&&
            o.notice===f.notice&&id(f.decision)&&!s.rows.actions.has(o.request)&&
            ![...s.rows.actions.values()].some(a=>a.decision===f.decision));
          n.grant=w.seq+1;n.decision=o.request;
          add("actions",o.request,{decision:f.decision,grant:n.grant,before:f.before,session:f.session,notice:f.notice});
        }else{
          need(route==="managed"&&k==="ordinary-binding"&&f.after===o.after&&f.ordinary===true);
          const after=parse(o.after);need(after.length===3&&hex(after[0])&&after[1]>parse(f.before)[1]&&hex(after[2]));
        }
      }
    }
    n.operation={...operation(o),origin,after:o.after??null};
    n.intent=hash(json(o));n.stage="begin";n.pending=o.id;n.cursor=0;n.edge=null;n.row=null;
    n.targetSeq=k==="found"?2:k==="enroll"?0:w.seq+1;
    need(Number.isSafeInteger(n.targetSeq));
  }

  function progress(f,s,x,n){
    const {op:o,stage,edge:e,cursor}=x,w=s.w,k=o.kind;
    need(o.writer===f.writer&&o.session===f.session&&w.pending===o.id&&f.ongoing===o.id&&
      w.intent===hash(json(o))&&cursor===w.cursor&&o.key===w.key);
    const initial=k==="found"&&cursor<2,plan=R.plans[k],seq=initial?1:w.targetSeq;
    if(k==="found"){
      foundCurrent(f,s,o);
      R.firstStock(f,s,true);
    }else if(k==="ordinary-binding"){
      need(o.after===f.before&&f.ordinary===true);n.binding=R.bind(f);
    }
    if(k==="found")need(w.marker&&w.targetSeq===2);
    else if(k==="rebuild"||k==="ordinary-binding"){
      need(!s.control.revoked&&f.permission===true&&R.barriers.every(key=>f.blocks[key]===null)&&
        R.marker(f,k==="ordinary-binding"&&s.rows.actions.get(w.decision)?.kind==="found")===w.marker);
      if(k==="rebuild")need(f.explicit===true&&f.request===o.request&&f.decision===s.rows.actions.get(o.request)?.decision);
    }else if(k==="cleared"||k==="enroll")R.completion(f,s);
    else R.question(f,o.question);
    if(stage==="finish"){
      need(cursor===plan.length&&!w.edge&&e===null&&(plan.length?w.stage==="sealed":w.stage==="begin"));
      const b=R.pair(f,w,digest);
      if(k!=="first-stop"&&k!=="enroll"){
        need(b&&hash(json(b))===w.row);
        n.request=b.request;
        if(k==="cleared")n.marker=b.marker;
      }
      n.stage="finish";n.pending=null;
      if(k==="found")need(R.latest(f,{...s,w:n},digest)==="managed");
      return;
    }
    need(e&&["pre","landed"].includes(stage)&&plan[cursor]===e.role+"."+e.step&&e.seq===seq);
    const packet=parse(e.data);
    need(packet.length===7&&packet[0]===1&&packet[1]===e.role&&packet[2]===w.key&&packet[3]===seq&&packet[5]===e.step);
    const positive=k==="rebuild"||k==="ordinary-binding"||k==="found"&&!initial,row=packet[4];
    if(k==="enroll")need(row===null);
    else{
      const b=parse(row);
      need(b.v===1&&b.key===w.key&&b.seq===seq&&b.id===json([w.key,seq])&&b.previous===json([w.key,seq-1])&&
        b.op===(positive?"local":k)&&same(b.scope,R.site(f))&&id(b.request));
      if(k!=="ordinary-binding")need(b.request===o.request);
      if(positive)need(b.oldMarker===w.marker&&b.grant===w.grant&&b.basis===f.before&&b.access===f.access&&b.cache===f.cache);
      if(k==="found"){
        need(b.genesis===w.proof&&b.notice===o.notice);
        if(initial)need(b.marker===w.marker);
        else need(b.origin===f.before&&b.grant===2&&b.request===w.decision);
      }
      if(k==="cleared")need(b.marker===o.marker);
    }
    const {head:h,copy:r}=R.evidenceFiles(f,w,digest,stage==="landed"?e.role:null);
    need(packet[6]===(e.step==="sealed"?h?.stamp:e.step==="adopted"?json([w.marker,json([w.key,w.grant])]):null));
    // 内层行已经是规范 JSON 字符串。终检按同一份字节比对，不能再套一层引号。
    if(w.row)need(w.row===hash(row===null?'null':row));
    n.row=hash(row===null?'null':row);
    const edge=hash(json([e.role,e.seq,e.step,e.data,e.prior]));
    if(stage==="pre"){
      need(!w.edge&&e.prior===w[e.role]&&(w.stage==="begin"||w.stage==="landed"));
      n.edge=edge;n.stage="pre";
    }else{
      need(w.edge===edge&&w.stage==="pre"&&e.prior===w[e.role]);
      const actual=e.role==="head"?h:r;
      need(actual&&actual.stamp===e.stamp&&actual.data===e.data);
      n[e.role]=actual.h;
      if(e.role==="head")n.history="tracked";
      n.cursor++;n.edge=null;n.stage=e.step==="sealed"?"sealed":"landed";
      if(n.stage==="sealed"){
        n.seq=seq;R.pair(f,n,digest);
        // 第一对只有阻断语义，不能结束或发租。下一步仍须同一原请求和同一持有。
        if(initial){n.stage="landed";n.row=null;}
      }
    }
  }
  function foundCurrent(f,s,o){
    const w=s.w,a=s.rows.actions.get(o.request);
    R.clearSite(f);
    need(main&&f.purpose==="found"&&f.explicit===true&&f.request===o.request&&f.founding===o.genesis&&
      w.proof===o.genesis&&w.decision===o.request&&w.pending===o.id&&w.operation.kind==="found"&&
      w.intent===hash(json(o))&&o.writer===f.writer&&o.session===f.session&&o.id===f.ongoing&&
      a?.operation===o.id&&a.decision===f.decision&&a.entry===f.entry&&a.proof===w.proof&&
      a.grant===w.grant&&a.notice===f.notice&&w.grant===2&&w.admission===f.registry);
    R.foundingSite(f,w,s.reg);
  }
  function localUpdate(x){
    return call("localUpdate",x,undefined,({f,pin,verify,change})=>{
      keys(x,"query op stage cursor previous edge");
      // 普通登记替换允许同一外层持有跨步。只保留原 op 引用，绝不按写者字符串重造。
      if(x.stage!=="begin"&&x.stage!=="block")need(operations.get(pin)===x.op,"操作引用不符");
      else need(!operations.has(pin));
      let prev=prior.get(pin);
      need(prev&&matches(x.previous,publicPoint(prev.w))&&Object.keys(x.previous).length===5&&
        ["block","begin","pre","landed","finish","found-marker"].includes(x.stage)&&
        x.op.key===prev.w.key&&x.op.writer===f.writer&&x.op.session===f.session);
      if(x.stage==="found-marker"){
        const o=x.op,w=prev.w,t=R.readyStock(prev);
        foundCurrent(f,prev,o);
        need(o.kind==="found"&&!w.marker&&w.stage==="begin"&&!x.cursor&&!w.cursor&&
          prev.control.version===1&&t.version===0&&!t.items.length&&x.edge.stamp===R.marker(f,true));
        const mark={kind:"marker",name:"",founding:true,parent:f.dirId,writer:f.writer,intent:o.id,
          entity:x.edge.stamp.split(":").slice(0,3).join(":"),stamp:x.edge.stamp};
        const entry={event:"found-marker",old:prev.stock,body:json({...t,version:1,items:[mark]})};
        prev=db.advance(f.library,prev,"control","stock-found-marker",verify,(s)=>{
          foundCurrent(f,s,o);need(R.marker(f,true)===mark.stamp);
        },entry);
      }
      const s=change(prev,"w",x.stage,(s,n,add)=>{
        R.bound(f,s.w,true,s.reg);
        if(["block","begin"].includes(x.stage)){
          need(x.cursor===0&&x.edge===null);
          if(x.stage==="block")block(f,s,x.op,n,add,x.query);
          else begin(f,s,x.op,n,add);
        }else if(x.stage==="found-marker"){
          foundCurrent(f,s,x.op);
          n.marker=x.edge.stamp;
          R.firstStock(f,{...s,w:n},true);
        }else progress(f,s,x,n);
      });
      if(x.stage==="begin")operations.set(pin,x.op);
      if(x.stage==="finish")operations.delete(pin);
      return {command:x,...publicPoint(s.w)};
    });
  }
  function readClear(q){
    return call("readClear",q,undefined,({f,pin,read,deny})=>{
      need(f.reviewing===true&&q.purpose==="review-clear"&&f.exclusive===true&&
        typeof f.retired==="boolean"&&typeof f.closed==="boolean");
      const s=read(),w=s.w,c=s.control;
      // 一旦首问肯定，第二问就是同笔核验。任何前值变化都不能再按首次撤权处理。
      const old=reviews.get(pin);
      if(old)need(old.checked===true&&!old.twice&&old.q!==q&&old.s.raw===s.raw&&old.s.other===s.other&&
        old.s.reg.raw===s.reg.raw,"复核前值发生变化");
      R.bound(f,w,false,s.reg);
      need(w.stage!=="pre"&&w.stage!=="landed");
      R.pair(f,w,digest);
      if(old){
        const a=R.review(f,s,digest);
        need(same(old.a,a));
        old.twice=true;
        return {query:q,writer:f.writer,previous:a.previous,survey:a.survey,registry:a.registry};
      }
      if(c.revoked||!f.permission)return deny(s,"revoked");
      if(w.stage==="birth")return deny(s,"untracked");
      if(!f.retired||!f.closed||c.active.length||R.barriers.some(k=>f.blocks[k]!==null))
        return deny(s,"blocked");
      if(w.stage!=="settled"){
        const op=w.operation;
        if(["ordinary-binding","rebuild","found","pause"].includes(op.kind)||
          (op.kind==="cleared"&&w.stage==="finish")||
          (op.kind==="first-stop"&&w.stage!=="finish"))return deny(s,"ineligible-review");
        const origin=R.original(f,s);
        if(origin.cmd!=="clearIndex"||origin.kind!=="clear"||origin.session===f.session)
          return deny(s,"ineligible-review");
        // 旧清册和收据可能属于上次清空。不得用它们结清新问题。
        if(!c.completion||s.rows.completion.get(c.completion)?.origin!==origin.id)
          return deny(s,"pending-review");
      }
      if(remains(f))return deny(s,"blocked");
      const a=R.review(f,s,digest);
      if(a.survey!==null){
        reviews.set(pin,{q,s,a,twice:false});
        witnesses.set(q,{pin,proof:a.registry});
      }
      return {query:q,writer:f.writer,previous:a.previous,survey:a.survey,registry:a.registry??null};
    });
  }
  function settleClear(x,project){
    return call("settleClear",x,project,({f,pin,verify,change})=>{
      const t=reviews.get(pin);reviews.delete(pin);
      need(f.reviewing===true&&t?.twice&&x.query===t.q&&x.stage==="settle-clear"&&x.previous===t.a.previous&&
        x.survey===t.a.survey&&x.version===t.s.w.version+1&&x.key===t.s.w.key&&x.seq===t.a.seq&&x.bytes===t.a.bytes);
      const rez=change(t.s,"w","settle-clear",(s,n)=>{
        const a=R.review(f,s,digest);
        need(same(t.a,a));verify();
        // 只允许原 guard 的同步投影。宿主不拥有删除接口，也不代做 H/R 发布。
        let result;
        projecting=true;
        try{result=plain(sync(project)(x))}finally{projecting=false}
        verify();
        keys(result,"head copy history pending version");
        need(hex(result.head)&&hex(result.copy)&&result.history==="tracked"&&result.pending===null&&result.version===x.version);
        if(a.sealed)need(result.head===n.head&&result.copy===n.copy);
        n.head=result.head;n.copy=result.copy;n.history="tracked";n.pending=null;n.stage="settled";
        n.origin=s.w.origin.id;n.seq=a.seq;n.request=a.request;n.marker=a.marker;
        delete n.operation;delete n.intent;delete n.edge;delete n.cursor;delete n.targetSeq;delete n.row;
        R.completion(f,s);
        need(json(R.pair(f,n,digest))===x.bytes);
      });
      need(R.latest(f,rez,digest)==="cleared");
      return {command:x,next:rez.raw};
    });
  }
  // 只借当前 worker 的只读权限重查。不得在 exclusive 内再次进入，也不得向工厂外借连接。
  let publishing=false;
  function publish(library,run){
    try{
      need(!main&&!busy&&!publishing&&pairing()&&id(library));
      publishing=true;
      const value=db.publish(library,sync(run));
      need(!stopped&&pairing());
      return value;
    }catch(e){stop();throw e}
    finally{publishing=false}
  }
  const denied=Object.freeze(()=>{stop();throw Error("线程无写权")});
  Object.defineProperty(authority,"stop",{value:Object.freeze(stop)});
  const methods={localEvidence,localUpdate,readClear,settleClear,registryUpdate,confirmRegistry};
  for(const [name,fun]of Object.entries(methods))
    Object.defineProperty(authority,name,{value:main||name==="localEvidence"?Object.freeze(fun):denied});
  return Object.freeze({publish:main?denied:Object.freeze(publish),orderAuthority:Object.freeze(authority),orderPairing:Object.freeze(pairing),manage:main?Object.freeze(manage):denied});
}
module.exports=Object.freeze({initialize:Object.freeze(initial),create:Object.freeze(factory)});
