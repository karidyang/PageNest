const { Worker } = require("node:worker_threads"),
  fs = require("node:fs"),
  { join, extname } = require("node:path"),
  { execFile } = require("node:child_process");

const lost = Object.freeze({
  authorizationLost: true, sourceFailed: true, error: "本次读取已失效",
});

// 只在持有内同步发起。后检失败时仍要接回已经打开的句柄、已经启动的任务，再丢弃结果。
function reader(permit, signal, turn) {
  let revoked = false, file, identity;
  const tag = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid, s.gid].join(":");
  function verify(s) {
    if (!s.isFile() || s.nlink !== 1n || (identity && identity !== tag(s))) throw lost;
    identity = tag(s);
  }
  function begin(fn) {
    let entered = false, value, failure;
    // 中止通知也可能来自异步 close 回调。已知失效时绝不再进持有，避免在已记脏的使用段抛出撤销。
    if (revoked || signal?.aborted) { revoked=true; throw lost; }
    try {
      const ok = permit(() => {
        if (entered || revoked || signal?.aborted) throw lost;
        if (file !== undefined) {
          verify(fs.lstatSync(file, { bigint: true }));
          fs.accessSync(file, fs.constants.R_OK);
        }
        entered = true;
        try { value = fn(); } catch (error) { failure = { error }; }
      });
      if (ok !== true || !entered) revoked = true;
    } catch {
      revoked = true;
    }
    if (!entered) throw lost;
    if (failure) throw revoked ? lost : failure.error;
    return value;
  }
  function check() {
    begin(() => {});
    if (revoked) throw lost;
  }
  return {
    begin, check, verify, turn,
    // 回调只交还原结果，重新核权前必须等本地同步段退持。让路超时也须排空真实退出通知。
    later(fn) {
      if (signal?.aborted) revoked=true;
      if (!turn || revoked) return fn();
      turn().then(fn, () => { revoked=true; fn(); });
    },
    bind(path) { file = path; },
    current() {
      try { check(); return true; } catch { return false; }
    },
  };
}

async function native(file, signal, access) {
  const deadline = performance.now() + 90000;
  if (process.platform !== "darwin")
    return { error: "PDF 和图片识别仅支持 Mac" };
  const tool = join(
    __dirname,
    fs.existsSync(join(__dirname, "recognize")) ? "recognize" : "dist/recognize",
  );
  for (let again = false; ; again = true) {
    const bounded = !again && /\.(png|jpe?g)$/i.test(file);
    const attempt = access.begin(() => {
      const start = performance.now();
      const remaining = Math.floor(deadline - start);
      if (remaining <= 0 || signal?.aborted) return;
      const timeout = bounded ? Math.min(15000, remaining) : remaining;
      const reply = Promise.withResolvers(), closed = Promise.withResolvers(),
        exited = Promise.withResolvers();
      // 此宿主的 execFile 在 signal 中止时可能只发送 TERM。先向原子进程发 KILL，
      // 仍分别等回调、exit 和 close。已退出的句柄不能按旧编号重发信号。
      let child;
      const interrupt = () => {
        if (child?.pid && child.exitCode === null && child.signalCode === null)
          try { child.kill("SIGKILL"); } catch { /* 退出无法确认时由外层总期限保全现场。 */ }
      };
      signal?.addEventListener("abort",interrupt,{once:true});
      try {
        child = execFile(tool, [file],
        { signal, timeout, killSignal: "SIGKILL", maxBuffer: 8000000 },
        (err, out) => {
          const at=performance.now();
          access.later(() => reply.resolve({ err, out, at, valid: access.current() }));
        },
        );
      } catch (error) {
        signal?.removeEventListener("abort",interrupt);
        throw error;
      }
      // 取消可能先走 error 回调。未取得 PID 的启动失败只能报错，绝不能当成可重试的退出。
      child.once("exit", (code, reason) => {
        access.later(() => { access.current(); exited.resolve({ code, reason }); });
      });
      child.once("close", () => {
        signal?.removeEventListener("abort",interrupt);
        access.later(() => { access.current(); closed.resolve(); });
      });
      return { start, timeout, reply: reply.promise, closed: closed.promise,
        exited: child.pid ? exited.promise : null };
    });
    if (!attempt) return { error: "识别已取消或超时" };
    const [{ err, out, at, valid }, exit] = await Promise.all([
      attempt.reply, attempt.exited, attempt.closed,
    ]);
    if (access.turn) await access.turn();
    if (!valid || !access.current()) return lost;
    if (at >= deadline) return { error: "识别超时" };
    if (bounded && err?.killed && err.signal === "SIGKILL" &&
        err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
        exit?.reason === "SIGKILL" && at - attempt.start >= attempt.timeout &&
        !signal?.aborted) continue;
    if (err)
      return {
        error: err.killed
          ? "识别超时或输出过大"
          : {
              2: "图片或 PDF 损坏",
              3: "需要密码或禁止复制",
              4: "超过 4000000 字节正文上限",
              7: "超过 100 页，请拆分 PDF",
              8: "超过 6000 万像素，请缩小图片",
              9: "系统不支持该图片长边，请拆分图片",
              5: "系统文字识别失败",
              6: "识别内存超过上限",
              ENOENT: "识别组件未安装",
            }[err.code] || "识别进程异常退出",
      };
    if (exit?.code !== 0 || exit.reason) return { error: "识别进程异常退出" };
    try {
      return { parts: require("./chunks").merge(JSON.parse(out)), attempts: again ? 2 : 1 };
    } catch {
      return { error: "识别输出异常" };
    }
  }
}

