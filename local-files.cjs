"use strict";
// 仅供受信本机主侧持有顺序保护时调用。路径检查识别可见变化，无法替代写方互斥。
const fs = require("node:fs");
const {join} = require("node:path");
const {randomUUID, createHash} = require("node:crypto");
const c = fs.constants, big = {bigint:true}, max = 65536;
const enc = JSON.stringify;
function need(ok) { if (!ok) throw Error("保留停建并核对"); }
const entity = s => [s.dev,s.ino,s.birthtimeNs].join(":");
const tag = s => [entity(s),s.uid,s.gid,s.mode,s.size,s.mtimeNs,s.ctimeNs].join(":");
function verify(s, dir) {
  need(s.uid === BigInt(process.getuid()) && s.birthtimeNs > 0n &&
    (s.mode & 0o7777n) === (dir ? 0o700n : 0o600n));
  need(dir ? s.isDirectory() : s.isFile() && s.nlink === 1n && s.size <= BigInt(max));
  return s;
}
function use(fd, fn) {
  // 关闭也可能失答，不能按已回收的描述符编号再关一次。
  let cause;
  try { return fn(fd); }
  catch (e) { cause=e; throw e; }
  finally {
    try { fs.closeSync(fd); }
    catch (e) { throw cause ? new AggregateError([cause,e]) : e; }
  }
}
function files(held, key) {
  const {dir,dirId} = held;
  need([c.O_NOFOLLOW,c.O_DIRECTORY,c.O_EXCL].every(Number.isInteger));
  // 只以固定安装身份和库 ID 寻址。摘要仅作文件名，读回仍逐字核完整键。
  const slot = createHash("sha256").update(key).digest("hex");
  const head = join(dir,"resume-head-v1-"+slot);
  const copy = join(dir,"resume-stop-v1-"+slot);
  function parent(readOnly=false) {
    need(typeof held.lease==="symbol"&&(readOnly&&held.fileHeld?held.fileHeld():held.assertHeld())===held.lease);
    need(fs.realpathSync.native(dir)===dir && entity(verify(fs.lstatSync(dir,big),true))===dirId);
  }
  function flushDir(checkOnly=false) {
    parent(checkOnly);
    use(fs.openSync(dir,c.O_RDONLY|c.O_DIRECTORY|c.O_NOFOLLOW), fd=>{
      need(entity(verify(fs.fstatSync(fd,big),true))===dirId);
      fs.fsyncSync(fd);
      parent(checkOnly);
    });
    parent(checkOnly);
  }
  function read(path, durable=false) {
    parent(true);
    const before = verify(fs.lstatSync(path,big),false);
    const stamp = tag(before);
    const data = use(fs.openSync(path,(durable?c.O_RDWR:c.O_RDONLY)|c.O_NOFOLLOW),fd=>{
      need(tag(verify(fs.fstatSync(fd,big),false))===stamp);
      const bytes = fs.readFileSync(fd);
      if (durable) fs.fsyncSync(fd);
      need(tag(verify(fs.fstatSync(fd,big),false))===stamp && BigInt(bytes.length)===before.size);
      const text = bytes.toString("utf8");
      need(Buffer.from(text).equals(bytes));
      return text;
    });
    parent(true);
    need(tag(verify(fs.lstatSync(path,big),false))===stamp);
    return {data,stamp};
  }
  function stable(path, expected) {
    // 仅复核已经配对的落点。重开不补写决定，不认临时名，也不补交接。
    const now = read(path,true);
    need(enc(now)===enc(expected));
    flushDir(true);
    need(enc(read(path))===enc(expected));
  }
  function publish(path, prior, data, beforePublish) {
    parent();
    need(typeof data==="string" && Buffer.byteLength(data)<=max);
    // 新登记只可独占建零态。其余写入须持有原版本和目录排他权，不覆盖未知对象。
    const temp = prior ? join(dir,".resume-new-"+randomUUID()) : path;
    const written = use(fs.openSync(temp,c.O_WRONLY|c.O_CREAT|c.O_EXCL|c.O_NOFOLLOW,0o600),fd=>{
      const id = entity(verify(fs.fstatSync(fd,big),false));
      fs.writeFileSync(fd,data);
      fs.fsyncSync(fd);
      const flushed = verify(fs.fstatSync(fd,big),false);
      need(entity(flushed)===id);
      return {id,stamp:tag(flushed)};
    });
    const tempProof = read(temp);
    need(tempProof.stamp===written.stamp && tempProof.data===data);
    if (prior) {
      need(enc(read(path))===enc(prior));
      beforePublish();
      need(enc(read(path))===enc(prior));
      parent();
      need(tag(verify(fs.lstatSync(temp,big),false))===written.stamp);
      fs.renameSync(temp,path);
    }
    flushDir();
    const after = read(path);
    need(after.data===data && entity(verify(fs.lstatSync(path,big),false))===written.id);
    need(enc(read(path))===enc(after));
    return after;
  }
  function marker(partition) {
    // 同值替换和原地重写都不能继承原停建实体的交接结果。
    need(/^[a-f0-9]{64}$/.test(partition));
    parent(true);
    const folder=join(dir,"index-"+partition);
    const before=entity(verify(fs.lstatSync(folder,big),true));
    // 缺请求只能排除本次所见的这一种阻断；其余阻断及正向交接仍由各自证据决定。
    for (const name of ["clear.pending","guard.pending","cancel.pending"]) {
      try { fs.lstatSync(join(folder,name)); }
      catch (e) { if (e.code==="ENOENT") continue; throw e; }
      throw Error("仍有清理保护");
    }
    const current=read(join(dir,"paused-"+partition));
    need(before===entity(verify(fs.lstatSync(folder,big),true)));
    need(current.data==="paused" || current.data==="found-v1");
    return {value:current.data,entity:current.stamp};
  }
  return Object.freeze({head,copy,read,stable,publish,marker});
}
module.exports=Object.freeze({files,need});
