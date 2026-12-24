const { _electron } = require("playwright-core");
const fs = require("node:fs/promises"),
  assert = require("node:assert/strict"),
  path = require("node:path");
const { Library, exists } = require("../library");
const samples = ["春日行程", "采购清单", "会议记录", "阅读笔记"].map((n, i) => [
  n + ".txt",
  n +
    " · 样本 " +
    (i + 1) +
    "\n" +
    ["周六环湖", "咖啡豆两袋", "周一复盘", "第七章"][i],
]);
async function run(transfer, mode, count = 4) {
  const root = await fs.mkdtemp(path.resolve(".test-import-")),
    base = root + "/资料库",
    prefix = transfer + "-" + mode + "-" + count;
  const material = new Map(samples.slice(0, count)),
    paths = [];
  let app, w;
  const errors = [],
    identities = new Map();
  const click = (a) =>
    w
      .locator('[data-a="' + a + '"]')
      .first()
      .click();
  const shot = async (name) => {
    if (!process.env.SHIYE_SHOTS) return;
    await w.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    );
    await fs.mkdir(process.env.SHIYE_SHOTS, { recursive: true });
    await w.screenshot({
      scale: "css",
      maskColor: "#a2afbd",
      path: path.join(process.env.SHIYE_SHOTS, prefix + "-" + name + ".png"),
      mask: [w.locator("#moveNote small,.origin,.sources[open]")],
    });
  };
  async function launch() {
    const executablePath = process.env.SHIYE_EXECUTABLE;
    app = await _electron.launch({
      executablePath,
      args: [
        ...(executablePath ? [] : ["."]),
        "--user-data-dir=" + root + "/profile",
      ],
      env: { ...process.env, HOME: root, TMPDIR: root + "/tmp" },
    });
    w = await app.firstWindow();
    w.setDefaultTimeout(4500);
    w.on("pageerror", (e) => errors.push(e.message));
    await w.waitForSelector("#head button");
    await w.emulateMedia({ reducedMotion: "reduce" });
    await app.evaluate(({ dialog, shell }, root) => {
      dialog.showMessageBoxSync = () => 1;
      dialog.showOpenDialog = async () => ({ filePaths: [root + "/资料库"] });
      dialog.showSaveDialog = async (win, o) => ({
        filePath: root + "/取回/" + o.defaultPath,
      });
      globalThis.opened = [];
      shell.openPath = async (p) => {
        globalThis.opened.push(p);
        return "";
      };
    }, root);
  }
  async function inspect(total) {
    const lib = await Library.open(base),
      rows = lib.db.items;
    assert.equal(rows.length, total);
    const files = rows.flatMap((r) => r.files);
    assert.equal(files.length, count);
    assert.deepEqual(
      (await fs.readdir(base + "/files")).sort(),
      files.map((f) => f.key).sort(),
    );
    assert.deepEqual(
      files.map((f) => f.name).sort(),
      [...material.keys()].sort(),
    );
    for (const r of rows) {
      assert.equal(r.files.length, count / total);
      assert.deepEqual([r.p, r.dir], [0, 1]);
      for (const f of r.files) {
        assert.deepEqual(await fs.readdir(base + "/files/" + f.key), [f.name]);
        const stat = await fs.stat(await lib.file(f), { bigint: true });
        const identity = [stat.dev, stat.ino, stat.mtimeNs];
        if (!identities.has(f.key)) identities.set(f.key, identity);
        assert.deepEqual(identity, identities.get(f.key));
        assert.equal(
          await fs.readFile(await lib.verify(f), "utf8"),
          material.get(f.name),
        );
        assert.equal(f.pending, undefined);
        if (transfer === "copy")
          assert.equal(
            await fs.readFile(root + "/" + f.name, "utf8"),
            material.get(f.name),
          );
        else assert.equal(await exists(root + "/" + f.name), false);
      }
    }
    return rows;
  }
  async function verifyUI(rows) {
    let j = 0;
    for (const r of rows)
      for (const [index, f] of r.files.entries()) {
        await click("search");
        await w.fill("#q", f.name);
        await click("hit:" + r.id + ":" + index);
        await w.waitForSelector(".attdetail[open] pre");
        assert.equal(
          await w.textContent(".attdetail[open] pre"),
          material.get(f.name),
        );
        await click("openFile:" + f.key);
        await click("export:" + f.key);
        const out = root + "/取回/" + f.name;
        for (
          let k = 0;
          k < 100 && (await fs.stat(out).catch(() => null))?.size !== f.size;
          k++
        )
          await w.waitForTimeout(25);
        assert.equal(await fs.readFile(out, "utf8"), material.get(f.name));
        const opened = await app.evaluate(() => globalThis.opened);
        assert.equal(
          await fs.realpath(opened[j++]),
          await fs.realpath(base + "/files/" + f.key + "/" + f.name),
        );
        await fs.unlink(out);
        await click("close");
      }
  }
  try {
    for (const dir of [base, root + "/tmp", root + "/取回"])
      await fs.mkdir(dir);
    for (const [name, text] of material) {
      paths.push(root + "/" + name);
      await fs.writeFile(root + "/" + name, text);
    }
    await launch();
    await click("choose");
    await click("createLib");
    await click("new");
    await w.fill("#pname", "测试项目");
    await click("create");
    await click("mkdir");
    await w.fill("#dirname", "归档");
    await click("makedir");
    await w.waitForSelector("[data-a=up]");
    if (mode === "combo" && transfer === "move") {
      const cdp = await w.context().newCDPSession(w),
        box = await w.locator("#body").boundingBox();
      for (const type of ["dragEnter", "dragOver", "drop"])
        await cdp.send("Input.dispatchDragEvent", {
          type,
          x: box.x + 50,
          y: box.y + 30,
          data: { items: [], files: paths, dragOperationsMask: 1 },
        });
    } else if (mode === "split" && transfer === "move") {
      await w.evaluate(() => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.id = "pasteFiles";
        input.hidden = true;
        document.body.append(input);
      });
      await w.setInputFiles("#pasteFiles", paths);
      await w.evaluate(() => {
        const d = new DataTransfer();
        for (const f of document.querySelector("#pasteFiles").files)
          d.items.add(f);
        document.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: d,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    } else {
      await click("add");
      await w.setInputFiles("#upload", paths);
    }
    await w.waitForSelector("#files .attach:nth-child(" + count + ")");
    const active = async (a) =>
      assert.equal(
        await w.locator('[data-a="' + a + '"]').getAttribute("aria-pressed"),
        "true",
      );
    await active("transfer:copy");
    if (count > 1) await active("mode:split");
    if (transfer === "move") await click("transfer:move");
    if (mode === "combo") {
      await click("mode:combo");
      if (transfer === "move") {
        for (let i = count - 1; i > 0; i--) await click("remove:" + i);
        await w.setInputFiles("#upload", paths.slice(1));
        await w.waitForSelector("#files .attach:nth-child(4)");
      }
      await active("mode:combo");
      await w.fill("#title", "四份出行资料");
      await w.fill("#text", "保留正文");
      await w.fill("#note", "周三再核对");
      await w.fill("#src", "临时样本");
      await w.locator("#metadata summary").click();
      await w.fill("#tags", "旅行、阅读");
      await w.fill("#summary", "四份文件汇总");
    }
    await active("transfer:" + transfer);
    const total = mode === "combo" ? 1 : count;
    assert.match(await w.innerText("#saveBtn"), new RegExp(total + " 条"));
    await w.locator("#files").scrollIntoViewIfNeeded();
    await shot("01-confirm");
    await click("save");
    await w.waitForSelector(".form-done");
    assert.match(
      await w.innerText(".form-done"),
      new RegExp("已保存 " + total + " 条"),
    );
    assert.equal(await w.locator(".form-done [data-a^=detail]").count(), total);
    for (const name of material.keys())
      assert.ok((await w.innerText(".form-done")).includes(name));
    await shot("02-saved");
    let rows = await inspect(total);
    await click("close");
    if (mode === "combo") {
      await app.close();
      await launch();
      await verifyUI(await inspect(1));
      await click("detail:1");
      await w.locator('.full [data-a="fav:1"]').click();
      await w.waitForSelector(".full .star.on");
      rows = await inspect(1);
      assert.ok(rows[0].fav);
      await shot("03-before");
      await click("split:1");
      await shot("04-preview");
      await click("backDetail:1");
      assert.deepEqual(await inspect(1), rows);
      await click("split:1");
      await click("splitConfirm:1");
      await w.waitForSelector(".form-done");
      await shot("05-split");
      assert.deepEqual(
        (await inspect(4)).flatMap((r) => r.files),
        rows[0].files,
      );
      const immediate = w.getByRole("button", {
        name: "撤销拆分",
        exact: true,
      });
      if (transfer === "move") {
        // 在窗口收到第一条响应前连续触发两次，不能恢复出第二组资料。
        await immediate.evaluate((button) => {
          button.click();
          button.click();
        });
      } else await immediate.click();
      await w.waitForSelector(".form-detail .attdetail:nth-of-type(4)");
      assert.deepEqual(await inspect(1), rows);
      await shot("06-immediate");
      await click("close");
      await app.close();
      await launch();
      assert.deepEqual(await inspect(1), rows);
      await verifyUI(rows);
      await click("detail:1");
      await click("split:1");
      await click("splitConfirm:1");
      await w.waitForSelector(".form-done");
      await click("close");
    }
    await app.close();
    await launch();
    const final = await inspect(count);
    await w.waitForSelector("[data-id]");
    await shot("06-restart");
    await verifyUI(final);
    if (mode === "split") {
      await click("multi");
      await click("chooseItem:2");
      assert.ok(await w.isDisabled('[data-a="mergePreview"]'));
      await click("filter:文件");
      assert.equal(await w.locator(".selection-bar").count(), 0);
      await click("multi");
      await click("chooseItem:2");
      await click("chooseItem:4");
      await click("chooseItem:1");
      await click("chooseItem:4");
      assert.equal(
        await w.innerText('[data-a="chooseItem:1"] .pick-number'),
        "2",
      );
      await shot("07-grid");
      await click("list");
      await click("chooseItem:4");
      await click("chooseItem:3");
      await shot("08-list");
      await click("mergePreview");
      await click("close");
      assert.deepEqual(await inspect(4), final);
      await click("mergePreview");
      await w.fill("#mergeTitle", "春季出行合集");
      await shot("09-preview");
      await click("confirmMerge");
      await w.waitForSelector(".merge-undo");
      const [merged] = await inspect(1);
      assert.equal(merged.title, "春季出行合集");
      assert.deepEqual(
        merged.files,
        [2, 1, 4, 3].map((id) => final.find((r) => r.id === id).files[0]),
      );
      await shot("10-complete");
      await click("close");
      await app.close();
      await launch();
      assert.deepEqual(await inspect(1), [merged]);
      assert.equal(await w.locator("#body [data-id]").count(), 1);
      await shot("11-restart");
      await verifyUI([merged]);
      await click("detail:" + merged.id);
      await click("split:" + merged.id);
      await click("splitConfirm:" + merged.id);
      await w.getByRole("button", { name: "撤销拆分", exact: true }).click();
      await w.waitForSelector(".merge-undo");
      assert.deepEqual(await inspect(1), [merged]);
      await w.getByRole("button", { name: "撤销合并", exact: true }).click();
      await w.waitForSelector(".form-detail", { state: "detached" });
      assert.deepEqual(await inspect(4), final);
      await shot("12-undone");
      await app.close();
      await launch();
      assert.deepEqual(await inspect(4), final);
      console.log(
        prefix,
        "多选合并 4→1、取消、重启检索取回、拆分撤销和无损撤销合并通过",
      );
    }
    if (mode === "combo") {
      const undo = () =>
        w.getByRole("button", { name: "撤销拆分", exact: true }).click();
      for (const row of final) {
        await click("detail:" + row.id);
        await w
          .getByRole("button", { name: "撤销拆分", exact: true })
          .waitFor();
        if (row === final.at(-1)) break;
        await click("close");
      }
      await shot("07-detail");
      await undo();
      await w.waitForSelector(".form-detail .attdetail:nth-of-type(4)");
      assert.deepEqual(await inspect(1), rows);
      await shot("08-restored");
      await click("close");
      await app.close();
      await launch();
      assert.deepEqual(await inspect(1), rows);
      await w.waitForSelector("[data-id]");
      assert.equal(await w.locator("#body [data-id]").count(), 1);
      await shot("09-restarted");
      await verifyUI(rows);
      if (transfer === "copy") {
        await click("detail:1");
        await click("split:1");
        await click("splitConfirm:1");
        await w.waitForSelector(".form-done");
        await click("close");
        await click("add");
        await w.setInputFiles("#upload", paths);
        await click("mode:combo");
        await click("save");
        await w.waitForSelector(".form-done");
        const second = (await Library.open(base)).db.items[0].id;
        await click("close");
        await click("detail:" + second);
        await click("split:" + second);
        await click("splitConfirm:" + second);
        await w.waitForSelector(".form-done");
        assert.equal((await Library.open(base)).db.items.length, 8);
        await undo();
        await w.waitForSelector(".form-detail .attdetail:nth-of-type(4)");
        assert.equal((await Library.open(base)).db.items.length, 5);
        await click("close");
        await click("detail:1");
        await click("edit:1");
        await w.fill("#note", "拆分后编辑");
        await click("save");
        await w.waitForSelector("#saveBtn", { state: "detached" });
        await click("detail:1");
        await undo();
        await w.waitForSelector(".split-error");
        await shot("10-conflict");
        const unchanged = (await Library.open(base)).db.items;
        assert.equal(unchanged.length, 5);
        assert.equal(unchanged.find((r) => r.id === 1).note, "拆分后编辑");
        assert.equal(unchanged.find((r) => r.id === second).files.length, 4);
      }
      console.log(
        prefix,
        "立即撤销、再次拆分、任一详情入口、重启撤销及还原后重启逐项通过",
      );
    }
    if (mode === "single" && transfer === "copy") {
      // 两个同名来源只让第二份写入失败，重试不能重复登记第一份。
      const twins = [root + "/甲/同名.txt", root + "/乙/同名.txt"];
      for (const [i, p] of twins.entries()) {
        await fs.mkdir(path.dirname(p));
        await fs.writeFile(p, String(i));
      }
      await click("add");
      await w.setInputFiles("#upload", twins);
      await click("transfer:move");
      await click("cancel");
      await click("discard");
      await click("add");
      await w.setInputFiles("#upload", twins);
      await active("transfer:copy");
      await app.evaluate(() => {
        const fs = process.getBuiltinModule("fs/promises"),
          open = fs.open;
        let n = 0;
        fs.open = async (p, ...args) => {
          if (args[0] === "wx" && p.endsWith("同名.txt") && ++n === 2) {
            fs.open = open;
            throw Error("测试写入失败");
          }
          return open(p, ...args);
        };
      });
      await click("save");
      await w.waitForSelector("#moveNote .liberr");
      assert.match(
        await w.innerText("#moveNote .liberr"),
        /已保存 1 条.*已复制 1 个文件.*待处理 1 条/,
      );
      assert.equal(await w.locator("#files .attach").count(), 1);
      await active("transfer:copy");
      await click("save");
      await w.waitForSelector(".form-done");
      await app.close();
      await launch();
      const lib = await Library.open(base);
      assert.equal(lib.db.items.length, 3);
      const saved = lib.db.items
        .flatMap((r) => r.files)
        .filter((f) => f.name === "同名.txt");
      assert.equal(saved.length, 2);
      for (const [i, p] of twins.entries()) {
        assert.equal(await fs.readFile(p, "utf8"), String(i));
        assert.equal(
          await fs.readFile(await lib.verify(saved[1 - i]), "utf8"),
          String(i),
        );
      }
      await click("add");
      await w.fill("#title", "手写笔记");
      await w.fill("#text", "保留独立内容");
      await w.fill("#note", "备注样本");
      await click("save");
      await w.waitForSelector('[data-id="4"]');
      const photo = root + "/行程图.png";
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+tmZkAAAAASUVORK5CYII=",
        "base64",
      );
      await fs.writeFile(photo, png);
      await click("add");
      await w.setInputFiles("#upload", photo);
      await w.waitForSelector(".movebox");
      await click("save");
      await w.waitForSelector(".form-done");
      await click("close");
      await click("multi");
      for (const id of [4, 3, 5, 2]) await click("chooseItem:" + id);
      await click("mergePreview");
      await w.selectOption("#dest", "-1|0");
      await app.evaluate(() => {
        const fs = process.getBuiltinModule("fs/promises"),
          rename = fs.rename;
        fs.rename = async (p, q) => {
          if (q.endsWith("library.json")) {
            fs.rename = rename;
            throw Error("测试写入失败");
          }
          return rename(p, q);
        };
      });
      await click("confirmMerge");
      await w.waitForSelector(".merge-error");
      assert.equal((await Library.open(base)).db.items.length, 5);
      await shot("13-failure");
      await click("confirmMerge");
      await w.waitForSelector(".merge-undo");
      const mixed = await Library.open(base);
      assert.equal(mixed.db.items.length, 2);
      assert.deepEqual(mixed.db.items[1], final[0]);
      const combo = mixed.db.items[0];
      assert.equal(combo.p, -1);
      assert.match(combo.text, /手写笔记.*保留独立内容/s);
      assert.match(combo.note, /备注样本/);
      assert.deepEqual([combo.files[0], combo.files[2]], saved);
      assert.ok(
        (await fs.readFile(await mixed.verify(combo.files[1]))).equals(png),
      );
      await w.locator(".attdetail summary").nth(1).click();
      await w.waitForFunction(
        () => document.querySelector(".full-image")?.naturalWidth === 1,
      );
      await w.locator(".attdetail summary").nth(1).click();
      await shot("14-mixed");
      await click("edit:" + combo.id);
      await w.fill("#note", "合并后编辑");
      await click("save");
      await w.waitForSelector("#saveBtn", { state: "detached" });
      await click("detail:" + combo.id);
      await w.getByRole("button", { name: "撤销合并", exact: true }).click();
      await w.waitForSelector(".merge-error");
      assert.equal((await Library.open(base)).db.items[0].note, "合并后编辑");
      await shot("15-conflict");
      console.log("同名取消、复制部分失败、仅重试失败项与重启通过");
    }
    assert.deepEqual(errors, []);
    console.log(
      prefix,
      "通过",
      mode === "combo" ? "1 → 4 → 1" : count,
      "条，逐一检索、预览、系统交接路径、另存与原文一致",
    );
  } finally {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}
(async () => {
  for (const transfer of ["copy", "move"])
    for (const mode of ["split", "combo", "single"])
      await run(transfer, mode, mode === "single" ? 1 : 4);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