const IDLE_WORKER_MS = 5000;
// 常驻单槽 Worker：仅首次加载并预编译 extract.bundle.js / extract.js；每项任务在独立局部作用域运行，
// 保持原有 workerData/parentPort 契约与 160MB 堆限，任何异常/取消/超时均由宿主立即 terminate 并重建。
const RUNNER_SOURCE = `"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const Module = require("node:module");
const wt = require("node:worker_threads");
const entry = wt.workerData.entry;
const dir = path.dirname(entry);
const baseRequire = Module.createRequire(entry);
const compiled = new vm.Script(Module.wrap(fs.readFileSync(entry, "utf8")), { filename: entry });
const runner = compiled.runInThisContext();
wt.parentPort.on("message", (job) => {
  let sent = false;
  const reply = (payload) => {
    if (sent) return;
    sent = true;
    wt.parentPort.postMessage({ id: job.id, payload });
  };
  const jobMod = { exports: {} };
  const jobRequire = (id) => {
    if (id === "node:worker_threads" || id === "worker_threads") {
      return { ...wt, workerData: job.data, parentPort: { postMessage: reply } };
    }
    return baseRequire(id);
  };
  try {
    runner(jobMod.exports, jobRequire, jobMod, entry, dir);
  } catch (err) {
    reply({ sourceUnknown: "worker", error: err?.message || "解析失败或内存不足" });
  }
});
`;

const supportsPersistentWorker =
  typeof Worker === "function" &&
  typeof Worker.prototype?.postMessage === "function" &&
  typeof Worker.prototype?.terminate === "function";

let extractSlot = null;

function disposeExtractSlot(slot) {
  if (!slot) return;
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  if (extractSlot === slot) extractSlot = null;
  try {
    slot.worker.terminate().catch(() => {});
  } catch {}
}

function parkExtractSlot(slot) {
  if (extractSlot !== slot) return;
  slot.busy = false;
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    if (extractSlot === slot && !slot.busy) disposeExtractSlot(slot);
  }, IDLE_WORKER_MS);
  if (typeof slot.idleTimer.unref === "function") slot.idleTimer.unref();
  if (typeof slot.worker.unref === "function") slot.worker.unref();
}

