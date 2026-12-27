"use strict";
const {bindLocalCheck}=require("./reopen.cjs");
const enc=JSON.stringify, freeze=Object.freeze;
const scopeKeys=["profile","library","root","entity","partition","lineage"];
const barriers=["clear","question","cancel","oldRoots","conflict","quarantine","handoff"];
const id=x=>typeof x==="string" && x.length>0 && x.trim()===x;
function need(x){ if(!x)throw Error("hold"); }
const eq=(a,b)=>enc(a)===enc(b);
const project=(s,keys)=>Object.fromEntries(keys.map(k=>[k,s[k]]));
const keyOf=s=>enc([s.profile,s.library]);
const scope=s=>project(s,scopeKeys);
const binding=s=>enc([s.registration,s.rev,s.manifest]);
const identity=(key,n)=>enc([key,n]);

// 权威槽按安装主体和库固定寻址，不能让请求方选择顺位来源。拒绝同 ID 换根和版本错配。
function checkSource(s) {
  need(scopeKeys.every(k=>id(s[k])) && [s.registration,s.manifest,s.cache,s.access].every(id));
  need(Number.isSafeInteger(s.rev)&&s.rev>=0&&s.currentId===s.library);
  need(eq(s.registry,project(s,["library","root","entity","lineage","rev","manifest"])));
  need(Array.isArray(s.localReaders)&&s.localReaders.includes(s.profile));
  need(barriers.every(k=>s.blocks[k]===null));
}
function head(tx,key) {
  const h=tx.latest(key);
  need(h&&Number.isSafeInteger(h.seq)&&h.seq>=0);
  if(h.seq===0){need(h.bytes===null);return {seq:0,bytes:null};}
  const row=JSON.parse(h.bytes);
  need(row.v===1 && row.key===key && row.seq===h.seq && row.id===identity(key,h.seq) &&
    row.previous===identity(key,h.seq-1) && enc(row)===h.bytes);
  return {seq:h.seq,bytes:h.bytes,row};
}
function mirror(tx,key,bytes) {
  tx.write(key,bytes);
  tx.flush(key);
  need(tx.read(key)===bytes);
}
function active(tx,s,h,expected=binding(s)) {
  const row=h.row;
  need(row?.op==="local" && tx.read(keyOf(s))===h.bytes && s.stop===null);
  need(eq(row.scope,scope(s)) && row.basis===expected && row.access===s.access &&
    row.cache===s.cache && row.notice==="338/e5175" && id(row.request));
  need(Number.isSafeInteger(row.grant) && row.grant>1 && row.grant<=row.seq &&
    id(row.oldMarker) && s.adopted===enc([row.oldMarker,identity(row.key,row.grant)]));
  need(row.grant===row.seq ? row.origin===row.basis : row.origin!==row.basis);
  return row;
}

