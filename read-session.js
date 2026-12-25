const { AsyncLocalStorage } = require("node:async_hooks");
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const session = new AsyncLocalStorage();

// 仅限本地文件。给已验证的 3 秒延迟留五倍余量，每次真实消费后重新计时。
// 不按整件或整轮限时，避免惩罚持续推进的大文件。
const idle = 15000;
function bounded(work, ms, controller, message) {
  const signal = controller?.signal;
  signal?.throwIfAborted();
  let timer, cancel;
  const stop = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(() => {
      const error = Error(message);
      controller?.abort(error);
      reject(error);
    }, ms);
  });
  // 底层系统调用不一定可中断。即使退出比赛也必须接住迟到的异步错误。
  return Promise.race([work, stop]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  });
}
const wait = (work, control) =>
  bounded(work, idle, control, "读取持续无进展，已停止操作，请保留现场核对");
async function withFile(path, run) {
  const control = session.getStore() || new AbortController();
  const { signal } = control;
  signal.throwIfAborted();
  const opening = fs.open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0),
  );
  let h;
  try {
    h = await wait(opening, control);
  } catch (err) {
    opening.then((file) => file.close()).catch(() => {});
    throw err;
  }
  try {
    signal.throwIfAborted();
    const step = async (start) => {
      signal.throwIfAborted();
      const value = await wait(start(), control);
      signal.throwIfAborted();
      return value;
    };
    // 独占缓冲区，未消费前绝不预取。撤权后迟到的块没有进入摘要或触发下一读的路径。
    const consume = async (accept) => {
      const buf = Buffer.allocUnsafe(65536);
      for (;;) {
        const { bytesRead } = await step(() =>
          h.read(buf, 0, buf.length, null),
        );
        signal.throwIfAborted();
        if (!bytesRead) return;
        accept(buf.subarray(0, bytesRead));
      }
    };
    return await run(h, consume, step);
  } finally {
    // FileHandle 会等待在途 I/O，不能直接关闭数字 fd，避免迟到回调误用复用的句柄。
    try {
      await bounded(h.close(), 2000, null, "关闭读取句柄超时，请保留现场核对");
    } finally {
      signal.throwIfAborted();
    }
  }
}
module.exports = { session, withFile, bounded };
