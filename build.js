const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  { createHash } = require("node:crypto"),
  { execFileSync } = require("node:child_process");
const platform = "darwin", arch = "arm64", version = "45.8.2";
const cache = path.join(__dirname, "dist", "mirror");
const zip = path.join(cache, "electron-v45.8.2-darwin-arm64.zip");
const zipDigest = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
const appIcon = "assets/macos/PageNest.icns";
const appIconDigest = "ca963703daaa82e23dba4c2d81ba81afb83cf1b2d926724252ccd1d7511cd9ef";
const nativeSource = "order-native.mm";
const nativeSourceDigest = "04f956f5d114fe495b6dc2102a0e891c4e723c5c95d7a7789b85469c86833b63";
// 只打包运行文件，防止本地测试资料和构建缓存随应用分发。
const include = [
  "main.js",
  "content.js",
  "index-lifecycle.js",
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
  "adapter.cjs",
  "index-list.cjs",
  "index-resume.cjs",
  "ledger.cjs",
  "local-files.cjs",
  "rebuild-action.cjs",
  "reopen.cjs",
  "order-host.cjs",
  "store.cjs",
  "private.cjs",
  "records.cjs",
  "schema.sql",
  "order-wiring.cjs",
  "order-install.cjs",
  "install-anchor.cjs",
  "cleanup-inventory.cjs",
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
// 四件构建产物由本机工具链现场编译，经临时签名后写入自构建运行清单。
const bundle = "extract.bundle.js";
const generatedProducts = [bundle, "recognize", "dist/order-native.node", "dist/publish"];
const signedNative = new Map([
  ["dist/order-native.node", "local.shiye.desktop.order-native"],
  ["dist/publish", "local.shiye.desktop.publish"],
  ["recognize", "local.shiye.desktop.recognize"],
]);

function target(v, p, a) {
  if (v !== version || p !== platform || a !== arch)
    throw Error("仅支持 Electron 45.8.2 的 darwin-arm64 构建");
}
function nodeIncludeDir() {
  for (const exe of [process.execPath, fs.realpathSync(process.execPath)]) {
    const inc = path.join(path.dirname(exe), "..", "include", "node");
    if (fs.existsSync(path.join(inc, "node_api.h"))) {
      regular(path.join(inc, "node_api.h"));
      return inc;
    }
  }
  throw Error("未找到本机 Node N-API 头文件 node_api.h");
}
function compileNative(outFile, targetArch) {
  const src = path.join(__dirname, nativeSource);
  digest(src, nativeSourceDigest);
  const inc = nodeIncludeDir();
  execFileSync("clang++", [
    "-arch", targetArch,
    "-mmacosx-version-min=13.0",
    "-I", inc,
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
    src,
    "-o", outFile,
  ], { stdio: "inherit" });
  digest(outFile, undefined, true);
}
function adhocSign(targetPath, identifier) {
  const args = ["--force", "--sign", "-", "--timestamp=none"];
  if (identifier) args.push("--identifier", identifier);
  args.push(targetPath);
  execFileSync("/usr/bin/codesign", args, { stdio: "inherit" });
}
function regular(file) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || fs.realpathSync(file) !== file)
    throw Error("拒绝非独立常规文件 " + file);
  return s;
}
function metadata(name) {
  const file = path.join(__dirname, name);
  regular(file);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function digest(file, expected, executable = false) {
  const before = regular(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const same = (s) => s.dev === before.dev && s.ino === before.ino &&
      s.size === before.size && s.mtimeNs === before.mtimeNs && s.ctimeNs === before.ctimeNs;
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw Error("打开时文件变化 " + file);
    const hash = createHash("sha256"), block = Buffer.allocUnsafe(256 * 1024);
    let n;
    while ((n = fs.readSync(fd, block, 0, block.length, null)) > 0)
      hash.update(block.subarray(0, n));
    const value = hash.digest("hex");
    if ((expected !== undefined && value !== expected) || !same(regular(file)))
      throw Error("摘要核验失败 " + file);
    if (executable) {
      // 私有构建的 umask 可能仅留所有者执行位。先核原件及摘要，绝不把无执行位的文件提权为助手。
      if (before.uid !== BigInt(process.getuid()) || !(before.mode & 0o100n) || (before.mode & 0o7022n))
        throw Error("拒绝异常助手权限 " + file);
      // 权限模型不允许 fchmod。只在私有暂存树调整，调整前后均须与原打开句柄相符。
      if (!same(regular(file))) throw Error("助手落位变化");
      if ((before.mode & 0o7777n) !== 0o755n) fs.chmodSync(file,0o755);
      const held=fs.fstatSync(fd,{bigint:true});
      if (held.ino!==before.ino || held.dev!==before.dev || (held.mode & 0o7777n)!==0o755n)
        throw Error("助手句柄变化");
      const after = regular(file);
      if (after.dev !== before.dev || after.ino !== before.ino || (after.mode & 0o7777n) !== 0o755n)
        throw Error("助手落位核验失败 " + file);
    }
    return value;
  } finally {
    fs.closeSync(fd);
  }
}
function exact(dir, names) {
  const entries = fs.readdirSync(dir);
  if (entries.length !== names.length || entries.some((n) => !names.includes(n)))
    throw Error("打包文件清单不符 " + dir);
}

target(version, process.platform, process.arch);
target(version, process.argv[2] ?? platform, process.argv[3] ?? arch);
if (process.argv.length > 4) throw Error("不接受额外构建参数");
if (new Set(include).size !== 47 || include.length !== 47) throw Error("运行文件清单不完整");
// 待签清单由同一冻结底本产生，不能在运行打包器时自行接受陌生输入。
const originals = new Map(Object.entries({
  "actions.js": "533cb36b4618a7fc63e606539a0f300a3145bb429e5eb515cf8fd55710d2cd7e",
  "adapter.cjs": "be40b73192f3f7b938e02611cf3613368f7590e37ea3200c88e7599290b54ed7",
  "ai-content.js": "4c810e179a8fd75a3deec4126deaa1ccfe689fa5a69235364141658c509a6781",
  "assets/png/pagenest-favicon-32.png": "7a63fa4cd8b8fbb101393f6ad1bba54c609f1c65612f9c85213c3d016beb3750",
  "assets/png/pagenest-icon-512.png": "3b69b08ac34bb02efb36f67550d5c22bda5a000036652aa475599a7d9a10a348",
  "assets/svg/pagenest-logo-mark-fullbleed.svg": "d22cd8c6691f02490f4eb4a283d242f908381c868244f5bb572b05c64a6f16b9",
  "capacity.js": "f445a4ed75874506cf42bb7c05cdb569423db0b0a0e1501a396c6a1f868f62d2",
  "chunks.js": "372c7bf0d87cacf4013893b237cfc3214de2145ae832f4559f289b22300fe661",
  "cleanup-inventory.cjs": "9804040df7b94bba61bb3719bf72c8fa783226107f5c28a95d17e7d62092ad6b",
  "cli-proxy.js": "f917ba8464b9eb9831e208cdc1d5194819ecb0a519e9d07fa170742fd90b907f",
  "content.js": "7cdd1b672503ccfae7d51ff316eec18e31a9a6e5574988f8c20fb1d57cda427d",
  "guard.js": "6a5278be6f26bead511130685c83b5d433e7627de218fb838e2763c82150fad6",
  "holder-session.js": "754c892ee5f91ee695cef28d5fcc943cdbd85040e74023497dbbccebdfe21cf1",
  "index-lifecycle.js": "acf626b3d03fd5328006eb32e374e30af9f92ecec59f6b63a3967e15a0a703d6",
  "index-list.cjs": "c09699737c73fabb60b9ae7c81f098bb1859fc969f4253c3095ef60714f196dd",
  "index-resume.cjs": "b7a12dd9c8408a232277e90f8ffd8b0e2dc5b821c9940f3dcbe7b392706005cf",
  "index-worker.js": "4822f921f3f7724c82d3a95c8c6cb334b837b61762b862410495441d5158b06b",
  "index.html": "080af586f537fd5416ee1cb372d8e30f41872866b859434aa561372e631017b5",
  "install-anchor.cjs": "64f1ef1effa31794ab899cbd9151b8ebfc295c79e23d63627640a7ba7bb6b4c7",
  "ledger.cjs": "be3fffc6a94e19fad435fe095a7e0d4917ca5a78642793c9d755768cc7cdb38a",
  "library.js": "e26ae9bd9a4dc396ac3f55133712160fb9a980752377706609260188000534f2",
  "local-files.cjs": "aa46c2c728d91ce28e583414c915226d1675233c8b96f7ee9e6344f47f224fd0",
  "main.js": "d82af1ef50e9b8a683563ce8c18305ba5c501534529c2230cbb5600d3ee4861c",
  "migration.js": "24a187a46d42ffbbcb43d47308493e298f65eaf83eedb1522009e16d648ee1ac",
  "model-cli.js": "7c2a8728e937018e8a9459c908a43322bcd975fb7a2ff7020f2c4682ec9c52cf",
  "model-ui.js": "7ecc0c75067c8ca11059270ba72a341e03d6ee3eeeb42a0d0d99b8c7654c0ae0",
  "order-host.cjs": "0fbba7375d9e90ac92a5cb3a0e3b1998d2f339a77d5b1a4ebd11e4eb2ef051e0",
  "order-install.cjs": "a4fbba4b4c80b57a5967d9fc635b5ed8f47d67c28124b285d1634965746d9a60",
  "order-wiring.cjs": "d50992411a61cc10461352aa3ecebb9e207fdf0cfb56b0343f316302e0fac7f0",
  "organize-ai.js": "ce0f65a7464afcf46371547a64e1a9aaa5d85aa0c63a549d4104dfec1bb444a8",
  "organize-engine.js": "f7c4192c1e661d412f211fb71c63a528f331749b77388282d4a69a51564ddd63",
  "organize-templates.js": "4d8ec568f92d1d484ceec2f7c1e9bd4b092269bd40147ccd4801d8f8bdf2564a",
  "organize-ui.js": "a5fdd6a07e7fecb83ab03a5583ce00c56ef45ed3b9cd4a90c6cc2477527027a1",
  "package.json": "edb0c26801db3b7392d1186b109fd96c9aa4bbfa11574016bd7c5cefe1eae51b",
  "preload.js": "964d3431f02b175657e09c5b30f9670189b00dda856c07262d3042e13e46707a",
  "private.cjs": "da24ef4bd64fc87d9602c30b634c59aa7cf426b57220275a019bbdedcb05b6b2",
  "protection.js": "097e25e2a2fbf866ad266acd4dc066101e43009a881da838f06b28d9b90088e0",
  "providers.js": "8c5296f3dd429bfc353ced981af695b685a96cc3d947b82593334263512880ea",
  "read-session.js": "00ef72d8ee724cd80713209f578403142093e1a79147d409d5adf3f43e801248",
  "read-text.js": "d052f444bbcc025aab006e3b56bc4f01a165bcb78d6eb249bf0e84cad9b561fc",
  "rebuild-action.cjs": "4cdd8a57343eaf4afccaa351ad45c431b9c6d0aa5f421374c210ff0b61d9a0ab",
  "records.cjs": "7391a7f72296a01bef00df8c5a3d0bdab3c9ea0590b0b0616ea7c7e6a6e80c2e",
  "renderer.js": "64cfa22d71afd31323047950c0fb484c572789f5a56a820b68ffbe3fcb3807bb",
  "reopen.cjs": "87136939beaff714140d915abe39d43768183e246ecb328baa9594c5f6f05c04",
  "schema.sql": "c6645397283bd7af486cc6de86db6ed516aff12365f84fe45b8af59faed24b44",
  "store.cjs": "878767eea1262d1a5587eec7cd9cdfae2abc98a8c8c07c881c4db84d008bccf3",
  "style.css": "ec0845a79f874fc40b57b78be16c6544028b726c1d621de1d85e6baf02c33162"
}));
const relocated = new Map(Object.entries({
  "install-anchor.cjs": "08e385ebea86c1b3b3fe431acc29e0e34457e4e97895f9ff18d5b677a5270518",
  "cleanup-inventory.cjs": "b4feb0ace3cefa6b884de1bd0445be4f08d839767f73be7f87eba689a206816c"
}));
for (const n of include) {
  if (!originals.has(n)) throw Error("未钉住运行件");
  digest(path.join(__dirname,n), originals.get(n));
}
digest(path.join(__dirname, appIcon), appIconDigest);
digest(path.join(__dirname, nativeSource), nativeSourceDigest);
nodeIncludeDir();
const pkgMeta = metadata("package.json");
if (pkgMeta.icon !== appIcon) throw Error("package.json 图标配置不符");
const pinned = pkgMeta.devDependencies;
for (const [name, required] of [["electron", version], ["@electron/packager", "18.4.4"]]) {
  const installed = metadata("node_modules/" + name + "/package.json");
  if (pinned[name] !== required || installed.name !== name || installed.version !== required)
    throw Error("构建依赖版本不符 " + name);
}
if (metadata("node_modules/electron/checksums.json")[path.basename(zip)] !== zipDigest)
  throw Error("Electron 校验表不符");
const hasOfflineMirror = fs.existsSync(zip);
if (hasOfflineMirror) digest(zip, zipDigest);
const stageTmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "shiye-build-"));
fs.chmodSync(stageTmp, 0o700);
try { fs.chownSync(stageTmp, process.getuid(), process.getgid()); } catch {}

