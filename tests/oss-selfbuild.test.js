"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const sha256 = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function nodeIncludeDir() {
  for (const exe of [process.execPath, fs.realpathSync(process.execPath)]) {
    const inc = path.join(path.dirname(exe), "..", "include", "node");
    if (fs.existsSync(path.join(inc, "node_api.h"))) return inc;
  }
  throw Error("node_api.h not found");
}

function compileNative(outFile) {
  execFileSync(
    "clang++",
    [
      "-arch", "arm64",
      "-mmacosx-version-min=13.0",
      "-I", nodeIncludeDir(),
      "-DNAPI_VERSION=8",
      "-Werror", "-Wall", "-Wextra",
      "-std=c++17",
      "-fvisibility=hidden",
      "-fexceptions", "-fobjc-exceptions",
      "-fno-cxx-exceptions", "-fno-rtti", "-fno-modules",
      "-nostdlib++",
      "-O2",
      "-bundle",
      "-undefined", "dynamic_lookup",
      "-Wl,-no_implicit_dylibs",
      "-framework", "Security",
      "-framework", "Foundation",
      path.join(root, "order-native.mm"),
      "-o", outFile,
    ],
    { stdio: "pipe" },
  );
  fs.chmodSync(outFile, 0o755);
}

test("unbuilt order-install.cjs fails closed without SELF_BUILD_MANIFEST", () => {
  const installer = require("../order-install.cjs");
  assert.throws(() => installer.anchorSource(), /缺少自构建清单或受核发行锚/);
  assert.throws(
    () => installer.boot(path.join(os.tmpdir(), "nonexistent-profile")),
    /配置目录不符|缺少自构建清单或受核发行锚|用户主目录不规范|系统支持目录/,
  );
});

test("build.js pins 46 originals, order-native.mm, relocated scripts, and removes legacy CLT 27.2 digests", () => {
  const buildSrc = fs.readFileSync(path.join(root, "build.js"), "utf8");
  const nativeSrcHash = sha256(path.join(root, "order-native.mm"));
  assert.ok(buildSrc.includes(nativeSrcHash), "build.js must pin order-native.mm");

  const originals = JSON.parse(
    buildSrc.split("const originals = new Map(Object.entries(")[1].split("));")[0],
  );
  assert.equal(Object.keys(originals).length, 46);
  for (const [rel, expected] of Object.entries(originals)) {
    assert.equal(sha256(path.join(root, rel)), expected, `originals pin mismatch: ${rel}`);
  }

  const relocated = JSON.parse(
    buildSrc.split("const relocated = new Map(Object.entries(")[1].split("));")[0],
  );
  for (const [name, expected] of Object.entries(relocated)) {
    const src = fs.readFileSync(path.join(root, name), "utf8");
    const moved = src
      .replaceAll('join(__dirname,"order-native.node")', 'join(__dirname,"dist/order-native.node")')
      .replace('join(l.app,"order-native.node")', 'join(l.app,"dist/order-native.node")')
      .replace('require("./order-native.node")', 'require("./dist/order-native.node")');
    const actual = createHash("sha256").update(moved).digest("hex");
    assert.equal(actual, expected, `relocated pin mismatch: ${name}`);
  }

  assert.match(buildSrc, /codesign.*--verify.*--deep.*--strict/s);
  assert.match(buildSrc, /electron\.icns/);
  assert.match(buildSrc, /ca963703daaa82e23dba4c2d81ba81afb83cf1b2d926724252ccd1d7511cd9ef/);

  for (const rel of [
    "build.js",
    "order-install.cjs",
    "install-anchor.cjs",
    "order-wiring.cjs",
    "cleanup-inventory.cjs",
  ]) {
    const content = fs.readFileSync(path.join(root, rel), "utf8");
    for (const legacy of [
      "c28b93ad4d2382c5f5609c0f480d86ff80f0bc2ed58cda2cfaf1029d3d0011e8",
      "a944012babe10b691aa0268a8f26e1f07d468f58c736784eb94c1776be1d6b5f",
      "b0b2645afe8cd30e3ac6d4ad90a5f05116d6a83f6001a15b84dc18d573751bc9",
      "stage3j-freeze",
    ]) {
      assert.ok(!content.includes(legacy), `${rel} must not hardcode legacy ${legacy}`);
    }
  }
});

test("strict Apple Developer ID branch, env guard, and README self-build docs remain intact", () => {
  const installerSrc = fs.readFileSync(path.join(root, "order-install.cjs"), "utf8");
  assert.match(installerSrc, /if \(TEAM !== "XXXXXXXXXX"\)/);
  assert.match(installerSrc, /\[A-Z0-9\]\{10\}/);
  assert.match(installerSrc, /XDG_CONFIG_HOME/);
  assert.match(installerSrc, /SHIYE_ORDER_ROOT/);
  assert.match(installerSrc, /ELECTRON_USER_DATA_DIR/);

  const anchorSrc = fs.readFileSync(path.join(root, "install-anchor.cjs"), "utf8");
  assert.match(anchorSrc, /if\(r\.selfBuild===true\)/);
  assert.match(anchorSrc, /binary\.attest\(\)===true/);
  assert.match(anchorSrc, /binary\.code\(file,role\)\.accepted===true/);

  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /开源自构建模式/);
  assert.match(readme, /npm run build/);
  assert.match(readme, /dist\/out\/拾页-darwin-arm64\/拾页\.app/);
  assert.match(readme, /codesign --verify --deep --strict/);
  assert.match(readme, /未公证/);
});

