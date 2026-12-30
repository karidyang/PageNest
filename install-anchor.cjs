"use strict";
const fs=require("node:fs"), path=require("node:path"), {createHash,randomUUID}=require("node:crypto");
const {DatabaseSync}=require("node:sqlite"),{isMainThread}=require("node:worker_threads");
const C=fs.constants, big={bigint:true}, json=JSON.stringify, freeze=Object.freeze;
const hash=b=>createHash("sha256").update(b).digest("hex");
const check=(v,k)=>{if(!v)throw Error(k)};
const equal=(a,b)=>json(a)===json(b);
const entity=s=>[s.dev,s.ino,s.birthtimeNs].join(":");
const stamp=s=>[entity(s),s.mode,s.uid,s.gid,s.nlink,s.size,s.ctimeNs,s.mtimeNs].join(":");
const stat=p=>fs.lstatSync(p,big);
const hex=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const uuid=s=>typeof s==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s);
const originalSchema=freeze({sha256:"c6645397283bd7af486cc6de86db6ed516aff12365f84fe45b8af59faed24b44",
  applicationId:1397248305,userVersion:4});
const products=["extract.bundle.js","recognize","dist/publish","index-worker.js","schema.sql"];
const canonical=p=>typeof p==="string"&&path.isAbsolute(p)&&p!=="/"&&path.resolve(p)===p;
const intersects=(p,q)=>p===q||p.startsWith(q+"/")||q.startsWith(p+"/");
function user(){
  check(process.platform==="darwin"&&process.arch==="arm64"&&process.umask()===0o077&&
    process.getuid()>0&&process.getgid()>0&&process.getuid()===process.geteuid()&&
    process.getgid()===process.getegid()&&Number.isInteger(C.O_NOFOLLOW)&&Number.isInteger(C.O_DIRECTORY),"用户或掩码");
}
function plain(x){
  if(x===null||typeof x==="string"||typeof x==="boolean"||Number.isSafeInteger(x))return;
  check(x&&typeof x==="object"&&!require("node:util").types.isProxy(x)&&Object.isFrozen(x)&&
    Object.getPrototypeOf(x)===(Array.isArray(x)?Array.prototype:Object.prototype),"凭据类型");
  for(const k of Reflect.ownKeys(x)){
    const d=Object.getOwnPropertyDescriptor(x,k);
    check(typeof k==="string"&&k!=="__proto__"&&k!=="then"&&Object.hasOwn(d,"value")&&
      (d.enumerable||(Array.isArray(x)&&k==="length")),"凭据字段");
    plain(d.value);
  }
}
function owned(s,dir) {
  check(s.uid===BigInt(process.getuid())&&s.gid===BigInt(process.getgid()),"属主或主组");
  check(s.birthtimeNs>0n&&s.ino>0n&&s.dev>=0n&&(s.mode&0o7777n)===(dir?0o700n:0o600n)&&
    (dir?s.isDirectory():s.isFile()&&s.nlink===1n),"私有实体");
  return s;
}
// 原生件摘要由受 codesign 保护的构建期自构建清单或受核发行锚提供，任何替换和禁加载均须中断。
function expectedNativeSHA(){
  const digest=require("./order-install.cjs").anchorSource().nativeDigest;
  if(!hex(digest))throw Error("原生模块身份不符");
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
// 正式发行锚或自构建清单核验原生模块身份；缺锚、篡改或签名异常一律拒启。
function source(role){
  const system=require("./order-install.cjs");
  const core=loadBinary();
  if(system.anchorSource().attestNative(core)!==true)throw Error("发行身份未核准");
  return role==="anchor"?system.anchorSource():system.inventorySource();
}
function directory(p,privateLeaf=true){
  check(canonical(p),"路径不规范");
  return binary.directory(p,privateLeaf);
}
function parent(p,fn,privateLeaf=true){
  const id=directory(p,privateLeaf),fd=fs.openSync(p,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
  try {
    const verify=()=>check(id===directory(p,privateLeaf)&&entity(fs.fstatSync(fd,big))===id,"父目录变化");
    verify();const out=fn(fd,verify);verify();return out;
  }finally{fs.closeSync(fd)}
}
const flush=p=>parent(p,fd=>fs.fsyncSync(fd));
function inspect(p,fn,signed=false){
  const d=path.dirname(p),id=directory(d,!signed);
  const s=stat(p);
  if(signed){
    check(s.isFile()&&s.nlink===1n&&s.size>0n&&s.birthtimeNs>0n&&s.ino>0n&&
      (s.uid===0n||s.uid===BigInt(process.getuid()))&&!(s.mode&0o7022n),"发行文件类型");
  }else owned(s,false);
  const fd=fs.openSync(p,C.O_RDONLY|C.O_NOFOLLOW);
  try{
    const verify=()=>check(stamp(fs.fstatSync(fd,big))===stamp(s)&&stamp(stat(p))===stamp(s)&&
      directory(d,!signed)===id,"打开实体变化");
    verify();const out=fn(fd,s);verify();return out;
  }finally{fs.closeSync(fd)}
}
function bytes(p){
  return inspect(p,(fd,s)=>{
    check(s.size>0n&&s.size<16384n,"登记长度");
    const b=fs.readFileSync(fd);
    check(BigInt(b.length)===s.size&&Buffer.from(String(b)).equals(b),"登记字节");
    return {body:String(b),tag:stamp(s)};
  });
}
function create(p,value){
  return parent(path.dirname(p),(unused,verify)=>{
    const fd=fs.openSync(p,C.O_WRONLY|C.O_CREAT|C.O_EXCL|C.O_NOFOLLOW,0o600);
    let id;
    try{
      id=entity(owned(fs.fstatSync(fd,big),false));verify();
      check(entity(owned(stat(p),false))===id,"创建实体变化");
      fs.writeFileSync(fd,value);fs.fsyncSync(fd);
      check(stamp(fs.fstatSync(fd,big))===stamp(owned(stat(p),false)),"写后换件");
    }finally{fs.closeSync(fd)}
    return id;
  });
}
// 签名、锚点和实际运行映像由外部受核启动层给出。普通 Node 中没有该能力，不能从相邻清单补证。
function platform(){
  const native=source("anchor");
  for(const name of ["attest","current","pinned","reserve","seal","enter","leave"])
    check(typeof native[name]==="function","缺发行锚点");
  return native;
}
function verifyRelease(r){
  const resource=r.resources;
  check(resource===path.join(__dirname,"..")&&path.join(resource,"app")===__dirname,"发行目录");
  if(r.selfBuild===true){
    check(platform().verifyRelease(r,binary)===true,"发行签名不符");
    return;
  }
  check(binary.attest()===true,"发行目录");
  const bundle=path.dirname(path.dirname(resource));
  for(const [file,role] of [[bundle,"app"],[path.join(__dirname,"dist","publish"),"publish"],
      [path.join(__dirname,"recognize"),"recognize"],[path.join(__dirname,"order-native.node"),"native"]])
    check(binary.code(file,role).accepted===true,"发行签名不符");
}
function layout(n,r) {
  user();plain(r);
  verifyRelease(r);
  check(r.packaged===true&&r.signed===true&&r.appId==="local.shiye.desktop"&&hex(r.anchor)&&
    r.uid===process.getuid()&&r.gid===process.getgid()&&n.current(r)===true,"发行锚点");
  check(canonical(r.home)&&canonical(r.support)&&r.support===path.join(r.home,"Library","Application Support")&&
    canonical(r.profile)&&canonical(r.resources)&&r.resources.endsWith(".app/Contents/Resources")&&
    Array.isArray(r.libraries)&&Array.isArray(r.oldProfiles),"系统路径");
  const base=path.join(r.support,"local.shiye.desktop.order"),root=path.join(base,"v1"),app=path.join(r.resources,"app");
  context(r,base,app);
  check(!Object.hasOwn(r,"root")&&!Object.hasOwn(r,"override"),"自选控制根");
  directory(r.support,false);const identity=directory(r.profile);
  check(identity===r.profileId&&directory(r.support,false)===r.supportId,"配置身份");
  // 发行锚不能选择另一个模式，避免旧权威按旁路初始化。
  const contract=originalSchema;
  check(!Object.hasOwn(r,"schema")&&contract.sha256===r.digests["schema.sql"],"固定模式不符");
  const stamps={};let schema;
  for(const name of products){
    const p=path.join(app,name),expected=r.digests[name];
    check(hex(expected),"清单缺项");
    stamps[name]=inspect(p,(fd,s)=>{
      if(name==="recognize"||name==="dist/publish")check((s.mode&0o7777n)===0o755n,"助手模式");
      const data=fs.readFileSync(fd);
      check(hash(data)===expected,"发行摘要 "+name);
      if(name==="schema.sql"){
        const ddl=String(data);
        check(Buffer.from(ddl).equals(data),"控制模式");
        schema=freeze({...contract,ddl});
      }
      return stamp(s);
    },true);
  }
  check(n.current(r)===true,"发行已失效");
  return {root,base,app,schema,identity,stamps};
}
function sql(db,q){return Object.values(db.prepare(q).get())[0]}
function verifyStore(db,reg,schema){
  check(sql(db,"PRAGMA application_id")===schema.applicationId&&sql(db,"PRAGMA user_version")===schema.userVersion&&
    sql(db,"PRAGMA quick_check")==="ok"&&!db.prepare("PRAGMA foreign_key_check").get(),"数据库核验");
  const defs=db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
  check(defs.map(v=>v.sql+";").join("\n")+"\n"===schema.ddl,"模式异常");
  const ids=db.prepare("SELECT id,body FROM identity").all();
  check(ids.length===1&&ids[0].id===reg.id&&ids[0].body===json(reg),"安装绑定");
}
function database(root,reg,schema,init){
  const dir=path.join(root,reg.id),p=path.join(dir,"authority.sqlite");
  const verify=()=>check(directory(root)===reg.root&&directory(dir)===reg.dir&&
    equal(fs.readdirSync(dir),["authority.sqlite"])&&entity(owned(stat(p),false))===reg.db,"控制库实体或旁件");
  verify();
  // SQLite 持有 POSIX 记录锁时不能另开关该文件。描述符见证仅限启动排他段和 SQLite 连接之外。
  const before=inspect(p,(fd,s)=>stamp(s));
  verify();
  const db=new DatabaseSync(p,{timeout:0,readOnly:!init,allowExtension:false,enableDoubleQuotedStringLiterals:false});
  try {
    check(before===stamp(owned(stat(p),false)),"控制库打开换件");
    db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY");
    check(sql(db,"PRAGMA busy_timeout")===0&&sql(db,"PRAGMA journal_mode")==="delete","控制库锁配置");
    if(init){
      db.exec("PRAGMA synchronous=EXTRA;PRAGMA fullfsync=ON");
      check(sql(db,"PRAGMA synchronous")===3&&sql(db,"PRAGMA fullfsync")===1,"刷盘配置");
      db.exec("BEGIN IMMEDIATE");
      try{
        db.exec("PRAGMA application_id="+schema.applicationId+"; PRAGMA user_version="+schema.userVersion+";"+schema.ddl);
        require("./store.cjs").bootstrap(db,reg);
        const j=p+"-journal";owned(stat(j),false);
        check(entity(owned(stat(p),false))===reg.db,"控制库写入换件");
        db.exec("COMMIT");
      }catch(e){if(db.isTransaction)db.exec("ROLLBACK");throw e}
    }else{
      db.exec("PRAGMA query_only=ON");
      check(sql(db,"PRAGMA query_only")===1,"非只读");
    }
    verifyStore(db,reg,schema);
    require("./store.cjs").verifyBootstrap(db,reg,init);
  }finally{db.close()}
  verify();
  inspect(p,(fd,s)=>{if(init)fs.fsyncSync(fd);else check(stamp(s)===before,"只读期间变化")});
  if(init)flush(dir);
}
// 锁期不打开数据库或日志。活动日志只接受本次持有者独立登记的原实体。
function observeStore(dir,reg){
  const db="authority.sqlite",journal=db+"-journal";
  const scan=()=>{
    const files=fs.readdirSync(dir).sort();
    check(entity(owned(stat(path.join(dir,db)),false))===reg.db,"控制库换件");
    if(equal(files,[db]))return null;
    check(equal(files,[db,journal]),"意外控制旁件");
    const j=entity(owned(stat(path.join(dir,journal)),false));
    check(require("./store.cjs").activeJournal(reg.id,reg.db,j)===true,"控制日志来源不明");
    return j;
  };
  check(scan()===scan()&&entity(owned(stat(dir),true))===reg.dir,"控制库旁件变化");
}
function load(r,l,pin){
  plain(pin);
  check(pin&&uuid(pin.id)&&hex(pin.digest),"无独立安装身份");
  const {root,schema}=l,entry=path.join(root,"installation");
  check(directory(l.base)===pin.base&&directory(root)===pin.root,"安装目录变化");
  const saved=bytes(entry),reg=JSON.parse(saved.body);
  check(reg.state==="ready","安装未就绪");
  check(saved.tag===pin.entry&&hash(saved.body)===pin.digest&&reg.id===pin.id&&reg.root===pin.root&&
    reg.profile===l.identity&&reg.v===1&&saved.body===json({v:1,state:"ready",root:reg.root,id:pin.id,
      profile:l.identity,dir:reg.dir,db:reg.db}),"登记失配");
  const dir=path.join(root,pin.id);
  check(equal(fs.readdirSync(root).sort(),[pin.id,"installation"].sort())&&
    directory(dir)===reg.dir&&entity(owned(stat(path.join(dir,"authority.sqlite")),false))===reg.db,"控制库变化");
  database(root,reg,schema,false);
  check(equal(saved,bytes(entry))&&directory(r.profile)===l.identity,"登记末检");
  return reg;
}
function first(n,r,l) {
  check(isMainThread&&n.pinned(r)===null,"已有安装或历史不明");
  const {base,root,schema}=l;
  check(!fs.lstatSync(base,{throwIfNoEntry:false})&&!fs.lstatSync(path.join(r.profile,"location-v2.json"),{throwIfNoEntry:false}),"已有安装根或登记");

  const id=randomUUID();
  // 即使登记文件随后丢失，独立的一次性首装凭据也不能复用。
  check(n.reserve(r,id)===true,"首装未授权");
  fs.mkdirSync(base,{mode:0o700});directory(base);parent(r.support,fd=>fs.fsyncSync(fd),false);
  fs.mkdirSync(root,{mode:0o700});flush(base);
  const rootId=directory(root),entry=path.join(root,"installation"),dir=path.join(root,id);
  const body=json({state:"initializing",root:rootId,id,profile:l.identity});
  create(entry,body);flush(root);
  const original=bytes(entry);check(original.body===body,"初始化登记变化");
  fs.mkdirSync(dir,{mode:0o700});flush(root);
  const reg={v:1,state:"ready",root:rootId,id,profile:l.identity,dir:directory(dir),
    db:create(path.join(dir,"authority.sqlite"),"")};
  flush(dir);database(root,reg,schema,true);database(root,reg,schema,false);
  const tmp=path.join(root,".ready-"+randomUUID());
  const value=json(reg);create(tmp,value);const observed=bytes(tmp);
  check(observed.body===value&&equal(original,bytes(entry))&&equal(l,layout(n,r)),"发布前变化");
  parent(root,(fd,verify)=>{
    verify();check(equal(observed,bytes(tmp))&&equal(original,bytes(entry)),"改名前变化");
    fs.renameSync(tmp,entry);fs.fsyncSync(fd);
  });
  const ready=bytes(entry);check(ready.body===value,"发布未确认");
  const pin=freeze({id,base:directory(base),root:rootId,digest:hash(value),entry:ready.tag});
  check(n.seal(r,id,pin)===true&&equal(n.pinned(r),pin),"安装凭据未确认");
  load(r,l,pin);
  return id;
}
function context(r,base,app){
  const env=process.env;
  check((!env.HOME||env.HOME===r.home)&&(!env.CFFIXED_USER_HOME||env.CFFIXED_USER_HOME===r.home)&&
    !["XDG_CONFIG_HOME","SHIYE_ORDER_ROOT","SHIYE_PROFILE","SHIYE_APP_SUPPORT","ELECTRON_USER_DATA_DIR"]
      .some(k=>Object.hasOwn(env,k)),"环境改向");
  const blocked=[r.profile,...r.libraries,...r.oldProfiles,app];
  if(process.cwd()!=="/")blocked.push(process.cwd());
  check(blocked.every(p=>canonical(p)&&!intersects(p,base)),"控制根冲突");
}
// 启动时已逐级无跟随打开并验签。只保留核准实体的戳，不缓存任何授权决定或数据库状态。
function watches(r,l,pin,reg){
  const dir=path.join(l.root,pin.id),entry=path.join(l.root,"installation");
  const files=products.map(name=>[path.join(l.app,name),l.stamps[name]]);
  files.push([path.join(l.app,"order-native.node"),loadedStamp],[entry,pin.entry]);
  const dirs=new Map();
  for(const [p,expected] of [[r.profile,l.identity],[r.support,r.supportId],[l.base,pin.base],[l.root,pin.root],
      [dir,reg.dir],[l.app],[path.join(l.app,"dist")]]){
    const id=directory(p,p!==r.support&&p!==l.app&&p!==path.join(l.app,"dist"));
    check(!expected||id===expected,"目录锚变化");
    for(let q=p;q!=="/"&&!dirs.has(q);q=path.dirname(q)){
      // 权限模型外的系统祖先由原生启动检查覆盖，热检仍核规范实路径。
      if(process.permission&&!process.permission.has("fs.read",q))break;
      const s=stat(q);
      check(s.isDirectory()&&(p!==q||entity(s)===id),"祖先实体变化");
      dirs.set(q,[s.dev,s.ino,s.birthtimeNs,s.mode,s.uid,s.gid]);
    }
  }
  return {dir,files,dirs,entries:[pin.id,"installation"].sort()};
}
function hot(n,r,l,pin,reg,w){
  user();context(r,l.base,l.app);
  check(process.getuid()===r.uid&&process.getgid()===r.gid&&n.current(r)===true,"锚点失效");
  const now=n.pinned(r);plain(now);check(equal(now,pin),"安装凭据变化");
  for(const [p,[dev,ino,birth,mode,uid,gid]] of w.dirs){
    const s=stat(p);
    check(s.dev===dev&&s.ino===ino&&s.birthtimeNs===birth&&s.mode===mode&&s.uid===uid&&s.gid===gid,"目录变化");
  }
  for(const p of [w.dir,r.profile,l.app])check(fs.realpathSync.native(p)===p,"路径变化");
  for(const [p,tag] of w.files)check(stamp(stat(p))===tag,"已核文件变化");
  check(equal(fs.readdirSync(l.root).sort(),w.entries),"安装旁件");
  observeStore(w.dir,reg);
  check(n.current(r)===true,"发行已失效");
}
let busy=false;
function run(init) {
  check(!busy,"安装重入");busy=true;
  try{
    const n=platform(),r=n.attest(),l=layout(n,r),side=isMainThread?"main":"worker";
    const hold=n.enter(r,init?"initialize":"inspect");
    check(hold&&typeof hold==="object","缺少启动排他");
    let value;
    try{
      check(equal(l,layout(n,r)),"启动身份变化");
      if(init)value=first(n,r,l);
      else{
        const pin=n.pinned(r),reg=load(r,l,pin);
        const proof=freeze({protocol:"order-commit-v1",side,installation:reg.id,root:l.root,
          profile:r.profile,identity:l.identity,entry:path.join(l.app,"index-worker.js"),
          workerSHA:r.digests["index-worker.js"],helper:r.digests["dist/publish"],command:"config-lock-v1"});
        const w=watches(r,l,pin,reg);
        hot(n,r,l,pin,reg,w);
        let stopped=false;
        value=freeze({attest(){check(!stopped,"安装证明已撤销");return proof},current(x){
          if(stopped||x!==proof||busy)return false;
          busy=true;
          try{
            hot(n,r,l,pin,reg,w);return true;
          }catch{stopped=true;return false}
          finally{busy=false}
        }});
      }
    }finally{check(n.leave(hold)===true,"启动排他释放失败")}
    check(n.current(r)===true,"启动后失效");
    return value;
  }finally{busy=false}
}
module.exports=freeze({initialize:()=>run(true),open:()=>run(false)});
