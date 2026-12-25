const assert = require("node:assert/strict");
module.exports = function verdict(c, trace, state) {
  const fail = ["loss", "late", "stall", "channel", "eio"].includes(c.mode);
  assert(state.originals && state.snapshot && state.chain);
  assert.equal(state.error, fail);
  assert.equal(state.intent, fail);
  assert.equal(state.stage, fail);
  for (const k of ["published", "retired", "registered", "unseal", "activated"])
    assert.equal(state[k], !fail, k);
  if (c.mode === "clean") return;
  const take = (event, match = {}) =>
    trace.filter(
      (e) =>
        e.event === event &&
        Object.entries(match).every(([k, v]) => e[k] === v),
    );
  const one = (...args) => {
    const a = take(...args);
    assert.equal(a.length, 1, JSON.stringify(args));
    return a[0];
  };
  const intent = one("intent");
  const opened = take("open", { role: "witness" });
  assert.deepEqual(
    opened.map((e) => e.round),
    fail ? Array.from({ length: c.round }, (_, i) => i + 1) : [1, 2],
  );
  for (const w of opened) {
    const ctx = { role: w.role, round: w.round };
    assert(w.us >= intent.us);
    assert(take("request", ctx).length >= 2);
    assert.equal(take("request", ctx).length, take("callback", ctx).length);
    const closed = one("closed", ctx);
    if (fail && w.round === c.round) {
      assert.equal(take("request", ctx).length, 2);
      assert.equal(closed.consumed, 65536);
      assert.equal(take("consumed", ctx).length, 1);
      assert.equal(take("eof", ctx).length, 0);
      continue;
    }
    const done = one("eof", ctx);
    assert.equal(done.consumed, w.size);
    assert.equal(done.delivered, w.size);
  }
  if (!fail)
    assert.deepEqual(
      take("open")
        .slice(0, 6)
        .map((e) => e.role),
      ["source", "witness", "snapshot", "stage", "source", "witness"],
    );
  const dead = one("holderExit");
  if (c.mode === "slow") {
    const chunks = take("slowChunk", { role: "witness", round: c.round });
    assert(chunks.at(-1).us - chunks[0].us > 15000000);
    assert(chunks.length >= 2 && chunks.every((x) => x.delayUs >= 100000));
    assert(
      take("heartbeat").some(
        (x) => x.live && x.us >= chunks[0].us && x.us < chunks.at(-1).us,
      ),
    );
  }
  if (fail) {
    for (const op of ["publish", "release", "activate"])
      assert.equal(take("send", { op }).length, 0);
    assert.equal(take("send").filter((e) => e.us > intent.us).length, 0);
  } else
    for (const value of ["published", "activated"]) one("reply", { value });
  if (["loss", "late", "stall", "channel", "eio", "delay"].includes(c.mode)) {
    const gate = one("gate", { role: "witness", round: c.round, id: 2 });
    const end =
      c.mode === "eio"
        ? one("forcedError")
        : ["stall", "channel"].includes(c.mode)
          ? dead
          : one("resume");
    assert.equal(take("forcedError").length, c.mode === "eio" ? 1 : 0);
    if (c.mode === "channel") assert(one("disconnect").live);
    if (c.mode === "stall") assert(end.us - gate.us >= 14900000);

    assert(end.us >= gate.us);
    if (c.mode === "eio") assert(end.us - gate.us >= 4900000);
    if (c.mode === "delay") assert(end.us - gate.us >= 2900000);
    if (c.mode === "late") assert(end.us - dead.us >= 2900000);
    assert(
      !trace.some(
        (x) =>
          x.us > gate.us &&
          x.us < end.us &&
          ["deliver", "eof"].includes(x.event) &&
          x.role === "witness" &&
          x.round === c.round &&
          x.id === 2,
      ),
    );
    if (c.mode === "late" || c.mode === "loss") {
      assert.equal(dead.signal, "SIGTERM");
      assert(gate.us <= dead.us && dead.us <= end.us);
      assert.equal(end.live, false);
      assert(
        one("deliver", { role: "witness", round: c.round, id: 2 }).us >=
          dead.us,
      );
    }
    if (!["loss", "channel"].includes(c.mode))
      assert(take("heartbeat").some((e) => e.us > gate.us && e.us < end.us));
  }
};
