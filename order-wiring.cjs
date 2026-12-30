"use strict";
const P = require("./private.cjs");
const { fs, path, need, plain, sync, freeze, hash, json, directory, id, hex, stamp } = P;
const { isMainThread: main, threadId, workerData, Worker } = require("node:worker_threads");
const side = main ? "main" : "worker";
const entry = path.join(__dirname, "index-worker.js");
const tool = path.join(__dirname, "dist", "publish");
const command = "config-lock-v1", protocol = "order-commit-v1";
const publishSHA = "c28b93ad4d2382c5f5609c0f480d86ff80f0bc2ed58cda2cfaf1029d3d0011e8";
const methods = new Set(["localEvidence", "localUpdate", "readClear", "settleClear", "registryUpdate", "confirmRegistry"]);
const channels = new Set(["birth","start","retire","catalog","revoke"]);
const shared = (x,n) => x instanceof Int32Array && x.buffer instanceof SharedArrayBuffer &&
  !x.byteOffset && x.length === n && x.buffer.byteLength === n*4;
function image(file, expected, execute = false) {
  need(hex(expected) && fs.realpathSync.native(file) === file);
  const s = P.stat(file);
  need(s.isFile() && s.nlink === 1n && (s.uid === 0n || s.uid === BigInt(process.getuid())) &&
    !(s.mode & 0o7022n) && s.size > 0n);
  if (execute) fs.accessSync(file, fs.constants.X_OK);
  const fd = fs.openSync(file, fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY);
  try {
    const ok = () => need(stamp(fs.fstatSync(fd,{bigint:true})) === stamp(s) && stamp(P.stat(file)) === stamp(s));
    ok(); need(hash(fs.readFileSync(fd)) === expected); ok();
    return stamp(s);
  } finally { fs.closeSync(fd); }
}
// 只接受同一模块首次装入时的守卫闭包。安装证明由受信启动层静态提供，缺件不自建、不降级。
let connected = false;
function connect(stopGuard, subscribed) {
  need(!connected && module.parent?.filename === path.join(__dirname,"guard.js"));
  connected = true;
  sync(stopGuard); sync(subscribed);
  const pins = new WeakMap(), sources = new WeakMap(), threads = new Map();
  let host, trust, release, stopped = false, stack, entering = false, inFinal = false;
  let toolStamp, entryStamp, own, checking = false;
  // 只预约本进程的同步段。共享整数不给出放行结论，真实锁、持有及事务照旧各自核验。
  let turns = main ? null : workerData?.orderTurns, occupant = 0, physical = false;
  const me = main ? 1 : 2, other = 3 - me, fifo = [];
  class Deferred extends Error {}
  function claim(cell, urgent) {
    if (!cell) return () => {};
    need(shared(cell,5) && (main || Atomics.load(cell,4) === threadId));
    if (occupant && Atomics.load(cell,0) === me) {
      occupant++;
    } else {
      if (!urgent && Atomics.load(cell,other) && (Atomics.load(cell,3) === other || Atomics.load(cell,other) === 2))
        return;
      if (Atomics.compareExchange(cell,0,0,me) !== 0) return;
      occupant = 1;
    }
    let held = true;
    return () => {
      need(held && occupant > 0 && Atomics.load(cell,0) === me);
      held = false;
      if (--occupant === 0) {
        Atomics.store(cell,3,other);
        need(Atomics.compareExchange(cell,0,me,0) === me);
        Atomics.notify(cell,0);
      }
    };
  }
  function enter() {
    const release = !physical && claim(turns,true);
    if (!release) throw new Deferred("同进程目录操作尚未退持");
    physical = true;
    return () => { physical = false; release(); };
  }
  // 每端优先队列内保持先到先取。只在尚未进入同步段时异步让路，绝不等在事务中。
  function turn(until = process.hrtime.bigint()+15000000000n, urgent = false) {
    const now = process.hrtime.bigint();
    if (typeof until !== "bigint" || until <= now || until > now + 15000000000n || fifo.length >= 256)
      return Promise.reject(new Deferred("目录操作预约超时"));
    const task = Promise.withResolvers(), row = { ...task, until, urgent };
    const place = urgent ? fifo.findIndex(x => !x.urgent) : -1;
    fifo.splice(place < 0 ? fifo.length : place,0,row);
    if (!running) { running=true; queueMicrotask(drive); }
    return task.promise;
  }
  let delay = 5, running = false;
  function drive() {
    if (!fifo.length) return;
    const row = fifo[0], cell = turns;
    const left = Number(row.until-process.hrtime.bigint()) / 1e6;
    if (cell) Atomics.store(cell,me,row.urgent ? 2 : 1);
    const release = left > 0 && !physical && claim(cell,row.urgent);
    if (left > 0 && !release) {
      const ms = Math.max(1,Math.min(Math.ceil(left),delay));
      delay = Math.min(delay*2,80);
      const value = cell && Atomics.load(cell,0);
      if (value) {
        const w = Atomics.waitAsync(cell,0,value,ms);
        if (w.async) { w.value.then(drive,stop); return; }
      }
      return setTimeout(drive,ms);
    }
    fifo.shift();
    delay = 5;
    if (cell) Atomics.store(cell,me,0);
    if (release) row.resolve(); else row.reject(new Deferred("目录操作预约超时"));
    // 直接 await 的续段到下一次让出执行权即结束。若开了独立目录引用，其计数延续至真实 close。
    queueMicrotask(() => { if (release) release(); if (fifo.length) drive(); else running=false; });
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    for (const b of threads.keys()) { Atomics.store(b,1,-1); Atomics.notify(b,1); }
    try { host?.orderAuthority.stop(); } finally { stopGuard(); }
  }
  function helper(profile, file) {
    need(!stopped && file === tool && profile === release.profile && release.helper === publishSHA &&
      release.command === command && directory(profile) === release.identity);
    need(image(tool, publishSHA, true) === toolStamp);
    return freeze({profile,helper:file,identity:release.identity,command,ready:true,sha256:publishSHA});
  }
  function monitor(b,tid) {
    threads.set(b,tid);
    const changed = Atomics.waitAsync(b,1,0);
    const check = () => {
      if (Atomics.load(b,1) !== 1 || threads.has(b)) stop();
    };
    if (changed.async) changed.value.then(check,stop); else stop();
  }
  function paired() {
    if (stopped || !release) return false;
    need(!checking); checking = true;
    try {
      need(subscribed() === true && trust.current(release) === true &&
        stamp(P.stat(entry)) === entryStamp && stamp(P.stat(tool)) === toolStamp);
      for (const [b,tid] of threads) {
        const ack = Atomics.load(b,2);
        need(tid > 0 && Atomics.load(b,0) === tid && !Atomics.load(b,1) &&
          (ack === tid || (main && ack === 0)) && Buffer.from(b.buffer,12).toString("hex") === release.workerSHA);
      }
      if (!main) need(own && Atomics.load(own,0) === threadId && Atomics.load(own,2) === threadId &&
        !Atomics.load(workerData.retire,1));
      return !stopped;
    } finally { checking = false; }
  }
  function pairing() {
    if (stopped || !host) return false;
    try { return host.orderPairing() === true && !stopped; }
    catch { stop(); return false; }
  }
  function subscribe() {
    try {
      need(!host && !release && !stopped && subscribed() === true);
      // 两端各自从受核安装取证。消息只传本次撤销槽，不传 profile 授权、安装证明或放行位。
      const install = require("./order-install.cjs");
      trust = main ? install.main() : install.worker();
      need(Object.isFrozen(trust));
      for (const key of ["attest","current","facts","record","active","forget"]) sync(trust[key]);
      release = plain(trust.attest());
      need(release.protocol === protocol && release.side === side && id(release.installation) &&
        release.identity === directory(release.profile) && release.entry === entry &&
        (main || require.cache[entry]?.filename === entry));
      entryStamp = image(entry,release.workerSHA);
      toolStamp = image(tool,release.helper,true);
      helper(release.profile,tool);
      if (!main) {
        const { orderLink:b, retire:r, epoch:e, cancelParse:z } = workerData;
        need(shared(turns,5) && shared(z,1) && new Set([b.buffer,r.buffer,e.buffer,z.buffer,turns.buffer]).size === 5 &&
          Atomics.load(turns,4) === threadId && Atomics.load(turns,0) === me && occupant === 1 && !Atomics.load(turns,2) &&
          Atomics.load(z,0) >= 0);
        need(shared(b,11) && shared(r,2) && shared(e,11) && b.buffer !== r.buffer && b.buffer !== e.buffer &&
          r.buffer !== e.buffer && workerData.registered === true && !Atomics.load(r,0) && !Atomics.load(r,1) &&
          Atomics.load(b,0) === threadId && !Atomics.load(b,1) &&
          Buffer.from(b.buffer,12).toString("hex") === release.workerSHA &&
          Atomics.compareExchange(b,2,0,threadId) === 0);
        own = b; monitor(b,threadId);
      }
      host = require("./order-host.cjs").create({root:release.root,installation:release.installation,
        profile:release.profile,side,paired,take,live,digest:x=>hash(json(x)),helper,
        record:event=>trust.record(event),onStop:stop});
      need(pairing());
      return true;
    } catch { stop(); return false; }
  }
  function spawn(data) {
    need(main && pairing() && shared(data.epoch,11) && shared(data.retire,2) && data.registered === true &&
      image(entry,release.workerSHA) === entryStamp && !Object.hasOwn(data,"orderLink"));
    need(!turns && !threads.size && shared(data.cancelParse,1) && !Atomics.load(data.cancelParse,0) &&
      data.cancelParse.buffer !== data.retire.buffer && data.cancelParse.buffer !== data.epoch.buffer &&
      !Object.hasOwn(data,"orderTurns"));
    const cell = new Int32Array(new SharedArrayBuffer(20));
    need(cell.every(v=>v===0));
    const b = new Int32Array(new SharedArrayBuffer(44));
    Buffer.from(b.buffer,12).set(Buffer.from(release.workerSHA,"hex"));
    // 只有构造器同步抛出才证明没有可等待的线程。构造成功后的故障不能走此分支。
    let worker;
    try { worker=new Worker(entry,{workerData:{...data,orderLink:b,orderTurns:cell}}); }
    catch { return null; }
    const tid = worker.threadId;
    turns = cell;
    Atomics.store(cell,4,tid);
    monitor(b,tid);
    worker.once("error",stop);
    worker.once("messageerror",stop);
    worker.once("exit",code=>{
      threads.delete(b);
      if (turns !== cell || Atomics.load(cell,4) !== tid || Atomics.load(cell,0) === 2) stop();
      turns = null;
      if (code !== 0 || tid <= 0 || Atomics.load(b,0) !== tid || Atomics.load(b,1) ||
          (Atomics.load(b,2) !== tid && !Atomics.load(data.retire,0)) ||
          Atomics.load(data.retire,0) !== 1 || Atomics.load(data.retire,1) !== 1 ||
          Atomics.load(data.epoch,1) !== 0) stop();
      else {
        Atomics.compareExchange(b,1,0,1);
        Atomics.notify(b,1);
      }
    });
    // 实际业务首包一定在构造返回之后。未握手时线程不能创建宿主，退出仍由原生命周期验收。
    Atomics.store(b,0,tid);
    return worker;
  }
  // 真实 order、lease、seat、token、动作及函数都只留在弱表。跨登记两步只按原 pin 复用空壳。
  function bind(target, source, check, context) {
    need(!stack && !stopped && !sources.has(target) && Object.isFrozen(target) &&
      source && typeof source === "object");
    if (!pins.has(source)) pins.set(source,Object.freeze({}));
    sources.set(target,{source,check:sync(check),context:sync(context)});
  }
  function verify(s) {
    need(s === stack && !stopped && sources.get(s.target) === s.origin &&
      pins.get(s.origin.source) === s.pin && s.origin.check() === true);
  }
  function take(method,input,project,view) {
    const s = stack; verify(s);
    need(!s.frame && s.method === method && s.input === input && s.project === project);
    const c = s.origin.context(), q = s.target;
    // 原调用栈决定用途，独立登记端重查权限、代际、活动租约及明确决定，不从输入反推这些证明。
    const x = plain(trust.facts(method,c,q,library=>view(library,s.pin)));
    if(method==="registryUpdate"){
      const i=input.intent;
      need(main&&q===input&&c.intent===i&&c.cause===input.stage&&x.owner===true&&x.approved===true&&
        x.activeId===i.activeId&&i.dir===release.profile&&i.dirId===release.identity&&id(i.writer));
      verify(s);
      const facts=freeze({...x,side,installation:release.installation,dir:i.dir,dirId:i.dirId,writer:i.writer,
        held:true,exclusive:true,purpose:"registry",cause:input.stage});
      return s.frame=plain(Object.freeze({method,input,facts,pin:s.pin}));
    }
    need(x.owner === true && x.before === c.before && x.entity === q.entity && x.registry === q.registry &&
      x.library === q.library && x.root === q.root && x.partition === q.partition &&
      q.dir === release.profile && q.dirId === release.identity && q.side === side &&
      (!c.early || (main && q.writer === null && q.stop && method !== "settleClear")) &&
      (c.early || id(q.writer)));
    if (method === "localUpdate" && input.stage === "block")
      need(c.early && c.confirmed && x.confirmed === true && id(x.confirmation) &&
        x.request === q.stop.request && x.cmd === (q.stop.kind === "clear" ? "clearIndex" : "pauseIndex"));
    if (c.action?.kind === "rebuild")
      need(main && x.explicit === true && x.request === c.action.request && x.notice === "338/e5175" &&
        id(x.decision) && (["settingsRebuild","searchRebuild"].includes(x.entry) ||
          (x.entry === "createLibrary" && !!c.action.genesis)));
    if(method==="catalog")need(main&&c.cause==="catalog"&&x.approved===true&&x.inventoryOp===c.event.op);
    const facts = freeze({...x,...(method==="catalog"?{catalogToken:c.event}:{}),side,installation:release.installation,dir:q.dir,dirId:q.dirId,
      session:q.session,writer:q.writer,held:!c.early,exclusive:!c.early,early:!!c.early,
      purpose:c.purpose,founding:c.action?.genesis,ongoing:c.ongoing,reviewing:!!c.reviewing,cause:c.cause});
    verify(s);
    return s.frame = plain(Object.freeze({method,input,facts,pin:s.pin}));
  }
  function live(frame) {
    const s = stack; verify(s);
    need(s.frame === frame && s.input === frame.input && frame.pin === s.pin &&
      trust.active(frame.facts,s.origin.context(),s.target) === true);
    verify(s); return true;
  }
  function invoke(target,method,input,project) {
    try {
      need(!stack && !entering && host && !stopped && (methods.has(method) || (main && channels.has(method))));
      need(!inFinal || method === "localEvidence");
      const origin = sources.get(target);
      need(origin && (method === "settleClear" ? !!sync(project) : project === undefined));
      if (method === "localEvidence" || method === "readClear")
        need(Object.keys(target).every(k=>input[k] === target[k]));
      else if (method === "localUpdate") need(input.query === target);
      else if (method === "settleClear" || method === "confirmRegistry") need(input.query === origin.context().lastQuery);
      else need(input === target);
      const s = stack = {method,input,project,target,origin,pin:pins.get(origin.source)};
      try {
        if(method!=="localEvidence")verify(s);
        const answer = channels.has(method) ? host.manage(method,input) :
          host.orderAuthority[method](input,project);
        // 纯读已在 take 入口和宿主返回前核验原栈，回交时只检查栈没有被替换。
        need(s.frame && stack===s && !stopped && (method==="localEvidence" || live(s.frame)));
        return answer;
      } finally { stack = undefined; trust.forget(target); }
    } catch (e) { stop(); throw e; }
  }
  // 投影回调重核原 pin 时不能再进 exclusive。此窄口只接受已登记的同一原持有。
  function heldProof(pin,profile,file) {
    if (!stack) return authority(profile,file);
    need(stack.method === "settleClear" && stack.frame && stack.target.dir === profile &&
      stack.origin.source === pin && pins.get(pin) === stack.frame.pin);
    verify(stack);
    return helper(profile,file);
  }
  function authority(profile,file) {
    try {
      need(!entering && !stack && host && !stopped);
      entering = true;
      return host.orderAuthority(profile,file);
    } catch (e) { stop(); throw e; }
    finally { entering = false; }
  }
  for (const k of methods) Object.defineProperty(authority,k,{value:Object.freeze((target,x,project)=>invoke(target,k,x,project))});
  Object.defineProperty(authority,"stop",{value:Object.freeze(stop)});
  function publish(target,check,commit) {
    try {
      need(!main && !stack && !inFinal && pairing() && sources.has(target));
      inFinal = true;
      const verify = sync(check);
      return host.publish(target.library,()=>{
        need(verify() === true);
        const result = sync(commit)();
        need(typeof result === "boolean" && verify() === true && pairing());
        return result;
      });
    } catch (e) { stop(); throw e; }
    finally { inFinal = false; }
  }
  return Object.freeze({subscribe,pairing,turn,enter,deferred:e=>e instanceof Deferred,authority:Object.freeze(authority),heldProof,bind,spawn,publish,
    manage:(target,method)=>invoke(target,method,target)});
}
module.exports = Object.freeze({connect:Object.freeze(connect)});
