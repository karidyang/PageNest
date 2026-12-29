"use strict";

// 仅供可信主侧在一次受保护的核对内绑定。各见证由独立核验端在内存中加印，
// 每次检查有新的 cut。页面、存储和线程都不得指定印记，返回值也不能充当票据。
const stop = Object.freeze({ library: () => "hold", item: () => "hold" });
const mark = x => typeof x === "symbol" && Symbol.keyFor(x) === undefined;
const id = x => typeof x === "string" && x.length > 0 && x.trim() === x;
const serial = x => Number.isSafeInteger(x) && x > 0;
const matching = (a, b, keys) => keys.every(k => a[k] === b[k]);
const ids = (o, keys) => keys.every(k => id(o[k]));
const roles = ["decision", "latest", "current", "safety", "piece"];
const scope = ["profile", "library", "root", "entity", "partition", "lineage"];
const action = ["previous", "request", "commit", "origin", "access", "cache"];
const protections = ["pause", "clear", "question", "cancel", "oldRoots", "conflict", "quarantine", "handoff"];

// 只接收宿主内部的只读标量投影，不接受可扩展对象、缺项或带取值器的业务对象。
function exact(o, fields) {
  if (!o || typeof o !== "object" || !Object.isFrozen(o) ||
      Object.getPrototypeOf(o) !== Object.prototype || Reflect.ownKeys(o).length !== fields.length)
    return false;
  return fields.every(k => Object.hasOwn(Object.getOwnPropertyDescriptor(o, k) || {}, "value"));
}

function bindLocalCheck(seals, cut) {
  if (!exact(seals, roles) || !mark(cut) || !roles.every(k => mark(seals[k])) ||
      new Set([cut, ...roles.map(k => seals[k])]).size !== roles.length + 1) return stop;
  const signed = (o, role, fields) => exact(o, ["seal", "cut", ...fields]) &&
    o.seal === seals[role] && o.cut === cut;

  function library(d, h, b, g) {
    // 存下的显式决定与独立最新顺位必须指向同一件事，旧决定即使字节完整也可能已撤销。
    if (!signed(d, "decision", [...scope, ...action, "turn", "priorTurn", "kind", "notice"]) ||
        d.kind !== "user-rebuild-local" || d.notice !== "338/e5175" ||
        !serial(d.priorTurn) || !serial(d.turn) || d.turn !== d.priorTurn + 1 ||
        !ids(d, scope) || !ids(d, action) || d.previous === d.commit ||
        !signed(h, "latest", [...scope, ...action, "turn", "kind", "binding", "chain"]) ||
        !matching(d, h, [...scope, ...action, "turn"]) || h.kind !== "active-local" ||
        !id(h.binding) || h.chain !== (h.binding === d.origin ? "same" : "verified-continuity"))
      return "hold";

    // 清单可能有正常后继，只有同一授权链已逐次核准才沿用。换根或换权限代不能继承。
    if (!signed(b, "current", [...scope, "binding", "manifest", "registration", "access", "session"]) ||
        !matching(h, b, [...scope, "binding", "access"]) ||
        !ids(b, ["manifest", "registration", "session"]) ||
        !signed(g, "safety", [...protections, "binding", "manifest", "registration", "session",
          "commit", "turn", "cache", "access", "order", "publisher"]) ||
        !matching(b, g, ["binding", "manifest", "registration", "session", "access"]) ||
        !matching(h, g, ["commit", "turn", "cache"]) ||
        !protections.every(k => g[k] === "verified-idle") ||
        g.order !== "held" || g.publisher !== "current") return "hold";
    return "eligible-local";
  }

  function item(d, h, b, g, p) {
    // 库允许继续不等于有可用的选择。未决、部分、读取不明均保留给原有复核流程。
    if (library(d, h, b, g) !== "eligible-local" ||
        !signed(p, "piece", ["binding", "manifest", "session", "access", "commit", "cache",
          "relation", "stamp", "read", "choice", "selectedStamp", "attempt"]) ||
        !matching(b, p, ["binding", "manifest", "session", "access"]) ||
        !matching(h, p, ["commit", "cache"]) || !id(p.stamp) ||
        p.relation !== "active" || p.read !== "current") return "hold";
    if (p.choice === "absent" && p.selectedStamp === null && p.attempt === null) return "build";
    if (p.choice === "complete" && p.selectedStamp === p.stamp && id(p.attempt)) return "retain";
    return "hold";
  }
  return Object.freeze({ library, item });
}
module.exports = Object.freeze({ bindLocalCheck });
