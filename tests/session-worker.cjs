"use strict";
const assert=require("node:assert/strict"), fs=require("node:fs");
const {join,dirname}=require("node:path");
const {workerData:d}=require("node:worker_threads");
const g=require("../guard"), profile=dirname(dirname(d.cache));
const marker=join(profile,"paused-"+d.partition);
let api, held, closed=false, publishing=false;
assert(d.registered && d.actor && d.lease && d.actor!==d.lease && d.cacheId===g.owned(d.cache));
function current(p,root,t) {
  return !closed && p===profile && root===d.root && t.partition===d.partition &&
    !t.invalid && !t.gate[0] && t.gate[2]!==3 && !t.dispute[0] &&
    !d.retire[0] && !d.block[0] && t.decision===d.decision && d.decision &&
    g.owned(marker)===d.marker && fs.readFileSync(marker,"utf8")==="paused" &&
    g.sameRegistration(p,root,t) && g.manifest(root,t.digest) && g.owned(d.cache)===d.cacheId;
}
function check(scope){
  const context=api.localContext(scope);
  assert(current(profile,d.root,scope.ticket) && context.library===d.library &&
    context.digest===scope.digest && context.rev===scope.ticket.rev);
}
const guard={...g,
  bindWorker(entry,methods) {assert(!api && Object.isFrozen(methods)); api=methods;},
  watchWorkerOrderFailure(fault) { assert.equal(typeof fault,"function"); return !!api && !closed; },
  requireOrder(p) {assert(!closed && p===profile && !d.block[0]);},
  publicationOrder(p) {
    this.requireOrder(p);
    assert(!held);
    const leave=()=>{assert(held===leave && !publishing);held=null;};
    return held=leave;
  },
  failPublication(){closed=true;},
  publishIndex(t,fn){
    assert(!publishing && current(profile,d.root,t) && t.gate[1]===1 && d.epoch[1]===1);
    publishing=true;
    try {
      const x=fn();
      assert(!x?.then && current(profile,d.root,t));
      return x;
    } finally {publishing=false;}
  },
  indexCurrent:current,
  local:{
    during(leave,run){assert(held===leave);return run();},
    use(scope,run){check(scope);return run("managed");},
    revision(scope){check(scope);return scope.ticket.rev;},
    item(scope,ref,purpose,run){
      check(scope);
      if(!["build","retain"].includes(purpose)||!ref.key)return false;
      const choice=api.localChoice(scope,ref);
      if(purpose==="retain" && (!choice.selected || choice.pending ||
          choice.selected.attempt!==ref.attempt || choice.selected.stamp!==ref.stamp))return false;
      run("managed");
      return true;
    },
    flight(scope,ref,run){
      check(scope);
      const choice=api.localChoice(scope,ref);
      assert(ref.evidence && (choice.pending?.evidence===ref.evidence || choice.selected?.attempt===ref.attempt));
      return run();
    }
  }
};
// 不改线程正文。票据、版本、清单、选择、读回与真实 SQL 均由原实现执行。
const path=require.resolve("../index-worker"),load=require("node:module").createRequire(path);
require("node:vm").compileFunction(fs.readFileSync(path,"utf8"),["module","require","__dirname"],
  {filename:path})(module,k=>k==="./guard"?guard:load(k),dirname(path));