// 接口只交给持有可信宿主的主侧。不能把请求 JSON 当成动作，不能用 UI 传来的库或路径取证。
function connect(host) {
  const seals=freeze(Object.fromEntries(["decision","latest","current","safety","piece"].map(k=>[k,Symbol()])));
  function run(fn) {
    try {
      const result=host.ordered(tx=>{
        const s=tx.current();
        need(s&&id(s.profile)&&id(s.library)&&typeof tx.lease==="symbol"&&typeof tx.owner==="symbol");
        const key=keyOf(s);
        return fn(tx,s,key,head(tx,key));
      });
      return typeof result==="string" ? result : "hold";
    } catch { return "hold"; }
  }

  function record(event) {
    // 入场即消费本次操作，取序失败也不能由旧回执或 finally 续投。
    let a;
    try { a=host.consume(event); } catch { return "hold"; }
    return run((tx,s,key,h)=>{
      need(a && a.owner===tx.owner && a.key===key && a.observed===h.seq && id(a.request));
      const seq=h.seq+1;
      need(Number.isSafeInteger(seq));
      const base={v:1,key,seq,id:identity(key,seq),previous:identity(key,h.seq)};
      // 否决先占最新顺位。即便副本写失败或旧决定随后被搬回，也不能再按旧顺位放行。
      if(["pause","clear","revoke","cleared"].includes(a.kind)) {
        if(a.kind==="cleared") {
          need(s.stop?.value==="paused" && id(s.stop.entity) && a.marker===s.stop.entity);
          need(h.seq===0||["pause","clear"].includes(h.row.op));
        }
        const bytes=enc({...base,op:a.kind,marker:a.kind==="cleared"?s.stop.entity:null,
          scope:scope(s),request:a.request});
        tx.advance(key,h.seq,bytes);
        need(head(tx,key).bytes===bytes);
        mirror(tx,key,bytes);
        return "stopped";
      }
      checkSource(s);
      if(a.kind==="ordinary-binding") {
        // 只延续同一授权。登记侧必须交出同一普通写段的前后绑定，禁止从重开时的版号差补认。
        const old=active(tx,s,h,a.before);
        need(id(a.before) && a.before!==binding(s) && a.after===binding(s));
        const bytes=enc({...old,...base,basis:a.after});
        mirror(tx,key,bytes);
        need(eq(tx.current(),s) && head(tx,key).bytes===h.bytes);
        tx.advance(key,h.seq,bytes);
        need(active(tx,s,head(tx,key)).id===base.id);
        return "continued";
      }
      need(a.kind==="rebuild" && a.notice==="338/e5175" &&
        eq(a.scope,scope(s)) && a.binding===binding(s) && a.access===s.access && a.cache===s.cache);
      need(h.row?.op==="cleared" && eq(h.row.scope,scope(s)) && tx.read(key)===h.bytes);
      need(s.stop?.value==="paused" && id(s.stop.entity) &&
        s.stop.entity===h.row.marker && a.marker===h.row.marker);
      const bytes=enc({...base,op:"local",scope:scope(s),request:a.request,notice:a.notice,
        oldMarker:h.row.marker,grant:seq,origin:binding(s),basis:binding(s),access:s.access,cache:s.cache});
      // 写副本时原阻断继续有效。只有独立宿主在原件、登记和保护仍不变时才能条件生效。
      mirror(tx,key,bytes);
      const last=tx.current();
      checkSource(last);
      need(eq(last,s) && head(tx,key).bytes===h.bytes && tx.read(key)===bytes);
      // 顺位已写也不代表已生效。原件仍在、只缺原件或缺少配对交接证据都必须保持停建。
      tx.advance(key,h.seq,bytes);
      need(head(tx,key).bytes===bytes && eq(tx.current(),s) && tx.read(key)===bytes);
      tx.adopt(key,seq,s.stop.entity,s);
      const now=tx.current();checkSource(now);
      need(active(tx,now,head(tx,key)).id===base.id);
      return "recorded";
    });
  }

  // 只给本次检查的结果。真实读、提取、发布或交付必须各自在本职责的受保护边界重新核验。
  function check(index) {
    return run((tx,s,key,h)=>{
      checkSource(s);
      const row=active(tx,s,h), d=JSON.parse(tx.read(key));
      need(eq(d,row) && id(s.session));
      const cut=tx.lease, policy=bindLocalCheck(seals,cut);
      const witness=(role,data)=>freeze({...data,seal:seals[role],cut});
      const fact=x=>({...x.scope,previous:identity(key,x.grant-1),request:x.request,commit:identity(key,x.grant),origin:x.origin,
        access:x.access,cache:x.cache,turn:x.grant});
      const decision=witness("decision",{...fact(d),priorTurn:d.grant-1,kind:"user-rebuild-local",notice:d.notice});
      const latest=witness("latest",{...fact(row),kind:"active-local",binding:row.basis,chain:row.seq===row.grant?"same":"verified-continuity"});
      const current=witness("current",{...scope(s),binding:binding(s),manifest:s.manifest,
        registration:s.registration,access:s.access,session:s.session});
      const safety=witness("safety",{...Object.fromEntries([...barriers,"pause"].map(k=>[k,"verified-idle"])),
        binding:binding(s),manifest:s.manifest,registration:s.registration,session:s.session,
        commit:identity(key,row.grant),turn:row.grant,cache:s.cache,access:s.access,order:"held",publisher:"current"});
      const inputs=[decision,latest,current,safety];
      if(index===undefined)return policy.library(...inputs);
      const item=tx.inspect(index);
      need(item && Array.isArray(item.readers) && id(item.stamp) && item.library===s.library && item.manifest===s.manifest &&
        item.cache===s.cache && item.readers.includes(s.profile) && item.relation==="active");
      const chosen=item.selected;
      need(chosen===null || (chosen.state==="complete" && id(chosen.stamp) && id(chosen.attempt)));
      const p=witness("piece",{binding:binding(s),manifest:s.manifest,session:s.session,
        access:s.access,commit:identity(key,row.grant),cache:s.cache,relation:item.relation,stamp:item.stamp,read:"current",
        choice:item.pending!==null?"pending":chosen===null?"absent":chosen.state,
        selectedStamp:chosen===null?null:chosen.stamp,attempt:chosen===null?null:chosen.attempt});
      return policy.item(...inputs,p);
    });
  }
  return freeze({record,check});
}
module.exports=freeze({connect});
