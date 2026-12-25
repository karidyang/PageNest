const assert = require("node:assert/strict");
// 分类只看观测事实，回执状态不能代替磁盘判定。脚本救援和产品主动返回必须分开。
function disk({
  source,
  snapshot,
  stage,
  published,
  O,
  N,
  intent,
  activated,
  registered,
}) {
  if (
    !O ||
    !N ||
    O === N ||
    source !== O ||
    snapshot !== O ||
    intent === activated
  )
    return "stop";
  if (stage === N && !published && intent && !registered) return "unpublished";
  if (!stage && published === N && intent && !registered)
    return "publishedPending";
  if (!stage && published === N && activated && registered) return "committed";
  return "stop";
}
function classify({
  timedOut,
  busy,
  loss,
  returned,
  release,
  stop,
  late,
  second,
  progress,
}) {
  if (timedOut) return "testTimeout";
  if (progress) return returned ? "movingCompleted" : "moving";
  if (!returned) return busy ? "pendingBusy" : "unresolved";
  if (stop && stop < returned) return "driverStoppedHelper";
  if (loss && release && returned >= release) return "lossWaitedForRelease";
  if (loss && late && second && returned < second && second <= late)
    return "lateAfterReopen";
  if (loss) return "revoked";
  return release && release < returned ? "releasedByDriver" : "autonomous";
}
function check(mode, round, p) {
  const one = (kind) => {
    const a = p.filter((x) => x.event === kind);
    assert.equal(a.length, 1, kind);
    return a[0];
  };
  const g = one("gate"),
    end = one("late");
  assert(g.alive && end.us >= g.us);
  assert(p.some((x) => x.event === "intent"));
  const held = p.filter(
    (x) => x.event === "send" && x.gen === 1 && x.us > g.us && x.us < end.us,
  );
  assert.equal(held.length, 0);
  if (
    mode.startsWith("pre") ||
    mode.startsWith("post") ||
    mode === "readLate"
  ) {
    assert.equal(g.pass, round);
    assert.equal(g.fd === null, mode.startsWith("pre"));
    if (mode.startsWith("post"))
      assert(
        p.some(
          (x) =>
            x.event === "eof" &&
            x.pass === round &&
            x.us <= g.us &&
            x.bytes === 2097165,
        ),
      );
  }
  if (mode === "unsent") one("dropped");
  if (mode.startsWith("ack"))
    assert(
      p.some(
        (x) => x.event === "raw" && x.op === "publish" && x.ok && x.gen === 1,
      ),
    );
  if (mode === "copyLong")
    assert(
      p.some((x) => x.event === "consent" && x.kind === "copy") &&
        g.point === "copy",
    );
  if (!mode.endsWith("Delay") && mode !== "copyLong") {
    assert(!p.some((x) => x.event === "send" && x.gen === 1 && x.us > g.us));
    assert(
      p.some(
        (x) =>
          x.event === "exit" &&
          x.gen === 1 &&
          (x.signal === "SIGTERM" || x.code === 0),
      ),
    );
  }
  for (const x of p.filter((x) => x.event === "open"))
    assert(
      p.some((y) => y.event === "closed" && y.pass === x.pass && y.fd === x.fd),
    );
}
module.exports = { disk, classify, check };
