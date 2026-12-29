const { chromium } = require("playwright-core");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
(async () => {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const w = await browser.newPage({
      viewport: { width: 1280, height: 860 },
      reducedMotion: "reduce",
      offline: true,
    });
    await w.goto(pathToFileURL(path.resolve("../拾页-交互原型-v6.html")).href);
    const snap = async (name) => {
      await w.evaluate(() =>
        Promise.allSettled(document.getAnimations().map((a) => a.finished)),
      );
      await w.screenshot({ path: "v6-" + name + ".png" });
      console.log(
        name,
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
    };
    const click = (a) =>
      w
        .locator('[data-a="' + a + '"]')
        .first()
        .click();
    await snap("setup");
    await click("createLib");
    await snap("home");
    await click("go:p0");
    await snap("project");
    await click("batch");
    await snap("batch");
    await w.keyboard.press("Escape");
    await click("add");
    await snap("capture");
    await w.keyboard.press("Escape");
    await click("search");
    await w.fill("#q", "口径");
    await snap("search");
  } finally {
    await browser.close();
  }
})();
