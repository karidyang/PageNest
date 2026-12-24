const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Providers, validate } = require("../providers");
const base = { file: "/usr/local/bin/codex", adapter: "codex", model: "" };
const manual = { mode: "manual", url: "http://127.0.0.1:8080" };
test("旧配置默认自动，手动地址拒绝凭据和非法协议、端口", () => {
  assert.deepEqual(validate("cli", base).proxy, { mode: "auto" });
  for (const url of [
    "",
    "localhost:8080",
    "socks5://localhost:8080",
    "http://localhost",
    "http://localhost:0",
    "https://localhost:65536",
    "http://u:secret@host:80",
    "https://host:80/path",
    "http://a:80?key=secret",
    "http://a:80#secret",
    "http://host:80\n",
  ]) {
    assert.throws(
      () => validate("cli", { ...base, proxy: { mode: "manual", url } }),
      (e) => /代理/.test(e.message) && !e.message.includes("secret"),
    );
  }
  assert.throws(
    () => validate("cli", { ...base, proxy: { mode: "invalid" } }),
    /代理/,
  );
});
for (const adapter of ["codex", "gemini"])
  test(
    adapter +
      " 模拟 Finder 启动，旧设置自动使用最新系统代理，切换重启及连接测试与建议一致",
    async (t) => {
      const dir = await fs.mkdtemp(path.resolve(".test-proxy-"));
      t.after(() => fs.rm(dir, { force: true, recursive: true }));
      const file = path.join(dir, adapter),
        config = path.join(dir, "models.json"),
        record = path.join(dir, "record");
      await fs.writeFile(
        file,
        `#!/usr/bin/env node
const fs=require("node:fs")
fs.readFileSync(0)
fs.writeFileSync(${JSON.stringify(record)},JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k])=>/proxy/i.test(k)))))
const text=JSON.stringify({id:null,tags:["演示"],summary:"合成",confidence:0})
console.log(JSON.stringify(${adapter === "codex" ? '{type:"item.completed",item:{type:"agent_message",text}}' : "{response:text}"}))
`,
        { mode: 0o700 },
      );
      await fs.writeFile(
        config,
        JSON.stringify({
          mode: "cli",
          cli: { adapter, model: "", file, args: [] },
        }),
      );
      let system = "PROXY 127.0.0.1:7897; DIRECT";
      let p;
      async function open() {
        p = new Providers(config, null, 3000, async () => system);
        await p.load();
      }
      for (const k of Object.keys(process.env).filter((k) =>
        /^(no|all|https?)_proxy$/i.test(k),
      )) {
        const old = process.env[k];
        delete process.env[k];
        t.after(() => {
          process.env[k] = old;
        });
      }
      await open();
      const env = async () => JSON.parse(await fs.readFile(record, "utf8"));
      await p.run("test");
      assert.equal((await env()).HTTPS_PROXY, "http://127.0.0.1:7897");
      system = "PROXY localhost:7898";
      await p.run("suggest", { text: "合成" }, { projects: [], folders: [] });
      assert.equal((await env()).https_proxy, "http://localhost:7898");
      system = "DIRECT";
      await p.run("test");
      assert.deepEqual(await env(), {});
      await assert.rejects(
        p.save("cli", {
          ...base,
          file,
          adapter,
          proxy: { mode: "manual", url: "http://user:secret@proxy:8080" },
        }),
        /代理/,
      );
      assert.doesNotMatch(
        (await fs.readFile(config, "utf8")) + JSON.stringify(p.view()),
        /secret/,
      );
      // 使用冲突值验证显式设置能隔离宿主环境，防止直连仍走旧代理。
      const conflicts = {
        ALL_PROXY: "http://unused:9999",
        https_proxy: "http://unused:8888",
        NO_PROXY: "*",
        http_proxy: "http://unused:7777",
      };
      Object.assign(process.env, conflicts);
      try {
        await p.save("cli", { ...base, file, adapter, proxy: manual });
        await open();
        assert.deepEqual(p.view().cli.proxy, manual);
        await p.run("test");
        assert.equal((await env()).HTTPS_PROXY, manual.url);
        await p.save("cli", {
          ...base,
          file,
          adapter,
          proxy: { mode: "direct" },
        });
        system = "PROXY localhost:9999";
        await open();
        await p.run("test");
        assert.deepEqual(await env(), {});
        assert.doesNotMatch(await fs.readFile(config, "utf8"), /8080/);
        for (const [k, v] of Object.entries(conflicts))
          assert.equal(process.env[k], v);
      } finally {
        for (const k of Object.keys(conflicts)) delete process.env[k];
      }
    },
  );
const { cliNetwork } = require("../cli-proxy");
const network = (
  proxy,
  env = {},
  resolve = async () => "PROXY system.example:8888",
) => cliNetwork({ ...base, proxy }, resolve, new AbortController().signal, env);
test("手动和直连覆盖所有环境代理，自动模式优先级与旁路", async () => {
  const env = {
    https_proxy: "http://lower.example:8001",
    HTTPS_PROXY: "http://upper.example:8002",
    ALL_PROXY: "http://all.example:8003",
    HTTP_PROXY: "http://http.example:8004",
    no_proxy: ".openai.com,localhost",
  };
  const never = () => assert.fail("不应解析系统代理");
  assert.deepEqual((await network({ mode: "direct" }, env, never)).env, {});
  const m = await network(manual, env, never);
  assert.equal(m.env.https_proxy, manual.url);
  assert.equal(m.env.NO_PROXY, undefined);
  for (const k of ["https_proxy", "HTTPS_PROXY", "ALL_PROXY", "HTTP_PROXY"]) {
    const { env: e } = await network(undefined, env, never);
    assert.equal(e.HTTPS_PROXY, env[k]);
    assert.equal(e.NO_PROXY, env.no_proxy);
    delete env[k];
  }
  assert.deepEqual(
    (
      await network(
        undefined,
        { HTTP_PROXY: "http://proxy:8888", NO_PROXY: "*" },
        never,
      )
    ).env,
    {},
  );
  const mixed = await network(undefined, {}, async (url) =>
    url.includes("chatgpt.com") ? "DIRECT" : "HTTPS host:443",
  );
  assert.equal(mixed.env.NO_PROXY, "chatgpt.com");
  assert.equal(mixed.env.HTTPS_PROXY, "https://host:443");
});
test("无法识别、代理不一致和检测失败均拒绝直连，不泄漏凭据", async () => {
  for (const resolve of [
    () => {
      throw Error("secret");
    },
    async () => "SOCKS5 host:1080; DIRECT",
    async (url) => (url.includes("chatgpt.com") ? "PROXY a:80" : "PROXY b:80"),
  ]) {
    await assert.rejects(
      network(undefined, {}, resolve),
      (e) => /代理/.test(e.message) && !e.message.includes("secret"),
    );
  }
  await assert.rejects(
    network(undefined, { HTTPS_PROXY: "https://user:secret@proxy:8080" }),
    (e) => !e.message.includes("secret"),
  );
  const ctl = new AbortController();
  const pending = cliNetwork(base, () => new Promise(() => {}), ctl.signal, {});
  ctl.abort();
  await assert.rejects(pending);
});
