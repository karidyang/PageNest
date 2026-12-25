const { packager } = require("@electron/packager");
const fs = require("node:fs"),
  path = require("node:path");
const platform = process.argv[2] || process.platform;
const arch = platform === "win32" ? "x64" : process.arch;
const version = require("electron/package.json").version;
const cache = path.resolve("dist/mirror");
const zip = path.join(
  cache,
  "electron-v" + version + "-" + platform + "-" + arch + ".zip",
);
// 只打包运行文件，防止本地测试资料和构建缓存随应用分发。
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
  "protection.js",
  "capacity.js",
  "migration.js",
  "read-session.js",
  "holder-session.js",
  "chunks.js",
  "guard.js",
  "preload.js",
  "index.html",
  "style.css",
  "renderer.js",
  "actions.js",
  "package.json",
];
const options = {
  dir: ".",
  name: "拾页",
  platform,
  arch,
  electronVersion: version,
  out: "dist/phase1-r9-final/trial",
  overwrite: false,
  appBundleId: "local.shiye.desktop",
  prune: false,
  afterCopy: [
    (dir, version, platform, arch, done) => {
      try {
        require("./build-content")(dir, platform, arch);
        done();
      } catch (e) {
        done(e);
      }
    },
  ],
  ignore: (p) => !!p && !include.includes(p.replace(/^[/\\]/, "")),
};
if (fs.existsSync(zip)) {
  const digest = require("crypto")
    .createHash("sha256")
    .update(fs.readFileSync(zip))
    .digest("hex");
  if (
    digest !==
    require("./node_modules/electron/checksums.json")[path.basename(zip)]
  )
    throw Error("运行包校验失败");
  options.electronZipDir = cache;
}
packager(options).then(console.log);
