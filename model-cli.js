const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const LIMIT = 128 * 1024;
class ModelError extends Error {}
function check(ok, msg) {
  if (!ok) throw new ModelError(msg);
}
function execute(c, args, input, signal, cwd, paths, authorize) {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const env = {
      PATH: [path.dirname(c.file), ...paths].join(path.delimiter),
      NO_COLOR: "1",
      ...c.network?.env,
    };
    for (const k of [
      "HOME",
      "USER",
      "LANG",
      "TMPDIR",
      "SystemRoot",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "TEMP",
    ])
      if (process.env[k]) env[k] = process.env[k];
    signal.throwIfAborted();
    if (c.adapter === "codex" && process.env.CODEX_HOME)
      env.CODEX_HOME = process.env.CODEX_HOME;
    // 路径探测和配置落盘可能跨越撤权。启动前拒绝可以避免创建无用子进程。
    authorize?.();
    signal.throwIfAborted();
    const child = spawn(c.file, args, {
      shell: false,
      windowsHide: true,
      detached: !windows,
      cwd,
      env,
    });
    let size = 0,
      out = [],
      err = [],
      done = false;
    function finish(error) {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", cancel);
      // 子进程可能继承管道，结束时一并回收进程组，避免超时后模型仍占用资源。
      if (child.pid) {
        try {
          if (!windows) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (error) reject(new ModelError(error));
      else resolve(Buffer.concat(out).toString());
    }
    const cancel = () => finish("已取消");
    signal.addEventListener("abort", cancel, { once: true });
    child.on("error", (e) =>
      finish(
        e.code === "ENOENT"
          ? "未找到 CLI 或 Node，请检查安装和路径"
          : "无法启动 CLI，请检查执行权限",
      ),
    );
    child.stdin.on("error", () => finish("CLI 未能读取标准输入"));
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.on("error", () => finish("CLI 管道异常"));
      pipe.on("data", (b) => {
        size += b.length;
        if (size > LIMIT) finish("CLI 输出过大");
        else (pipe === child.stdout ? out : err).push(b);
      });
    }
    child.on("close", (code) =>
      finish(
        code === 0 ? null : failure(Buffer.concat([...err, ...out]).toString()),
      ),
    );
    // 正文只经标准输入交付。进程已创建，拒绝和同步管道异常也必须走同一收尾。
    const body = input + "\n";
    try {
      authorize?.();
      signal.throwIfAborted();
    } catch {
      return finish("附件已失效，本次未发送");
    }
    try {
      child.stdin.end(body);
    } catch {
      finish("CLI 未能读取标准输入");
    }
  });
}
async function searchPaths() {
  const home = os.homedir(),
    nvm = path.join(home, ".nvm/versions/node");
  const versions = (await fs.readdir(nvm).catch(() => []))
    .filter((v) => /^v\d+\./.test(v))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  // Finder 不读取交互式 shell 初始化文件，直接查找安装目录及 Node 运行时。
  return [
    ...new Set(
      [
        path.join(home, ".local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        path.join(home, ".volta/bin"),
        path.join(home, ".npm-global/bin"),
        ...versions.map((v) => path.join(nvm, v, "bin")),
        "/Applications/Codex.app/Contents/Resources",
        "/Applications/Ollama.app/Contents/Resources",
        ...(process.env.PATH || "").split(path.delimiter),
        "/usr/bin",
        "/bin",
      ].filter((p) => path.isAbsolute(p)),
    ),
  ];
}
async function detect() {
  const paths = await searchPaths();
  async function find(name) {
    for (const dir of paths) {
      const file = path.join(
        dir,
        name + (process.platform === "win32" ? ".exe" : ""),
      );
      try {
        await fs.access(file, fs.constants.X_OK);
        if ((await fs.stat(file)).isFile()) return file;
      } catch {}
    }
    return "";
  }
  const [codex, gemini, node] = await Promise.all(
    ["codex", "gemini", "node"].map(find),
  );
  return { codex, gemini, node };
}
function failure(raw) {
  if (
    /proxy authentication|407 proxy|tunnel connection failed|econnrefused|failed to connect|connection refused|network is unreachable|error sending request|timed out/i.test(
      raw,
    )
  )
    return "CLI 连接失败，请核对代理模式、地址、端口和网络";
  if (
    /unauthori.ed|sign in|login|authenticate|authentication|auth method|credentials|401|api.key|auth type|not logged/i.test(
      raw,
    )
  )
    return "CLI 未登录或授权失效，请先在终端完成登录";
  if (
    /unknown (option|argument|feature)|unexpected argument|unrecognized|invalid (option|argument)|unsupported|not found.*node|node: no such|syntaxerror/i.test(
      raw,
    )
  )
    return "CLI 或 Node 版本不兼容，请升级后重试";
  return "CLI 执行失败，请检查模型、参数、网络或额度";
}
function finalText(adapter, raw) {
  if (adapter === "custom") return raw;
  try {
    if (adapter === "gemini") {
      const v = JSON.parse(raw);
      if (v.error) throw new ModelError(failure(JSON.stringify(v.error)));
      check(!v.stats?.tools?.totalCalls, "检测到工具调用，已忽略响应");
      return v.response;
    }
    let last;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (["turn.failed", "error"].includes(event.type))
        throw new ModelError(failure(line));
      if (event.item)
        check(
          ["agent_message", "reasoning"].includes(event.item.type),
          "检测到非文本操作，已忽略响应",
        );
      if (
        event.type === "item.completed" &&
        event.item?.type === "agent_message"
      )
        last = event.item.text;
    }
    return last;
  } catch (e) {
    if (e instanceof ModelError) throw e;
    throw new ModelError("无法解析 CLI 输出，请检查版本和输出格式");
  }
}
async function cli(c, input, signal, authorize) {
  const paths = await searchPaths();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "shiye-model-"));
  try {
    let args = c.args.map((a) => a.replaceAll("{model}", () => c.model));
    const model = c.model ? ["--model", c.model] : [];
    if (c.adapter === "codex") {
      args = [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "-c",
        "project_doc_max_bytes=0",
        "--sandbox",
        "read-only",
        "--web-search",
        "disabled",
        "--no-read-memories",
        "--no-subagents",
        ...[
          "shell_tool",
          "unified_exec",
          "hooks",
          "plugins",
          "apps",
          "view_image",
          "image_generation",
        ].flatMap((f) => ["--disable", f]),
        ...model,
        "-",
      ];
    } else if (c.adapter === "gemini") {
      const policy = path.join(cwd, "deny.toml");
      await fs.writeFile(
        policy,
        '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n',
      );
      await fs.mkdir(path.join(cwd, ".gemini"));
      await fs.writeFile(
        path.join(cwd, ".gemini/settings.json"),
        JSON.stringify({
          hooksConfig: { enabled: false },
          tools: { core: ["__none__"] },
          telemetry: { enabled: false },
          general: { sessionRetention: { enabled: false } },
        }),
      );
      args = [
        "--prompt",
        "只返回分类 JSON，不要使用任何工具。",
        "--output-format",
        "json",
        "--approval-mode",
        "default",
        "--policy",
        policy,
        "--admin-policy",
        policy,
        "--allowed-mcp-server-names",
        "__none__",
        "--extensions",
        "__none__",
        ...model,
      ];
      // 避免 CLI 将资料中的 @ 引用展开为本机文件。
      input = input.replaceAll("@", "\\u0040");
    }
    return finalText(
      c.adapter,
      await execute(c, args, input, signal, cwd, paths, authorize),
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
module.exports = { cli, detect, ModelError, check };
