const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { session } = require("../read-session");
const { verified, rootId } = require("../protection");
const turn = () => new Promise((resolve) => setImmediate(resolve));
const stats = {
  dev: 1n,
  ino: 2n,
  size: 0n,
  mtimeNs: 3n,
  ctimeNs: 4n,
  nlink: 1n,
  isFile: () => true,
};
const file = { size: 0, hash: createHash("sha256").digest("hex") };
for (const phase of [1, 2])
  for (const late of ["成功", "失败"]) {
    test(
      "第" + phase + "次路径查询被撤权，重开后旧结果迟到" + late,
      async (t) => {
        const gate = Promise.withResolvers(),
          entered = Promise.withResolvers();
        let queries = 0,
          opens = 0,
          closed = 0,
          reads = 0;
        t.mock.method(fs, "lstat", () => {
          if (++queries !== phase) return Promise.resolve(stats);
          entered.resolve();
          return gate.promise;
        });
        t.mock.method(fs, "open", async () => {
          opens++;
          return {
            stat: async () => stats,
            read: async () => {
              reads++;
              return { bytesRead: 0 };
            },
            close: async () => {
              closed++;
            },
          };
        });
        const ctrl = new AbortController();
        const operation = session.run(ctrl, () => verified("synthetic", file));
        let error;
        operation.catch((e) => (error = e));
        await entered.promise;
        ctrl.abort(Error("撤权"));
        await turn();
        assert.equal(error?.message, "撤权");
        assert.equal(closed, phase - 1);
        await session.run(new AbortController(), () =>
          verified("synthetic", file),
        );
        if (late === "成功") gate.resolve(stats);
        else gate.reject(Error("迟到"));
        await turn();
        assert.deepEqual([opens, closed, reads], [phase, phase, phase]);
      },
    );
  }
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { held } = require("../holder-session");
function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    pid: 123,
  });
  const sent = [],
    signals = [];
  const exit = () => child.emit("exit");
  child.kill = (s) => signals.push(s);
  child.stdin.on("data", (b) => sent.push(String(b)));
  child.stdin.on("finish", exit);
  const reply = (value, key = "new:1") =>
    child.stdout.write(key + " " + value + "\n");
  const start = (fn) => {
    const r = held(child, "new", fn);
    reply("locked", "new:0");
    return r;
  };
  return { child, start, exit, sent, signals, reply };
}
for (const state of ["未送达", "已执行丢回执"]) {
  test(state + "不得推断磁盘，未证退出禁止重入", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture();
    let disk = "O",
      busy = true;
    f.child.stdin.on("data", () => {
      if (state === "已执行丢回执") disk = "N";
    });
    const op = f
      .start(async (_, exchange) => {
        await exchange("publish");
        await exchange("activate");
      })
      .finally(() => {
        busy = false;
      });
    await turn();
    t.mock.timers.tick(60001);
    await turn();
    assert.deepEqual(f.signals, ["SIGTERM"]);
    assert(f.child.stdin.destroyed);
    t.mock.timers.tick(2001);
    await turn();
    assert.deepEqual(f.signals, ["SIGTERM", "SIGKILL"]);
    assert(busy);
    f.exit();
    await assert.rejects(op, /持续无响应/);
    assert.equal(disk, state === "未送达" ? "O" : "N");
    const newer = fixture();
    const fresh = newer.start((_, exchange) => exchange("verify"));
    await turn();
    f.reply("published");
    newer.reply("verified");
    assert.equal(await fresh, "verified");
    assert.deepEqual(f.sent, ["publish\tnew:1\n"]);
    assert.deepEqual(newer.sent, ["verify\tnew:1\n"]);
  });
}
test("模拟持续复制超过单次静默上限，延迟终答仍成功", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const op = f.start((_, exchange) => exchange("copy 123", 8));
  await turn();
  for (const value of ["progress 4", "progress 8", "done"]) {
    t.mock.timers.tick(30000);
    f.reply(value);
    await turn();
  }
  assert.equal(await op, "done");
  assert.deepEqual(f.signals, []);
});
for (const [value, key] of [
  ["progress 4", "new:1"],
  ["progress 9", "new:1"],
  ["done", "old:1"],
  ["done", "new:0"],
]) {
  test("拒绝旧回执或虚假进展 " + key + " " + value, async () => {
    const f = fixture();
    const op = f.start((_, exchange) => exchange("copy 123", 8));
    await turn();
    f.reply("progress 4");
    f.reply(value, key);
    await turn();
    assert.deepEqual(f.signals, ["SIGTERM"]);
    f.exit();
    await assert.rejects(op, /回执|进度/);
  });
}
for (const reason of ["cancel", "pipe", "exit"]) {
  test("根路径等待时" + reason + "撤权，迟到结果不能发命令", async (t) => {
    const parent = new AbortController(),
      f = fixture();
    const gate = Promise.withResolvers();
    t.mock.method(fs, "lstat", async () => ({ isDirectory: () => true }));
    t.mock.method(fs, "realpath", () => gate.promise);
    const op = session.run(parent, () =>
      f.start(async (_, exchange) => {
        await rootId("synthetic");
        await exchange("publish");
      }),
    );
    const rejected = assert.rejects(op, /失锁|取消/);
    await turn();
    if (reason === "cancel") parent.abort(Error("取消"));
    if (reason === "pipe") f.child.stdout.destroy();
    await turn();
    if (reason !== "exit") assert.deepEqual(f.signals, ["SIGTERM"]);
    f.exit();
    await rejected;
    gate.resolve("synthetic");
    await turn();
    assert.deepEqual(f.sent, []);
  });
}
