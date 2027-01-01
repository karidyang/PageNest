const { _electron } = require("playwright-core");
const { pkg, exe } = require("./package-bound");
const { Library } = require(pkg + "/library");
const { monitor } = require("./metrics");
const assert = require("node:assert/strict");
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
          created: 1798156800000 - i * 1000,
          updated: 1798156800000,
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
    await require("./registry-helper.cjs").bindRegistry(profile, lib);
    const executablePath = exe,
      started = Date.now();
    console.log(
      JSON.stringify({
        records: lib.db.items.length,
        bytes: (await fs.stat(path.join(lib.root, "library.json"))).size,
        hash: require(pkg + "/chunks").hash(lib.db),
        sampleHash: require(pkg + "/chunks").hash(lib.db.items),
        params: require(pkg + "/chunks").environment,
      }),
    );
    app = await _electron.launch({
      executablePath,
      args: ["--user-data-dir=" + profile],
      env: { ...process.env, HOME: root, TMPDIR: root },
    });
    monitor(app, profile, "10000", started);
    const actual = await app.evaluate(({ app }) => ({
      pkg: app.getAppPath(),
      exe: app.getPath("exe"),
      profile: app.getPath("userData"),
    }));
    console.log(JSON.stringify(actual));
    assert.deepEqual(actual, { pkg, exe, profile });
    const w = await app.firstWindow();
    await w.waitForSelector(".tiles", { timeout: 30000 });
    const times = await w.evaluate(async () => {
      search();
      const deadline = performance.now() + 600000;
      while (!$("indexState").innerText.includes("10000/10000")) {
        if (performance.now() > deadline) throw Error("索引未就绪");
        await new Promise((r) => setTimeout(r, 100));
      }
      const samples = [],
        failures = [];
      const ready = Date.now();
      for (let i = 0; i < 101; i++) {
        const q = ["销售", "REPORT", "看板", "产品 / 销售报表", "核对9"][i % 5];
        const input = $("q"),
          start = performance.now();
        input.value = q;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        while ($("matches").getAttribute("aria-busy") !== "false") {
          if (performance.now() - start >= 10000) {
            failures.push([i, q, "超时"]);
            break;
          }
          await new Promise(requestAnimationFrame);
        }
        await new Promise(requestAnimationFrame);
        samples.push(performance.now() - start);
        if (!$("matches").querySelector(".entry"))
          failures.push([i, q, "无首屏"]);
      }
      closeDialog();
      return { samples, failures, ready };
    });
    console.log(
      JSON.stringify({
        first: times.samples[0],
        failures: times.failures,
        readyMs: times.ready - started,
        hot: times.samples.slice(1),
        p95: times.samples.slice(1).sort((a, b) => a - b)[94],
      }),
    );
    assert.deepEqual(times.failures, []);
    // 保留原渲染诊断作为可选独立观测，避免其同步循环混入关键词首屏校准。
    if (process.env.SHIYE_RENDER_TIMING === "1") {
      const timing = await w.evaluate(() => {
        const samples = (n, fn) => {
          const times = [];
          for (let i = 0; i < n; i++) {
            const start = performance.now();
            fn(i);
            times.push(performance.now() - start);
          }
          return Math.round(
            times.sort((a, b) => a - b)[Math.ceil(n * 0.95) - 1],
          );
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
    }
  } finally {
    if (app) await app.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
})();