test(
  "cleanup-inventory.cjs rejects 1-byte tampered order-native.node, bad digest, bad mode, and failed attestNative",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  (t) => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "oss-inv-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.chmodSync(dir, 0o700);
    for (const f of ["cleanup-inventory.cjs", "private.cjs", "records.cjs", "store.cjs"]) {
      fs.copyFileSync(path.join(root, f), path.join(dir, f));
    }
    const nativePath = path.join(dir, "order-native.node");
    compileNative(nativePath);
    const validHash = sha256(nativePath);

    const runCase = (mode) =>
      spawnSync(
        process.execPath,
        [
          "-e",
          `
          const fs = require("node:fs");
          const path = require("node:path");
          const dir = process.argv[1];
          const mode = process.argv[2];
          const validHash = process.argv[3];
          const digest = mode === "bad-digest" ? "not-a-sha" : validHash;
          const attestOk = mode !== "bad-attest";
          fs.writeFileSync(path.join(dir, "order-install.cjs"),
            "module.exports = Object.freeze({ anchorSource: () => Object.freeze({ nativeDigest: " +
            JSON.stringify(digest) + ", attestNative: () => " + JSON.stringify(attestOk) + " }) });");
          const inv = require(path.join(dir, "cleanup-inventory.cjs"));
          fs.writeFileSync(path.join(dir, "guard.js"),
            "module.exports = { manageOrder: (_s, _k, token) => require('./cleanup-inventory.cjs').execute(token, null) };");
          try {
            inv.birth(Object.freeze({}));
            console.log("UNEXPECTED_OK");
          } catch (e) {
            console.log("ERR:" + e.message);
          }
          `,
          dir,
          mode,
          validHash,
        ],
        { encoding: "utf8", timeout: 15000 },
      );

    // 1. Valid native binary + valid attestNative -> passes native guard and reaches inventory holder check
    const rValid = runCase("valid");
    assert.equal(rValid.status, 0, rValid.stderr);
    assert.match(rValid.stdout, /ERR:缺清册持有/);

    // 2. Bad digest -> rejected as 原生模块身份不符
    const rBadDigest = runCase("bad-digest");
    assert.equal(rBadDigest.status, 0, rBadDigest.stderr);
    assert.match(rBadDigest.stdout, /ERR:原生模块身份不符/);

    // 3. Failed attestNative -> rejected as 发行身份未核准
    const rBadAttest = runCase("bad-attest");
    assert.equal(rBadAttest.status, 0, rBadAttest.stderr);
    assert.match(rBadAttest.stdout, /ERR:发行身份未核准/);

    // 4. Non-0755 mode (0644) -> rejected as 原生模块身份不符
    fs.chmodSync(nativePath, 0o644);
    const rBadMode = runCase("valid");
    assert.equal(rBadMode.status, 0, rBadMode.stderr);
    assert.match(rBadMode.stdout, /ERR:原生模块身份不符/);
    fs.chmodSync(nativePath, 0o755);

    // 5. 1-byte tamper of order-native.node -> fail-closed rejected as 原生模块身份不符
    const orig = fs.readFileSync(nativePath);
    const tampered = Buffer.from(orig);
    tampered[tampered.length - 1] ^= 0x01;
    fs.writeFileSync(nativePath, tampered);
    fs.chmodSync(nativePath, 0o755);
    assert.notEqual(sha256(nativePath), validHash);
    const rTamper = runCase("valid");
    assert.equal(rTamper.status, 0, rTamper.stderr);
    assert.match(rTamper.stdout, /ERR:原生模块身份不符/);
  },
);

test("order-wiring.cjs removes hardcoded publishSHA while keeping strict image verification", () => {
  const wiringSrc = fs.readFileSync(path.join(root, "order-wiring.cjs"), "utf8");
  assert.ok(!wiringSrc.includes("const publishSHA"), "order-wiring.cjs must not hardcode publishSHA");
  assert.match(wiringSrc, /hex\(release\.helper\)/);
  assert.match(wiringSrc, /image\(tool,\s*release\.helper,\s*true\)\s*===\s*toolStamp/);
});

test("content.js blocked() short-circuits on guard/clear/cancel pending barriers before calling localMode", (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "oss-blocked-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const { ContentIndex } = require("../content.js");
  const idx = new ContentIndex(dir);
  const lib = { root: path.join(dir, "lib"), db: { id: "lib-adopt-race" }, instance: null };
  Object.defineProperty(idx, "publishing", { value: true });
  idx.publicationSession = (x) => x === lib;
  idx.liveCache = () => true;
  const paths = idx.paths(lib);
  fs.mkdirSync(paths.dir, { mode: 0o700 });

  let localModeCalls = 0;
  let localModeResult = "managed";
  idx.localMode = () => {
    localModeCalls++;
    return localModeResult;
  };

  // Without any pending barrier on disk, localMode() MUST still be evaluated strictly.
  assert.equal(idx.blocked(lib), false);
  assert.equal(localModeCalls, 1);
  localModeResult = undefined;
  assert.equal(idx.blocked(lib), true);
  assert.equal(localModeCalls, 2);

  // With guard.pending, clear.pending, or cancel.pending on disk (e.g., concurrent indexStatus
  // while requestClear awaits clearBinding with w.pending=stop.id), blocked() MUST fail-closed
  // immediately without calling localMode() (preventing order-host stop() / 初建会话已变化).
  localModeResult = "managed";
  for (const barrier of [paths.question, paths.request, paths.cancelling]) {
    fs.writeFileSync(barrier, "pending", { mode: 0o600 });
    const before = localModeCalls;
    assert.equal(idx.blocked(lib), true, `expected blocked=true for ${path.basename(barrier)}`);
    assert.equal(
      localModeCalls,
      before,
      `localMode() must NOT be called when ${path.basename(barrier)} is present`,
    );
    fs.unlinkSync(barrier);
  }
});
