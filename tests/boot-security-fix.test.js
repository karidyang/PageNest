"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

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

function loadBootHelpersFromMain() {
  const src = fs.readFileSync(path.join(root, "main.js"), "utf8");
  const start = src.indexOf("/* BOOT_ERROR_HELPERS_START */");
  const end = src.indexOf("/* BOOT_ERROR_HELPERS_END */");
  assert.ok(start >= 0 && end > start, "main.js 须包含可测试的启动错误处理助手块");
  const block = src.slice(start, end);
  const sandbox = {
    process: { ppid: 9999, env: {}, stderr: { write: () => {} } },
    dialog: { showErrorBox: () => {} },
    app: { exit: () => {}, quit: () => {} },
    String,
    RegExp,
    Object,
  };
  vm.runInNewContext(
    block + "\nthis.__exports = { formatBootError, handleBootFailure };",
    sandbox,
  );
  return { src, ...sandbox.__exports };
}

test(
  "BF-1：order-native.node directory(p, false) 允许 0775 包外祖先，严格拒绝 0777 祖先、0775 包自身/叶子与符号链接祖先",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  (t) => {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bf-native-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.chmodSync(tmp, 0o755);

    const addonPath = path.join(tmp, "order-native.node");
    compileNative(addonPath);
    const native = require(addonPath);

    // 1) 0775 外部祖先 -> 拾页.app (0700) / Contents (0700) / Resources (0700) / app (0700) => 必须通过
    const ext775 = path.join(tmp, "ext-775");
    const appBundle = path.join(ext775, "拾页.app");
    const appDir = path.join(appBundle, "Contents", "Resources", "app");
    fs.mkdirSync(appDir, { recursive: true });
    fs.chmodSync(ext775, 0o775);
    for (const d of [appBundle, path.join(appBundle, "Contents"), path.join(appBundle, "Contents", "Resources"), appDir]) {
      fs.chmodSync(d, 0o700);
    }
    const okId = native.directory(appDir, false);
    assert.match(okId, /^\d+:\d+:\d+$/, "0775 外部祖先下的合法 .app 目录应通过 directory(p, false)");

    // 2) 0775 目标叶子本身（appDir 改为 0775）=> 必须拒绝
    fs.chmodSync(appDir, 0o775);
    assert.throws(() => native.directory(appDir, false), /目录核验/, "0775 目标叶子必须拒绝");
    fs.chmodSync(appDir, 0o700);

    // 3) 0775 .app 包自身目录（拾页.app 改为 0775，即便其子目录仍为 0700）=> 必须拒绝
    fs.chmodSync(appBundle, 0o775);
    assert.throws(() => native.directory(appDir, false), /目录核验/, "0775 拾页.app 自身目录必须拒绝");
    fs.chmodSync(appBundle, 0o700);

    // 4) 0775 包内中间目录（Contents 改为 0775）=> 必须拒绝
    fs.chmodSync(path.join(appBundle, "Contents"), 0o775);
    assert.throws(() => native.directory(appDir, false), /目录核验/, "0775 包内 Contents 目录必须拒绝");
    fs.chmodSync(path.join(appBundle, "Contents"), 0o700);

    // 5) 0777（world-writable）外部祖先 => 必须拒绝
    const ext777 = path.join(tmp, "ext-777");
    const appDir777 = path.join(ext777, "拾页.app", "Contents", "Resources", "app");
    fs.mkdirSync(appDir777, { recursive: true });
    fs.chmodSync(ext777, 0o777);
    for (const d of [
      path.join(ext777, "拾页.app"),
      path.join(ext777, "拾页.app", "Contents"),
      path.join(ext777, "拾页.app", "Contents", "Resources"),
      appDir777,
    ]) {
      fs.chmodSync(d, 0o700);
    }
    assert.throws(() => native.directory(appDir777, false), /目录核验/, "0777 外部祖先必须拒绝");

    // 6) 符号链接祖先 => 必须拒绝
    const linkParent = path.join(tmp, "sym-ext");
    fs.symlinkSync(ext775, linkParent);
    const viaSym = path.join(linkParent, "拾页.app", "Contents", "Resources", "app");
    assert.throws(() => native.directory(viaSym, false), /目录核验/, "符号链接祖先必须拒绝");
  },
);

test(
  "BF-2：order-native.node directory(p, true) 保持严格私有校验（0775 祖先拒绝、0770 目标拒绝、0700 通过）",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  (t) => {
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bf-priv-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.chmodSync(tmp, 0o755);

    const addonPath = path.join(tmp, "order-native.node");
    compileNative(addonPath);
    const native = require(addonPath);

    // 1) 标准 0755 祖先 + 0700 私有目标 => 通过
    const cleanAnc = path.join(tmp, "clean-755");
    const privLeaf = path.join(cleanAnc, "profile-700");
    fs.mkdirSync(privLeaf, { recursive: true });
    fs.chmodSync(cleanAnc, 0o755);
    fs.chmodSync(privLeaf, 0o700);
    assert.match(native.directory(privLeaf, true), /^\d+:\d+:\d+$/);

    // 2) 0775 祖先 + 0700 私有目标 => 严格拒绝（零放宽）
    const anc775 = path.join(tmp, "anc-775");
    const privUnder775 = path.join(anc775, "profile-700");
    fs.mkdirSync(privUnder775, { recursive: true });
    fs.chmodSync(anc775, 0o775);
    fs.chmodSync(privUnder775, 0o700);
    assert.throws(() => native.directory(privUnder775, true), /目录核验/, "restricted=true 必须拒绝 0775 祖先");

    // 3) 0755 祖先 + 0770 私有目标 => 严格拒绝
    const leaf770 = path.join(cleanAnc, "profile-770");
    fs.mkdirSync(leaf770);
    fs.chmodSync(leaf770, 0o770);
    assert.throws(() => native.directory(leaf770, true), /目录核验/, "restricted=true 必须拒绝 0770 叶子");
  },
);

