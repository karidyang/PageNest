"use strict";
const {files,need} = require("./local-files.cjs");
const enc = JSON.stringify;
const eq = (a,b)=>enc(a)===enc(b);
const veto = new Set(["pause","clear","revoke"]);
const id = x=>typeof x==="string" && x.length>0 && x===x.trim();
const identity = (k,n)=>enc([k,n]);
const binding = s=>enc([s.registration,s.rev,s.manifest]);
const positive = new Set(["eligible-local","build","retain"]);
const ownKey = h=>{need(id(h.profile)&&id(h.library)); return enc([h.profile,h.library]);};

// 两个新文件各有固定职责。外层记录明确区分候选、已接管与关后回读凭据，内层保留 ledger 字节。
const packet = (role,k,n,bytes,phase,link)=>enc([1,role,k,n,bytes,phase,link]);
function parse(proof,role,k) {
  const a=JSON.parse(proof.data);
  need(Array.isArray(a)&&a.length===7&&enc(a)===proof.data);
  const [v,r,key,seq,bytes,phase,link]=a;
  need(v===1&&r===role&&key===k&&Number.isSafeInteger(seq)&&seq>=0);
  const row=bytes===null?null:JSON.parse(bytes);
  if (seq===0) need(bytes===null);
  else {
    need(row?.v===1&&row.key===k&&row.seq===seq&&row.id===identity(k,seq)&&
      row.previous===identity(k,seq-1)&&id(row.request)&&enc(row)===bytes&&
      enc([row.scope.profile,row.scope.library])===k);
    need(veto.has(row.op)||row.op==="cleared"||row.op==="local"||row.op==="found"&&seq===1);
  }
  if (role==="head") {
    if (row?.op==="local") {
      need(Number.isSafeInteger(row.grant)&&row.grant>1&&row.grant<=seq&&id(row.oldMarker));
      need((phase==="adopted"&&link===enc([row.oldMarker,identity(k,row.grant)]))||
        (phase==="prepared"&&link===null&&row.grant===seq));
    } else need(phase==="blocked"&&link===null);
  } else need((phase==="sealed"&&id(link))||
    (phase==="candidate"&&link===null&&row?.op==="local"));
  return {seq,bytes,row,phase,link,proof};
}

function snapshot(held,needsPublisher) {
  const proof=held.sample();
  need(proof.owner===held.owner&&proof.lease===held.lease);
  if (needsPublisher) need(typeof held.publisher==="symbol"&&Symbol.keyFor(held.publisher)===undefined&&proof.publisher===held.publisher&&held.publisher!==held.lease);
  // 不持有跨次可变的引用。保护、权限及主清单的当前值只能由各原职责现场提供。
  const s=JSON.parse(JSON.stringify(proof.facts,(_,v)=>{
    need(v!==undefined && (typeof v!=="number"||Number.isSafeInteger(v)));
    return v;
  }));
  need(id(s.profile)&&id(s.library)&&id(s.root)&&id(s.entity)&&id(s.lineage)&&id(s.partition));
  return s;
}
// 旧发布者负责文件和目录的刷盘、关闭与核回。只有本次实际返回的实体可推进宿主。
function publish(held,f,path,prior,data,before) {
  const role=path===f.head?"head":"copy";
  need(path===f[role]);
  held.pre(role,prior,data);
  const proof=f.publish(path,prior,data,before);
  need(proof.data===data&&eq(f.read(path),proof));
  held.landed(role,proof);
  return proof;
}
// 仅登记职责可以在完整清理后独占建阻断零态，冷开、普通发布及重建均不能补写此步。
function enrollBlocked(held,token,confirm) {
  const k=ownKey(held), f=files(held,k);
  const first=require("./protection").takeFirst(token,held.dir);
  const s=snapshot(held,true);
  need(typeof confirm==="function"&&enc([s.profile,s.library])===k&&s.currentId===s.library&&
    s.partition===held.partition&&eq(f.marker(s.partition),s.stop)&&
    first.row===s.registration&&first.marker===s.stop.entity&&id(first.request));
  if(first.origin==="history") {
    const p=held.takeEnrollment();
    need(p.owner===held.owner&&p.key===k&&id(p.request)&&p.registration===binding(s)&&p.marker===s.stop.entity);
  } else need(first.origin==="birth"||first.origin==="fresh-clear");
  need(confirm()===undefined);
  // 两件都空仅能排除当前冲突。首件落下后不补写半套，也不覆盖另一侧。
  for(const path of [f.head,f.copy])
    need(!require("node:fs").lstatSync(path,{throwIfNoEntry:false}));
  held.begin({kind:"enroll",request:first.request,marker:first.marker});
  const h=publish(held,f,f.head,null,packet("head",k,0,null,"blocked",null));
  need(confirm()===undefined);
  need(eq(f.read(f.head),h));
  const r=publish(held,f,f.copy,null,packet("copy",k,0,null,"sealed",h.stamp));
  need(eq(f.read(f.head),h)&&eq(f.read(f.copy),r));
  need(eq(snapshot(held,true),s));
  return "blocked";
}

