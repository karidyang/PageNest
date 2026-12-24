// 本地接收器用于核对发送字段和中止行为，在线推理另由 ai-live.js 验证。
const { _electron } = require("playwright-core");
const { Library, atomic } = require("../library");
const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict"),
  http = require("node:http");
(async () => {
  const root = await fs.mkdtemp(resolve(".test-ai-panel-")),
    profile = join(root, "profile"),
    shots = resolve("dist/ai-content");
  const seen = [];
  let app,
    w,
    wait = 0;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push(JSON.parse(JSON.parse(raw).messages[1].content));
    const content = JSON.stringify({
      id: "0|0",
      confidence: 0.95,
      tags: ["本地测试"],
      summary: "仅核对发送范围",
    });
    setTimeout(
      () => res.end(JSON.stringify({ choices: [{ message: { content } }] })),
      wait,
    );
  });
  try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    await fs.mkdir(shots, { recursive: true });
    const lib = await Library.create(join(root, "资料库"));
    await lib.commit(
      (db) =>
        (db.projects = [
          { n: "目录一", k: 1 },
          { n: "目录二", k: 2 },
        ]),
    );
    const paths = [];
    for (const [n, text] of [
      ["甲.txt", "抬头" + "篇".repeat(7500) + "结尾"],
      ["乙.docx", "坏文件"],
    ]) {
      const path = join(root, n);
      await fs.writeFile(path, text);
      paths.push(await lib.describe(path));
    }
    await lib.save({
      title: "示例",
      p: -1,
      dir: 0,
      transfer: "copy",
      text: "",
      note: "",
      src: "",
      files: paths,
    });
    await fs.mkdir(profile);
    await atomic(join(profile, "location.json"), {
      root: lib.root,
      id: lib.db.id,
      secret: lib.secret,
    });
    await atomic(join(profile, "models.json"), {
      mode: "api",
      api: {
        url: "http://127.0.0.1:" + server.address().port,
        model: "offline-test",
      },
    });
    app = await _electron.launch({
      executablePath: process.env.SHIYE_EXECUTABLE,
      args: ["--user-data-dir=" + profile],
      env: { ...process.env, HOME: root },
    });
    w = await app.firstWindow();
    w.setDefaultTimeout(6000);
    const click = (a) =>
      w
        .locator('[data-a="' + a + '"]')
        .first()
        .click();
    const done = () =>
      w.locator('[data-a="cancelModel"]').waitFor({ state: "detached" });
    await click("go:inbox");
    await click("detail:1");
    await click("batch:1");
    assert.equal(await w.isChecked("#share0"), false);
    await click("analyze:0");
    await done();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].data.attachments, undefined);
    await w.selectOption("#choose0", "1|0");
    await w.check("#share0");
    await click("analyze:0");
    await done();
    assert.equal(await w.inputValue("#choose0"), "1|0");
    assert.equal(seen.length, 2);
    const a = seen[1].data.attachments;
    assert.equal(a.length, 1);
    assert.ok(
      a[0].text.startsWith("抬头") &&
        a[0].text.endsWith("结尾") &&
        a[0].text.length <= 3000,
    );
    assert.match(await w.innerText(".modelResult"), /已截断.*附件 2 失败/);
    await w.screenshot({
      path: join(shots, "local-partial.png"),
      scale: "css",
    });
    await click("close");
    await click("detail:1");
    await click("edit:1");
    await w.check("#share");
    await click("analyze");
    await done();
    assert.equal(seen.length, 3);
    assert.equal(seen[2].data.attachments[0].text, a[0].text);
    await click("remove:0");
    await w.check("#share");
    await click("analyze");
    await done();
    assert.match(await w.innerText("#aiHint"), /未能读取附件文字.*未发送/);
    assert.equal(seen.length, 3);
    await w.screenshot({
      path: join(shots, "local-unreadable.png"),
      scale: "css",
      mask: [w.locator("#moveNote small")],
      maskColor: "#b6bbc5",
    });
    await w.setInputFiles("#upload", join(root, "甲.txt"));
    await w.waitForSelector("#files .attach:nth-child(2)");
    wait = 500;
    await w.check("#share");
    await click("analyze");
    await click("cancelModel");
    await done();
    assert.match(await w.innerText("#aiHint"), /取消/);
    await w.check("#share");
    await click("analyze");
    await w.fill("#title", "标题已改");
    await w.waitForTimeout(800);
    assert.equal(await w.locator(".modelSummary").count(), 0);
    assert.equal(await w.inputValue("#dest"), "-1|0");
    assert.equal(await w.isChecked("#share"), false);
    console.log(
      "旧配置、单条分类、编辑、部分失败、截断、无内容不发送、手选优先、取消和过期回包通过",
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await app?.evaluate(({ app }) => app.exit()).catch(() => {});
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})();
