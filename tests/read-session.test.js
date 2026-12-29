const { test } = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { session, withFile } = require("../read-session");

for (const late of ["成功", "失败"]) {
  test("撤权后拒收迟到" + late + "，关闭仅一次", async (t) => {
    const pending = Promise.withResolvers(),
      asked = Promise.withResolvers();
    const ctrl = new AbortController();
    let closed = 0,
      reads = 0;
    t.mock.method(fs, "open", async () => ({
      read: () => {
        reads++;
        asked.resolve();
        return pending.promise;
      },
      close: async () => {
        closed++;
      },
    }));
    const operation = session.run(ctrl, () =>
      withFile("synthetic", (_, consume) =>
        consume(() => assert.fail("迟到块不可消费")),
      ),
    );
    await asked.promise;
    ctrl.abort(Error("撤权"));
    await assert.rejects(operation, /撤权/);
    if (late === "成功") pending.resolve({ bytesRead: 1 });
    else pending.reject(Error("迟到错误"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 1);
    assert.equal(closed, 1);
  });
}
test("在途读导致关闭不返回时仍有界结束", async (t) => {
  const closing = Promise.withResolvers(),
    started = Promise.withResolvers();
  t.mock.method(fs, "open", async () => ({
    close() {
      started.resolve();
      return closing.promise;
    },
  }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = withFile("synthetic", async () => 42);
  await started.promise;
  t.mock.timers.tick(2001);
  await assert.rejects(result, /关闭读取句柄超时/);
  closing.reject(Error("迟到关闭错误"));
});
test("超时后才取得的句柄也必须关闭", async (t) => {
  const opening = Promise.withResolvers(),
    closed = Promise.withResolvers();
  t.mock.method(fs, "open", () => opening.promise);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = withFile("synthetic", async () => assert.fail("授权失效"));
  t.mock.timers.tick(15001);
  await assert.rejects(result, /无进展/);
  opening.resolve({ close: () => closed.resolve(true) });
  assert(await closed.promise);
});
