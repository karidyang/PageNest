const { Worker } = require("node:worker_threads"),
  fs = require("node:fs"),
  { join, extname } = require("node:path"),
  { execFile } = require("node:child_process");
function native(file, signal) {
  if (process.platform !== "darwin")
    return { error: "PDF 和图片识别仅支持 Mac" };
  return new Promise((resolve) => {
    const tool = join(
      __dirname,
      fs.existsSync(join(__dirname, "recognize"))
        ? "recognize"
        : "dist/recognize",
    );
    execFile(
      tool,
      [file],
      { signal, timeout: 90000, killSignal: "SIGKILL", maxBuffer: 8000000 },
      (err, out) => {
        if (err)
          return resolve({
            error: err.killed
              ? "识别超时或输出过大"
              : {
                  2: "图片或 PDF 损坏",
                  3: "需要密码或禁止复制",
                  4: "超过页数、像素或正文上限",
                  5: "系统文字识别失败",
                  6: "识别内存超过上限",
                  ENOENT: "识别组件未安装",
                }[err.code] || "识别进程异常退出",
          });
        try {
          resolve({ parts: JSON.parse(out) });
        } catch {
          resolve({ error: "识别输出异常" });
        }
      },
    );
  });
}
function documentText(file, ext, signal) {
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
      .on("message", resolve)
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
    return { error: "文件超过解析上限" };
  if (!/^(pdf|jpe?g|png|docx|xlsx|txt|md|markdown)$/.test(ext))
    return { error: "暂不支持该格式" };
  const file = await resolveFile(f);
  signal?.throwIfAborted();
  return /^(pdf|jpe?g|png)$/.test(ext)
    ? native(file, signal)
    : documentText(file, ext, signal);
}
module.exports = { readText };
