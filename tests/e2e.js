const { _electron } = require("playwright-core");
const fs = require("node:fs/promises"),
  assert = require("node:assert/strict"),
  path = require("node:path");
(async () => {
  const exceptions = [];
  const root = await fs.mkdtemp(path.resolve(".test-ui-"));
  let app, w;
  async function launch() {
    app = await _electron.launch({
      executablePath: process.env.SHIYE_EXECUTABLE,
      args: [
        ...(process.env.SHIYE_EXECUTABLE ? [] : ["."]),
        "--user-data-dir=" + root + "/profile",
      ],
      timeout: 15000,
    });
    w = await app.firstWindow();
    w.on("pageerror", (e) => {
      exceptions.push(e.message);
      console.error("页面异常", e.message);
    });
    w.on("console", (m) => {
      if (m.type() === "error") console.error(m.text());
    });
    w.setDefaultTimeout(4000);
    await w.waitForSelector("#head button");
    await w.emulateMedia({ reducedMotion: "reduce" });
  }
  const click = (a) =>
      w
        .locator('[data-a="' + a + '"]')
        .first()
        .click(),
    fill = (id, t) => w.fill("#" + id, t),
    shot = async (n) => {
      await w.evaluate(() =>
        Promise.all(document.getAnimations().map((a) => a.finished)),
      );
      return w.screenshot({ scale: "css", path: n + ".png" });
    },
    esc = () => w.keyboard.press("Escape");
  async function dir(p) {
    await app.evaluate(
      ({ dialog }, p) =>
        (dialog.showOpenDialog = async () => ({ filePaths: [p] })),
      p,
    );
  }
  try {
    await launch();
    await fs.mkdir(root + "/库");
    await dir(root + "/库");
    await click("choose");
    await click("createLib");
    await w.waitForSelector(".firstdir");
    await click("new");
    await fill("pname", "黄金管理系统");
    await click("create");
    await click("mkdir");
    await fill("dirname", "销售报表");
    await click("makedir");
    await w.waitForSelector("[data-a=up]");
    await shot("actual");
    await click("go:settings");
    await click("togglePrefill");
    await w.waitForSelector("#prefillSwitch[aria-checked=false]");
    await click("go:home");
    await click("add");
    await fill("text", "销售报表");
    assert.equal(await w.inputValue("#dest"), "-1|0");
    await click("useAI:0");
    assert.equal(await w.inputValue("#dest"), "0|1");
    await click("skipAI");
    assert.equal(await w.inputValue("#dest"), "-1|0");
    await esc();
    await click("discard");
    await click("go:settings");
    await click("togglePrefill");
    await w.waitForSelector("#prefillSwitch[aria-checked=true]");
    await click("go:home");
    await click("add");
    await fill("text", "销售报表\n按料抵扣");
    await fill("note", "下次反馈");
    assert.equal(await w.inputValue("#dest"), "0|1");
    await fill("text", "周五碰面");
    assert.equal(await w.inputValue("#dest"), "-1|0");
    await w.selectOption("#dest", "0|0");
    await fill("text", "销售报表");
    assert.equal(await w.inputValue("#dest"), "0|0");
    await esc();
    await click("stay");
    await esc();
    await click("discard");
    await click("add");
    await fill("text", "销售报表\n按料抵扣");
    await w.selectOption("#dest", "-1|0");
    await fs.writeFile(root + "/口径.md", "# 指标\n**口径**");
    await w.setInputFiles("#upload", root + "/口径.md");
    await w.waitForSelector(".movebox");
    await click("transfer:move");
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(820, 640),
    );
    await shot("dialog");
    await w.keyboard.press("Meta+Enter");
    await fs.access(root + "/口径.md");
    await click("save");
    await w.waitForSelector(".form-done");
    await assert.rejects(fs.access(root + "/口径.md"));
    await click("close");
    await click("batch");
    await w.waitForSelector("#apply:enabled");
    await click("skip:0");
    assert.equal(await w.isDisabled("#apply"), true);
    await esc();
    await click("batch");
    await click("apply");
    await w.waitForSelector("#undoBar");
    await click("search");
    await fill("q", "口径");
    await click("hit:1:0");
    await w.waitForSelector(".mdview b");
    await shot("detail");
    await click("fav:1");
    await w.waitForSelector(".star.on");
    await esc();
    await app.close();
    await launch();
    await w.waitForSelector("#undoBar");
    await click("undo");
    await w.waitForSelector(".tile");
    await click("list");
    await click("detail:1");
    await click("del:1");
    await click("trashIt:1");
    await click("restore:1");
    await w.waitForSelector(".entry");
    await click("go:settings");
    await dir(root + "/备份");
    await app.evaluate(
      ({ dialog }) => (dialog.showMessageBox = async () => ({ response: 1 })),
    );
    await fs.mkdir(root + "/备份");
    await click("backup");
    await w.getByText(/已完整备份/).waitFor();
    await fs.mkdir(root + "/恢复");
    await app.evaluate(
      ({ dialog }, dirs) =>
        (dialog.showOpenDialog = async () => ({ filePaths: [dirs.shift()] })),
      [root + "/备份", root + "/恢复"],
    );
    await click("recover");
    await w.waitForSelector(".tile");
    await click("detail:1");
    await w.waitForSelector(".mdview b");
    await esc();
    await esc();
    await click("go:home");
    await click("add");
    await fs.writeFile(root + "/甲.txt", "甲");
    await fs.writeFile(root + "/乙.txt", "乙");
    await w.setInputFiles("#upload", [root + "/甲.txt", root + "/乙.txt"]);
    await click("transfer:move");
    await click("mode:split");
    await w.selectOption("#pf1", "0|1");
    await click("mode:combo");
    await click("mode:split");
    assert.equal(await w.inputValue("#pf1"), "0|1");
    await fs.unlink(root + "/乙.txt");
    await click("save");
    await w.waitForSelector(".liberr");
    await assert.rejects(fs.access(root + "/甲.txt"));
    assert.equal(await w.locator("#files .attach").count(), 1);
    await click("remove:0");
    await fs.writeFile(root + "/乙.txt", "乙");
    await w.setInputFiles("#upload", root + "/乙.txt");
    await w.waitForSelector(".movebox");
    await click("save");
    await w.waitForSelector(".form-done");
    await w.locator(".form-done [data-a^=detail]").click();
    await w.waitForSelector("pre");
    await click("edit:3");
    await fill("title", "放弃改名");
    await w.check("#syncName");
    await esc();
    await click("discard");
    await click("detail:3");
    await w.waitForSelector("pre");
    assert.ok((await w.locator(".full").innerText()).includes("乙.txt"));
    await click("edit:3");
    await fill("title", "重命名");
    await w.check("#syncName");
    await click("save");
    await w.waitForSelector('[data-id="3"]');
    await click("detail:3");
    await w.waitForSelector("pre");
    assert.ok((await w.locator(".full").innerText()).includes("重命名.txt"));
    await esc();
    await esc();
    await click("go:home");
    await w.evaluate(async () => {
      const png = await new Promise((resolve) =>
        document.createElement("canvas").toBlob(resolve),
      );
      const data = new DataTransfer();
      data.items.add(new File([png], "截图.png", { type: "image/png" }));
      document.body.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await w.waitForSelector("#files img");
    assert.equal(await w.locator(".movebox").count(), 0);
    await click("save");
    await w.waitForSelector('[data-id="4"]');
    await click("detail:4");
    await w.waitForSelector(".full-image");
    await w.waitForFunction(
      () => document.querySelector(".full-image")?.naturalWidth > 0,
    );
    await click("edit:4");
    await fill("text", "截图附注");
    await click("save");
    await click("detail:4");
    await click("edit:4");
    await click("remove:0");
    await click("save");
    await click("detail:4");
    await w.locator('[data-a^="reattach:"]').click();
    await w.waitForSelector(".full-image");
    await click("del:4");
    await click("trashIt:4");
    await w.waitForSelector('[data-a="restore:4"]');
    await click("go:trash");
    await click("purge:all");
    assert.equal(await w.innerText("#pF"), "1");
    await click("stay");
    await click("purge:all");
    await click("purgeOk");
    await w.waitForSelector(".empty");
    await click("go:all");
    await click("list");
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(620, 600),
    );
    await w.waitForSelector(".entry");
    assert.equal(await w.locator(".entry").count(), 3);
    await click("detail:2");
    await w.waitForSelector("pre");
    await shot("narrow");
    await esc();
    await esc();
    await w.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", '客户聊天\n<iframe src="bad"></iframe>');
      document.body.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(await w.inputValue("#kind"), "聊天");
    await w.keyboard.press("Meta+Enter");
    await w.waitForSelector('[data-id="5"]');
    await click("detail:5");
    assert.equal(await w.locator("iframe").count(), 0);
    assert.ok((await w.locator(".full").innerText()).includes("<iframe"));
    await esc();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1280, 850),
    );
    await w.waitForSelector("aside");
    await w
      .locator('[data-id="5"] button')
      .first()
      .dragTo(w.locator('aside [data-p="0"]'));
    await w.waitForSelector('[data-id="5"]', { state: "detached" });
    await click("go:p0");
    await w.waitForSelector('[data-id="5"]');
    await click("mkdir");
    await fill("dirname", "销售报表");
    await click("makedir");
    assert.equal(await w.inputValue("#dirname"), "销售报表");
    await esc();
    await click("add");
    await fill("text", "销售报表");
    assert.equal(await w.inputValue("#dest"), "0|0");
    await esc();
    await click("discard");
    await click("go:all");
    await click("filter:聊天");
    await click("grid");
    assert.equal(await w.locator(".tile").count(), 1);
    await click("list");
    assert.equal(await w.locator(".entry").count(), 1);

    assert.deepEqual(exceptions, []);
    console.log("桌面验收通过");
  } catch (e) {
    if (w && !w.isClosed()) {
      console.error((await w.locator("body").innerText()).slice(-700));
      await shot("failure");
    }
    throw e;
  } finally {
    if (app) await app.evaluate(({ app }) => app.exit()).catch(() => {});
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})();