function transaction(held,action,dirty,confirm) {
  const k=ownKey(held), f=files(held,k), negative=veto.has(action?.kind);
  let expected=f.read(f.head), replica, staged, buffer;
  // 只读账本内核对原持有，实际调用前后仍由 sample 和 heldNow 独立核验顺位。
  const valid=key=>{need(key===k&&(!action&&held.fileHeld?held.fileHeld():held.assertHeld())===held.lease);};
  function head() {
    const now=f.read(f.head);
    need(eq(now,expected));
    return parse(now,"head",k);
  }
  function copy() {
    const now=f.read(f.copy);
    if (replica) need(eq(replica,now));
    replica=now;
    return parse(now,"copy",k);
  }
  function matched(h,r) {
    need(r.phase==="sealed"&&r.link===h.proof.stamp&&r.seq===h.seq&&r.bytes===h.bytes);
  }
  function paired() {
    const h=head(), r=copy();
    matched(h,r);
    return h;
  }
  const initial=head();
  // 否决不以前一授权、普通副本、线程可用或正文可读为前置条件。
  if (!negative) {
    paired();
    if (initial.phase==="adopted") {
      need(held.assertHeld()===held.lease);
      f.stable(f.head,expected);
      f.stable(f.copy,replica);
      paired();
      need(held.assertHeld()===held.lease);
    }
  }
  function sample() {
    const s=snapshot(held,!negative&&action?.kind!=="cleared");
    need(enc([s.profile,s.library])===k);
    if (!negative) {
      need(s.currentId===s.library&&id(s.session)&&s.partition===held.partition);
      need(eq(s.stop,f.marker(s.partition)));
    }
    return s;
  }
  const start=sample();
  function unchanged() {
    need(eq(sample(),start));
    if (action) need(held.recheck(action,start)===held.lease);
    // 继续要求原宿主的现场证明，另核一次动作仍在原 IPC 调用栈和原发布者内。
    if (action?.kind==="rebuild")
      require("./rebuild-action.cjs").recheck(action,held.owner,held.publisher,start);
    if (confirm) need(confirm()===undefined);
  }
  function current() {
    const h=head(), s=sample();
    if (negative) return {...s,adopted:null};
    // 物理件永不撤走。stop 是给 ledger 的逻辑阻断，原件仍单独留作正证。
    // 只有本事务写候选时短暂保留旧视图供前后比较，不能在此期间取得对外许可。
    if (!staged) matched(h,copy());
    const adopted=h.phase==="adopted"&&s.stop.entity===h.row.oldMarker;
    return {...s,physicalStop:s.stop,stop:adopted?null:s.stop,adopted:adopted?h.link:null};
  }
  if (action) {
    if (["clear","pause","cleared"].includes(action.kind)) action=held.bindClear(action);
    need(action.owner===held.owner&&action.key===k&&id(action.request));
    if (negative) {
      // 仅重认仍在生效的原职责阻断。旧通知本身无权把 observed 换成今天的顺位。
      const proof=held.currentVeto(action);
      need(proof.lease===held.lease&&proof.owner===held.owner&&proof.key===k&&proof.request===action.request&&
        proof.kind===action.kind&&id(proof.fence)&&proof.fence===action.fence);
      action=Object.freeze({...action,observed:initial.seq});
    } else if (action.kind==="cleared") {
      // 本次首次清理只承认双零，后续清理必须紧接同一原生确认所写的否决。
      need(action.previous===null ? initial.seq===0 :
        id(action.previous)&&initial.row?.request===action.previous&&
        (initial.row.op==="clear"||initial.row.op==="pause"));
      action=Object.freeze({...action,observed:initial.seq});
    } else need(action.observed===initial.seq);
    unchanged();
  }
  // 普通编辑在登记替换前预占，否决在进入时预占。其余动作等原 ledger 核准后才写。
  function reserve() {
    if (action.kind==="rebuild"||action.kind==="cleared") held.begin(action);
  }
  function installHead(h,bytes,phase,link) {
    const data=packet("head",k,h.seq+1,bytes,phase,link);
    parse({data},"head",k);
    dirty.value=true;
    expected=publish(held,f,f.head,h.proof,data,()=>{
      unchanged();
      if (phase!=="blocked") need(copy().bytes===bytes&&staged===bytes);
      else if (!negative) matched(h,copy());
    });
    need(head().bytes===bytes);
  }
  function seal(h) {
    const r=copy();
    if (h.phase==="adopted") need(r.phase==="candidate"&&r.bytes===h.bytes&&staged===h.bytes);
    else need(h.phase==="blocked"&&r.seq<h.seq);
    const data=packet("copy",k,h.seq,h.bytes,"sealed",h.proof.stamp);
    replica=publish(held,f,f.copy,r.proof,data,()=>{unchanged();head();});
    staged=undefined;
    paired();
    unchanged();
  }
  const tx={
    owner:held.owner, lease:held.lease, current,
    latest(key) { valid(key); const {seq,bytes}=head(); return {seq,bytes}; },
    read(key) {
      valid(key);
      const h=head(),r=copy();
      if (staged!==undefined) need(r.phase==="candidate"&&r.bytes===staged);
      else matched(h,r);
      return r.bytes;
    },
    write(key,bytes) {
      valid(key);
      need(action&&buffer===undefined&&id(bytes));
      buffer=bytes;
    },
    flush(key) {
      valid(key);
      const h=head(), bytes=buffer;
      need(action&&id(bytes));
      buffer=undefined;
      if (negative||action.kind==="cleared") {
        need(h.bytes===bytes&&h.row.op===action.kind);
        return seal(h);
      }
      paired();
      const data=packet("copy",k,h.seq+1,bytes,"candidate",null);
      parse({data},"copy",k);
      dirty.value=true;
      reserve();
      replica=publish(held,f,f.copy,replica,data,()=>{unchanged();head();});
      staged=bytes;
    },
    advance(key,n,bytes) {
      valid(key);
      const h=head(), row=JSON.parse(bytes);
      need(action&&n===h.seq&&n===initial.seq&&n===action.observed);
      unchanged();
      if (negative||action.kind==="cleared") {
        need(row.op===action.kind&&row.request===action.request);
        if (!negative) need(start.stop.entity===row.marker&&action.marker===row.marker);
        reserve();
        return installHead(h,bytes,"blocked",null);
      }
      need(staged===bytes&&copy().bytes===bytes&&row.op==="local");
      if (action.kind==="ordinary-binding") {
        need(h.phase==="adopted"&&row.grant===h.row.grant&&row.basis===binding(start)&&
          row.oldMarker===start.stop.entity&&action.before===h.row.basis);
        installHead(h,bytes,"adopted",h.link);
        return seal(head());
      }
      need(action.kind==="rebuild"&&h.row.op==="cleared"&&row.request===action.request&&
        row.oldMarker===start.stop.entity&&row.grant===n+1);
      installHead(h,bytes,"prepared",null);
    },
    adopt(key,n,marker,observed) {
      valid(key);
      const h=head();
      need(action.kind==="rebuild"&&h.seq===n&&h.phase==="prepared"&&h.bytes===staged&&
        h.row.oldMarker===marker&&marker===start.stop.entity&&eq(current(),observed));
      const data=packet("head",k,n,h.bytes,"adopted",enc([marker,h.row.id]));
      expected=publish(held,f,f.head,h.proof,data,()=>{
        unchanged();
        need(copy().bytes===h.bytes&&eq(current(),observed));
      });
      // 必须在接管记录刷盘、关闭、核回之后才生成收据。收据缺失不会在重启时补发。
      seal(head());
    },
    inspect(index) {
      need(!action);
      const item=held.inspect(index);
      need(item.lease===held.lease&&item.owner===held.owner&&item.index===index);
      const p=item.facts;
      unchanged(); paired();
      need(p&&Object.hasOwn(p,"pending")&&Object.hasOwn(p,"selected"));
      return p;
    }
  };
  return {tx:Object.freeze(tx),action,finalCheck(){
    unchanged();
    paired();
    need(staged===undefined&&buffer===undefined);
  }};
}

