const { _electron } = require("playwright-core"),
  { Library } = require("../library");
const fs = require("node:fs/promises"),
  assert = require("node:assert/strict"),
  { resolve, join } = require("node:path");
(async () => {
  const root = await fs.mkdtemp(resolve(".test-pack-")),
    original = join(root, "资料库"),
    shots = resolve(process.env.SHIYE_SHOTS || "dist/content-check");
  await fs.mkdir(shots, { recursive: true });
  const src = resolve(process.argv[2]),
    names = (await fs.readdir(src)).filter((n) => /^\d/.test(n)).sort();
  const control = names.length === 20,
    real = control || names.length === 19;
  assert.ok(real || names.length === 14);
  let base = original;
  const Source = process.env.SHIYE_SOURCE
    ? require(resolve(process.env.SHIYE_SOURCE, "library.js")).Library
    : Library;
  const lib = await Source.create(base);
  await lib.save({
    transfer: "copy",
    title: "历史记录",
    text: "",
    note: "",
    src: "",
    p: -1,
    dir: 0,
    files: [await lib.describe(join(src, names[0]))],
  });
  let app, w;
  const click = (a) =>
      w
        .locator('[data-a="' + a + '"]')
        .first()
        .click(),
    esc = () => w.keyboard.press("Escape");
  async function launch(executablePath = process.env.SHIYE_EXECUTABLE) {
    app = await _electron.launch({
      executablePath,
      args: ["--user-data-dir=" + root + "/profile"],
      env: { ...process.env, HOME: root },
    });
    w = await app.firstWindow();
    w.on("pageerror", (e) => console.error(e.message));
    w.setDefaultTimeout(7000);
    await app.evaluate(({ dialog }, base) => {
      dialog.showOpenDialog = async () => ({ filePaths: [base] });
      dialog.showMessageBox = async () => ({ response: 1 });
    }, base);
    await w.waitForSelector("#head button");
  }
  async function shot(name) {
    await w.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    );
    await w.screenshot({
      path: join(shots, name + ".png"),
      scale: "css",
      mask: [w.locator(".origin,.sources[open]")],
    });
  }
  async function waitIndex(start) {
    await w.waitForFunction(
      (n) =>
        document.querySelector("#indexState")?.innerText.includes(n + "/" + n),
      names.length,
      { timeout: 120000 },
    );
    console.log("完成", Date.now() - start, await w.innerText("#indexState"));
  }
  async function check(q, n, loc = "", capture = true) {
    const start = Date.now();
    await w.fill("#q", q);
    const hit = w
      .locator(".contentHit")
      .filter({ hasText: names[n - 1] })
      .filter({ hasText: loc })
      .first();
    await hit.waitFor();
    assert.equal(
      (await hit.locator("mark").first().innerText()).toLowerCase(),
      q.toLowerCase(),
    );
    console.log(q, n, Date.now() - start, await hit.locator("b").innerText());
    if (n === 20)
      assert.equal((await hit.locator("span").innerText()).split(q).length, 2);
    if (capture) await shot(q + (n === 19 ? "PDF" : ""));
    await hit.click();
    await w.waitForSelector(".full .attdetail[open] .hitContext mark");
    assert.equal(
      (
        await w.innerText(".full .attdetail[open] .hitContext mark")
      ).toLowerCase(),
      q.toLowerCase(),
    );
    assert.ok(
      (await w.innerText(".full .attdetail[open] summary")).includes(
        names[n - 1],
      ),
    );
    if (capture && [9, 15, 16, 17, 19, 20].includes(n)) {
      await w.waitForFunction(
        () =>
          !document
            .querySelector(".full .attdetail[open]")
            .innerText.includes("正在核对"),
      );
      if ([15, 16, 17, 20].includes(n))
        await w.waitForFunction(
          () =>
            document.querySelector(".full .attdetail[open] img")?.naturalWidth >
            0,
        );
      await shot("定位" + n);
    }
    await click("close");
    await click("search");
  }
  try {
    const previous = process.env.SHIYE_PREVIOUS;
    await launch(previous);
    await click("open");
    await click("search");
    await check("云杉溪谷", 1);
    await esc();
    await click("add");
    await w.setInputFiles(
      "#upload",
      names.slice(1).map((n) => join(src, n)),
    );
    await click("mode:combo");
    await w.fill("#title", "归档资料");
    const start = Date.now();
    await click("save");
    await w.waitForSelector(".form-done");
    await click("close");
    await click("search");
    await waitIndex(start);
    async function runQueries() {
      for (const [q, n, loc] of [
        ["落日灯塔", 2],
        ["古城书院", 3],
        ["山谷回声", 3],
        ["星河航线", 4],
        ["北极观测", 4],
        ["深蓝海港", 4, "南岸"],
        ["7854123", 4],
        ["春风明月", 5],
        ["forest", 5],
        ["阳光大道", 6],
        ["Ocean", 6],
        ["金色麦田", 7, "第 2 页"],
        ["蓝天白云", 8, "OCR"],
        ["Silver", 8],
        ["白色雪山", 9, "第 1 页"],
        ["北京大学", 9, "第 2 页"],
        ["Winter", 9],
      ])
        await check(q, n, loc);
      async function missing(q) {
        await w.fill("#q", q);
        await w.waitForSelector('#matches[aria-busy="false"] .empty');
        assert.doesNotMatch(await w.innerText("#indexState"), /不可用/);
        assert.equal(await w.locator("#matches .entry").count(), 0);
      }
      for (const q of ["冬日灯塔", "7854124", "Ocean Ocean", "不会命中Q93"])
        await missing(q);
      if (real) {
        for (const q of ["华南农业大学", "土地整治", "土壤修复", "研究中心"])
          await check(q, 15, "OCR");
        if (control)
          for (const q of ["东湖城市图书馆", "海洋科学技术协会"])
            await check(q, 20, "OCR");
        for (const [n, queries] of [
          [16, ["上海斯格威", "大酒店", "打浦路15号", "花园公寓"]],
          [17, ["纯臻营养护发素", "OEM ODM", "YM-X-3011", "220ml"]],
          [18, ["segmentation", "markers", "pixels", "histogram"]],
          [19, ["segmentation", "markers", "pixels", "histogram"]],
        ])
          for (const q of queries)
            await check(q, n, n === 19 ? "第 1 页" : "OCR");
      }
      await w.fill("#q", "");
      await w.locator("#indexState summary").click();
      await shot("异常");
      const issues = await w.innerText("#indexState");
      for (const expected of [
        "5 个附件",
        "密码",
        "损坏",
        "未识别到文字",
        "超过解压",
        "结构不受支持",
      ])
        assert.ok(issues.includes(expected));
    }
    if (previous) {
      console.log("旧包");
      await runQueries();
      await app.close();
      const old = await Source.open(original);
      const backup = join(root, "封存"),
        parent = join(root, "新目标");
      await fs.mkdir(parent, { mode: 0o700 });
      await old.backup(backup);
      console.log(
        "旧缓存",
        (await fs.readdir(join(root, "profile"))).filter((n) =>
          n.endsWith(".sqlite"),
        ),
      );
      await launch();
      await app.evaluate(
        ({ dialog }, paths) => {
          dialog.showOpenDialog = async () => ({ filePaths: [paths.shift()] });
        },
        [backup, parent],
      );
      await click("recover");
      await click("search");
      await waitIndex(Date.now());
      base = join(
        parent,
        (await fs.readdir(parent)).find((n) => n.startsWith("拾页-")),
      );
      console.log("升级后");
      await check("云杉溪谷", 1);
    }
    await runQueries();
    await click("retryIndex");
    await waitIndex(Date.now());
    await app.close();
    const profile = join(root, "profile");
    const cache = new (require("../content").ContentIndex)(profile).paths(
      await Library.open(base),
    ).cache;
    const before = await fs.stat(cache);
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(cache, { readOnly: true });
    const rows = db.prepare("SELECT key,loc,meta FROM chunks").all();
    const data = await Library.open(base);
    const mixed = data.db.items
      .flatMap((r) => r.files)
      .find((f) => f.name === "09.pdf");
    assert.deepEqual(
      [
        ...new Set(
          rows
            .filter((r) => r.key === mixed.key)
            .map((r) => JSON.parse(r.meta))
            .map((m) => m.page + ":" + m.source),
        ),
      ].filter((x) => x !== "1:ocr"),
      ["1:text", "2:ocr"],
    );
    db.close();
    await launch();
    await click("search");
    await check("北京大学", 9, "OCR", false);
    if (real) {
      await check("YM-X-3011", 17, "OCR", false);
      await check("土地整治", 15, "OCR", false);
    }
    console.log("缓存字节", before.size);
    await app.close();
    await fs.unlink(cache);
    await launch();
    await click("search");
    await waitIndex(Date.now());
    await check("山谷回声", 3, "", false);
    const at = Date.now();
    await click("rebuildIndex");
    await waitIndex(at);
    await check("蓝天白云", 8, "OCR", false);
    await click("rebuildIndex");
    await w.waitForFunction(() =>
      document.querySelector("#indexState").innerText.includes("处理中"),
    );
    await shot("后台进度");
    const stopped = app.waitForEvent("close");
    app.process().kill("SIGKILL");
    await stopped;
    await launch();
    await click("search");
    await waitIndex(Date.now());
    await check("Winter", 9, "OCR", false);
    if (control) await check("海洋科学技术协会", 20, "OCR", false);
    for (const f of (await Library.open(base)).db.items.flatMap((r) => r.files))
      await data.verify(f);
  } catch (e) {
    if (!w?.isClosed()) await shot("debug");
    throw e;
  } finally {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})();
