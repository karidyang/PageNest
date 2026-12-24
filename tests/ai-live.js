// 只对本脚本在隔离目录生成的公开合成数据运行真实在线推理。
const { _electron } = require("playwright-core");
const { Library, atomic, read } = require("../library");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  assert = require("node:assert/strict"),
  { execFileSync } = require("node:child_process");
(async () => {
  const executablePath = process.env.SHIYE_EXECUTABLE;
  assert.ok(
    executablePath &&
      process.env.SHIYE_LIVE_CODEX &&
      process.env.SHIYE_SAMPLE_PYTHON,
  );
  const codex = await fs.realpath(process.env.SHIYE_LIVE_CODEX);
  assert.match(
    execFileSync("/usr/bin/file", ["-b", codex], { encoding: "utf8" }),
    /Mach-O.*arm64/,
  );
  const root = await fs.mkdtemp(path.resolve(".test-live-ai-")),
    profile = path.join(root, "profile"),
    shots = path.resolve("dist/ai-content");
  let app, w;
  const cliEnv = {
    ...process.env,
    HOME: root,
    CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    PATH: "/usr/bin:/bin",
  };
  for (const key of Object.keys(cliEnv))
    if (/proxy/i.test(key)) delete cliEnv[key];
  const expected = ["0|1", "1|2", "2|3", "3|4", "-1|0"],
    titles = ["资料 A", "资料 B", "资料 C", "资料 D", "资料 E"];
  const files = [
    ["01.docx"],
    ["02.png"],
    ["03.pdf"],
    ["04.txt", "05.xlsx"],
    ["06.md"],
  ];
  const click = (a) =>
    w
      .locator('[data-a="' + a + '"]')
      .first()
      .click();
  async function launch() {
    app = await _electron.launch({
      executablePath,
      args: ["--user-data-dir=" + profile],
      env: cliEnv,
    });
    w = await app.firstWindow();
    w.setDefaultTimeout(6000);
    await w.waitForSelector("#head button");
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ filePaths: [file] });
      dialog.showMessageBox = async (win, options) => ({
        response:
          options.message === "信任并启用此程序？" &&
          options.detail.startsWith(file + "\n")
            ? 1
            : 0,
      });
    }, codex);
  }
  async function shot(n) {
    await w.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    );
    await w.screenshot({
      path: path.join(shots, n + ".png"),
      scale: "css",
      mask: [
        w.locator(
          "#cliFile,#program>small,.origin,.sources[open],#moveNote small",
        ),
      ],
    });
  }
  async function analyze(i, j, include) {
    const edit = j === "",
      scope = edit ? w.locator("#aiHint") : w.locator(".propose").nth(j);
    const share = w.locator("#share" + j);
    assert.equal(await share.isChecked(), false);
    if (include) await share.check();
    const at = Date.now();
    await click("analyze" + (edit ? "" : ":" + j));
    await scope
      .locator('[data-a="cancelModel"]')
      .waitFor({ state: "detached", timeout: 145000 });
    const ms = Date.now() - at;
    const status = await scope.locator(".modelResult").innerText();
    if (!status.includes("自动 · 系统代理") || status.includes("已回退"))
      throw Error("推理或系统代理异常 " + status);
    assert.match(status, include ? /已使用附件/ : /未使用附件文字/);
    assert.equal(await share.isChecked(), false);
    const dest = await w.inputValue(edit ? "#dest" : "#choose" + j);
    const tags = await scope.locator(".modelTags").innerText(),
      summary = await scope.locator(".modelSummary").innerText();
    console.log(
      JSON.stringify({
        name: titles[i],
        include,
        ms,
        dest,
        expected: include ? expected[i] : "-1|0",
        tags,
        summary,
        usage: await scope.locator(".modelResult p").first().innerText(),
      }),
    );
    await scope.scrollIntoViewIfNeeded();
    await shot(i + 1 + (include ? "-with" : "-without"));
    return dest;
  }
  try {
    await fs.mkdir(shots, { recursive: true });
    execFileSync(process.env.SHIYE_SAMPLE_PYTHON, [
      path.join(__dirname, "ai-samples.py"),
      root,
    ]);
    const lib = await Library.create(path.join(root, "library"));
    await lib.commit((db) => {
      db.projects = ["人力资源", "财务管理", "技术运维", "采购管理"].map(
        (n, k) => ({ n, k }),
      );
      db.folders = ["招聘面试", "差旅报销", "故障复盘", "到货验收"].map(
        (n, p) => ({ n, p, id: p + 1, parent: 0 }),
      );
    });
    for (let i = 4; i > 0; i--)
      await lib.save({
        title: titles[i],
        p: -1,
        dir: 0,
        transfer: "copy",
        text: "",
        note: "",
        src: "",
        files: await Promise.all(
          files[i].map((n) => lib.describe(path.join(root, n))),
        ),
      });
    await fs.mkdir(profile);
    await atomic(path.join(profile, "location.json"), {
      root: lib.root,
      id: lib.db.id,
      secret: lib.secret,
    });
    await launch();
    await click("go:settings");
    await click("models");
    await w.selectOption("#provider", "cli");
    await w.selectOption("#adapter", "codex");
    await click("pickCLI");
    await w.waitForFunction(
      (p) => document.querySelector("#cliFile").value === p,
      codex,
    );
    assert.equal(await w.inputValue("#proxyMode"), "auto");
    await click("saveModels");
    await w.waitForFunction(() =>
      document.querySelector("#modelState").innerText.includes("已保存"),
    );
    await shot("00-codex");
    await click("close");
    await click("go:home");
    await click("add");
    await w.setInputFiles("#upload", path.join(root, "01.docx"));
    await w.waitForSelector("#files .attach");
    await w.fill("#title", titles[0]);
    await analyze(0, "", false);
    const first = await analyze(0, "", true);
    assert.equal(first, expected[0]);
    await click("adopt");
    await click("save");
    await w.waitForSelector(".form-done");
    await click("close");
    await click("go:inbox");
    await click("batch");
    const choices = [first];
    for (let i = 1; i <= 4; i++) {
      const j = await w
        .locator(".propose b.tr")
        .allTextContents()
        .then((a) => a.indexOf(titles[i]));
      assert.ok(j >= 0);
      await analyze(i, j, false);
      choices.push(await analyze(i, j, true));
    }
    assert.deepEqual(choices, expected);
    const saved = () =>
      read(lib.root).then((db) =>
        titles.map((t) => db.items.find((r) => r.title === t)),
      );
    const before = await saved();
    assert.ok(
      before
        .slice(1)
        .every(
          (r) => r.p === -1 && !r.summary && !r.tags && !r.note && !r.text,
        ),
    );
    await shot("06-confirm");
    await click("apply");
    await w.waitForSelector("#undoBar");
    await app.close();
    await launch();
    await click("go:all");
    const after = await saved();
    assert.deepEqual(
      after.map((r) => r.p + "|" + r.dir),
      expected,
    );
    assert.ok(after[0].summary && after[0].tags);
    await shot("07-restart");
    console.log("确认归档与重启通过", expected);
  } catch (e) {
    if (w && !w.isClosed()) await shot("debug");
    throw e;
  } finally {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})();