// connect 必须由受信主侧静态绑定到指定 ledger，不能从 IPC 提供服务对象或函数。
// enter/leave 的职责包括主侧门、线程、同配置并发方和关后检查，缺项没有回退路径。
function adapter(connect,service) {
  function evaluate(held,action,index,use,confirm) {
    const dirty={value:false};
    let confirmed=false;
    try {
      need(typeof held.owner==="symbol"&&typeof held.lease==="symbol"&&
        held.owner!==held.lease&&Symbol.keyFor(held.lease)===undefined&&Symbol.keyFor(held.owner)===undefined&&typeof service.isolate==="function");
      const t=transaction(held,action,dirty,confirm);
      const token=Object.freeze({});
      let taken=false,entered=false;
      const policy=connect(Object.freeze({
        consume(x) {
          need(!taken&&action&&x===token);
          taken=true;
          return t.action;
        },
        ordered(fn) {
          need(!entered&&(!action||taken));
          entered=true;
          return fn(t.tx);
        }
      }));
      const out=action?policy.record(token):policy.check(index);
      if (out==="hold") return out;
      need(entered);
      t.finalCheck();
      if (action) {
        const expected=action.kind==="rebuild"?"recorded":
          action.kind==="ordinary-binding"?"continued":"stopped";
        need(out===expected&&dirty.value);
        if (action.kind!=="ordinary-binding") held.finish();
      } else {
        need(positive.has(out));
        if (use) {
          // 实际同步动作留在同一保护域。异步解析、交付与下一笔事务都须另取新证。
          dirty.value=true;
          const result=use(out,held.lease);
          need(result===undefined);
          t.finalCheck();
        }
      }
      confirmed=true;
      return out;
    } finally {
      if (dirty.value&&!confirmed) service.isolate(held);
    }
  }
  function run(event,index,record) {
    let held;
    try {
      // 一次消费先于取序。忙、失答和切库都不得把原事件带到下一会话。
      const a=record?service.take(event):null;
      if (record) need(a&&id(a.kind));
      held=service.enter(a);
      try { return evaluate(held,a,index); }
      finally {
        try { const original=held.lease; need(held.leave()===original); }
        catch (e) { service.isolate(held); throw e; }
      }
    } catch { return "hold"; }
  }
  return Object.freeze({
    record:event=>run(event,undefined,true),
    // 登记关后仍持有原顺序，禁止经 run 再取同一目录锁。
    advance(held,action,confirm) {
      need(action.kind==="ordinary-binding"&&typeof confirm==="function");
      return evaluate(held,action,undefined,undefined,confirm);
    },
    check:index=>run(undefined,index,false),
    // 此入口只交给已经持有整段保护的业务职责。调用者另核 leave 结果，失败须隔离。
    under(held,index,use) {
      need(typeof use==="function");
      return evaluate(held,null,index,use);
    }
  });
}
// 只在原顺序域下预取动作要绑定的清后事实，不签发、不初始化，也不修改可见性。
function rebuildBasis(held,scope) {
  const k=ownKey(held), f=files(held,k);
  const h=parse(f.read(f.head),"head",k), r=parse(f.read(f.copy),"copy",k);
  const s=snapshot(held,true);
  need(h.phase==="blocked"&&h.row?.op==="cleared"&&r.phase==="sealed"&&
    r.bytes===h.bytes&&r.seq===h.seq&&r.link===h.proof.stamp&&
    held.profile===s.profile&&held.library===s.library&&eq(s.stop,f.marker(held.partition)));
  const proof=require("./rebuild-action.cjs").basis(scope,held.owner,held.publisher,s,h.row.marker,h.seq);
  need(eq(proof.scope,h.row.scope));
  return proof;
}
// 目录持有者只读已配对的一对原件。分类也不能把旧收据或未封的候选当成当前顺位。
function pairedState(f,k,proof) {
  const h=parse(proof,"head",k), r=parse(f.read(f.copy),"copy",k);
  need(r.phase==="sealed"&&r.link===proof.stamp&&r.seq===h.seq&&r.bytes===h.bytes);
  return h;
}
module.exports=Object.freeze({adapter,enrollBlocked,rebuildBasis,pairedState});
