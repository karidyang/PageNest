"use strict";
const fs=require("node:fs"), path=require("node:path"), {createHash}=require("node:crypto");
const {types}=require("node:util");
const json=JSON.stringify, hash=x=>createHash("sha256").update(x).digest("hex");
const need=(ok,reason="拒绝不完整证明")=>{if(!ok)throw Error(reason)};
const same=(a,b)=>json(a)===json(b);
const hex=x=>typeof x==="string"&&/^[0-9a-f]{64}$/.test(x);
const id=x=>typeof x==="string"&&/^[a-zA-Z0-9_:-]{1,160}$/.test(x);
function parse(s){
  need(typeof s==="string"&&s.length<=1048576);
  let data;try{data=JSON.parse(s)}catch{throw Error("控制记录格式异常")}
  need(json(data)===s);
  return data;
}
// 冻结不能排除访问器与代理。未检查前不解引用，不用 Promise 同化返回值。
function plain(o,depth=0){
  need(depth<16);
  if(o===null||["string","boolean","undefined"].includes(typeof o)||Number.isSafeInteger(o))return o;
  need(typeof o==="object"&&!types.isProxy(o)&&Object.isFrozen(o));
  const array=Array.isArray(o);
  need(Object.getPrototypeOf(o)===(array?Array.prototype:Object.prototype));
  need(!("then"in o));
  for(const k of Reflect.ownKeys(o)){
    const d=Object.getOwnPropertyDescriptor(o,k);
    need(typeof k==="string"&&k!=="__proto__"&&Object.hasOwn(d,"value")&&(d.enumerable||(array&&k==="length")));
    plain(d.value,depth+1);
  }
  return o;
}
function sync(f){need(typeof f==="function"&&!types.isProxy(f)&&!types.isAsyncFunction(f)&&!types.isGeneratorFunction(f));return f}
function freeze(o){if(o&&typeof o==="object"){for(const v of Object.values(o))freeze(v);Object.freeze(o)}return o}
const F=fs.constants,big={bigint:true};
const entity=s=>[s.dev,s.ino,s.birthtimeNs].join(":");
const stamp=s=>[entity(s),s.uid,s.gid,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(":");
function user(){
  need(process.platform==="darwin"&&process.getuid()>0&&process.getgid()>0&&process.geteuid()===process.getuid()&&process.getegid()===process.getgid()&&process.umask()===0o077,"用户或掩码不符");
}
const stat=p=>fs.lstatSync(p,big);
function check(s,folder){
  user();
  need(s.uid===BigInt(process.getuid())&&s.gid===BigInt(process.getgid())&&s.birthtimeNs>0n&&s.ino>0n);
  need(folder?s.isDirectory()&&(s.mode&0o7777n)===0o700n:s.isFile()&&s.nlink===1n&&(s.mode&0o7777n)===0o600n,"类型、链接或权限不符");
  return s;
}
function absent(p){
  try{stat(p);return false}catch(e){if(e.code==="ENOENT")return true;throw e}
}
// 临时根及应用私有树以上的系统祖先可以属 root，不能把共享可写祖先当私有目录。
function directory(p){
  need(path.isAbsolute(p)&&p!=="/"&&path.resolve(p)===p&&fs.realpathSync.native(p)===p);
  let leaf,inside=false;
  for(let pos=1;pos<=p.length;pos++){
    if(pos!==p.length&&p[pos]!=="/")continue;
    const x=p.slice(0,pos);
    // 系统祖先由注入方逐级查验；规范路径还须经内核完整解析。不能跳过私有根自身。
    if(!inside&&x!==p&&process.permission&&!process.permission.has("fs.read",x))continue;
    inside=true;
    const s=stat(x);
    if(x===p)leaf=s;
    need(s.isDirectory()&&(s.uid===0n||s.uid===BigInt(process.getuid()))&&
      (!(s.mode&0o022n)||(x==="/private/tmp"&&s.uid===0n&&!!(s.mode&0o1000n))));
  }
  return entity(check(leaf,true));
}
function handle(p,dir,fn){
  const prior=check(stat(p),dir);
  const fd=fs.openSync(p,F.O_RDONLY|F.O_NOFOLLOW|(dir?F.O_DIRECTORY:0));
  try{
    const verify=()=>need(stamp(check(fs.fstatSync(fd,big),dir))===stamp(prior)&&stamp(check(stat(p),dir))===stamp(prior));
    verify();const out=fn(fd,prior);verify();return out;
  }finally{fs.closeSync(fd)}
}
function file(p){
  return handle(p,false,(fd,s)=>{
    need(s.size<=1048576n);
    const buf=fs.readFileSync(fd),data=buf.toString("utf8");
    need(BigInt(buf.length)===s.size&&Buffer.from(data).equals(buf));
    return {data,stamp:stamp(s),entity:entity(s)};
  });
}
function create(p,body){
  const fd=fs.openSync(p,F.O_WRONLY|F.O_CREAT|F.O_EXCL|F.O_NOFOLLOW,0o600);
  let first;
  try{
    first=check(fs.fstatSync(fd,big),false);
    fs.writeFileSync(fd,body);fs.fsyncSync(fd);
    const last=check(fs.fstatSync(fd,big),false);
    need(entity(first)===entity(last)&&stamp(last)===stamp(check(stat(p),false)));
  }finally{fs.closeSync(fd)}
  const out=file(p);
  need(out.data===body&&out.entity===entity(first));
  return out;
}
function flush(p){handle(p,true,fd=>fs.fsyncSync(fd))}
function inspect(profile,partitions,known){
  need(Array.isArray(partitions)&&partitions.length&&partitions.every(hex)&&new Set(partitions).size===partitions.length);
  const records=[];
  const collect=(slot,p)=>{
    const s=check(stat(p),false);
    records.push([slot,stamp(s)]);
  };
  for(const part of partitions){
    const dir=path.join(profile,"index-"+part),old="content-v1-"+part+".sqlite";
    const suffixes=["","-journal","-wal","-shm"];
    const suffix=n=>suffixes.findIndex(x=>n===x);
    // 全量盘点私有分区，登记过的随机临时件需反查其打开实体；未知项永不进入删除队列。
    if(!absent(dir)){
      const name=directory(dir);
      const names=fs.readdirSync(dir).sort(), accepted=new Set();
      for(const mark of names){
        const m=/^(parse|excerpt)\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.pending$/.exec(mark);
        if(!m)continue;
        const [,kind,instance]=m,p=path.join(dir,mark),r=parse(file(p).data);
        need(same(r,{name:r.name,id:r.id,instance})&&typeof r.name==="string"&&r.name.startsWith(instance+".")&&
          /^[a-zA-Z0-9]{1,12}$/.test(r.name.slice(37))&&names.includes(r.name)&&!accepted.has(r.name));
        const t=path.join(dir,r.name);
        need(entity(check(stat(t),false))===r.id);
        collect([part,"ticket",kind,instance],p);collect([part,"temporary",kind,instance],t);
        accepted.add(mark);accepted.add(r.name);
      }
      for(const n of names)if(!accepted.has(n)){
        const ix=n.startsWith("content.sqlite")?suffix(n.slice("content.sqlite".length)):-1;
        need(ix===0,"有未核实的清理残留或事务日志");
        collect([part,"cache",ix],path.join(dir,n));
      }
      need(directory(dir)===name&&same(fs.readdirSync(dir).sort(),names));
    }
    for(const n of fs.readdirSync(profile))if(n.startsWith(old)){
      const ix=suffix(n.slice(old.length));
      need(ix===0,"旧派生库日志未退");
      collect([part,"legacy",ix],path.join(profile,n));
    }
  }
  records.sort((a,b)=>json(a)<json(b)?-1:1);
  need(same(records,known),"清册或归属不符");
  return records;
}
module.exports=Object.freeze({fs,path,json,hash,need,same,hex,id,parse,plain,sync,freeze,entity,stamp,user,stat,check,absent,directory,handle,file,create,flush,inspect});
