const { Worker } = require("node:worker_threads"),
  fs = require("node:fs"),
  { join, extname } = require("node:path"),
  { execFile } = require("node:child_process");
function native(file, signal) {
  const deadline = performance.now() + 90000;
  if (process.platform !== "darwin")
    return { error: "PDF 和图片识别仅支持 Mac" };
  return new Promise((resolve) => {
    const tool = join(
      __dirname,
      fs.existsSync(join(__dirname, "recognize"))
        ? "recognize"
        : "dist/recognize",
    );
    const run = (again = false) => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0 || signal?.aborted)
        return resolve({ error: "识别已取消或超时" });
      // 只对单图的首次无响应重启一次，原任务必须已退出，整件沿用同一截止时间。
      const bounded = !again && /\.(png|jpe?g)$/i.test(file);
      const timeout = bounded ? Math.min(15000, remaining) : remaining;
      const start = performance.now();
      execFile(
        tool,
        [file],
        { signal, timeout, killSignal: "SIGKILL", maxBuffer: 8000000 },
        (err, out) => {
          if (performance.now() >= deadline)
            return resolve({ error: "识别超时" });
          if (
            bounded &&
            err?.killed &&
            err.signal === "SIGKILL" &&
            !signal?.aborted &&
            performance.now() - start >= timeout - 2
          )
            return run(true);
          if (err)
            return resolve({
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
            });
          try {
            resolve({
              parts: require("./chunks").merge(JSON.parse(out)),
              attempts: again ? 2 : 1,
            });
          } catch {
            resolve({ error: "识别输出异常" });
          }
        },
      );
    };
    run();
  });
}
function documentText(file, ext, signal) {
  const deadline = performance.now() + 20000;
  return new Promise((resolve) => {
    const worker = new Worker(
      join(
        __dirname,
        fs.existsSync(join(__dirname, "extract.bundle.js"))
          ? "extract.bundle.js"
          : "extract.js",
      ),
      {
        workerData: { file, ext },
        resourceLimits: { maxOldGenerationSizeMb: 160 },
      },
    );
    const abort = () => worker.terminate();
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      resolve({ error: "解析超时" });
      worker.terminate();
    }, 20000);
    worker
      .on("message", (result) =>
        resolve(performance.now() >= deadline ? { error: "解析超时" } : result),
      )
      .on("error", () => resolve({ error: "解析失败或内存不足" }))
      .on("exit", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve({ error: "解析进程异常退出" });
      });
  });
}
async function readText(f, resolveFile, signal) {
  const ext = extname(f.name).slice(1).toLowerCase();

  if (
    f.size > 64000000 ||
    (["txt", "md", "markdown"].includes(ext) && f.size > 6000000)
  )
    return {
      error:
        f.size > 64000000 ? "文件超过 64 MB，请拆分" : "文本超过 6 MB，请拆分",
    };
  if (!/^(pdf|jpe?g|png|docx?|xlsx?|txt|md|markdown)$/.test(ext))
    return { error: "暂不支持该格式" };
  const file = await resolveFile(f);
  signal?.throwIfAborted();
  const header = Buffer.alloc(8),
    handle = await fs.promises.open(file, "r");
  try {
    await handle.read(header, 0, 8, 0);
  } finally {
    await handle.close();
  }
  const old = header.toString("hex") === "d0cf11e0a1b11ae1";
  if (ext === "doc" || ext === "xls")
    return {
      error: old
        ? "仅可按文件名搜索，请用可信软件另存为 " + ext.toUpperCase() + "X"
        : "扩展名与文件格式不符",
    };
  if (old) return { error: "扩展名与旧文件格式不符" };
  return /^(pdf|jpe?g|png)$/.test(ext)
    ? native(file, signal)
    : documentText(file, ext, signal);
}
module.exports = { readText };