let sealedManifest, sealedInstallerDigest;
const options = {
  dir: __dirname,
  name: "拾页",
  platform,
  arch,
  electronVersion: version,
  ...(hasOfflineMirror ? { electronZipDir: cache } : {}),
  tmpdir: fs.realpathSync(stageTmp),
  out: path.join(__dirname, "dist", "out"),
  overwrite: false,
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
        exact(dir, rootInclude);
        exact(path.join(dir, "assets"), ["png", "svg"]);
        exact(path.join(dir, "assets", "png"), ["pagenest-favicon-32.png", "pagenest-icon-512.png"]);
        exact(path.join(dir, "assets", "svg"), ["pagenest-logo-mark-fullbleed.svg"]);
        for (const [name,expected] of originals) digest(path.join(dir,name),expected);
        require("./build-content.js")(dir, p, a);
        compileNative(path.join(dir, "dist/order-native.node"), a);
        // 源树与打包树各只允许一个静态路径。转换前后分别钉住字节，禁止运行时路径回退。
        for (const [name] of relocated) {
          const file=path.join(dir,name);
          digest(file,originals.get(name));
          const source=fs.readFileSync(file,"utf8");
          const expected=name==="install-anchor.cjs"?4:2;
          const join='join(__dirname,"order-native.node")',requirePath='require("./order-native.node")';
          const rootPath='join(l.app,"order-native.node")', roots=expected===4?1:0;
          const count=(text,part)=>text.split(part).length-1;
          if (count(source,"order-native.node")!==expected || count(source,join)!==expected-1-roots || count(source,rootPath)!==roots ||
              count(source,requirePath)!==1) throw Error("原生路径替换位置不符");
          const moved=source.replaceAll(join,'join(__dirname,"dist/order-native.node")')
            .replace(rootPath,'join(l.app,"dist/order-native.node")')
            .replace(requirePath,'require("./dist/order-native.node")');
          if (count(moved,"dist/order-native.node")!==expected || moved.includes("dist/dist/") ||
              count(moved,"order-native.node")!==expected) throw Error("原生路径替换次数不符");
          fs.writeFileSync(file,moved,
            {flag:fs.constants.O_WRONLY|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW});
        }
        // 根目录多一份开发助手就会改变查找结果，连同漏件、替换和错误层级一并拒绝。
        exact(dir, [...rootInclude, bundle, "recognize", "dist"]);
        exact(path.join(dir, "dist"), ["publish","order-native.node"]);
        exact(path.join(dir, "assets"), ["png", "svg"]);
        exact(path.join(dir, "assets", "png"), ["pagenest-favicon-32.png", "pagenest-icon-512.png"]);
        exact(path.join(dir, "assets", "svg"), ["pagenest-logo-mark-fullbleed.svg"]);
        for (const [name, expected] of originals) digest(path.join(dir, name), relocated.get(name) ?? expected);
        // 先核助手权限并完成临时签名，再按最终字节生成 46 件自构建运行清单。
        for (const [rel, roleId] of signedNative) {
          const targetFile = path.join(dir, rel);
          digest(targetFile, undefined, true);
          adhocSign(targetFile, roleId);
          execFileSync("/usr/bin/codesign", ["--verify", "--strict", targetFile], { stdio: "ignore" });
        }
        const manifestNames = [...include.filter((n) => n !== "order-install.cjs"), ...generatedProducts].sort();
        if (manifestNames.length !== 50) throw Error("自构建清单项数不符");
        const manifestFiles = {};
        for (const name of manifestNames) {
          manifestFiles[name] = digest(path.join(dir, name), undefined, signedNative.has(name));
        }
        const manifest = {
          version: 1,
          mode: "oss-self-build",
          appId: "local.shiye.desktop",
          electron: version,
          files: manifestFiles,
        };
        const installerFile = path.join(dir, "order-install.cjs");
        const installerSrc = fs.readFileSync(installerFile, "utf8");
        const sentinel = "const SELF_BUILD_MANIFEST = null;";
        if (installerSrc.split(sentinel).length - 1 !== 1) throw Error("自构建清单占位符不符");
        const sealedInstaller = installerSrc.replace(
          sentinel,
          "const SELF_BUILD_MANIFEST = freeze(" + JSON.stringify(manifest) + ");",
        );
        if (sealedInstaller.includes(sentinel)) throw Error("自构建清单写入失败");
        fs.writeFileSync(installerFile, sealedInstaller,
          { flag: fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW });
        sealedManifest = manifest;
        sealedInstallerDigest = digest(installerFile);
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
        const appDir = path.join(resources, "app");
        const stale = path.join(resources, "electron.icns");
        if (fs.existsSync(stale)) fs.unlinkSync(stale);
        const plist = fs.readFileSync(path.join(contents, "Info.plist"), "utf8");
        if (!/<key>CFBundleIconFile<\/key>\s*<string>PageNest\.icns<\/string>/.test(plist))
          throw Error("Info.plist 图标配置不符");
        digest(path.join(resources, "PageNest.icns"), appIconDigest);
        // 自底向上为框架、Helper 与外层 .app 执行临时签名，不改动 Resources/app 内已核原生件字节。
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
        execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle], { stdio: "inherit" });
        for (const [name, expected] of Object.entries(sealedManifest.files)) {
          digest(path.join(appDir, name), expected, signedNative.has(name));
        }
        digest(path.join(appDir, "order-install.cjs"), sealedInstallerDigest);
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
