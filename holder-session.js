const readline = require("node:readline");
const { session, bounded } = require("./read-session");

// 每次独占只使用一对私有管道。序号由双方独立计数，旧会话或重复终答不能授权下一条命令。
async function held(child, nonce, run) {
  const parent = session.getStore()?.signal;
  const control = new AbortController(),
    { signal } = control;
  let exited = false,
    escalation,
    pending = false,
    sequence = 0;
  const stopped = new Promise((resolve) => {
    const done = () => {
      exited = true;
      clearTimeout(escalation);
      resolve();
    };
    child.once("exit", done);
    // 启动失败时不会有 exit。
    child.once("close", () => {
      if (!child.pid) done();
    });
  });
  const revoke = () =>
    control.abort(Error("目标或登记失锁，停止操作，请保留现场核对"));
  const cancel = () => control.abort(parent.reason);
  const terminate = () => {
    child.stdin.destroy();
    if (exited || !child.pid) return;
    // 不能仅关闭输入等待复制自然结束。只向本次子进程发信号，退出事件才是释放写权的依据。
    escalation = setTimeout(() => {
      if (!exited) child.kill("SIGKILL");
    }, 2000);
    child.kill("SIGTERM");
  };
  signal.addEventListener("abort", terminate, { once: true });
  for (const io of [child.stdin, child.stdout]) {
    io.on("error", revoke);
    io.once("close", revoke);
  }
  child.stdout.once("end", revoke);
  child.stdin.once("finish", revoke);
  child.once("exit", revoke);
  child.on("error", revoke);
  const reader = readline.createInterface({ input: child.stdout });
  reader.on("error", revoke);
  const lines = reader[Symbol.asyncIterator]();
  parent?.addEventListener("abort", cancel, { once: true });
  if (parent?.aborted) cancel();
  async function exchange(line, limit, body) {
    signal.throwIfAborted();
    if (pending) {
      revoke();
      throw signal.reason;
    }
    pending = true;
    const tag = nonce + ":" + sequence++,
      prefix = tag + " ";
    try {
      if (line) {
        if (/[\r\n]/.test(line)) throw Error("指令包含非法换行");
        const header = Buffer.from(line + "\t" + tag + "\n");
        child.stdin.write(body ? Buffer.concat([header, body]) : header);
      }
      let written = 0;
      for (;;) {
        signal.throwIfAborted();
        // 给已验证的 18 秒延迟留余量。复制只按已写入增量续期，不按文件总耗时限时。
        const { done, value } = await bounded(
          lines.next(),
          60000,
          control,
          "持锁助手持续无响应，已停止等待。请保留现场，核对目标后显式重开",
        );
        signal.throwIfAborted();
        if (done || !value.startsWith(prefix))
          throw Error("助手回执与当前指令不符");
        const result = value.slice(prefix.length);
        if (!result.startsWith("progress ")) return result;
        const bytes = Number(result.slice(9));
        if (
          !line?.startsWith("copy ") ||
          !/^progress [1-9]\d*$/.test(result) ||
          !Number.isSafeInteger(limit) ||
          !Number.isSafeInteger(bytes) ||
          bytes <= written ||
          bytes > limit
        )
          throw Error("复制进度异常");
        written = bytes;
      }
    } catch (e) {
      control.abort(e);
      throw signal.reason;
    } finally {
      pending = false;
    }
  }
  try {
    const greeting = await exchange();
    if (greeting !== "locked")
      throw Error(
        "不能取得独占保护，请选择启用所有权的本地 APFS 或 HFS+ 私有目录",
      );
    return await session.run(control, async () => {
      const result = await run(signal, exchange, revoke);
      signal.throwIfAborted();
      return result;
    });
  } finally {
    parent?.removeEventListener("abort", cancel);
    if (!signal.aborted) {
      signal.removeEventListener("abort", terminate);
      revoke();
      child.stdin.end();
      try {
        await bounded(stopped, 2000, null, "持锁助手未退出，请保留现场核对");
      } catch (error) {
        terminate();
        await stopped;
        throw error;
      }
    }
    // 若内核仍未返回，保持上层忙状态和索引隔离，禁止未证停机的旧写者与新会话并存。
    await stopped;
    reader.close();
  }
}
module.exports = { held };
