const { _electron } = require("playwright-core");
const fs = require("node:fs/promises");
const path = require("node:path");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Library, atomic } = require("../library");
(async () => {
  const root = await fs.mkdtemp(path.resolve(".test-ai-ui-")),
    profile = path.join(root, "profile");
  const result = {
    id: "0|0",
    confidence: 0.98,
    tags: ["海岸"],
    summary: "合成行程",
  };
  let app,
    w,
    calls = 0,
    delay = 0;
  const errors = [];
  const server = http.createServer(async (req, res) => {
    req.resume();
    calls++;
    if (req.url === "/api/tags")
      return res.end(JSON.stringify({ models: [{ name: "mock" }] }));
    const message = { content: JSON.stringify(result) };
    setTimeout(
      () =>
        res.end(
          JSON.stringify(
            req.url === "/api/chat" ? { message } : { choices: [{ message }] },
          ),
        ),
      delay,
    );
  });
  const click = (a) =>
    w
      .locator('[data-a="' + a + '"]')
      .first()
      .click();
  const waitText = (id, text) =>
    w.waitForFunction(
      ([id, text]) => document.querySelector(id)?.textContent.includes(text),
      [id, text],
      { timeout: 5000 },
    );
  async function launch() {
    app = await _electron.launch({
      executablePath: process.env.SHIYE_EXECUTABLE,
      args: [
        ...(process.env.SHIYE_EXECUTABLE ? [] : ["."]),
        "--user-data-dir=" + profile,
      ],
      env: { ...process.env, PATH: "/usr/bin:/bin" },
    });
    w = await app.firstWindow();
    w.on("pageerror", (e) => errors.push(e.message));
    w.setDefaultTimeout(5000);
    await w.waitForSelector("#head button");
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 });
    });
  }
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const lib = await Library.create(path.join(root, "library"));
    await lib.commit((db) => {
      db.projects = [
        { n: "计划", k: 0 },
        { n: "其他", k: 1 },
      ];
    });
    await fs.mkdir(profile);
    await require("./registry-helper.cjs").bindRegistry(profile, lib);
    await launch();
    await click("go:settings");
    await click("models");
    assert.equal(await w.inputValue("#provider"), "off");
    assert.equal(calls, 0);
    await w.selectOption("#provider", "ollama");
    await w.fill("#endpoint", base);
    await click("modelList");
    await w.selectOption("#localModels", "mock");
    await click("saveModels");
    await waitText("#toast", "已保存");
    await w.waitForSelector(".form-models", { state: "detached" });
    await click("models");
    await click("modelTest");
    await waitText("#modelState", "连接成功");
    await w.selectOption("#provider", "api");
    await w.fill("#endpoint", base + "/v1");
    await w.fill("#modelName", "mock");
    await click("saveModels");
    await waitText("#toast", "已保存");
    await w.waitForSelector(".form-models", { state: "detached" });
    await click("models");
    await click("modelTest");
    await waitText("#modelState", "连接成功");
    await click("close");
    await click("go:home");
    await click("add");
    await w.fill("#text", "样本一");
    assert.equal(calls, 3);
    delay = 450;
    await click("analyze");
    await w.fill("#text", "样本二");
    await w.waitForTimeout(550);
    assert.equal(await w.inputValue("#dest"), "-1|0");
    await click("analyze");
    await w.selectOption("#dest", "1|0");
    await waitText("#aiHint", "合成行程");
    assert.equal(await w.inputValue("#dest"), "1|0");
    await click("adopt");
    assert.equal(await w.inputValue("#tags"), "海岸");
    await w.selectOption("#dest", "-1|0");
    await click("save");
    await w.waitForSelector("#saveBtn", { state: "detached" });
    await click("go:inbox");
    await click("batch");
    await click("analyze:0");
    await waitText(".review", "合成行程");
    assert.equal(await w.inputValue("#choose0"), "0|0");
    const stored = async () =>
      (await require("../library").read(lib.root)).items[0];
    assert.equal((await stored()).p, -1);
    assert.equal((await stored()).summary, "合成行程");
    await click("apply");
    await w.waitForSelector("#undoBar");
    assert.equal((await stored()).p, 0);
    await click("go:settings");
    await click("models");
    await w.selectOption("#provider", "cli");
    for (const adapter of ["codex", "gemini", "custom"]) {
      await w.selectOption("#adapter", adapter);
      if (process.env.SHIYE_UI_SHOTS && adapter !== "custom") {
        await w
          .locator(".form-models")
          .screenshot({ path: ".test-model/" + adapter + ".png" });
      }
      const file = path.join(root, adapter);
      await fs.writeFile(
        file,
        `#!/usr/bin/env node
const input=require("fs").readFileSync(0,"utf8")
if(input.includes("故障")){console.error("login required");process.exit(1)}
const text=JSON.stringify(${JSON.stringify(result)})
const adapter=${JSON.stringify(adapter)}
if(adapter==="codex"&&process.env.https_proxy!=="http://127.0.0.1:8765")process.exit(6)
if(adapter!=="codex"&&Object.keys(process.env).some(k=>/proxy/i.test(k)))process.exit(7)
if(input.includes("断网")){console.error("proxy connection refused");process.exit(2)}
console.log(adapter==="codex"?JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}):adapter==="gemini"?JSON.stringify({response:text}):text)`,
        { mode: 0o700 },
      );
      await app.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = async () => ({ filePaths: [file] });
      }, file);
      await click("pickCLI");
      await w.waitForFunction(
        (file) => document.querySelector("#cliFile").value === file,
        file,
      );
      if (adapter === "custom")
        assert.equal(await w.locator("#proxyMode").count(), 0);
      else {
        assert.equal(await w.inputValue("#proxyMode"), "auto");
        await w.selectOption("#proxyMode", "manual");
        await w.fill("#proxyUrl", "http://127.0.0.1:0");
        await click("saveModels");
        await waitText("#modelState", "代理地址");
        if (adapter === "codex")
          await w.fill("#proxyUrl", "http://127.0.0.1:8765");
        else await w.selectOption("#proxyMode", "direct");
      }
      if (adapter === "custom") await w.fill("#modelName", "mock");
      await click("saveModels");
      await waitText("#toast", "已保存");
      await w.waitForSelector(".form-models", { state: "detached" });
      if (adapter !== "custom") {
        await app.close();
        await launch();
        await click("models");
        assert.equal(
          await w.inputValue("#proxyMode"),
          adapter === "codex" ? "manual" : "direct",
        );
        if (adapter === "codex")
          assert.equal(
            await w.inputValue("#proxyUrl"),
            "http://127.0.0.1:8765",
          );
      } else {
        await click("models");
      }
      await click("modelTest");
      await waitText("#modelState", "连接成功");
      if (adapter !== "custom")
        await waitText(
          "#modelState",
          adapter === "codex" ? "手动代理" : "直连",
        );
      await click("close");
      await click("go:home");
      await click("add");
      await w.fill("#text", "样本三");
      await click("analyze");
      await waitText("#aiHint", "合成行程");
      assert.equal(await w.inputValue("#dest"), "0|0");
      if (adapter !== "custom") {
        await w.fill("#text", "断网");
        await click("analyze");
        await waitText("#aiHint", "已回退");
        await waitText("#aiHint", "代理模式");
      }
      await w.fill("#text", "故障");
      await click("analyze");
      await waitText("#aiHint", "已回退");
      assert.equal(await w.inputValue("#dest"), "-1|0");
      await w.keyboard.press("Escape");
      await click("discard");
      await click("go:settings");
      await click("models");
    }
    await click("close");
    await app.close();
    await launch();
    await click("models");
    assert.equal(await w.inputValue("#provider"), "cli");
    await w.selectOption("#provider", "off");
    await click("saveModels");
    await waitText("#toast", "已保存");
    await w.waitForSelector(".form-models", { state: "detached" });
    await click("models");
    await w.evaluate(() => {
      window.confirm = () => true;
    });
    await click("clearModels");
    await waitText("#modelState", "已清除");
    await click("close");
    await click("go:home");
    await click("add");
    await w.fill("#text", "计划");
    assert.equal(await w.locator("[data-a=analyze]").count(), 0);
    assert.equal(await w.inputValue("#dest"), "0|0");
    await w.keyboard.press("Escape");
    await click("discard");
    assert.deepEqual(errors, []);
    console.log(
      "三模式窗口、手选与过期保护、确认归档、双 CLI 与自定义程序、重启及关闭回归通过",
    );
  } finally {
    await app?.close();
    server.closeAllConnections();
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
