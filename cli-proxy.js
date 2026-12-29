const { ModelError, check } = require("./model-cli");
const targets = {
  codex: ["chatgpt.com", "api.openai.com"],
  gemini: [
    "cloudcode-pa.googleapis.com",
    "generativelanguage.googleapis.com",
    "oauth2.googleapis.com",
  ],
};
function address(raw) {
  const error =
    "代理地址须为 http://主机:端口 或 https://主机:端口，不能含凭据、路径或查询参数";
  check(
    typeof raw === "string" && raw.length <= 512 && !/[\s\\@?#%]/.test(raw),
    error,
  );
  const match = /^(https?):\/\/(\[[\da-f:]+\]|[a-z\d.-]+):(\d{1,5})\/?$/i.exec(
    raw,
  );
  check(match && Number(match[3]) > 0 && Number(match[3]) <= 65535, error);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ModelError(error);
  }
  check(
    url.hostname.startsWith("[") ||
      url.hostname
        .split(".")
        .every((s) => /^[a-z\d]([a-z\d-]{0,61}[a-z\d])?$/i.test(s)),
    error,
  );
  return url.protocol + "//" + url.hostname + ":" + Number(match[3]);
}
function proxyConfig(value = { mode: "auto" }) {
  check(
    ["auto", "manual", "direct"].includes(value?.mode),
    "请选择有效的代理模式",
  );
  return value.mode === "manual"
    ? { mode: "manual", url: address(value.url) }
    : { mode: value.mode };
}
function routed(url, source, except = []) {
  // 仅对这一子进程提供代理，大小写两套名称兼容不同 CLI 的网络库。
  const env = { HTTP_PROXY: url, HTTPS_PROXY: url };
  if (except.length) env.NO_PROXY = except.join(",");
  for (const [key, v] of Object.entries(env)) env[key.toLowerCase()] = v;
  return { env, label: source + (except.length ? "（有旁路）" : "") };
}
function bypass(host, patterns) {
  return patterns.some((rule) => {
    const name = rule
      .toLowerCase()
      .replace(/:443$/, "")
      .replace(/^\*?\./, "");
    return name === "*" || host === name || host.endsWith("." + name);
  });
}
async function resolveRoutes(hosts, resolve, signal) {
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(new ModelError("已取消"));
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([
      aborted,
      Promise.all(hosts.map((host) => resolve("https://" + host + "/"))),
    ]);
  } catch {
    throw new ModelError("系统代理检测失败，请检查网络或手动配置代理");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
async function cliNetwork(c, resolve, signal, env = process.env) {
  const proxy = proxyConfig(c.proxy);
  if (proxy.mode === "direct") return { env: {}, label: "直连" };
  if (proxy.mode === "manual") return routed(proxy.url, "手动代理");
  const value = (key) => env[key.toLowerCase()] || env[key] || "";
  const exceptions = value("NO_PROXY")
    .split(/[\s,]+/)
    .filter(Boolean);
  const hosts = targets[c.adapter].filter((host) => !bypass(host, exceptions));
  if (!hosts.length) return { env: {}, label: "自动 · 旁路直连" };
  const inherited =
    value("HTTPS_PROXY") || value("ALL_PROXY") || value("HTTP_PROXY");
  if (inherited)
    return routed(address(inherited), "自动 · 环境代理", exceptions);
  // 每次向 Chromium 查询当前目标的系统路由，沿用系统例外及 PAC 的判断。
  const routes = await resolveRoutes(hosts, resolve, signal);
  const proxies = new Set();
  routes.forEach((rule, i) => {
    const first = rule.split(";")[0].trim();
    if (first === "DIRECT") {
      exceptions.push(hosts[i]);
      return;
    }
    const match = /^(PROXY|HTTP|HTTPS)\s+(\S+)$/i.exec(first);
    check(match, "系统代理类型不受支持，请手动配置 HTTP 或 HTTPS 代理");
    proxies.add(
      address(
        (match[1].toUpperCase() === "HTTPS" ? "https" : "http") +
          "://" +
          match[2],
      ),
    );
  });
  check(proxies.size <= 1, "不同服务的系统代理不一致，请手动选择一个代理");
  return proxies.size
    ? routed([...proxies][0], "自动 · 系统代理", exceptions)
    : { env: {}, label: "自动 · 系统直连" };
}
module.exports = { proxyConfig, cliNetwork };
