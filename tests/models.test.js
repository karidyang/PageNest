const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Providers, validate } = require("../providers");
const sample = {
  title: "合成样本",
  text: "春游 @file 测试 /private/secret.txt",
  names: ["C:\\private\\sample.pdf"],
  note: "测试",
  source: "private",
  files: ["private"],
};
const db = {
  projects: [{ n: "春游" }],
  folders: [{ id: 1, n: "攻略", p: 0, parent: 0 }],
  items: [{ title: "绝密历史" }],
};
const answer = {
  id: "0|0",
  confidence: 0.95,
  tags: ["交通"],
  summary: "合成摘要",
};
async function setup(t, storage) {
  const dir = await fs.mkdtemp(path.resolve(".test-models-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const p = new Providers(path.join(dir, "models.json"), storage);
  await p.load();
  return p;
}
async function server(t) {
  const seen = [];
  let reply = answer;
  const s = http.createServer(async (req, res) => {
    let body = "";
    for await (const piece of req) body += piece;
    seen.push({ body, auth: req.headers.authorization, url: req.url });
    if (req.url === "/api/tags")
      return res.end(JSON.stringify({ models: [{ name: "demo" }] }));
    if (reply === "hang") return;
    if (reply === 401) {
      res.writeHead(401);
      return res.end("private");
    }
    if (reply === "big") return res.end("a".repeat(150000));
    const message = { content: JSON.stringify(reply) };
    res.end(
      JSON.stringify(
        req.url === "/api/chat" ? { message } : { choices: [{ message }] },
      ),
    );
  });
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return {
    url: "http://127.0.0.1:" + s.address().port,
    seen,
    set(v) {
      reply = v;
    },
  };
}
test("关闭、Ollama 查询、候选白名单、最小输入及弱匹配", async (t) => {
  const p = await setup(t),
    s = await server(t);
  await assert.rejects(p.run("suggest", sample, db), /关闭/);
  assert.equal(s.seen.length, 0);
  assert.deepEqual(await p.run("list", { url: s.url + "/api" }), ["demo"]);
  await p.save("ollama", { url: s.url, model: "demo" });
  assert.equal((await p.run("suggest", sample, db)).id, "0|0");
  assert.doesNotMatch(s.seen[1].body, /private|绝密历史|secret.txt/);
  assert.match(s.seen[1].body, /sample.pdf/);
  assert.equal(s.seen[1].url, "/api/chat");
  s.set({ ...answer, confidence: 0.5 });
  assert.equal((await p.run("suggest", sample, db)).id, null);
  for (const bad of [
    { id: "0|2" },
    { tags: [] },
    { confidence: "1" },
    { summary: 10 },
  ]) {
    s.set({ ...answer, ...bad });
    await assert.rejects(p.run("suggest", sample, db), /不符合/);
  }
  s.set(401);
  await assert.rejects(p.run("test"), /401/);
  assert.throws(() =>
    validate("ollama", { url: "https://example.com", model: "demo" }),
  );
});
test("兼容 API、重启、密钥隔离、切换、清除和超时", async (t) => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: () => Buffer.from("cipher"),
    decryptString: () => "fake-only",
  };
  const s = await server(t),
    p = await setup(t, storage);
  for (const suffix of ["", "/v1/", "/v1/chat/completions", "/compat/v1"]) {
    const view = await p.save(
      "api",
      { url: s.url + suffix, model: "demo" },
      "fake-only",
    );
    assert.doesNotMatch(
      JSON.stringify(view) + (await fs.readFile(p.file, "utf8")),
      /fake-only/,
    );
    await p.run("test");
    const r = s.seen.at(-1);
    assert.equal(
      r.url,
      (suffix.includes("compat") ? "/compat" : "") + "/v1/chat/completions",
    );
    assert.equal(r.auth, "Bearer fake-only");
    assert.doesNotMatch(r.body, /fake-only|绝密历史/);
  }
  const q = new Providers(p.file, storage);
  await q.load();
  assert.equal(q.view().mode, "api");
  await q.run("test");
  assert.equal(s.seen.at(-1).auth, "Bearer fake-only");
  await q.save("ollama", { url: s.url, model: "demo" });
  await q.run("test");
  assert.equal(s.seen.at(-1).auth, undefined);
  await q.save("api", { url: s.url, model: "demo" });
  await q.run("test");
  assert.equal(s.seen.at(-1).auth, undefined);
  s.set(401);
  await assert.rejects(q.run("test"), /401/);
  s.set("big");
  await assert.rejects(q.run("test"), /过大/);
  s.set("hang");
  q.timeout = 75;
  await assert.rejects(q.run("test"), /超时/);
  await q.save("off", {}, "", true);
  await p.load();
  assert.equal(p.view().mode, "off");
  assert.equal(p.view().credential, "未设置");
});
test("安全存储不可用时不落盘、不回显、拒绝明文远端", async (t) => {
  const p = await setup(t),
    s = await server(t);
  const view = await p.save(
    "api",
    { url: s.url, model: "demo" },
    "only-memory",
  );
  assert.match(view.credential, /仅本次/);
  assert.doesNotMatch(
    JSON.stringify(view) + (await fs.readFile(p.file, "utf8")),
    /only-memory/,
  );
  s.set({ ...answer, summary: "only-memory" });
  await assert.rejects(p.run("test"), /异常/);
  assert.equal(s.seen[0].auth, "Bearer only-memory");
  for (const url of [
    "http://example.com",
    "https://user:key@example.com",
    "https://example.com/?key=1",
  ])
    assert.throws(() => validate("api", { url, model: "demo" }));
});
for (const adapter of ["custom", "codex", "gemini"])
  test(
    adapter + " 真实子进程、参数及输出、未登录、取消、限额和超时",
    async (t) => {
      const p = await setup(t);
      const file = path.join(path.dirname(p.file), "fake-model");
      const config = {
        file,
        adapter,
        model: adapter === "custom" ? "test" : "",
        args: ["run", "{model}", "$(echo unsafe)"],
      };
      await fs.writeFile(
        file,
        `#!/usr/bin/env node
const fs=require("node:fs"),args=process.argv.slice(2)
let input=fs.readFileSync(0,"utf8")
const adapter=${JSON.stringify(adapter)}
if(args.includes("fail")){console.error("login required");process.exit(1)}
if(args.includes("old")){console.error("unknown option");process.exit(2)}
if(args.includes("big")){console.log("x".repeat(160000))}
else if(args.includes("hang")){setInterval(()=>{},1000)}
else {
if(!input.includes("合成样本")||args.join("").includes("合成样本")||!process.cwd().includes("shiye-model-")||process.env.OPENAI_API_KEY)process.exit(5)
const text=JSON.stringify(${JSON.stringify(answer)})
console.error("tool diagnostic")
if(adapter==="codex"){
if(args[0]!=="exec"||args.at(-1)!=="-"||!["--json","--ephemeral","read-only","--ignore-user-config","shell_tool","--no-subagents"].every(a=>args.includes(a)))process.exit(4)
console.log(JSON.stringify({type:"thread.started"}))
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}))
console.log(JSON.stringify({type:"turn.completed"}))
}else if(adapter==="gemini"){
if(input.includes("@file")||!args.includes("--prompt")||!args.includes("json")||!fs.readFileSync(args[args.indexOf("--policy")+1],"utf8").includes("deny"))process.exit(4)
console.log(JSON.stringify({response:text,stats:{}}))
}else{
if(args.join("|")!=="run|test|$(echo unsafe)")process.exit(4)
console.log(text)
}
}`,
        { mode: 0o700 },
      );
      await p.save("cli", config);
      const q = new Providers(p.file);
      await q.load();
      assert.equal(q.view().mode, "cli");
      assert.equal((await q.run("suggest", sample, db)).summary, "合成摘要");
      for (const [model, error] of [
        ["fail", /登录/],
        ["old", /版本/],
        ["big", /过大/],
        ["hang", /超时/],
      ]) {
        await q.save("cli", { ...config, model });
        q.timeout = model === "hang" ? 180 : 2000;
        await assert.rejects(q.run("test"), error);
      }
      const request = q.run("test");
      setTimeout(() => q.cancel(), 50);
      await assert.rejects(request, /取消/);
      await fs.unlink(file);
      await assert.rejects(q.run("test"), /未找到/);
    },
  );
