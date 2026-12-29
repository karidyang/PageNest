"use strict";
const { adapter, enrollBlocked } = require("./adapter.cjs");
const { connect } = require("./ledger.cjs");
const { files, need } = require("./local-files.cjs");

// 只在守卫内部静态绑定。既有顺序持有和提供方缺一不可，消息对象无权指定二者。
function bind({ registration, stamp, source, verify, released, physical, isolate }) {
  let active, borrowed;
  function heldNow(scope, t, adjacent=false) {
    const h = t.held;
    need(h.dir === scope.profile && h.partition === scope.partition &&
      (!scope.library || h.library === scope.library) && t.scope.root === scope.root &&
      (!scope.digest || !t.scope.digest || scope.digest === t.scope.digest) &&
      (!scope.ticket || !t.scope.ticket || scope.ticket === t.scope.ticket) &&
      (!scope.session || !t.scope.session || scope.session === t.scope.session));
    // 紧邻 enter/leave 的外壳只核原持有，实际用权和嵌套访问仍另取实时授权。
    need((adjacent && h.fileHeld ? h.fileHeld() : h.assertHeld()) === h.lease);
    verify(scope, h, borrowed);
  }
  function visit(scope, fn, phase) {
    if (active) {
      need(!phase);
      heldNow(scope, active);
      return fn(active);
    }
    const service = source(scope, borrowed, phase);
    const api = adapter(connect, service);
    const held = service.enter(null);
    const t = { scope, held, api }, order = held.order, lease = held.lease;
    try {
      heldNow(scope, t, true);
      active = t;
      const result = fn(t);
      need(!result || typeof result.then !== "function");
      heldNow(scope, t, true);
      return result;
    } finally {
      active = undefined;
      try { need(held.leave() === lease); released(order, borrowed); }
      catch (error) {
        try { service.isolate(held); } finally { isolate(); }
        throw error;
      }
    }
  }
  function classification(t) {
    const h = t.held, p = h.classify();
    const present = physical(t.scope);
    need(p.owner === h.owner && p.lease === h.lease && p.publisher === h.publisher &&
      p.partition === h.partition && p.library === h.library &&
      typeof h.publisher === "symbol" && h.publisher !== h.lease &&
      Symbol.keyFor(h.publisher) === undefined);
    return { h, p, present };
  }
  function kind(t) {
    const { h, p, present } = classification(t);
    // 未登记、历史不明或已清后缺原件不能降格为普通库。普通库必须有独立、连续的正证。
    if (p.kind === "ordinary") {
      need(!present && p.marker === null && p.history === "never-stopped");
      empty(h);
      return "ordinary";
    }
    need(present && (p.kind === "managed" || p.kind === "cleared"));
    const marker = files(h, JSON.stringify([h.profile, h.library])).marker(h.partition);
    need(p.marker === marker.entity);
    return p.kind;
  }
  function permit(scope, item, expected, fn) {
    return visit(scope, t => {
      const mode = kind(t);
      if (mode === "cleared") return false;
      let used = false;
      const apply = () => {
        need(!used);
        heldNow(scope, t);
        need(fn(mode) === undefined);
        heldNow(scope, t);
        used = true;
      };
      if (mode === "ordinary") apply();
      else {
        const verdict = t.api.under(t.held, item, (value, lease) => {
          need(lease === t.held.lease);
          if (value === expected) apply();
        });
        need(used === (verdict === expected));
      }
      need(kind(t) === mode);
      return used;
    });
  }
  function use(scope, fn) {
    let out;
    need(permit(scope, undefined, "eligible-local", mode => {
      out = fn(mode);
      // 只保护本同步段。不得将承诺、持有或本次使用资格交给后继。
      need(!out || typeof out.then !== "function");
    }));
    return out;
  }
  function item(scope, ref, decision, fn) {
    need(ref && typeof ref.key === "string" && ref.key &&
      (decision === "build" || decision === "retain"));
    return permit(scope, Object.freeze({ ...ref }), decision, fn);
  }
  function record(scope, intent) {
    need(!active && !borrowed && intent.current() === true);
    const action = intent.kind;
    need(["rebuild", "clear", "pause", "cleared"].includes(action));
    const service = source(scope);
    // 提供方须自行核实原生动作或清理职责，不能把窗口传来的声明当作凭据。
    const events = action === "rebuild" ? require("./rebuild-action.cjs").provider(scope) : service;
    const token = events.claim(Object.freeze(intent));
    need(token && typeof token === "object" && typeof token.then !== "function");
    if (action==="rebuild" && intent.action.mode==="found") {
      const a=events.take(token);
      need(a.kind==="rebuild" && a.genesis && intent.current()===true);
      const h=service.enter(a);
      try {
        heldNow(scope,{scope,held:h});
        need(intent.current()===true);
        found(h,a,intent.current);
        need(intent.current()===true);
      } finally {
        try { need(h.leave()===h.lease); released(h.order); }
        catch (error) { try { service.isolate(h); } finally { isolate(); } throw error; }
      }
      return;
    }
    let order;
    const api = adapter(connect, {
      take(x) {
        need(x === token);
        const a = events.take(x);
        need(a.kind === action && intent.current() === true);
        if (action === "rebuild") need(a.notice === "338/e5175" && a.scope.library === scope.library &&
          a.scope.partition === scope.partition);
        return a;
      },
      enter(a) {
        const h = service.enter(a);
        order = h.order;
        try {
          heldNow(scope, { scope, held: h });
          need(intent.current() === true);
          return h;
        } catch (error) {
          try { const original = h.lease; need(h.leave() === original); }
          catch { try { service.isolate(h); } finally { isolate(); } }
          throw error;
        }
      },
      isolate(h) { try { service.isolate(h); } finally { isolate(); } },
    });
    const result = api.record(token);
    if (order) released(order);
    need(result === (action === "rebuild" ? "recorded" : "stopped") && intent.current() === true);
  }
  // 只检查原调用栈中的当前项。不能用冷开判据把刚提交的 pending 认作新建资格。
  function flight(scope, ref, fn) {
    return use(scope, mode => {
      if (mode === "managed") {
        const h = active.held, index = Object.freeze({ ...ref });
        const piece = h.inspect(index), witness = h.sample();
        const p = piece.facts, s = witness.facts;
        need(piece.owner === h.owner && piece.lease === h.lease && piece.index === index &&
          witness.owner === h.owner && witness.lease === h.lease && witness.publisher === h.publisher &&
          p.library === h.library && p.manifest === s.manifest && p.cache === s.cache &&
          p.stamp === ref.stamp && p.relation === "active" && Array.isArray(p.readers) &&
          p.readers.includes(h.profile));
        heldNow(scope, active);
      }
      return fn();
    });
  }
  function during(leave, fn) {
    // COMMIT 内复用现有目录持有，不让嵌套检查再向助手申请同一把锁。
    need(!active && !borrowed && typeof leave === "function");
    borrowed = leave;
    try {
      const value = fn();
      need(!value || typeof value.then !== "function");
      return value;
    } finally { borrowed = undefined; }
  }
  // 分类只决定命令走向，不能据此开门。主动重建仍走 record，普通及续建仍走 use。
  const route = scope => visit(scope, t => kind(t));
  // 预取只固定用户所面对的原顺位。真正执行时仍须重走 route 和持有复核。
  const prepareAction = scope => visit(scope, t => {
    const mode = kind(t);
    const proof = mode === "cleared" ? require("./adapter.cjs").rebuildBasis(t.held,scope) : undefined;
    need(kind(t) === mode);
    return { mode, proof };
  });
  function canFound(scope) {
    return visit(scope,t=>!!t.held.creation(),{kind:"found"});
  }
  function prepareFound(scope) {
    return visit(scope,t=>{
      const h=t.held,{p,present}=classification(t);
      need(!present && p.kind==="untracked" && p.history==="untracked" && h.version()===0);
      empty(h);
      const proof=require("./rebuild-action.cjs").basis(scope,h.owner,h.publisher,h.sample().facts,null,0,h.creation());
      need(h.version()===0);
      return {mode:"found",proof};
    },{kind:"found"});
  }
  // 同一次点击占两步顺位。第一对明确阻断，第二对完全封口且库存核回后才能发租。
  function found(h,a,current) {
    const f=slot(h),k=enc([h.profile,h.library]);
    const check=()=>need(current()===true && h.assertHeld()===h.lease);
    check();empty(h);
    need(a.owner===h.owner && a.key===k && a.observed===0 && a.notice==="338/e5175");
    h.begin(a);
    const marker=h.foundMarker(a);
    const body=(seq,fields)=>enc({v:1,key:k,seq,id:enc([k,seq]),previous:enc([k,seq-1]),
      ...fields,scope:a.scope,request:a.request,notice:a.notice,genesis:a.genesis});
    const block=body(1,{op:"found",marker});
    const local=body(2,{op:"local",oldMarker:marker,grant:2,origin:a.binding,basis:a.binding,access:a.access,cache:a.cache});
    function land(role,prior,n,bytes,step,link=null) {
      check();
      const data=enc([1,role,k,n,bytes,step,link]);
      h.pre(role,prior,data);
      const result=f.publish(f[role],prior,data,check);
      f.stable(f[role],result);
      h.landed(role,result);
      return result;
    }
    const blocked=land("head",null,1,block,"blocked");
    const mirror=land("copy",null,1,block,"sealed",blocked.stamp);
    const candidate=land("copy",mirror,2,local,"candidate");
    const prepared=land("head",blocked,2,local,"prepared");
    const adopted=land("head",prepared,2,local,"adopted",enc([marker,enc([k,2])]));
    const sealed=land("copy",candidate,2,local,"sealed",adopted.stamp);
    f.stable(f.head,adopted);f.stable(f.copy,sealed);
    check();h.finish();check();
  }
  // 登记只携带值快照，不携带跨 await 的持有或可复用的发布许可。
  const enc = JSON.stringify;
  function facts(t, expected, transition = false) {
    const h = t.held, proof = h.sample(), s = proof.facts;
    need(proof.owner === h.owner && proof.lease === h.lease && proof.publisher === h.publisher &&
      s.profile === h.profile && s.library === h.library && s.currentId === h.library &&
      s.root === t.scope.root && s.entity === expected.entity && s.partition === h.partition &&
      s.registration === expected.row && s.registry.library === h.library &&
      s.registry.root === s.root && s.registry.entity === s.entity && s.registry.lineage === s.lineage &&
      s.registry.rev === expected.rev && s.registry.manifest === expected.digest &&
      (transition ? s.manifest === t.scope.digest :
        (s.rev === expected.rev && s.manifest === expected.digest)) &&
      Array.isArray(s.localReaders) && s.localReaders.includes(s.profile) &&
      ["clear","question","cancel","oldRoots","conflict","quarantine","handoff"].every(k => s.blocks[k] === null));
    const fields = [s.profile, s.library, s.root, s.entity, s.lineage, s.partition, s.access, s.session];
    need(fields.every(v => typeof v === "string" && v.length > 0));
    return { lineage: enc(fields), stop: JSON.parse(enc(s.stop)), cache: s.cache,
      binding: enc([s.registration, s.rev, s.manifest]) };
  }
  function slot(h) {
    const key = enc([h.profile, h.library]);
    return files(h, key);
  }
  function empty(h) {
    const f = slot(h);
    // 缺件只用于拒绝覆盖，绝不能产生初建资格。半套也不得补齐。
    for (const name of [f.head, f.copy])
      need(!require("node:fs").lstatSync(name, { throwIfNoEntry: false }));
  }
  function first(scope, lib, birth) {
    return visit(scope, t => {
      const { h, p, present } = classification(t);
      if (p.kind === "managed") return;
      // 此分支没有发布能力。仅凭缺件不认普通活跃，沿革不全时只承认受保护的当前登记。
      const untracked = p.kind === "untracked";
      if (!(untracked || (p.kind === "ordinary" && !present && p.history === "never-stopped") ||
            (p.kind === "cleared" && present))) return;
      const prior = registration(scope.profile, lib), initial = facts(t, prior);
      need(prior.digest === scope.digest && prior.rev === lib.db.rev);
      if (present) need(enc(initial.stop) === enc(slot(h).marker(scope.partition)) &&
        p.marker === initial.stop.entity);
      else need(initial.stop === null && p.marker === null);
      const conflict = () => { throw Error("已有记录或首建沿革冲突，保留停建"); };
      try { empty(h); }
      catch {
        // 已清且确实成对的旧槽仍按原顺序先写否决，不能以首次清理覆盖半套或陌生槽。
        if (p.kind === "cleared") {
          try { require("./adapter.cjs").rebuildBasis(h, scope); return; } catch {}
        }
        return conflict;
      }
      if (p.enrollment != null && p.enrollment !== "never-enrolled") return conflict;
      const newborn = p.kind === "ordinary" && birth?.row === prior.row && birth.stamp === prior.stamp;
      const origin = newborn ? "birth" : p.enrollment === "never-enrolled" ? "history" : "fresh-clear";
      const { owner, publisher, dirId, profile } = h;
      const baseVersion = h.version();
      function same(now, current) {
        heldNow(scope, now);
        const held = now.held;
        need(current() && held.owner === owner && held.publisher === publisher && held.dirId === dirId &&
          held.profile === profile && enc(registration(scope.profile, lib)) === enc(prior));
      }
      let spent = false;
      return (bound, current, checkQuestion, question, token) => {
        need(!spent && !active && !borrowed && bound === prior.entity);
        spent = true;
        // 问题在位时不能走要求无待办的发布检查，仍核本问题、原 P、目录及登记。
        const blocked = visit(scope, now => {
          same(now, current);
          checkQuestion();
          const path = require("node:path").join(scope.profile, "paused-" + scope.partition);
          if (present) {
            const old = slot(now.held).read(path);
            need(old.data === "paused" && old.stamp === initial.stop.entity);
          } else need(!require("node:fs").lstatSync(path, { throwIfNoEntry: false }));
          empty(now.held);
          need(typeof question === "string" && question && now.held.questionVersion() === baseVersion);
          now.held.begin({ kind:"first-stop", request:require("node:crypto").randomUUID(), question });
          same(now,current);
          checkQuestion();
          empty(now.held);
          return now.held.finish();
        }, { kind: "question", token, question, version:baseVersion });
        let finished = false;
        return (marker, issue) => {
          need(!finished && !active && !borrowed);
          finished = true;
          return visit(scope, now => {
            const held = now.held;
            const confirm = () => {
              same(now, current);
              need(physical(scope));
              const s = facts(now, prior);
              need(s.lineage === initial.lineage && s.binding === initial.binding &&
                enc(s.stop) === enc(slot(held).marker(scope.partition)) && s.stop.entity === marker &&
                (!initial.stop || initial.stop.entity !== marker));
              return s;
            };
            const stopped = confirm();
            need(held.version() === blocked);
            empty(held);
            const check = () => { need(enc(confirm()) === enc(stopped)); };
            try {
              // H0/R0 不沿用任何旧序或授权。本次登记消费与外部历史凭据不可相互兜底。
              need(enrollBlocked(held, issue(prior.row, origin), check) === "blocked");
              check();
              held.finish();
            } catch (error) { isolate(); throw error; }
          }, { kind: "enroll" });
        };
      };
    }, { kind:"first" });
  }
  function history(scope, lib) {
    return visit(scope, t => {
      const mode = kind(t);
      if (mode === "cleared") return;
      const old = registration(scope.profile, lib);
      need(old.digest === scope.digest);
      if (mode === "ordinary") return { old };
      // 先在旧清单仍在时核已接管决定。后续靠相同两件的完整字节及实体辨认否决插队。
      const h = t.held, f = slot(h);
      need(t.api.under(h, undefined, () => {}) === "eligible-local");
      const prior = facts(t, old), head = f.read(f.head), pair = enc([head, f.read(f.copy)]);
      const observed = JSON.parse(head.data)[3];
      const version = h.version(), request = require("node:crypto").randomUUID();
      let consumed = false, checked = false, target;
      function checkPair(now, expected, valid, transition) {
        const next = now.held, g = slot(next);
        need(valid() && physical(now.scope) && enc([g.read(g.head), g.read(g.copy)]) === pair);
        const s = facts(now, expected, transition);
        need(s.lineage === prior.lineage && s.cache === prior.cache &&
          enc(s.stop) === enc(prior.stop) && enc(s.stop) === enc(g.marker(next.partition)));
        return s;
      }
      return { old,
        before(order, next, valid, proposed) {
          during(order, () => visit(next, now => {
            need(!consumed && !checked && stamp(scope.profile) === old.stamp);
            checkPair(now, old, valid, true);
            // 临时登记已核验，下一步即替换。须先阻断旧许可，不能等新登记可见再追认。
            need(now.held.version() === version && proposed.rev > old.rev && proposed.digest === next.digest);
            target = enc([proposed.row,proposed.rev,proposed.digest]);
            now.held.begin({ kind:"ordinary-binding", request, observed, before:prior.binding, after:target });
            checkPair(now, old, valid, true);
          }, { kind: "before", old }));
          checked = true;
        },
        finish(order, next, valid, expected) {
          need(checked && !consumed && target === enc([expected.row,expected.rev,expected.digest]));
          consumed = true;
          during(order, () => visit(next, now => {
            const held = now.held;
            const check = () => {
              heldNow(next, now);
              need(valid() && enc(registration(next.profile, lib)) === enc(expected));
            };
            check();
            const after = checkPair(now, expected, valid, false);
            const action = Object.freeze({ kind: "ordinary-binding", owner: held.owner,
              key: enc([held.profile, held.library]), observed, request,
              before: prior.binding, after: after.binding });
            // 仅借外层登记锁。原适配器仍在每个落点调用原持有方 recheck，拒绝脱离本段的事件。
            need(now.api.advance(held, action, check) === "continued");
            check();
            need(kind(now) === "managed" && now.api.under(held, undefined, () => {}) === "eligible-local");
            check();
            held.finish();
          }, { kind: "advance", observed, request, before: prior.binding }));
        },
      };
    });
  }
  // 只在已获许可的同步调用内比较上下文，不另取目录持有，也不签发跨段许可证。
  function revision(scope) {
    need(active);
    heldNow(scope, active);
    return active.held.revision();
  }
  return Object.freeze({ use, item, flight, record, during, route, prepareAction, prepareFound, canFound, first, history, revision });
}
module.exports = Object.freeze({ bind });
