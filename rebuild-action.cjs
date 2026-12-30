"use strict";
const { randomUUID } = require("node:crypto");
const notice = "338/e5175";
const entries = new Set(["settingsRebuild", "searchRebuild", "createLibrary"]);
const intents = new Set(["rebuild", "refresh", "clearAndRebuild"]);
const live = new WeakMap(), taken = new WeakMap(), unused = new WeakSet();
const freeze = Object.freeze;
const encode = JSON.stringify;
function check(ok) { if (!ok) throw Error("重建操作已失效，请核对本库和索引状态"); }
const id = x => typeof x === "string" && x.length && x.trim() === x;
const fields = ["profile", "library", "root", "entity", "partition", "lineage"];

// 只拼接本次原职责已验证的事实。未取得清后顺位时，绝不能从按钮反推 cleared。
function basis(scope, owner, publisher, facts, marker, observed, genesis) {
  const s = facts;
  check(typeof owner === "symbol" && typeof publisher === "symbol" &&
    Symbol.keyFor(owner) === undefined && Symbol.keyFor(publisher) === undefined);
  if (genesis !== undefined) check(/^[a-f0-9]{64}$/.test(genesis) && s.rev === 0 &&
    s.stop === null && marker === null && observed === 0);
  else check(Number.isSafeInteger(observed) && observed > 0 && id(marker) &&
    s.stop?.value === "paused" && s.stop.entity === marker);
  check(s.library === scope.library && s.partition === scope.partition &&
    s.currentId === s.library && s.manifest === scope.digest &&
    Number.isSafeInteger(s.rev) && s.rev >= 0 &&
    [...fields,"registration","access","cache","manifest","session"].every(k => id(s[k])) &&
    Array.isArray(s.localReaders) && s.localReaders.includes(s.profile) &&
    ["question","clear","cancel","quarantine","handoff","conflict","oldRoots"].every(k => s.blocks[k] === null));
  const proof = freeze({
    owner, publisher, session: s.session, marker, observed, genesis,
    key: encode([s.profile,s.library]),
    scope: freeze(Object.fromEntries(fields.map(k => [k,s[k]]))),
    binding: encode([s.registration,s.rev,s.manifest]), access: s.access, cache: s.cache,
  });
  unused.add(proof);
  return proof;
}

// 各入口只保留最近一次准备。编号由主侧产生，送达预加载也不代表有用户动作。
function create() {
  const prepared = new Map();
  let page = {};
  function invalidate() { page = {}; prepared.clear(); }
  function prepare(entry, session, frame, present, mode, proof, unchanged, intent = "rebuild") {
    check(entries.has(entry) && intents.has(intent) && id(session) && frame && present() === true);
    check(entry !== "createLibrary" || (mode === "found" && intent === "rebuild"));
    check(mode === "cleared" || mode === "found" ? unused.delete(proof) && !!proof.genesis === (mode === "found") :
      (mode === "ordinary" || mode === "managed" || (mode === "clearAndRebuild" && intent === "clearAndRebuild")) && proof === undefined);
    const request = randomUUID(), document = page, slot = entry + ":" + intent;
    prepared.set(slot, { request, session, frame, present, mode, proof, document, unchanged, entry, intent });
    return request;
  }
  function invoke(event, entry, session, request, version, run, intent = "rebuild") {
    check(entries.has(entry) && intents.has(intent));
    const slot = entry + ":" + intent;
    const p = prepared.get(slot);
    check(p && request === p.request && p.entry === entry && p.intent === intent);
    prepared.delete(slot);
    const current = () => page === p.document && event.senderFrame === p.frame && p.present() === true;
    check(version === notice && p.session === session && current());
    const action = freeze({ mode: p.mode, current, unchanged: p.unchanged });
    live.set(action, { event, frame: p.frame, proof: p.proof, request, current, phase: "new", escalated: false });
    if (p.mode === "clearAndRebuild") {
      try {
        return Promise.resolve(run(action)).finally(() => { live.delete(action); });
      } catch (error) {
        live.delete(action);
        throw error;
      }
    }
    try {
      // 原业务在首个 await 前同步完成 claim、take 和全部写前复核。迟到的答复只读状态。
      return run(action);
    } finally {
      live.delete(action);
    }
  }
  // 复合清理并重建仅在阶段 1 完成清空与零残留核验后，由同次在途原生动作升级清后顺位证明。
  function escalate(action, proof) {
    const x = live.get(action);
    check(x && x.phase === "new" && !x.escalated && !x.proof && action?.mode === "clearAndRebuild" &&
      x.current() === true && unused.delete(proof) && !proof.genesis);
    x.proof = proof;
    x.escalated = true;
  }
  return freeze({ prepare, invoke, escalate, invalidate });
}

function active(intent, phase) {
  const x = live.get(intent.action);
  const allowed = ["cleared","found"].includes(intent.action.mode) ||
    (intent.action.mode === "clearAndRebuild" && x?.escalated === true);
  check(x && x.phase === phase && allowed && x.proof && x.event === intent.event &&
    x.frame === intent.frame && intent.kind === "rebuild" && intent.notice === notice &&
    x.current() === true && intent.current() === true);
  return x;
}

// 只给原 service 的重建分支补动作来源。作用域、目录持有、权限和否决仍由原宿主验证。
function provider(scope) {
  let original, token;
  function claim(intent) {
    const x = active(intent, "new");
    check(!original && x.proof.scope.library === scope.library && x.proof.scope.partition === scope.partition);
    original = intent;
    x.phase = "claimed";
    token = freeze({});
    return token;
  }
  function take(value) {
    const one = token;
    token = undefined;
    check(one && value === one);
    const x = active(original, "claimed");
    x.phase = "taken";
    const { owner,key,observed,scope: fixed,binding,access,cache,marker } = x.proof;
    const a = freeze({ kind:"rebuild", notice, owner, key, observed, scope:fixed,
      binding, access, cache, marker, genesis:x.proof.genesis, request:x.request });
    taken.set(a, { original, scope });
    return a;
  }
  return freeze({ claim, take });
}

function recheck(a, owner, publisher, start) {
  const t = taken.get(a);
  check(t);
  const x = active(t.original, "taken");
  const next = basis(t.scope, owner, publisher, start, a.marker, a.observed, a.genesis);
  check(a.request === x.request && x.proof.owner === owner && x.proof.publisher === publisher &&
    encode(next) === encode(x.proof));
}

module.exports = freeze({ create, basis, provider, recheck });