test("BF-3：main.js 启动错误分类、stderr 输出与 ppid===1 弹窗防卡死策略", () => {
  const { src, formatBootError, handleBootFailure } = loadBootHelpersFromMain();

  // 确认 main.js 不再裸 catch 静默 app.quit()
  assert.doesNotMatch(src, /catch\s*\{\s*app\.quit\(\);\s*return;\s*\}/);
  assert.match(src, /try\s*\{\s*installer\.boot\(config\);\s*\}\s*catch\s*\(\w+\)\s*\{\s*handleBootFailure\(/);

  // 1) 应用安装路径/权限错误分类
  const pathErr = formatBootError(Error("目录核验"));
  assert.equal(pathErr.category, "path");
  assert.equal(pathErr.title, "拾页无法启动");
  assert.match(pathErr.detail, /\/Applications|~\/Applications/);
  assert.match(pathErr.detail, /0777|所有人可写/);

  // 1b) 个人用户目录/配置目录权限核验失败（含 private.cjs 抛出的「拒绝不完整证明」等）
  for (const rawMsg of [
    "拒绝不完整证明",
    "配置目录不符",
    "配置目录属性异常",
    "系统支持目录属性异常",
    "类型、链接或权限不符",
    "派生实体不安全",
  ]) {
    const profErr = formatBootError(Error(rawMsg));
    assert.equal(profErr.category, "profile", `${rawMsg} 应归类为 profile`);
    assert.equal(profErr.title, "拾页无法启动");
    assert.match(profErr.detail, /个人用户目录|配置目录/);
    assert.match(profErr.detail, /Library\/Application Support/);
    assert.match(profErr.detail, /同组|所有人可写|权限/);
    assert.doesNotMatch(profErr.detail, /重新解压|检查应用安装位置/, `${rawMsg} 不得误导为重装/重新解压`);
  }

  // 2) 完整性/签名错误分类（同时验证不泄露绝对路径）
  const intErr = formatBootError(Error("Command failed: /usr/bin/codesign --verify /Volumes/Secret/拾页.app"));
  assert.equal(intErr.category, "integrity");
  assert.match(intErr.detail, /完整性|签名/);
  assert.doesNotMatch(intErr.detail, /\/Volumes\/Secret/);

  const shaErr = formatBootError(Error("运行文件摘要不符"));
  assert.equal(shaErr.category, "integrity");
  assert.match(shaErr.detail, /重新解压|重新构建/);

  // 3) 通用启动失败分类（截断超长消息、去堆栈）
  const genErr = formatBootError(Error("未知初始化异常\n    at secret (/Users/me/x.js:1:1)"));
  assert.equal(genErr.category, "generic");
  assert.match(genErr.detail, /未知初始化异常/);
  assert.doesNotMatch(genErr.detail, /\/Users\/me/);

  // 4) GUI 启动（ppid === 1，非 ELECTRON_RUN_AS_NODE）：写 stderr + 弹 showErrorBox + fail-closed exit(1)
  const guiLog = [];
  const guiDialogs = [];
  const guiExits = [];
  handleBootFailure(Error("目录核验"), {
    ppid: 1,
    env: {},
    stderrWrite: (s) => guiLog.push(s),
    showErrorBox: (title, detail) => guiDialogs.push({ title, detail }),
    exit: (code) => guiExits.push(code),
  });
  assert.equal(guiLog.length, 1);
  assert.match(guiLog[0], /拾页启动失败/);
  assert.equal(guiDialogs.length, 1);
  assert.equal(guiDialogs[0].title, "拾页无法启动");
  assert.deepEqual(guiExits, [1]);

  // 5) 非 GUI 子进程启动（ppid > 1）：不弹阻塞弹窗，仍写 stderr + exit(1)
  const cliLog = [];
  const cliDialogs = [];
  const cliExits = [];
  handleBootFailure(Error("运行文件摘要不符"), {
    ppid: 4242,
    env: {},
    stderrWrite: (s) => cliLog.push(s),
    showErrorBox: (title, detail) => cliDialogs.push({ title, detail }),
    exit: (code) => cliExits.push(code),
  });
  assert.equal(cliLog.length, 1);
  assert.match(cliLog[0], /完整性|摘要/);
  assert.equal(cliDialogs.length, 0, "自动化子进程启动绝不能触发阻塞弹窗");
  assert.deepEqual(cliExits, [1]);

  // 6) ELECTRON_RUN_AS_NODE=1 即便 ppid === 1 也不弹阻塞弹窗
  const nodeDialogs = [];
  handleBootFailure(Error("目录核验"), {
    ppid: 1,
    env: { ELECTRON_RUN_AS_NODE: "1" },
    stderrWrite: () => {},
    showErrorBox: () => nodeDialogs.push(1),
    exit: () => {},
  });
  assert.equal(nodeDialogs.length, 0);
});
