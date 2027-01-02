"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const platform = "darwin";
const arch = "arm64";
const version = "45.8.2";
const cache = path.join(__dirname, "dist", "mirror");
const zip = path.join(cache, "electron-v45.8.2-darwin-arm64.zip");
const zipDigest = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
const appIcon = "assets/macos/PageNest.icns";
const appIconDigest = "ca963703daaa82e23dba4c2d81ba81afb83cf1b2d926724252ccd1d7511cd9ef";

// 仅打包轻量个人版运行文件（零 Phase 1 反篡改重壳模块）。
const include = [
  "main.js",
  "content.js",
  "read-text.js",
  "ai-content.js",
  "index-worker.js",
  "providers.js",
  "model-cli.js",
  "cli-proxy.js",
  "model-ui.js",
  "library.js",
  "organize-templates.js",
  "organize-engine.js",
  "organize-ai.js",
  "organize-ui.js",
  "chunks.js",
  "preload.js",
  "index.html",
  "style.css",
  "renderer.js",
  "actions.js",
  "package.json",
  "assets/png/pagenest-favicon-32.png",
  "assets/png/pagenest-icon-512.png",
  "assets/svg/pagenest-logo-mark-fullbleed.svg",
];

const rootInclude = [...new Set(include.map((n) => n.split("/")[0]))];
const includeDirs = new Set();
for (const item of include) {
  for (let d = path.dirname(item); d !== "." && d !== "/"; d = path.dirname(d)) {
    includeDirs.add(d);
  }
}

function target(v, p, a) {
  if (v !== version || p !== platform || a !== arch) {
    throw Error("仅支持 Electron 45.8.2 的 darwin-arm64 构建");
  }
}

function adhocSign(targetPath, identifier) {
  const args = ["--force", "--sign", "-", "--timestamp=none"];
  if (identifier) args.push("--identifier", identifier);
  args.push(targetPath);
  execFileSync("/usr/bin/codesign", args, { stdio: "inherit" });
}

function digest(file, expected, executable = false) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) throw Error("拒绝非独立常规文件 " + file);
  const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (expected !== undefined && hash !== expected) throw Error("摘要核验失败 " + file);
  if (executable && (s.mode & 0o7777n) !== 0o755n) {
    fs.chmodSync(file, 0o755);
  }
  return hash;
}

target(version, process.platform, process.arch);
target(version, process.argv[2] ?? platform, process.argv[3] ?? arch);
if (process.argv.length > 4) throw Error("不接受额外构建参数");

const pkgMeta = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
if (pkgMeta.icon !== appIcon) throw Error("package.json 图标配置不符");
digest(path.join(__dirname, appIcon), appIconDigest);

const hasOfflineMirror = fs.existsSync(zip);
if (hasOfflineMirror) digest(zip, zipDigest);

const stageTmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "shiye-build-"));
fs.chmodSync(stageTmp, 0o700);

const options = {
  dir: __dirname,
  name: "拾页",
  platform,
  arch,
  electronVersion: version,
  ...(hasOfflineMirror ? { electronZipDir: cache } : {}),
  tmpdir: fs.realpathSync(stageTmp),
  out: path.join(__dirname, "dist", "out"),
  overwrite: true,
  appBundleId: "local.shiye.desktop",
  icon: path.join(__dirname, appIcon),
  extendInfo: {
    CFBundleIconFile: "PageNest.icns",
  },
  prune: false,
  afterCopy: [
    (dir, v, p, a, done) => {
      try {
        target(v, p, a);
        require("./build-content.js")(dir, p, a);
        const recPath = path.join(dir, "recognize");
        digest(recPath, undefined, true);
        adhocSign(recPath, "local.shiye.desktop.recognize");
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", recPath], { stdio: "ignore" });
        const entries = fs.readdirSync(dir).sort();
        const expectedRoot = [...rootInclude, "extract.bundle.js", "recognize"].sort();
        if (entries.length !== expectedRoot.length || entries.some((n, idx) => n !== expectedRoot[idx])) {
          throw Error("打包文件清单不符: " + entries.join(","));
        }
      } catch (error) {
        return done(error);
      }
      done();
    },
  ],
  afterComplete: [
    (buildPath, v, p, a, done) => {
      try {
        target(v, p, a);
        const appBundle = path.join(buildPath, "拾页.app");
        const contents = path.join(appBundle, "Contents");
        const resources = path.join(contents, "Resources");
        const stale = path.join(resources, "electron.icns");
        if (fs.existsSync(stale)) fs.unlinkSync(stale);
        const plist = fs.readFileSync(path.join(contents, "Info.plist"), "utf8");
        if (!/<key>CFBundleIconFile<\/key>\s*<string>PageNest\.icns<\/string>/.test(plist)) {
          throw Error("Info.plist 图标配置不符");
        }
        digest(path.join(resources, "PageNest.icns"), appIconDigest);
        const frameworksDir = path.join(contents, "Frameworks");
        if (fs.existsSync(frameworksDir)) {
          const fwEntries = fs.readdirSync(frameworksDir).sort();
          for (const entry of fwEntries) {
            if (entry.endsWith(".framework")) adhocSign(path.join(frameworksDir, entry));
          }
          for (const entry of fwEntries) {
            if (entry.endsWith(".app")) adhocSign(path.join(frameworksDir, entry));
          }
        }
        adhocSign(appBundle, "local.shiye.desktop");
        execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle], {
          stdio: "inherit",
        });
      } catch (error) {
        return done(error);
      }
      done();
    },
  ],
  ignore: (p) => {
    const name = p.replace(/^[/\\]/, "").replaceAll("\\", "/");
    return !!name && !include.includes(name) && !includeDirs.has(name);
  },
};

const { packager } = require("./node_modules/@electron/packager");
packager(options)
  .then(console.log)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(stageTmp, { recursive: true, force: true });
  });
