const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const sha256 = (rel) =>
  createHash("sha256").update(readFileSync(join(root, rel))).digest("hex");

const EXPECTED_ASSETS = {
  "assets/macos/PageNest.icns":
    "ca963703daaa82e23dba4c2d81ba81afb83cf1b2d926724252ccd1d7511cd9ef",
  "assets/svg/pagenest-macos-icon.svg":
    "09e6ae5b2792da1ed9801080dc0bcd136768ed42469a867d0cd0b40265110467",
  "assets/svg/pagenest-logo-mark-fullbleed.svg":
    "d22cd8c6691f02490f4eb4a283d242f908381c868244f5bb572b05c64a6f16b9",
  "assets/svg/pagenest-menubar-template.svg":
    "b636c0e1c7ebc16a3acf983bcdc1fa295bea79216d590fcfb716ea00c9a220cc",
  "assets/svg/pagenest-wordmark-light.svg":
    "b4c578d7b1c47d26867bfe83643328dde1108bf958bf807c2ec94fc87b369646",
  "assets/svg/pagenest-wordmark-dark.svg":
    "56cc82c880017c5b4d862d478fa602463f6fc426c2d67b352e123d87dccf1c04",
  "assets/png/pagenest-icon-1024.png":
    "d94c47235ea9662073bfe762dc67193a695b23124c06e1e2803ac76a99d9ca6a",
  "assets/png/pagenest-icon-512.png":
    "3b69b08ac34bb02efb36f67550d5c22bda5a000036652aa475599a7d9a10a348",
  "assets/png/pagenest-icon-256.png":
    "de8a6bb87bd864ce0882bc975ae5de28147a3930812fd865156713bfc7848077",
  "assets/png/pagenest-favicon-32.png":
    "7a63fa4cd8b8fbb101393f6ad1bba54c609f1c65612f9c85213c3d016beb3750",
  "assets/png/pagenest-menubar-256.png":
    "c8476e154b4a74d069974369ee208b2fc6357a17eaf46807b2d47341518c0460",
};

test("brand assets match verified SHA-256 digests", () => {
  for (const [rel, expected] of Object.entries(EXPECTED_ASSETS)) {
    assert.equal(sha256(rel), expected, rel);
  }
});

test("build.js pins all runtime assets and macOS PageNest.icns", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.icon, "assets/macos/PageNest.icns");

  const buildSrc = readFileSync(join(root, "build.js"), "utf8");
  assert.match(buildSrc, /CFBundleIconFile:\s*"PageNest\.icns"/);
  assert.match(buildSrc, /ca963703daaa82e23dba4c2d81ba81afb83cf1b2d926724252ccd1d7511cd9ef/);

  const originals = JSON.parse(
    buildSrc
      .split("const originals = new Map(Object.entries(")[1]
      .split("));")[0],
  );
  assert.equal(Object.keys(originals).length, 47);
  for (const [rel, expected] of Object.entries(originals)) {
    assert.equal(sha256(rel), expected, `build.js pin mismatch: ${rel}`);
  }
});

test("runtime icon and UI brand marks are wired consistently", () => {
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.match(html, /img-src 'self' asset: blob:/);
  assert.match(html, /href="assets\/png\/pagenest-favicon-32\.png"/);

  const mainSrc = readFileSync(join(root, "main.js"), "utf8");
  assert.match(mainSrc, /pagenest-icon-512\.png/);
  assert.match(mainSrc, /app\.dock\.setIcon/);
  assert.match(mainSrc, /icon:\s*appIcon/);

  const rendererSrc = readFileSync(join(root, "renderer.js"), "utf8");
  assert.match(rendererSrc, /assets\/svg\/pagenest-logo-mark-fullbleed\.svg/);

  const actionsSrc = readFileSync(join(root, "actions.js"), "utf8");
  assert.match(actionsSrc, /assets\/svg\/pagenest-logo-mark-fullbleed\.svg/);
});
