const { _electron } = require("playwright-core");
const { Library, atomic } = require("../library");
const fs = require("node:fs/promises"),
  path = require("node:path");
(async () => {
  const root = await fs.mkdtemp(path.resolve(".test-perf-"));
  let app;
  try {
    const lib = await Library.create(path.join(root, "库"));
    await lib.commit((db) => {
      db.projects = [
        { n: "产品", k: 1 },
        { n: "管理系统", k: 0 },
      ];
      db.folders = [{ n: "销售报表", id: 1, parent: 0, p: 0 }];
      for (let i = 1; i <= 10000; i++) {
        const p = i <= 100 ? -1 : i % 2;
        db.items.push({
          id: i,
          p,
          dir: p === 0 ? 1 : 0,
          title: "销售反馈 " + i,
          text: "金额与销售报表看板 · report " + i,
          note: "核对" + i,
          src: "",
          kind: "聊天",
          created: Date.now() - i * 1000,
          updated: Date.now(),
          deleted: false,
          fav: false,
          moveRev: 0,
          files: [],
          removed: [],
        });
      }
      db.seq = 10000;
    });
    const profile = root + "/profile";
    await fs.mkdir(profile);
    await atomic(profile + "/location.json", {
      root: lib.root,
      id: lib.db.id,
      secret: lib.secret,
    });
    app = await _electron.launch({ args: [".", "--user-data-dir=" + profile] });
    const w = await app.firstWindow();
    await w.waitForSelector(".tiles", { timeout: 30000 });
    const timing = await w.evaluate(() => {
      const samples = (n, fn) => {
        const times = [];
        for (let i = 0; i < n; i++) {
          const start = performance.now();
          fn(i);
          times.push(performance.now() - start);
        }
        return Math.round(times.sort((a, b) => a - b)[Math.ceil(n * 0.95) - 1]);
      };
      search();
      const searchMs = samples(100, (i) => {
        $("q").value = ["销售", "REPORT", "看板", "产品 / 销售报表", "核对9"][
          i % 5
        ];
        lookup();
        $("matches").getBoundingClientRect();
      });
      closeDialog();
      const captureMs = samples(100, () => {
        capture();
        $("text").getBoundingClientRect();
        closeDialog();
      });
      const predict = train();
      const singleMs = samples(100, (i) => predict("销售报表与看板" + i));
      const batchMs = samples(20, () => {
        batch();
        $("apply").getBoundingClientRect();
        closeDialog();
      });
      return { searchMs, captureMs, singleMs, batchMs };
    });
    console.log("一万条合成记录，渲染进程内延迟 P95，毫秒", timing);
  } finally {
    if (app) await app.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})();
