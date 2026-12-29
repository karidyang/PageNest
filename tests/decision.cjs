"use strict";
const assert = require("node:assert/strict");
const actions = require("../rebuild-action.cjs");

// 只有上游核清后的实体和当前页面这一次点击能够组成决定。换库、换代或换件须使重验失败。
module.exports = function decide(scope, inspect) {
  const page = actions.create(), owner = Symbol(), publisher = Symbol(), frame = {};
  const entry = "settingsRebuild", notice = "338/e5175", event = { senderFrame: frame };
  const first = inspect();
  const current = () => scope.session(first.lib) && inspect().registration === first.registration;
  const basis = actions.basis(scope, owner, publisher, first, first.stop.entity, first.observed);
  const request = page.prepare(entry, first.session, frame, current, "cleared", basis);
  return page.invoke(event, entry, first.session, request, notice, action => {
    const intent = { kind: "rebuild", event, frame, notice, action, current };
    const service = actions.provider(scope), decision = service.take(service.claim(intent));
    actions.recheck(decision, owner, publisher, inspect());
    assert.equal(decision.notice, notice);
    assert.throws(() => service.claim(intent));
    return decision;
  });
};
