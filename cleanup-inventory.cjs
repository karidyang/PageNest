"use strict";
const fs=require("node:fs"),{join,resolve,isAbsolute,dirname,basename}=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const c=fs.constants,big={bigint:true},json=JSON.stringify,hash=x=>createHash("sha256").update(x).digest("hex");
const equal=(a,b)=>json(a)===json(b), id=x=>typeof x==="string"&&/^[a-zA-Z0-9_:-]{1,160}$/.test(x);
const need=(v,k)=>{if(!v)throw Error(k)};
const stat=p=>fs.lstatSync(p,big),missing=p=>!fs.lstatSync(p,{throwIfNoEntry:false});
const entity=s=>[s.dev,s.ino,s.birthtimeNs].join(":");
const stamp=s=>[entity(s),s.uid,s.gid,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(":");
function secure(s,dir){
  need(s.uid===BigInt(process.getuid())&&s.gid===BigInt(process.getgid())&&s.birthtimeNs>0n&&
    s.dev>=0n&&s.ino>0n&&(s.mode&0o7777n)===(dir?0o700n:0o600n)&&
    (dir?s.isDirectory():s.isFile()&&s.nlink===1n),"派生实体不安全");
  return s;
}
// 原生件摘要由受 codesign 保护的构建期自构建清单或受核发行锚提供，任何替换和禁加载均须中断。
function expectedNativeSHA(){
  const digest=require("./order-install.cjs").anchorSource().nativeDigest;
  if(typeof digest!=="string"||!/^[a-f0-9]{64}$/.test(digest))throw Error("原生模块身份不符");
  return digest;
}
let binary, loadedStamp;
function loadBinary(){
  const file=require("node:path").join(__dirname,"order-native.node");
  const requireValid=(ok)=>{if(!ok)throw Error("原生模块身份不符")};
  requireValid(process.platform==="darwin"&&process.arch==="arm64"&&!process.execArgv.includes("--no-addons")&&
    fs.realpathSync.native(file)===file);
  const info=stat(file),owner=BigInt(process.getuid());
  requireValid(info.isFile()&&info.nlink===1n&&info.size>0n&&info.size<=16777216n&&info.birthtimeNs>0n&&
    ((info.uid===owner&&info.gid===BigInt(process.getgid()))||(info.uid===0n&&info.gid===0n))&&
    (info.mode&0o7777n)===0o755n&&(!binary||loadedStamp===stamp(info)));
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const verify=()=>requireValid(stamp(info)===stamp(fs.fstatSync(fd,big))&&stamp(info)===stamp(stat(file))&&
      fs.realpathSync.native(file)===file);
    verify();requireValid(hash(fs.readFileSync(fd))===expectedNativeSHA());verify();
    if(!binary){
      const image=require("./order-native.node");
      requireValid(image.abi===8&&Object.isFrozen(image)&&typeof image.attest==="function");
      verify();loadedStamp=stamp(info);binary=image;
    }
    return binary;
  }finally{fs.closeSync(fd)}
}
// 正式配对和权限都由原守卫持有链核实。这里只认在本次同步调用内登记且只消费一次的对象。
const commands=new WeakMap();
let current;
function source(role){
  const core=loadBinary();
  if(require("./order-install.cjs").anchorSource().attestNative(core)!==true)throw Error("发行身份未核准");
  need(role==="inventory"&&current,"缺清册持有");
  return current;
}
function directory(p){
  need(isAbsolute(p)&&resolve(p)===p&&p!=="/","目录非规范");
  return binary.directory(p,true);
}
function relative(dir,df,fd,name,expected,verify,action){
  const h=binary.openDir(dir,df);
  try{
    verify();
    need(binary.verifyHeld(h,df,fd,name,expected)===true,"原生实体核验");
    // 持有物理目录还不够。不可逆动作前再占权威写序并比对完整前值，落点确认另行提交。
    current.effect(()=>{verify();need(action(h)===true,"原生处置未确认");return true});
  }finally{need(binary.release(h)===true,"原生退持失败")}
}
function folder(dir,fn){
  const before=directory(dir),fd=fs.openSync(dir,c.O_DIRECTORY|c.O_RDONLY|c.O_NOFOLLOW);
  try{
    const check=()=>need(directory(dir)===before&&entity(secure(fs.fstatSync(fd,big),true))===before,"目录失配");
    check();const out=fn(fd,check);check();return out;
  }finally{fs.closeSync(fd)}
}
function verifyFile(p,body){
  const first=secure(stat(p),false);
  const fd=fs.openSync(p,c.O_RDONLY|c.O_NOFOLLOW);
  try{
    const check=()=>need(stamp(first)===stamp(secure(fs.fstatSync(fd,big),false))&&
      stamp(first)===stamp(secure(stat(p),false)),"实体换件");
    check();
    if(body!==undefined)need(first.size===BigInt(Buffer.byteLength(body))&&fs.readFileSync(fd).equals(Buffer.from(body)),"票据不符");
    check();return {entity:entity(first),stamp:stamp(first)};
  }finally{fs.closeSync(fd)}
}
const slots=["cache","legacy"],types=["parse","excerpt"],tails=["","-journal","-wal","-shm"];
const fixed=slots;
const instanceId=x=>typeof x==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x);
const tempKind=x=>types.includes(x)||types.some(t=>x===t+".pending");
function token(row){return json([row.kind,row.instance??null])}
function flat(x){
  return x&&typeof x==="object"&&!require("node:util").types.isProxy(x)&&Object.getPrototypeOf(x)===Object.prototype&&
    Object.isFrozen(x)&&Reflect.ownKeys(x).every(k=>{
      const d=Object.getOwnPropertyDescriptor(x,k);
      return typeof k==="string"&&d.enumerable&&Object.hasOwn(d,"value")&&
        (typeof d.value==="string"||Number.isSafeInteger(d.value));
    });
}
const random=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.[a-zA-Z0-9]{1,12}$/;
function names(p,k,file,instance){
  if(tempKind(k)){
    need(instanceId(instance),"无临时实例");
    if(types.includes(k)){
      need(random.test(file)&&file.startsWith(instance+"."),"临时名");
      return [p.index,file];
    }
    return [p.index,k.split(".")[0]+"."+instance+".pending"];
  }
  need(instance===undefined,"多余实例");
  if(k==="marker")return [p.profile,"paused-"+p.partition];
  need(slots.includes(k),"派生槽");
  return k==="cache"?[p.index,"content.sqlite"]:[p.profile,"content-v1-"+p.partition+".sqlite"];
}
function freeze(o){
  if(o&&typeof o==="object"){for(const x of Object.values(o))freeze(x);Object.freeze(o)}
  return o;
}
function decode(raw){
  need(typeof raw==="string"&&raw.length<1048576,"库存缺失");
  const a=JSON.parse(raw);need(json(a)===raw,"库存编码");return a;
}
let busy=false;
// 入口只接主程序私有上下文。独立宿主必须比对完整原串、控制代和当前排他持有后才能推进。
function run(scope,op,work){
  need(!busy&&scope&&typeof scope==="object"&&Object.isFrozen(scope),"非本次职责或重入");
  busy=true;
  try{
    need(process.platform==="darwin"&&process.getuid()>0&&process.getgid()>0&&process.umask()===0o077&&
      process.getuid()===process.geteuid()&&process.getgid()===process.getegid()&&Number.isInteger(c.O_NOFOLLOW),"用户状态");
    const native=source("inventory");
    const held=native.acquire(scope,op);
    need(held&&typeof held==="object","无独占持有");
    try{
      const p=decode(native.site(held));
      need(p.partition===require("./records.cjs").part(p.root,p.library,p.instance)&&[p.installation,p.library,p.lineage,p.cache].every(id)&&
        p.profile!==p.root&&!p.profile.startsWith(p.root+"/")&&!p.root.startsWith(p.profile+"/")&&
        p.profileId!==p.entity&&p.indexId!==p.entity&&p.index===join(p.profile,"index-"+p.partition)&&Number.isSafeInteger(p.generation)&&p.generation>=0,"分区失配");
      const key=[p.installation,p.library,hash(p.root),p.entity,p.profileId,p.indexId,p.partition,p.lineage,p.cache,p.generation];
      function check(){
        need(native.live(held,scope,op)===true&&native.site(held)===json(p)&&
          directory(p.profile)===p.profileId&&directory(p.index)===p.indexId&&directory(p.root)===p.entity,"清理持有失效");
      }
      check();
      let raw=native.read(held),s;
      if(raw===null){
        need(op==="birth"&&p.newGeneration===true,"缺库存历史");
        s={v:1,key,version:-1,phase:"open",items:[],removed:[],pending:null};
      }else{
        s=decode(raw);
        need(s.v===1&&equal(s.key,key)&&Number.isSafeInteger(s.version)&&s.version>=0&&
          Array.isArray(s.items)&&Array.isArray(s.removed)&&(op!=="birth"||s.phase==="complete"),"清册代际失配");
      }
      function write(event){
        // 写方故障也不得改写新顺序。独立端还要在同一事务对完整原串及关联栅栏做条件写。
        if(s.origin)clear();
        check();need(Number.isSafeInteger(++s.version),"库存版本");
        const body=json(s);
        need(native.advance(held,raw,body,event)===true&&native.read(held)===body,"清册未核回");
        raw=body;check();
      }
      function clear(){
        check();
        const proof=decode(native.quiescence(held));
        need(p.confirmed===true&&p.accepting===false&&id(p.origin)&&id(p.confirmation)&&p.origin!==p.confirmation&&
          p.writer===null&&proof.exclusive===true&&proof.admissionClosed===true&&
          proof.library===p.library&&proof.origin===p.origin&&proof.generation===p.generation&&
          proof.handles===0&&proof.transactions===0&&proof.jobs===0&&proof.writers===0&&
          proof.closed===true&&proof.exited===true,"写方未排空");
        // 栅栏、库存与完成凭据必须与权威职责的当前代同时成立，旧快照不能跨代使用。
        const prior=decode(raw);
        need(proof.fence===(prior.fence??prior.previous?.fence??null)&&proof.inventoryDigest===(prior.digest??prior.previous?.inventoryDigest??null)&&
          proof.completion===(prior.receipt?.id??prior.previous?.id??null),"权威栅栏失配");
        if(s.activation)need(s.activation.origin===p.origin&&s.activation.confirmation===p.confirmation&&
          s.activation.binding===p.binding&&s.activation.generation===p.generation,"新确认不符");
        if(s.origin)need(s.origin===p.origin&&s.confirmation===p.confirmation&&s.binding===p.binding,"停建已换代");
      }
      function valid(){
        need(s.pending===null&&s.phase!=="blocked","清理未确认");
        need(new Set(s.items.map(token)).size===s.items.length&&
          new Set(s.items.map(x=>x.entity)).size===s.items.length,"库存重复");
        for(const x of s.items){
          const [dir,name]=names(p,x.kind,x.name,x.instance);
          need(x.name===name&&x.parent===directory(dir)&&id(x.writer)&&id(x.entity)&&id(x.intent),"库存行异常");
        }
      }
      // 不认识的项不能靠前缀认领。不扫描其它库，只比本分区固定命名空间及本分区目录。
      function scan(list,marker){
        const expected=new Map();
        for(const x of list){
          const [dir,name]=names(p,x.kind,x.name,x.instance),f=join(dir,name);
          need(!expected.has(f)&&x.parent===directory(dir),"清册目录失配");
          expected.set(f,x);
        }
        const managed=()=>[
          ...fs.readdirSync(p.index).map(n=>join(p.index,n)),
          ...fs.readdirSync(p.profile).filter(n=>["content-v1-"+p.partition,"paused-"+p.partition,
            "index-"+p.partition,".paused-"+p.partition].some(a=>n.startsWith(a))&&n!=="index-"+p.partition)
            .map(n=>join(p.profile,n))
        ].sort();
        const first=managed(),unknown=first.filter(x=>!expected.has(x));
        if(unknown.length||first.length!==expected.size){
          s.residual={unknown:unknown.map(x=>hash(basename(x))),missing:[...expected.keys()].filter(x=>!first.includes(x)).map(x=>hash(basename(x)))};
          throw Error("清册外残留或缺件");
        }
        const found=[];
        for(const [f,x] of expected){
          let body;
          // 首建保护件只参与核验。真实停建完成时仍须由完整清理链另写新件。
          if(x.kind==="marker")body=x.founding===true?"found-v1":marker||x.initial?"paused":"clearing";
          if(x.kind.endsWith(".pending")){
            const file=list.find(y=>y.kind===x.kind.split(".")[0]&&y.instance===x.instance&&y.writer===x.writer);
            need(file,"临时件未配对");body=json({name:file.name,id:file.entity,instance:file.instance});
          }
          const actual=verifyFile(f,body);
          need(x.entity===actual.entity&&(!x.stamp||x.stamp===actual.stamp),"登记实体已变");
          found.push({...x,stamp:actual.stamp});
        }
        for(const x of list)if(types.includes(x.kind))
          need(list.some(t=>t.kind===x.kind+".pending"&&t.instance===x.instance),"临时票缺失");
        need(equal(first,managed()),"盘点期间变化");check();
        return found.sort((a,b)=>token(a)<token(b)?-1:token(a)>token(b)?1:0);
      }
      function add(kind,name,body,instance){
        valid();need(s.phase==="open"&&id(p.writer)&&p.confirmed===false&&p.accepting===true&&!s.activation&&!s.items.some(x=>x.kind===kind&&x.instance===instance),"创建未授权");
        const [dir,file]=names(p,kind,name,instance),f=join(dir,file);
        need(missing(f),"目标已存在");
        const intent=randomUUID(),parent=directory(dir);
        s.pending={kind,name:file,parent,writer:p.writer,intent,...(instance?{instance}:{})};write("intent");
        folder(dir,(df,verify)=>{
          const fd=fs.openSync(f,c.O_RDWR|c.O_NOFOLLOW|c.O_CREAT|c.O_EXCL,0o600);
          try {
            const initial=secure(fs.fstatSync(fd,big),false);
            need(initial.size===0n&&stamp(initial)===stamp(secure(stat(f),false)),"新件不空");
            fs.fsyncSync(fd);fs.fsyncSync(df);
            const x={...s.pending,entity:entity(initial)};
            s.items.push(x);s.pending={...x,registered:true};write("registered");
            check();verify();need(stamp(secure(stat(f),false))===stamp(secure(fs.fstatSync(fd,big),false)),"写前换件");
            if(body!==undefined)fs.writeFileSync(fd,body);
            fs.fsyncSync(fd);verify();
            need(entity(secure(stat(f),false))===x.entity&&stamp(stat(f))===stamp(fs.fstatSync(fd,big)),"写后换件");
          }finally{fs.closeSync(fd)}
          fs.fsyncSync(df);
        });
        const current=verifyFile(f,body);
        need(s.pending.entity===current.entity,"关闭后换件");
        s.pending=null;write("created");return current.entity;
      }
      const api={p,s,valid,clear,scan,write,check,add,held,native,
        transition(next){
          clear();check();
          const value=json(next);
          need(Number.isSafeInteger(next.version)&&next.version===s.version+1&&
            native.advance(held,raw,value,"resumed")===true&&native.read(held)===value,"换代未确认");
          raw=value;check();
        }};
      try{
        const value=work(api);
        check();need(native.read(held)===raw,"库存末检失配");return freeze(value);
      }catch(e){
        // 证据已落而物理动作尚未确认时，保留原意图。冷开不得按少一件推断已删除。
        if(["capture","remove","complete"].includes(op)&&s.phase!=="complete"&&
          !s.pending&&s.origin&&s.phase!=="blocked"&&native.read(held)===raw){
          // 只有原权威状态仍成立，才能记录现场残留。不得以旧栅栏覆盖并发撤权或另一笔清理。
          try{clear()}catch{throw e}
          const residual=s.residual;
          s=decode(raw);s.phase="blocked";s.reason=hash(String(e.message));
          if(residual)s.residual=residual;
          write("blocked");
        }
        throw e;
      }
    }finally{need(native.release(held)===true,"清理退持失败")}
  }finally{busy=false}
}
function birth(scope){return run(scope,"birth",({p,s,scan,write,valid})=>{
  need(id(p.writer)&&p.confirmed===false&&p.accepting===true,"无创建者");
  if(s.phase==="complete"){
    // 新授权下的写入仍须保留旧停建件。旧回执只核原实体，不能免除下一次确认。
    valid();need(!available(s,p).length&&s.receipt.id===p.prior,"缺新活动前序");
    scan([s.marker],true);
    const {receipt,marker,version,key}=s;
    for(const k of Object.keys(s))delete s[k];
    Object.assign(s,{v:1,key,version,phase:"open",items:[],removed:[],pending:null,previous:receipt,marker});
  }else{
    if(p.initialMarker){
      const name="paused-"+p.partition,x=verifyFile(join(p.profile,name),"paused");
      need(p.initialMarker===x.stamp,"迁址停建标记不符");
      s.items.push({kind:"marker",name,initial:true,parent:p.profileId,writer:p.writer,intent:randomUUID(),...x});
    }
    scan(s.items,false);
  }
  write("birth");return s.version;
})}
function create(scope,kind){
  need(fixed.includes(kind)||kind==="marker","非固定派生槽");
  return run(scope,"create",({add,p,s,valid,check})=>{
    valid();
    const row=s.items.find(x=>x.kind===kind);
    if(slots.includes(kind)){
      const [dir,name]=names(p,kind),file=join(dir,name);
      // SQLite 在 DELETE 事务中自行创建和删除日志。静止重开只核主件，拒绝消费意外旁件。
      need(tails.slice(1).every(t=>missing(file+t)),"派生库有未核日志");
      if(row){
        need(s.phase==="open"&&!s.activation&&id(p.writer)&&p.accepting===true&&p.confirmed===false&&
          row.parent===directory(dir)&&entity(secure(stat(file),false))===row.entity,"派生槽不符");
        check();return row.entity;
      }
    }
    return add(kind,null,kind==="marker"?"clearing":undefined);
  });
}
function temporary(scope,kind,extension,bytes){
  need(types.includes(kind)&&typeof extension==="string"&&/^[a-zA-Z0-9]{1,12}$/.test(extension)&&Buffer.isBuffer(bytes),"临时件参数");
  return run(scope,"temporary",({add,p,s,check,write})=>{
    const instance=randomUUID(),name=instance+"."+extension;
    // 同代可以有多个在用临时件，正文和票必须同属一个实例。
    const id=add(kind,name,undefined,instance),body=json({name,id,instance});
    const ticketEntity=add(kind+".pending",null,body,instance);
    const f=join(p.index,name);
    s.pending={kind,name,instance,entity:id};write("temporary-write");
    const fd=fs.openSync(f,c.O_WRONLY|c.O_NOFOLLOW);
    try{
      check();const st=secure(fs.fstatSync(fd,big),false);
      need(entity(st)===id&&st.size===0n&&stamp(st)===stamp(secure(stat(f),false)),"临时件换件");
      fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);
      need(stamp(fs.fstatSync(fd,big))===stamp(secure(stat(f),false)),"临时件写后变化");
    }finally{fs.closeSync(fd)}
    const rows=s.items.filter(x=>x.instance===instance);
    for(const x of rows){
      const actual=verifyFile(join(p.index,x.name),x.kind===kind?undefined:body);
      need(actual.entity===x.entity,"实例写后变化");x.stamp=actual.stamp;
    }
    s.pending=null;write("temporary-ready");
    return {kind,instance,name,id,ticket:rows[1].name,ticketEntity,generation:p.generation};
  });
}
function retireTemporary(scope,ref){
  need(flat(ref)&&instanceId(ref.instance)&&types.includes(ref.kind),"实例凭据");
  return run(scope,"retireTemporary",({p,s,valid,check,write,native,held})=>{
    valid();
    const pair=s.items.filter(x=>x.instance===ref.instance),[file,ticket]=pair;
    need(s.phase==="open"&&!s.activation&&p.accepting===true&&p.confirmed===false&&pair.length===2&&
      pair.every(x=>x.writer===p.writer)&&file.kind===ref.kind&&ticket.kind===ref.kind+".pending"&&
      ref.id===file.entity&&ref.name===file.name&&ref.ticket===ticket.name&&ref.ticketEntity===ticket.entity&&
      ref.generation===p.generation,"实例不符");
    const retired=()=>{
      check();need(native.releasable(held,ref.instance,file.entity)===true,"临时件尚在用");
    };
    retired();
    const body=json({name:file.name,id:file.entity,instance:file.instance});
    for(const x of pair)need(verifyFile(join(p.index,x.name),x===file?undefined:body).stamp===x.stamp,"实例已变");
    s.pending={retiring:ref.instance,items:pair.map(x=>x.entity)};write("retiring");
    folder(p.index,(df,verify)=>{
      for(const x of pair){
        const path=join(p.index,x.name),fd=fs.openSync(path,c.O_RDONLY|c.O_NOFOLLOW);
        try{
          verify();relative(p.index,df,fd,x.name,x.stamp,retired,h=>binary.unlinkHeld(h,df,fd,x.name,x.stamp));
          need(fs.fstatSync(fd,big).nlink===0n&&missing(path),"退件未确认");
          fs.fsyncSync(df);verify();
        }finally{fs.closeSync(fd)}
      }
    });
    retired();need(pair.every(x=>missing(join(p.index,x.name))),"退件重现");
    s.items=s.items.filter(x=>x.instance!==ref.instance);s.pending=null;write("retired");
    return true;
  });
}
function drain(scope){return run(scope,"drain",({p,s,valid,clear,write})=>{
  valid();need(!s.previous&&s.phase==="open"&&/^[a-f0-9]{64}$/.test(p.binding),"排空阶段");clear();
  s.origin=p.origin;s.confirmation=p.confirmation;s.binding=p.binding;s.fence=randomUUID();s.phase="drained";
  clear();write("drain");clear();return {origin:s.origin,fence:s.fence,generation:p.generation};
})}
const digest=s=>hash(json([s.key,s.origin,s.confirmation,s.binding,s.fence,s.captured]));
function capture(scope){return run(scope,"capture",({s,valid,clear,scan,write})=>{
  valid();clear();need(s.phase==="drained","清册阶段");
  s.captured=scan(s.items,false);
  need(equal(s.captured,scan(s.captured,false)),"双向清册变化");
  s.digest=digest(s);s.phase="captured";clear();write("capture");
  return {origin:s.origin,fence:s.fence,inventoryDigest:s.digest,items:s.captured};
})}
function available(s,p){
  need(s.digest===digest(s)&&id(s.fence)&&s.captured.length===s.items.length&&s.origin===p.origin,"库存不完整");
  need(s.items.every(x=>s.captured.some(y=>x.intent===y.intent&&x.kind===y.kind&&x.entity===y.entity&&
    x.name===y.name&&x.instance===y.instance&&x.parent===y.parent&&x.writer===y.writer)),"清册归属变化");
  const files=s.captured.filter(x=>x.kind!=="marker");
  need(equal(s.removed,files.slice(0,s.removed.length)),"删除凭据不连续");
  return files.slice(s.removed.length);
}
function remove(scope){return run(scope,"remove",({p,s,valid,clear,write,check})=>{
  valid();clear();need(["captured","removing"].includes(s.phase),"删除阶段");
  const remaining=available(s,p),x=remaining[0];
  need(x,"无可删除项");
  const marker=s.captured.filter(y=>y.kind==="marker");
  // 任何一项不符都先停止本次删除，包括其余尚未轮到的文件。
  const before=[...remaining,...marker];
  verifyRemaining(p,before,check);
  const [dir,name]=names(p,x.kind,x.name,x.instance),f=join(dir,name);
  s.pending={deleting:x.intent,entity:x.entity};write("deleting");
  folder(dir,(df,verify)=>{
    const fd=fs.openSync(f,c.O_RDONLY|c.O_NOFOLLOW);
    try{
      clear();verify();
      need(stamp(secure(fs.fstatSync(fd,big),false))===x.stamp&&stamp(secure(stat(f),false))===x.stamp,"删除前换件");
      // 按名 unlink 前仍有竞入窗口，必须由受核宿主在同一父目录与原句柄排他下完成。
      relative(dir,df,fd,name,x.stamp,clear,h=>binary.unlinkHeld(h,df,fd,name,x.stamp));
      const gone=fs.fstatSync(fd,big);
      need(gone.nlink===0n&&entity(gone)===x.entity&&missing(f),"删后实体不符");
      fs.fsyncSync(df);verify();
    }finally{fs.closeSync(fd)}
  });
  clear();need(missing(f),"删后重现");
  s.removed.push(x);s.pending=null;s.phase="removing";write("removed");
  return {remaining:remaining.length-1,removed:x.kind};
})}
// 两件临时票按冻结目录逐项处置。中途一侧已删，不能再依据孤票重构归属。
function verifyRemaining(p,list,check){
  const index=[],profile=[];
  for(const x of list){
    const [dir,name]=names(p,x.kind,x.name,x.instance),f=join(dir,name);
    need(directory(dir)===x.parent&&verifyFile(f).stamp===x.stamp,"删除前换件");
    (dir===p.index?index:profile).push(name);
  }
  need(equal(fs.readdirSync(p.index).sort(),index.sort()),"分区有新残留");
  const entries=fs.readdirSync(p.profile).filter(n=>["content-v1-"+p.partition,"paused-"+p.partition,
    "index-"+p.partition,".paused-"+p.partition].some(a=>n.startsWith(a))&&n!=="index-"+p.partition);
  need(equal(entries.sort(),profile.sort()),"旧分区有新残留");check();
}
function complete(scope){return run(scope,"complete",({p,s,clear,valid,scan,write,check})=>{
  valid();clear();
  need(["captured","removing"].includes(s.phase)&&available(s,p).length===0,"清理未完");
  const previous=s.captured.filter(x=>x.kind==="marker");
  verifyRemaining(p,previous,check);
  const marker="paused-"+p.partition,tmp=".paused-"+p.partition+"-"+randomUUID();
  const source=join(p.profile,tmp),dest=join(p.profile,marker);
  s.pending={marker:tmp,intent:randomUUID(),parent:p.profileId};write("marker-intent");
  folder(p.profile,(df,verify)=>{
    const fd=fs.openSync(source,c.O_RDWR|c.O_CREAT|c.O_EXCL|c.O_NOFOLLOW,0o600);
    try{
      const initial=secure(fs.fstatSync(fd,big),false);
      need(initial.size===0n&&stamp(secure(stat(source),false))===stamp(initial),"停建件创建异常");
      fs.fsyncSync(fd);fs.fsyncSync(df);
      s.pending.entity=entity(initial);write("marker-registered");
      clear();verify();
      need(stamp(secure(stat(source),false))===stamp(fs.fstatSync(fd,big)),"停建件换件");
      fs.writeFileSync(fd,"paused");fs.fsyncSync(fd);
      const written=secure(fs.fstatSync(fd,big),false);
      need(stamp(written)===stamp(secure(stat(source),false))&&entity(written)!==previous[0]?.entity,"新停建件无效");
      if(previous.length)need(verifyFile(dest).stamp===previous[0].stamp,"旧停建件变化");
      else need(missing(dest),"停建件竞入");
      clear();verify();
      relative(p.profile,df,fd,tmp,stamp(written),clear,h=>
        binary.publishHeld(h,df,fd,tmp,marker,stamp(written),previous[0]?.stamp??null));
      fs.fsyncSync(df);verify();
      need(missing(source)&&entity(secure(stat(dest),false))===entity(written),"停建落点不符");
    }finally{fs.closeSync(fd)}
  });
  const landed=verifyFile(dest,"paused");
  need(landed.entity===s.pending.entity,"停建实体变化");
  s.marker={kind:"marker",name:marker,entity:landed.entity,stamp:landed.stamp,parent:p.profileId,
    writer:s.origin,intent:s.pending.intent};
  scan([s.marker],true);clear();
  s.receipt={id:randomUUID(),origin:s.origin,fence:s.fence,inventoryDigest:s.digest,markerEntity:landed.entity,
    marker:landed.stamp,generation:p.generation,removed:hash(json(s.removed))};
  need(s.receipt.id!==s.confirmation,"完成凭据重复");
  s.phase="complete";s.pending=null;write("complete");scan([s.marker],true);clear();
  return s.receipt;
})}
function previousReceipt({s,p,valid,clear,scan},receipt){
  need(flat(receipt),"凭据类型");
  valid();clear();
  need(s.phase==="complete"&&equal(receipt,s.receipt)&&!available(s,p).length&&receipt.origin===s.origin&&
    receipt.fence===s.fence&&receipt.inventoryDigest===s.digest&&receipt.markerEntity===s.marker.entity&&
    receipt.marker===s.marker.stamp&&receipt.generation===p.generation&&receipt.removed===hash(json(s.removed)),"完成凭据失配");
  scan([s.marker],true);clear();return true;
}
function verify(scope,receipt){return run(scope,"verify",api=>api.native.effect(()=>previousReceipt(api,receipt)))}
// 原完成凭据只证明上代已停。必须另有新确认，并在原停建件仍在位时登记转代意图。
function resumeFromPaused(scope,receipt){
  return run(scope,"resumeFromPaused",api=>{
    const {s,p,clear,write,transition,scan}=api;
    if(s.previous){
      api.valid();clear();
      need(flat(receipt)&&s.phase==="open"&&equal(s.previous,receipt)&&receipt.id===p.prior&&
        s.marker.stamp===receipt.marker&&s.marker.entity===receipt.markerEntity,"上一代不符");
      scan([...s.items,s.marker],true);
    }else previousReceipt(api,receipt);
    const next=p.next;
    need(next&&next.authorized===true&&next.confirmed===true&&next.prior===receipt.id&&
      Number.isSafeInteger(next.generation)&&next.generation===p.generation+1&&
      id(next.origin)&&id(next.confirmation)&&/^[0-9a-f]{64}$/.test(next.binding)&&
      new Set([p.origin,p.confirmation,receipt.id,next.origin,next.confirmation]).size===5,"缺少新代明确确认");
    const intent=randomUUID(),marker=s.marker.name,tmp=".paused-"+p.partition+"-"+intent;
    const src=join(p.profile,tmp),dest=join(p.profile,marker),previous=s.marker;
    s.pending={marker:tmp,intent,parent:p.profileId,prior:previous.stamp,next};
    s.phase="transition";write("resume-intent");
    folder(p.profile,(df,verify)=>{
      const fd=fs.openSync(src,c.O_RDWR|c.O_NOFOLLOW|c.O_CREAT|c.O_EXCL,0o600);
      try{
        const initial=secure(fs.fstatSync(fd,big),false);
        need(initial.size===0n&&stamp(initial)===stamp(secure(stat(src),false)),"转代空件");
        fs.fsyncSync(fd);fs.fsyncSync(df);
        s.pending.entity=entity(initial);write("resume-registered");clear();verify();
        need(stamp(initial)===stamp(secure(stat(src),false)),"转代换件");
        fs.writeFileSync(fd,"clearing");fs.fsyncSync(fd);
        const written=stamp(secure(fs.fstatSync(fd,big),false));
        need(verifyFile(dest,"paused").stamp===previous.stamp,"原标记变化");
        relative(p.profile,df,fd,tmp,written,clear,h=>binary.publishHeld(h,df,fd,tmp,marker,written,previous.stamp));
        fs.fsyncSync(df);verify();
      }finally{fs.closeSync(fd)}
    });
    const actual=verifyFile(dest,"clearing");
    need(actual.entity===s.pending.entity&&actual.entity!==previous.entity&&missing(src),"转代未确认");
    const row={kind:"marker",name:marker,parent:p.profileId,writer:next.origin,intent,...actual};
    const carried=s.previous?s.items:[];
    scan([...carried,row],false);clear();
    const key=[...s.key.slice(0,-1),next.generation];
    transition({v:1,key,version:s.version+1,phase:"open",activation:next,items:[...carried,row],removed:[],pending:null});
    return {generation:next.generation,previous:receipt.id,marker:actual.stamp};
  });
}
const actions={birth,create,temporary,retireTemporary,drain,capture,remove,complete,verify,resumeFromPaused};
function execute(token,transaction){
  const claim=commands.get(token);
  need(claim&&!current&&claim.op===token.op,"不是原清册动作");
  commands.delete(token);
  current=transaction;
  try{return actions[claim.op](token,...claim.args)}finally{current=undefined}
}
const api={execute};
for(const op of Object.keys(actions))api[op]=(scope,...args)=>{
  need(!current&&!busy&&Object.isFrozen(scope),"清册禁止重入");
  const token=Object.freeze({op,id:randomUUID()});
  commands.set(token,{op,args});
  try{return require("./guard").manageOrder(scope,"catalog",token)}
  finally{commands.delete(token)}
};
module.exports=Object.freeze(api);
