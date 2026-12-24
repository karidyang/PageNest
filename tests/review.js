const { _electron } = require("playwright-core");
const fs = require("node:fs/promises"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { Library, read, atomic, exists } = require("../library");
const { join } = path;
const inbox = [
  "棉花交割费用说明",
  "销售日报 · 指标补充",
  "周五碰面",
  "冬季海报配色",
  "客户发来的补充说明",
  "下周沟通清单",
];
const destinations = ["1|4", "0|2", "-1|0", "2|5", "0|3", "0|3"];
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+tmZkAAAAASUVORK5CYII=",
  "base64",
);
async function seed(root) {
  const lib = await Library.create(join(root, "库"));
  await lib.commit((db) => {
    db.projects = [
      { n: "黄金管理系统", k: 0 },
      { n: "棉产品交易", k: 1 },
      { n: "个人工作室", k: 2 },
    ];
    db.folders = [
      ["产品需求", 0, 0],
      ["销售报表", 0, 1],
      ["客户沟通", 0, 1],
      ["交易流程", 1, 0],
      ["视觉参考", 2, 0],
      ["共同归档", 0, 0],
      ["共同归档", 2, 0],
      ["第三级", 0, 2],
    ].map(([n, p, parent], i) => ({ id: i + 1, n, p, parent }));
    function item(title, p, dir, text = title) {
      const id = ++db.seq;
      db.items.unshift({
        id,
        title,
        text,
        p,
        dir,
        kind: "笔记",
        fav: false,
        created: Date.now() - 86400000 - id,
        updated: Date.now(),
        deleted: false,
        moveRev: 0,
        note: "",
        src: "",
        files: [],
        removed: [],
      });
    }
    for (let i = 1; i <= 5; i++) item("记录 " + i, 0, 0);
    item("销售日报", 0, 2, "销售日报 销售统计表 指标补充");
    item("客户发来的说明", 0, 3, "客户发来的补充说明 下周沟通清单");
    item("客户沟通", 0, 3, "下周沟通清单 客户发来的补充说明");
    item("月度报表", 0, 2);
    item("棉花交割费用", 1, 4, "棉花交割费用说明 仓储费和检验费");
    item("海报配色", 2, 5, "冬季海报配色");
  });
  const source = async (name, text) => {
    const file = join(root, name);
    await fs.writeFile(file, text);
    return lib.describe(file);
  };
  await lib.save({
    title: "销售看板调整反馈",
    p: 0,
    dir: 0,
    files: [
      await source("统计指标口径.png", png),
      await source("统计指标口径.xlsx", "表格附件测试字节"),
    ],
    text: "按料抵扣\n按钱抵扣",
    note: "周三评审",
    src: "手动",
  });
  await lib.commit((db) => {
    for (const title of [...inbox].reverse())
      db.items.unshift({
        id: ++db.seq,
        title,
        text: title,
        p: -1,
        dir: 0,
        kind: "聊天",
        fav: false,
        created: Date.now(),
        updated: Date.now(),
        deleted: false,
        moveRev: 0,
        note: "",
        src: "",
        files: [],
        removed: [],
      });
  });
  return lib;
}
(async () => {
  const root = await fs.mkdtemp(path.resolve(".test-review-"));
  let app, w, cdp;
  const profile = join(root, "profile"),
    errors = [];
  const click = (a) =>
      w
        .locator('[data-a="' + a + '"]')
        .first()
        .click(),
    key = (k) => w.keyboard.press(k),
    esc = () => key("Escape"),
    fill = (id, v) => w.fill("#" + id, v),
    val = (id) => w.inputValue("#" + id),
    wait = (s) => w.waitForSelector(s),
    text = (s) => w.innerText(s);
  const shot = async (n) => {
    await w.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    );
    if (["home", "project", "batch", "capture", "search"].includes(n))
      console.log(
        n,
        await w.evaluate(() =>
          Object.fromEntries(
            [
              "aside",
              ".project",
              ".proj-hero",
              ".quick-grid",
              ".tools",
              ".dialog",
            ].map((sel) => {
              const r = document.querySelector(sel)?.getBoundingClientRect();
              return [
                sel,
                r ? [r.x, r.y, r.width, r.height].map(Math.round) : null,
              ];
            }),
          ),
        ),
      );
    await w.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((a) => a.finished)),
    );
    await w.screenshot({ path: n + ".png", scale: "css" });
  };
  async function launch(lib) {
    await fs.mkdir(profile, { recursive: true });
    if (lib)
      await atomic(join(profile, "location.json"), {
        root: lib.root,
        id: lib.db.id,
        secret: lib.secret,
      });
    app = await _electron.launch({
      executablePath: process.env.SHIYE_EXECUTABLE,
      args: [
        ...(process.env.SHIYE_EXECUTABLE ? [] : ["."]),
        "--user-data-dir=" + profile,
      ],
    });
    w = await app.firstWindow();
    w.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    w.setDefaultTimeout(4500);
    await w.emulateMedia({ reducedMotion: "reduce" });
    await w.context().setOffline(true);
    cdp = await w.context().newCDPSession(w);
    await wait("#head button");
  }
  const size = async (width, height) => {
    await app.evaluate(
      ({ BrowserWindow }, [x, y]) =>
        BrowserWindow.getAllWindows()[0].setSize(x, y),
      [width, height],
    );
    await w.waitForFunction(
      ([x, y]) => innerWidth === x && innerHeight === y,
      [width, height],
    );
  };
  async function drop(selector, files) {
    const loc = w.locator(selector).first();
    await loc.scrollIntoViewIfNeeded();
    const box = await loc.boundingBox();
    for (const type of ["dragEnter", "dragOver", "drop"])
      await cdp.send("Input.dispatchDragEvent", {
        type,
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
        data: { items: [], files, dragOperationsMask: 1 },
      });
  }
  const pasteImage = () =>
    w.evaluate(async () => {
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
  const discard = async () => {
    await esc();
    await click("discard");
  };
  try {
    const lib = await seed(root),
      db = () => read(lib.root);
    await launch(lib);
    await shot("home");
    await click("go:p0");
    await shot("project");
    assert.match(await text(".hero-sub"), /当前目录 6 条 · 含子目录共 10 条/);
    await click("batch");
    await shot("batch");
    const choices = await w
      .locator(".propose select")
      .evaluateAll((nodes) => nodes.map((n) => n.value));
    assert.deepEqual(choices, destinations);
    assert.equal(await text("#apply"), "确认归档 5 条");
    await click("skip:0");
    assert.equal(await text("#apply"), "确认归档 4 条");
    await w.selectOption("#choose1", "1|0");
    await esc();
    await click("batch");
    assert.equal(await val("choose1"), "0|2");
    await click("skip:0");
    await click("apply");
    await wait("#undoBar");
    assert.equal((await db()).items.filter((r) => r.p === -1).length, 2);
    await click("undo");
    await w.waitForFunction(() => listed("inbox").length === 6);
    assert.equal((await db()).items.filter((r) => r.p === -1).length, 6);
    console.log(
      "23、27、28 六条隔离样本，目标、跳过、改选取消、四条归档及撤销通过",
    );
    await click("go:inbox");
    await click("add");
    await shot("capture");
    const cotton = "这份棉花交割费用包含仓储费和检验费";
    await fill("text", cotton);
    assert.equal(await val("dest"), "1|4");
    await fill("text", "共同归档");
    assert.equal(await val("dest"), "-1|0");
    assert.equal(await w.locator("#aiHint .chip").count(), 2);
    await click("useAI:1");
    assert.notEqual(await val("dest"), "-1|0");
    await discard();
    await click("go:p0");
    await click("add");
    await fill("text", cotton);
    assert.equal(await val("dest"), "0|0");
    await click("useAI:0");
    assert.equal(await val("dest"), "1|4");
    await discard();
    console.log("24、26、38 强弱匹配与明确目标通过");
    await click("folder:1");
    await click("mkdir");
    await fill("dirname", "销售报表");
    await click("makedir");
    assert.equal(await val("dirname"), "销售报表");
    await esc();
    await click("folder:3");
    await click("mkdir");
    await fill("dirname", "销售报表");
    await click("makedir");
    await wait('[data-a="folder:9"]');
    assert.match(await text(".breadcrumb"), /客户沟通.*销售报表/s);
    await click("up");
    await wait('[data-a="folder:3"]');
    await click("go:p0");
    await click("detail:12");
    await click("move:12");
    await w.selectOption("#dest", "-1|0");
    await click("moved");
    await w.waitForFunction(
      () => listed("inbox").length === 7 && listed("p0").length === 9,
    );
    await click("go:inbox");
    await w
      .locator('[data-id="12"] .hit')
      .dragTo(w.locator('aside [data-p="0"]'));
    await w.waitForFunction(
      () => listed("inbox").length === 6 && listed("p0").length === 10,
    );
    await click("go:p0");
    await w
      .locator('[data-id="12"] .hit')
      .dragTo(w.locator('.dir[data-dir="1"]'));
    await w.waitForFunction(() =>
      document.querySelector(".hero-sub").innerText.includes("当前目录 5 条"),
    );
    assert.match(await text(".hero-sub"), /含子目录共 10 条/);
    await click("folder:1");
    await click("detail:12");
    await click("move:12");
    await w.selectOption("#dest", "0|8");
    await click("moved");
    await w.waitForFunction(() => get(12).dir === 8);
    await click("up");
    await click("filter:组合资料");
    assert.equal(await w.locator(".tile").count(), 0);
    await click("kind:组合资料");
    assert.equal(await w.locator(".tile").count(), 1);
    console.log("02、04、22 跨父重名、整组拖动、三级归属与全库计数通过");
    await click("search");
    for (const q of ["按料抵扣", "口径.xlsx", "统计指标口径", "周三评审"]) {
      await fill("q", q);
      assert.equal(await w.locator("#matches .entry").count(), 1);
      if (q === "统计指标口径")
        assert.equal(await w.locator(".filematch").count(), 2);
    }
    await fill("q", "统计指标口径");
    await shot("search");
    await click("hit:12:0");
    await wait(".full-image");
    assert.equal(await w.locator("details[open]").count(), 1);
    await w.locator("details").nth(1).locator("summary").click();
    await wait(".full .paper-name");
    await w.locator(".full .star").click();
    await wait(".full .star.on");
    const before = (await db()).items.find((r) => r.id === 12);
    await click("batch:12");
    await click("skip:0");
    assert.ok(await w.isDisabled("#apply"));
    await w.selectOption("#choose0", "2|5");
    await click("apply");
    await wait("#undoBar");
    const after = (await db()).items.find((r) => r.id === 12);
    for (const k of ["id", "fav", "created", "text", "files", "note"])
      assert.deepEqual(after[k], before[k]);
    assert.equal(after.p, 2);
    await click("undo");
    await w.waitForFunction(() => get(12).dir === 8);
    console.log("10、20、29 搜索、双附件展开、收藏及详情单条归档通过");
    await click("go:home");
    const files = [];
    for (let n = 1; n <= 5; n++) {
      const dir = join(root, "临时来源" + n);
      await fs.mkdir(dir);
      const p = join(dir, (n === 1 ? "销售统计表" : "示例" + n) + ".txt");
      await fs.writeFile(p, "内容" + n);
      files.push(p);
    }
    await size(820, 640);
    await drop(".drop-pad", [files[0]]);
    await wait(".movebox");
    await click("transfer:move");
    assert.match(await text("#saveBtn"), /移动 1 个原件/);
    await key("Meta+Enter");
    await fs.access(files[0]);
    await shot("move-one");
    await w.selectOption("#dest", "2|5");
    assert.match(await text("#moveNote"), /视觉参考/);
    await discard();
    await fs.access(files[0]);
    await size(1440, 900);
    await drop(".drop-pad", files);
    await click("mode:combo");
    await click("transfer:move");
    await w.waitForFunction(() =>
      $("saveBtn")?.textContent.includes("5 个原件"),
    );
    await pasteImage();
    await wait("#files img");
    await w.selectOption("#dest", "0|8");
    await shot("move-five");
    await w.locator(".sources summary").click();
    for (const file of files)
      assert.ok((await text(".sources")).includes(file));
    await w.locator(".sources summary").click();
    for (let n = 5; n > 0; n--) {
      assert.match(await text("#saveBtn"), new RegExp(n + " 个原件"));
      await click("remove:0");
    }
    assert.equal(await text("#saveBtn"), "保存资料");
    await discard();
    for (const f of files) await fs.access(f);
    await click("add");
    await fill("text", "真实正文");
    await fill("note", "备注");
    await w.selectOption("#dest", "0|8");
    await w.setInputFiles("#upload", files.slice(0, 2));
    await click("mode:combo");
    await click("transfer:move");
    await wait(".movebox");
    for (const how of [
      esc,
      () => click("close"),
      () => w.locator("#overlay .cover").click({ position: { x: 3, y: 3 } }),
    ]) {
      await how();
      await click("stay");
      assert.equal(await val("text"), "真实正文");
      assert.equal(await val("note"), "备注");
      assert.equal(await val("dest"), "0|8");
      assert.equal(await w.locator("#files .attach").count(), 2);
    }
    await click("save");
    await wait(".form-done");
    await click("close");
    await click("detail:19");
    await click("edit:19");
    await click("remove:0");
    await discard();
    assert.equal((await db()).items[0].files.length, 2);
    await click("detail:19");
    await click("del:19");
    await click("trashIt:19");
    await wait('#toast [data-a="restore:19"]');
    assert.match(await text("#toast"), /2 个附件/);
    await click("restore:19");
    await wait('[data-id="19"]');
    assert.equal((await db()).items[0].files.length, 2);
    console.log(
      "03、14、16、18、30 真实文件合成拖入，键盘确认、草稿保护、回收撤销通过",
    );
    await click("go:p0");
    await click("filter:笔记");
    await click("list");
    await click("reverse");
    await size(620, 600);
    for (const index of [1, 2, 3]) {
      const el = w.locator(".entry").nth(index);
      await el.scrollIntoViewIfNeeded();
      const y = await w.evaluate(() => $("body").scrollTop),
        id = await el.getAttribute("data-id");
      await w.evaluate(() =>
        document.addEventListener(
          "pointerdown",
          () => (window.beforeY = $("body").scrollTop),
          { capture: true, once: true },
        ),
      );
      await click("detail:" + id);
      await wait(".form-detail");
      assert.ok((await w.locator(".full h2").boundingBox()).y < 560);
      if (index === 1) await shot("narrow-list");
      await esc();
      assert.equal(
        await w.locator(".entry.selected").getAttribute("data-id"),
        id,
      );
      console.log(
        "滚动检查",
        y,
        await w.evaluate(() => [beforeY, $("body").scrollTop]),
      );
      assert.ok(
        await w.evaluate(() => Math.abs($("body").scrollTop - beforeY) < 3),
      );
    }
    await click("grid");
    assert.ok(
      await w.evaluate(
        () => rev && filter === "笔记" && page === "p0" && selected > 0,
      ),
    );
    await size(1280, 860);
    for (const page of ["inbox", "star", "p0"]) {
      await click("go:" + page);
      await click("filter:笔记");
      await click("reverse");
      await click("list");
      await click("grid");
      assert.equal(await w.locator(".seg-view button").count(), 2);
      assert.ok(await w.evaluate(() => rev && filter === "笔记"));
    }
    console.log("19、21、45 窄窗选中和滚动恢复，三处双视图与排序切换通过");
    await click("go:home");
    await click("add");
    await fill("text", "共同归档");
    await w.evaluate(() => {
      draftModel = () => ({
        unavailable: true,
        level: "none",
        why: "分类不可用",
      });
      draftHints();
    });
    await wait('[data-a="retryAI"]');
    await click("retryAI");
    assert.equal(await val("text"), "共同归档");
    await w.selectOption("#dest", "2|0");
    await fill("text", "销售报表");
    assert.equal(await val("dest"), "2|0");
    await click("save");
    await wait('[data-id="20"]');
    await app.close();
    const check = await Library.open(lib.root);
    await check.commit((d) => {
      const r = d.items.find((r) => r.id === 12);
      r.deleted = Date.now() - 40 * 86400000;
      r.dir = 120;
      r.fav = true;
      const next = d.items[0];
      next.deleted = r.deleted;
    });
    await launch();
    await click("go:trash");
    await wait('[data-id="12"]');
    await click("detail:12");
    await click("restore:12");
    await w.selectOption("#dest", "2|5");
    await click("restoreTo");
    await wait('[data-id="12"]');
    await click("detail:12");
    await wait(".star.on");
    await click("del:12");
    await click("trashIt:12");
    await wait("#toast button");
    await click("go:trash");
    await click("purge:all");
    assert.equal(await text("#pN"), "2");
    assert.equal(await text("#pF"), "2");
    await shot("purge");
    await click("stay");
    await click("purge:all");
    await click("purgeOk");
    await wait(".empty");
    const final = await db();
    assert.ok(!final.items.some((r) => [12, 20].includes(r.id)));
    for (const f of before.files)
      assert.equal(await exists(join(lib.root, "files", f.key, f.name)), false);
    for (const f of final.items.find((r) => r.id === 19).files)
      await fs.access(join(lib.root, "files", f.key, f.name));
    console.log("11、32、44 分类不可用、目录缺失、超期保留与仅清理目标通过");
    await app.close();
    const clean = await Library.create(join(root, "空库"));
    await launch(clean);
    await click("batch");
    await wait(".review .empty");
    await w.locator(".review [data-a=add]").click();
    await pasteImage();
    await wait("#files img");
    assert.equal(await val("dest"), "-1|0");
    assert.equal(await w.locator("#aiHint .chip").count(), 0);
    await discard();
    assert.equal((await read(clean.root)).items.length, 0);
    await w.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", "离线聊天\n仅甲库可见");
      document.body.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await key(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await wait('[data-id="1"]');
    await app.close();
    await launch();
    await key(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await fill("q", "仅甲库可见");
    await key("Enter");
    await wait(".full");
    assert.equal(await text(".full .detailtext"), "离线聊天\n仅甲库可见");
    await esc();
    await click("batch");
    await wait("#apply:disabled");
    assert.equal(await w.locator(".propose").count(), 1);
    await esc();
    await click("new");
    await fill("pname", "黄金管理系统");
    await click("create");
    await wait(".proj-hero");
    await click("search");
    await fill("q", "棉花交割");
    assert.equal(await w.locator("#matches .entry").count(), 0);
    await esc();
    await click("add");
    await fill("text", cotton);
    assert.equal(await w.locator("#aiHint .chip").count(), 0);
    await discard();
    assert.ok(!(await db()).items.some((r) => r.text.includes("仅甲库可见")));
    console.log(
      "01、13、27、31、32 离线空库粘贴重启检索、两库同名项目相互隔离通过",
    );
    await size(620, 600);
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25),
    );
    const tabTo = async (selector) => {
      for (let i = 0; i < 60; i++) {
        if (
          await w.evaluate((s) => document.activeElement.matches(s), selector)
        )
          return;
        await key("Tab");
      }
      throw Error("键盘无法到达 " + selector);
    };
    await tabTo('[data-a="add"]');
    await key("Enter");
    await wait("#title");
    await tabTo("#text");
    await w.keyboard.type("offline keyboard note");
    await key(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await wait('[data-id="2"]');
    await click("add");
    const long = join(root, "很长的文件名称".repeat(10) + ".txt");
    await fs.writeFile(long, "内容");
    await w.setInputFiles("#upload", long);
    await wait(".movebox");
    const pos = await w.locator("#saveBtn").boundingBox();
    assert.ok(pos.y + pos.height <= (await w.evaluate(() => innerHeight)));
    const zoom = await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage())
        .resize({ width: 620 })
        .toPNG()
        .toString("base64"),
    );
    await fs.writeFile("zoom.png", Buffer.from(zoom, "base64"));
    assert.ok(
      await w.evaluate(() => {
        const b = $("saveBtn").getBoundingClientRect();
        return (
          document.elementFromPoint(b.x + 5, b.y + 5) === $("saveBtn") &&
          b.right <= innerWidth &&
          b.bottom <= innerHeight
        );
      }),
    );
    await discard();
    await fs.access(long);
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1),
    );
    await size(1280, 860);
    console.log("15 键盘收集、窄窗口 125% 缩放与长文件名通过");
    await click("go:home");
    await click("add");
    const source = join(root, "黄金管理系统.txt");
    await fs.writeFile(source, "测试");
    await app.evaluate((_, p) => {
      const f = process.getBuiltinModule("fs/promises"),
        original = f.realpath;
      f.realpath = async (file) => {
        if (file === p) {
          f.realpath = original;
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        return original(file);
      };
    }, source);
    await w.setInputFiles("#upload", source);
    await fill("text", "黄金管理系统");
    assert.equal(await val("dest"), "0|0");
    await w.selectOption("#dest", "-1|0");
    await fill("text", "新的正文");
    await wait(".movebox");
    assert.equal(await val("text"), "新的正文");
    assert.equal(await val("dest"), "-1|0");
    assert.match(await text(".routeLine"), /收集箱/);
    await discard();
    await click("add");
    const folder = join(root, "只读来源");
    const local = join(folder, "待清理.txt");
    await fs.mkdir(folder);
    await fs.writeFile(local, "原文");
    await w.setInputFiles("#upload", local);
    await click("transfer:move");
    await wait(".movebox");
    if (process.platform !== "win32") {
      // 获取票据后撤销权限，确认失败不会丢弃草稿。
      await fs.chmod(folder, 0o555);
      try {
        await click("save");
        await wait("#moveNote .liberr");
        await fs.access(local);
      } finally {
        await fs.chmod(folder, 0o755);
      }
    }
    // 只对测试进程中本轮临时原件注入一次源端清理失败。
    await app.evaluate((_, p) => {
      const f = process.getBuiltinModule("fs/promises"),
        unlink = f.unlink;
      f.unlink = async (file) => {
        if (
          file.includes(".shiye-") &&
          file.endsWith("original") &&
          file.startsWith(
            p.slice(
              0,
              p.lastIndexOf(process.platform === "win32" ? "\\" : "/") + 1,
            ),
          )
        ) {
          f.unlink = unlink;
          throw Error("测试占用");
        }
        return unlink(file);
      };
    }, local);
    await click("save");
    await wait(".form-done");
    assert.match(await text(".form-done"), /未移除 1 个/);
    assert.equal(await exists(local), false);
    await shot("pending");
    await click("close");
    await click("detail:3");
    assert.match(await w.textContent(".full"), /隔离位置/);
    await w.locator('[data-a^="retry:"]').click();
    await w.waitForSelector('[data-a^="retry:"]', { state: "detached" });
    await click("close");
    assert.equal(await exists(local), false);
    await click("detail:3");
    await wait("pre");
    await esc();
    await esc();
    console.log("17、35 预检拒绝后重试与手选优先通过");
    const samples = ["样本.pdf", "样本.docx", "样本.xlsx"];
    const paths = samples.map((n) => join(root, n));
    for (const file of paths)
      await fs.writeFile(file, "仅校验交接路径，不交给系统解析");
    await click("add");
    await w.setInputFiles("#upload", paths);
    await click("mode:combo");
    await click("transfer:move");
    await wait(".movebox");
    await click("save");
    await wait(".form-done");
    await click("close");
    await app.evaluate(({ shell }) => {
      globalThis.opened = [];
      shell.openPath = async (p) => {
        globalThis.opened.push(p);
        return "没有默认处理程序";
      };
    });
    await click("detail:4");
    for (const panel of await w.locator(".attdetail").all()) {
      await panel.locator("summary").click();
      await panel.locator('[data-a^="openFile:"]').click();
      await w.getByText(/无法打开文件/).waitFor();
      assert.ok(await panel.locator('[data-a^="reveal:"]').isVisible());
      assert.ok(await panel.locator('[data-a^="export:"]').isVisible());
    }
    await w.waitForFunction(
      () =>
        !document.querySelector(".attdetail")?.innerText.includes("正在核对"),
    );
    const opened = await app.evaluate(() => globalThis.opened);
    assert.deepEqual(
      opened.map((p) => path.basename(p)),
      samples,
    );
    console.log("42 外部应用调用参数与无默认程序降级模拟通过");
    await click("close");
    await click("go:home");
    const one = join(root, "第一原件.md"),
      two = join(root, "第二原件.md");
    await fs.writeFile(one, "甲");
    await fs.writeFile(two, "乙");
    await click("add");
    await fill("text", "分别保存上下文");
    await w.setInputFiles("#upload", [one, two]);
    await wait(".multimode");
    await click("transfer:move");
    await click("mode:split");
    await w.selectOption("#pf0", "0|0");
    await w.selectOption("#pf1", "-1|0");
    await click("mode:combo");
    assert.equal(await val("text"), "分别保存上下文");
    await click("mode:split");
    await app.evaluate(() => {
      const f = process.getBuiltinModule("fs/promises"),
        open = f.open;
      f.open = async (p, ...args) => {
        if (p.endsWith("第二原件.md") && args[0] === "wx") {
          f.open = open;
          throw Error("写入失败");
        }
        return open(p, ...args);
      };
    });
    await click("save");
    await wait("#moveNote .liberr");
    assert.equal(await exists(one), false);
    assert.equal(await fs.readFile(two, "utf8"), "乙");
    assert.equal(await w.locator("#files .attach").count(), 1);
    await click("save");
    await wait(".form-done");
    const split = (await read(clean.root)).items.slice(0, 2);
    assert.deepEqual(
      split.map((r) => r.p),
      [-1, 0],
    );
    assert.ok(
      split.every(
        (r) =>
          r.text === "分别保存上下文" &&
          r.kind === "组合资料" &&
          r.files.length === 1,
      ),
    );
    await click("close");
    await click("go:home");
    await click("detail:5");
    await click("edit:5");
    await fill("title", "修改组合资料标题");
    assert.equal(await w.locator("#syncName").count(), 0);
    await click("save");
    await w.waitForSelector(".form-capture", { state: "detached" });
    await wait('[data-id="5"]');
    assert.equal(
      (await read(clean.root)).items.find((r) => r.id === 5).title,
      "修改组合资料标题",
    );
    assert.equal(
      (await read(clean.root)).items.find((r) => r.id === 5).files[0].name,
      "第一原件.md",
    );
    console.log("40、43 分别保存时保留正文，组合改标题不更改文件名通过");
    await app.close();
    const folderLib = await Library.open(lib.root);
    await folderLib.commit((d) => {
      for (const r of d.items.filter((r) => [1, 2, 3].includes(r.id))) {
        r.dir = 2;
        r.created = Date.now() - 86400000;
      }
    });
    await launch(folderLib);
    await click("go:p0");
    await click("folder:1");
    await click("folder:2");
    await click("filter:笔记");
    await click("grid");
    await click("reverse");
    const ids = await w
      .locator(".tile")
      .evaluateAll((nodes) => nodes.map((e) => e.dataset.id));
    await click("list");
    assert.deepEqual(
      await w
        .locator(".entry")
        .evaluateAll((nodes) => nodes.map((e) => e.dataset.id)),
      ids,
    );
    for (const id of [1, 2, 3]) {
      await w.locator('[data-id="' + id + '"]').scrollIntoViewIfNeeded();
      await w.waitForFunction(
        (id) =>
          document
            .querySelector('[data-id="' + id + '"]')
            .innerText.includes("昨天"),
        id,
      );
      await click("detail:" + id);
      await esc();
      assert.ok(await w.evaluate(() => here === 2 && filter === "笔记" && rev));
    }
    console.log("21 昨天子目录三条，视图、筛选及顺序一致");
    assert.deepEqual(errors, []);
  } catch (e) {
    if (w && !w.isClosed()) {
      await shot("review-failure");
      console.error((await text("body")).slice(-560));
    }
    throw e;
  } finally {
    if (app) await app.evaluate(({ app }) => app.exit()).catch(() => {});
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})();