function runOneShotDocumentWorker(entry, file, ext, signal, expected, access, deadline, timeout, failed) {
  return new Promise(resolve => {
    const worker = new Worker(entry, {
      workerData: { file, ext, expected },
      resourceLimits: { maxOldGenerationSizeMb: 160 },
    });
    // 首答锁定结果，真正 exit 才允许上层删除临时件。终止请求和错误通知均不能代替等退。
    let answer, timer, stopping = false, broken = false;
    function disarm() {
      clearTimeout(timer);
      timer = undefined;
    }
    function stop() {
      if (stopping) return;
      stopping = true;
      disarm();
      try { worker.terminate().catch(() => { broken = true; }); }
      catch { broken = true; }
    }
    const abort = () => {
      answer = { sourceUnknown: "cancel", error: "解析已取消" };
      stop();
    };
    function arm(delay) {
      const pending = setTimeout(() => access.later(() => {
        // 已撤销或替换的回调不能再停止任务，核权期间也可能同步取消。
        if (timer !== pending) return;
        if (answer) return stop();
        const current = access.current();
        if (timer !== pending) return;
        // 定时器可能早醒。只续等原截止前的余量，首答仍按到达时刻判定。
        const left = deadline - performance.now();
        if (current && left > 0) return arm(left);
        answer = current ? timeout : lost;
        stop();
      }), Math.max(1, Math.ceil(delay)));
      timer = pending;
    }
    arm(deadline - performance.now());
    worker.on("message", result => {
      if (answer) return;
      const at = performance.now();
      access.later(() => {
      if (answer) return;
      if (!access.current()) {
        answer = lost;
        stop();
      } else if (!result?.sourceFailed && at >= deadline) {
        answer = timeout;
        stop();
      } else {
        disarm();
        answer = result || failed;
      }
      });
    });
    const fail = () => {
      broken = true;
      access.later(() => {
        if (!access.current()) answer = lost;
        answer ??= failed;
      });
    };
    worker.on("error", fail);
    worker.on("messageerror", () => { fail(); stop(); });
    worker.once("exit", code => {
      disarm();
      signal?.removeEventListener("abort", abort);
      access.later(() => {
      if (!access.current()) answer = lost;
      if (!answer || ((code !== 0 || broken) && !answer.sourceUnknown && !answer.sourceFailed))
        answer = failed;
      resolve(answer);
      });
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function documentText(file, ext, signal, expected, access) {
  const deadline = performance.now() + 20000;
  const entry = join(__dirname, fs.existsSync(join(__dirname, "extract.bundle.js"))
    ? "extract.bundle.js" : "extract.js");
  const timeout = { sourceUnknown: "timeout", error: "解析超时" };
  const failed = { sourceUnknown: "worker", error: "解析失败或内存不足" };
  return access.begin(() => {
    if (performance.now() >= deadline) return timeout;
    if (!supportsPersistentWorker || (extractSlot && extractSlot.busy)) {
      return runOneShotDocumentWorker(entry, file, ext, signal, expected, access, deadline, timeout, failed);
    }
    if (extractSlot && extractSlot.entry !== entry) {
      disposeExtractSlot(extractSlot);
    }
    if (!extractSlot) {
      const worker = new Worker(RUNNER_SOURCE, {
        eval: true,
        workerData: { entry },
        resourceLimits: { maxOldGenerationSizeMb: 160 },
      });
      const created = { worker, entry, busy: false, idleTimer: null, nextId: 1 };
      worker.once("exit", () => {
        if (extractSlot === created) {
          if (created.idleTimer) clearTimeout(created.idleTimer);
          created.idleTimer = null;
          extractSlot = null;
        }
      });
      extractSlot = created;
    }
    const slot = extractSlot;
    const worker = slot.worker;
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    slot.busy = true;
    if (typeof worker.ref === "function") worker.ref();
    const jobId = slot.nextId++;

    return new Promise(resolve => {
      let answer, timer, stopping = false, terminatedByHost = false, broken = false, settled = false;
      function disarm() {
        clearTimeout(timer);
        timer = undefined;
      }
      function detach() {
        disarm();
        signal?.removeEventListener("abort", abort);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("messageerror", onMessageError);
        worker.off("exit", onExit);
      }
      function finishReusable(res) {
        if (settled) return;
        settled = true;
        detach();
        parkExtractSlot(slot);
        resolve(res);
      }
      function stop(hostClean = false) {
        if (stopping) return;
        stopping = true;
        if (hostClean) terminatedByHost = true;
        disarm();
        if (extractSlot === slot) extractSlot = null;
        try { worker.terminate().catch(() => { broken = true; }); }
        catch { broken = true; }
      }
      const abort = () => {
        if (settled) return;
        answer = { sourceUnknown: "cancel", error: "解析已取消" };
        stop();
      };
      function arm(delay) {
        const pending = setTimeout(() => access.later(() => {
          if (settled || timer !== pending) return;
          if (answer) return stop();
          const current = access.current();
          if (settled || timer !== pending) return;
          const left = deadline - performance.now();
          if (current && left > 0) return arm(left);
          answer = current ? timeout : lost;
          stop();
        }), Math.max(1, Math.ceil(delay)));
        timer = pending;
      }
      function onMessage(msg) {
        if (settled || answer || !msg || msg.id !== jobId) return;
        const result = msg.payload;
        const at = performance.now();
        access.later(() => {
          if (settled || answer) return;
          if (!access.current()) {
            answer = lost;
            stop();
          } else if (!result?.sourceFailed && at >= deadline) {
            answer = timeout;
            stop();
          } else if (!result || result.error || result.sourceFailed || result.sourceUnknown) {
            // 任何解析报错、超限或读取失效都立即销毁并等待 Worker 真实退出，保持隔离边界与临时件清理安全。
            disarm();
            answer = result || failed;
            stop(Boolean(result));
          } else {
            finishReusable(result);
          }
        });
      }
      function onError() {
        if (settled) return;
        broken = true;
        access.later(() => {
          if (settled) return;
          if (!access.current()) answer = lost;
          answer ??= failed;
          stop();
        });
      }
      function onMessageError() {
        onError();
      }
      function onExit(code) {
        if (settled) return;
        settled = true;
        detach();
        if (extractSlot === slot) extractSlot = null;
        access.later(() => {
          if (!access.current()) answer = lost;
          if (!answer || (((code !== 0 && !terminatedByHost) || broken) && !answer.sourceUnknown && !answer.sourceFailed))
            answer = failed;
          resolve(answer);
        });
      }
      arm(deadline - performance.now());
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("messageerror", onMessageError);
      worker.once("exit", onExit);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        worker.postMessage({ id: jobId, data: { file, ext, expected } });
      } catch {
        onError();
      }
    });
  });
}

async function readText(f, resolveFile, signal, permit, turn) {
  const ext = extname(f.name).slice(1).toLowerCase();
  if (f.size > 64000000 || (["txt", "md", "markdown"].includes(ext) && f.size > 6000000))
    return { error: f.size > 64000000 ? "文件超过 64 MB，请拆分" : "文本超过 6 MB，请拆分" };
  if (!/^(pdf|jpe?g|png|docx?|xlsx?|txt|md|markdown)$/.test(ext))
    return { error: "暂不支持该格式" };

  const access = reader(permit, signal, turn);
  let closing = false;
  try {
    // 只解析一次路径，解析器可能负责创建副本。路径本身不携带下次使用资格。
    const file = await access.begin(() => resolveFile(f));
    if (turn) await turn();
    access.bind(file);
    const handle = await access.begin(() =>
      fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)));
    let header, expected, short = false;
    try {
      if (turn) await turn();
      const stat = await access.begin(() => handle.stat({ bigint: true }));
      access.verify(stat);
      const { dev, ino, size, mtimeNs, ctimeNs } = stat;
      if (["txt", "md", "markdown", "docx", "xlsx"].includes(ext))
        expected = { dev, ino, size, mtimeNs, ctimeNs };
      if (ext === "docx" || ext === "xlsx") {
        // 库内键必须携带已核原件摘要。直接摘录只有独立票据或登记件的身份，不能据新打开的路径补签。
        if (!Number.isSafeInteger(f.size) || size !== BigInt(f.size) || size > 64000000n) throw lost;
        if (f.key === undefined && f.hash === undefined) expected.hash = null;
        else if (typeof f.hash === "string" && /^[a-f0-9]{64}$/.test(f.hash)) expected.hash = f.hash;
        else throw lost;
      }
      header = Buffer.alloc(Number(size < 8n ? size : 8n));
      for (let offset = 0; offset < header.length;) {
        const length = header.length - offset;
        if (turn) await turn();
        const { bytesRead } = await access.begin(() => handle.read(header, offset, length, offset));
        if (!Number.isInteger(bytesRead) || bytesRead <= 0 || bytesRead > length) {
          short = true;
          break;
        }
        offset += bytesRead;
      }
    } finally {
      // 关闭失败仍须上报，不能用同时发生的撤权遮掉资源故障。
      closing = true;
      await handle.close();
      closing = false;
    }
    if (turn) await turn();
    access.check();
    if (short) return { sourceFailed: true, error: "附件读取失败" };
    const old = header.toString("hex") === "d0cf11e0a1b11ae1";
    if (ext === "doc" || ext === "xls")
      return { error: old ? "仅可按文件名搜索，请用可信软件另存为 " + ext.toUpperCase() + "X"
        : "扩展名与文件格式不符" };
    if (old) return { error: "扩展名与旧文件格式不符" };
    const result = await (/^(pdf|jpe?g|png)$/.test(ext)
      ? native(file, signal, access)
      : documentText(file, ext, signal, expected, access));
    if (turn) await turn();
    access.check();
    if (ext === "docx" || ext === "xlsx") {
      // 旧 bundle 忽略 Office 的 expected，不能把旧成功答复当作已核对象。失效件不可参与选代。
      if (result.sourceFailed) return lost;
      if (result.parts !== undefined) {
        const checked = expected.hash === null ? "identity" : "sha256";
        if (!Array.isArray(result.parts) || result.error || result.sourceUnknown ||
            result.officeChecked !== checked) return lost;
        return { parts: result.parts };
      }
    }
    return result;
  } catch (error) {
    if (!closing && (error === lost || !access.current())) return lost;
    throw error;
  }
}
module.exports = { readText };
