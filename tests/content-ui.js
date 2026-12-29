const { _electron } = require("playwright-core"),
  { pkg, exe, modules } = require("./package-bound"),
  { Library } = require(pkg + "/library");
const fs = require("node:fs/promises"),
  assert = require("node:assert/strict"),
  { resolve, join } = require("node:path");
(async () => {
  let phase = "initial";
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
    ? require(join(modules(process.env.SHIYE_SOURCE, false), "library.js"))
        .Library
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
    const started = Date.now();
    app = await _electron.launch({
      executablePath,
      args: ["--user-data-dir=" + root + "/profile"],
      env: { ...process.env, HOME: root },
    });
    if (process.env.SHIYE_METRICS)
      require("./metrics").monitor(app, join(root, "profile"), phase, started);
    const actual = await app.evaluate(({ app }) => ({
      profile: app.getPath("userData"),
      home: process.env.HOME,
      systemHomeMatches: process.env.HOME === app.getPath("home"),
      exe: app.getPath("exe"),
      path: app.getAppPath(),
    }));
    console.log(JSON.stringify({ phase, actual }));
    assert.equal(actual.profile, join(root, "profile"));
    assert.equal(actual.home, root);
    assert.equal(actual.exe, executablePath);
    assert.equal(
      actual.path,
      executablePath === exe ? pkg : process.env.SHIYE_SOURCE,
    );
    w = await app.firstWindow();
    await w.emulateMedia({ reducedMotion: "reduce" });
    w.on("pageerror", (e) => console.error(e.message));
    w.setDefaultTimeout(7000);
    await app.evaluate(({ dialog }, base) => {
      dialog.showOpenDialog = async () => ({ filePaths: [base] });
      dialog.showMessageBox = async () => ({ response: 1 });
    }, base);
    await w.waitForSelector("#head button");
  }
  async function shot(name) {
    if (
      phase.startsWith("cold-") ||
      phase === "warm" ||
      phase === "interrupted"
    )
      return;
    await w.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    );
    await w.screenshot({
      path: join(shots, phase + "-" + name + ".png"),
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
  async function status(source) {
    const result = await w.evaluate(
      async () => (await window.desktop.request("contentQuery", "")).data,
    );
    const db = await source.open(base);
    const files = db.db.items.filter((r) => !r.deleted).flatMap((r) => r.files);
    const issues = result.errors
      .map((e) => [files.find((f) => f.key === e.key)?.name, e.error])
      .sort();
    const statuses = files
      .map((f) => [
        f.name,
        issues.find(([name]) => name === f.name)?.[1] || "ok",
        f.hash,
      ])
      .sort();
    console.log(JSON.stringify({ phase, statuses }));
    assert(!result.failed);
    assert.deepEqual(
      statuses.map((x) => x[0]),
      names,
    );
    assert.equal(result.done, names.length);
    assert.deepEqual(
      issues.map((x) => x[0]),
      names.slice(9, 14),
    );
    const patterns = [
      /密码/,
      /损坏/,
      /未识别到文字/,
      /超过解压/,
      /结构不受支持/,
    ];
    for (const [i, [, reason]] of issues.entries())
      assert.match(reason, patterns[i]);
    for (const f of files) await db.verify(f);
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
    phase = previous ? "old" : "initial";
    await launch(previous);
    await w.waitForSelector('[data-a="createLib"]');
    console.log("独立配置启动，未自动开库");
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
    await status(Source);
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
      const { source, witness } = await require("./offline").offline(
        original,
        backup,
      );
      console.log(
        "旧缓存",
        (await fs.readdir(join(root, "profile"))).filter((n) =>
          n.endsWith(".sqlite"),
        ),
      );
      // 两旧路必须经本版恢复入口验证，且旧缓存不能充当新库首建证据。
      const profile = join(root, "profile");
      const legacy = async () =>
        Promise.all(
          (await fs.readdir(profile))
            .filter((n) => n.startsWith("content-v1-") && n.endsWith(".sqlite"))
            .sort()
            .map(async (n) => [
              n,
              require("node:crypto")
                .createHash("sha256")
                .update(await fs.readFile(join(profile, n)))
                .digest("hex"),
            ]),
        );
      const previousCache = await legacy();
      assert(previousCache.length);
      phase = "migrated";
      await launch();
      await w.waitForSelector('[data-a="createLib"]');
      await app.evaluate(
        ({ dialog }, paths) => {
          dialog.showOpenDialog = async () => ({ filePaths: [paths.shift()] });
        },
        [source, parent, witness],
      );
      const t = Date.now();
      await click("recover");
      await w.waitForSelector('[data-a="createLib"]', {
        state: "detached",
        timeout: 180000,
      });
      await w.waitForSelector('[data-a="search"]', { timeout: 150000 });
      const data = JSON.parse(
        await fs.readFile(join(profile, "location-v2.json")),
      ).data;
      base = data.roots[data.id].root;
      const next = await Library.open(base);
      assert.equal(next.db.migration.sourceId, old.db.id);
      assert.equal(next.db.rev, old.db.rev + 1);
      assert.deepEqual(await legacy(), previousCache);
      console.log(
        JSON.stringify({
          upgradeMs: Date.now() - t,
          base,
          previousCache,
          sourceId: old.db.id,
          targetId: data.id,
        }),
      );
      await click("search");
      await waitIndex(Date.now());
      await status(Library);
      console.log("签名包实迁通过");
      await check("云杉溪谷", 1);
    }
    await runQueries();
    console.log("完整轮通过", phase, "38+2/4");
    await app.close();
    const profile = join(root, "profile");
    const cache = new (require(join(pkg, "content")).ContentIndex)(
      profile,
    ).paths(await Library.open(base)).cache;
    console.log("缓存字节", (await fs.stat(cache)).size);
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
    for (phase of ["warm", "cold-1", "cold-2"]) {
      if (phase.startsWith("cold-")) {
        await fs.unlink(cache);
        for (const suffix of ["", "-wal", "-shm", "-journal"])
          await assert.rejects(fs.stat(cache + suffix), { code: "ENOENT" });
      }
      const t0 = Date.now();
      await launch();
      await click("search");
      await waitIndex(t0);
      await status(Library);
      await check("云杉溪谷", 1);
      await runQueries();
      console.log("完整轮通过", phase, "38+2/4");
      if (phase !== "cold-2") await app.close();
    }
    await esc();
    await click("search");
    phase = "interrupted";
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
    await status(Library);
    await check("云杉溪谷", 1);
    await runQueries();
    console.log("完整轮通过", phase, "38+2/4");
    if (control) await check("海洋科学技术协会", 20, "OCR", false);
    for (const f of (await Library.open(base)).db.items.flatMap((r) => r.files))
      await data.verify(f);
  } catch (e) {
    console.error(e);
    if (w && !w.isClosed()) await shot("debug");
    throw e;
  } finally {
    await app?.close();
    if (!process.env.SHIYE_PREVIOUS)
      await fs.rm(root, { recursive: true, force: true });
    else console.log("保留封存夹具", root);
  }
})();