test("附件逐次授权，候选使用正文，取消提取后不得联网", async (t) => {
  const p = await setup(t),
    s = await server(t);
  await p.save("ollama", { url: s.url, model: "demo" });
  const data = {
    projects: [
      ...Array.from({ length: 26 }, (_, i) => ({ n: "其他" + i })),
      { n: "潜水训练" },
    ],
    folders: [],
  };
  let calls = 0;
  let authorized = true;
  const prepare = async () => {
    calls++;
    return {
      attachments: [{ index: 2, ocr: true, text: "潜水训练 练习深度 35 米" }],
      usage: "使用 OCR",
      revalidate: async () => {},
      authorize: () => authorized,
    };
  };
  const item = { ...sample, attachments: ["伪造正文"] };
  await p.run("suggest", item, data, prepare);
  assert.equal(calls, 0);
  assert.doesNotMatch(s.seen[0].body, /伪造正文|潜水训练/);
  item.includeText = true;
  await assert.rejects(
    p.run("suggest", item, data, async () => ({
      attachments: [{ index: 2, ocr: true, text: "潜水训练 练习深度 35 米" }],
      usage: "使用 OCR",
    })),
    /缺少附件授权/,
  );
  assert.equal(s.seen.length, 1);
  authorized = false;
  await assert.rejects(p.run("suggest", item, data, prepare), /附件已失效/);
  assert.equal(calls, 1);
  assert.equal(s.seen.length, 1);
  authorized = true;
  const result = await p.run("suggest", item, data, prepare);
  assert.equal(calls, 2);
  assert.equal(result.usage, "使用 OCR");
  const req = JSON.parse(JSON.parse(s.seen[1].body).messages[1].content);
  assert.equal(req.data.attachments[0].text, "潜水训练 练习深度 35 米");
  assert.ok(req.candidates.some((c) => c.name === "潜水训练"));
  const pending = p.run("suggest", item, data, async (signal) => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return prepare();
  });
  p.cancel();
  await assert.rejects(pending, /取消/);
  assert.equal(s.seen.length, 2);
});
