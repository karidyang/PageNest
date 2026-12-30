const fs = require("node:fs"),
  path = require("node:path"),
  { createHash } = require("node:crypto");
const platform = "darwin", arch = "arm64", version = "45.8.2";
const cache = path.join(__dirname, "dist", "mirror");
const zip = path.join(cache, "electron-v45.8.2-darwin-arm64.zip");
const zipDigest = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
const appIcon = "assets/macos/PageNest.icns";
const appIconDigest = "ca963703daaa82e23dba4c2d81ba81afb83cf1b2d926724252ccd1d7511cd9ef";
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
// 这些摘要只适用于签名前的四件原始输出。签后仍需以最终助手为准单独核准。
const bundle = "extract.bundle.js";
const products = new Map([
  [bundle, "c5ffb97ea7b922e0b71d03a2e369d0b13d9c16a14893bbc0d7cfb8cbb308075d"],
  ["recognize", "a944012babe10b691aa0268a8f26e1f07d468f58c736784eb94c1776be1d6b5f"],
  ["dist/order-native.node", "b0b2645afe8cd30e3ac6d4ad90a5f05116d6a83f6001a15b84dc18d573751bc9"],
  ["dist/publish", "c28b93ad4d2382c5f5609c0f480d86ff80f0bc2ed58cda2cfaf1029d3d0011e8"],
]);

function target(v, p, a) {
  if (v !== version || p !== platform || a !== arch)
    throw Error("仅支持 Electron 45.8.2 的 darwin-arm64 离线构建");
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
if (new Set(include).size !== 43 || include.length !== 43) throw Error("运行文件清单不完整");
// 待签清单由同一冻结底本产生，不能在运行打包器时自行接受陌生输入。
const originals = new Map(Object.entries({
  "actions.js": "b01a04093150efb018836e55033f33f752520686f76d224730e16d516e2c8e29",
  "adapter.cjs": "be40b73192f3f7b938e02611cf3613368f7590e37ea3200c88e7599290b54ed7",
  "ai-content.js": "4c810e179a8fd75a3deec4126deaa1ccfe689fa5a69235364141658c509a6781",
  "assets/png/pagenest-favicon-32.png": "7a63fa4cd8b8fbb101393f6ad1bba54c609f1c65612f9c85213c3d016beb3750",
  "assets/png/pagenest-icon-512.png": "3b69b08ac34bb02efb36f67550d5c22bda5a000036652aa475599a7d9a10a348",
  "assets/svg/pagenest-logo-mark-fullbleed.svg": "d22cd8c6691f02490f4eb4a283d242f908381c868244f5bb572b05c64a6f16b9",
  "capacity.js": "f445a4ed75874506cf42bb7c05cdb569423db0b0a0e1501a396c6a1f868f62d2",
  "chunks.js": "372c7bf0d87cacf4013893b237cfc3214de2145ae832f4559f289b22300fe661",
  "cleanup-inventory.cjs": "378268910b5150cb59e5fba22054103d5650bbe68108e0161bb97283bd4d8f31",
  "cli-proxy.js": "f917ba8464b9eb9831e208cdc1d5194819ecb0a519e9d07fa170742fd90b907f",
  "content.js": "3a67e4d759ce49afaa488a0b1be008660a147316b033b39ca383c425659bee06",
  "guard.js": "6a5278be6f26bead511130685c83b5d433e7627de218fb838e2763c82150fad6",
  "holder-session.js": "754c892ee5f91ee695cef28d5fcc943cdbd85040e74023497dbbccebdfe21cf1",
  "index-lifecycle.js": "acf626b3d03fd5328006eb32e374e30af9f92ecec59f6b63a3967e15a0a703d6",
  "index-list.cjs": "c09699737c73fabb60b9ae7c81f098bb1859fc969f4253c3095ef60714f196dd",
  "index-resume.cjs": "b7a12dd9c8408a232277e90f8ffd8b0e2dc5b821c9940f3dcbe7b392706005cf",
  "index-worker.js": "4822f921f3f7724c82d3a95c8c6cb334b837b61762b862410495441d5158b06b",
  "index.html": "56ccaa99c4f95d9c6a68a5fc12db69ad35848c56e77a1c4a59e80013fc959f58",
  "install-anchor.cjs": "07faa8375ef053b0599ec9b2c6aef512000172182a6339256ba91bd961d4550e",
  "ledger.cjs": "be3fffc6a94e19fad435fe095a7e0d4917ca5a78642793c9d755768cc7cdb38a",
  "library.js": "07c7289829f02293f416d1f353cee4af61522b329d126852d1895ae5fb89704d",
  "local-files.cjs": "aa46c2c728d91ce28e583414c915226d1675233c8b96f7ee9e6344f47f224fd0",
  "main.js": "a4098cdb168cf8483721e6bfe4be79e7376356cf614081ccc817192644c5f257",
  "migration.js": "24a187a46d42ffbbcb43d47308493e298f65eaf83eedb1522009e16d648ee1ac",
  "model-cli.js": "7c2a8728e937018e8a9459c908a43322bcd975fb7a2ff7020f2c4682ec9c52cf",
  "model-ui.js": "83326c40dad6c776b8ba95ba6b689d9476dfcaa817c644f6f35f7a968a846117",
  "order-host.cjs": "f6c9debe2a7ba4767c2c909fd1b69def0f052e08123622b0fa39616016da3910",
  "order-install.cjs": "fc737d3f87fc083a11beda717781cf858a223b93407a9504d31c9d879c74c6b8",
  "order-wiring.cjs": "a1c84b9c5fc9ed863d62ad454672da3d185fa9cc7799a51fc3fec1c5e86dbc06",
  "package.json": "edb0c26801db3b7392d1186b109fd96c9aa4bbfa11574016bd7c5cefe1eae51b",
  "preload.js": "27f8252d5f722dd3d2d04d44c68c06816373d1412b6328ef565fda89597e3dc5",
  "private.cjs": "da24ef4bd64fc87d9602c30b634c59aa7cf426b57220275a019bbdedcb05b6b2",
  "protection.js": "097e25e2a2fbf866ad266acd4dc066101e43009a881da838f06b28d9b90088e0",
  "providers.js": "50a01fff87c7364611c81b0faa3bdde0a3373d740efededcf85ed028b1c05550",
  "read-session.js": "00ef72d8ee724cd80713209f578403142093e1a79147d409d5adf3f43e801248",
  "read-text.js": "d052f444bbcc025aab006e3b56bc4f01a165bcb78d6eb249bf0e84cad9b561fc",
  "rebuild-action.cjs": "f4001dd5c286fd8b8092d3a220deb3404dc44f47f50f6ed5a4f9a381ae42d7dc",
  "records.cjs": "f7debe1446b1ffefbd9045748a4f9a03382ea26a4684df3718b5f6e6847f2a5b",
  "renderer.js": "07d81aeeb96ab12841ae1135b5b71254cd8b166be040a0666274bd0003a8a05b",
  "reopen.cjs": "87136939beaff714140d915abe39d43768183e246ecb328baa9594c5f6f05c04",
  "schema.sql": "c6645397283bd7af486cc6de86db6ed516aff12365f84fe45b8af59faed24b44",
  "store.cjs": "878767eea1262d1a5587eec7cd9cdfae2abc98a8c8c07c881c4db84d008bccf3",
  "style.css": "698ca92ffd6cdec5909562a7e54331874169665dfce9cfbf1881bca912cd1111"
}));
const relocated = new Map(Object.entries({
  "install-anchor.cjs": "fbece6c729894df0290de1c00d1ab421ddfbf7687925b373337a21c9db1273d2",
  "cleanup-inventory.cjs": "4c1bcac9deadc589325c0bbcb66f37f4dee3a5cf167d1aff644dcd19b0445f64"
}));
for (const n of include) {
  if (!originals.has(n)) throw Error("未钉住运行件");
  digest(path.join(__dirname,n), originals.get(n));
}
digest(path.join(__dirname, appIcon), appIconDigest);
const pkgMeta = metadata("package.json");
if (pkgMeta.icon !== appIcon) throw Error("package.json 图标配置不符");
const native = path.join(__dirname,"order-native.node");
digest(native,products.get("dist/order-native.node"));
if ((regular(native).mode & 0o7777n) !== 0o755n) throw Error("原生件模式不符");
const pinned = pkgMeta.devDependencies;
for (const [name, required] of [["electron", version], ["@electron/packager", "18.4.4"]]) {
  const installed = metadata("node_modules/" + name + "/package.json");
  if (pinned[name] !== required || installed.name !== name || installed.version !== required)
    throw Error("离线构建版本不符 " + name);
}
// 镜像与本地校验表必须分别匹配固定值，任一缺失都在加载打包器前停止。
if (metadata("node_modules/electron/checksums.json")[path.basename(zip)] !== zipDigest)
  throw Error("离线校验表不符");
digest(zip, zipDigest);

const options = {
  dir: __dirname,
  name: "拾页",
  platform,
  arch,
  electronVersion: version,
  electronZipDir: cache,
  out: path.join(__dirname, "dist/phase1-r9-final/trial"),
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
        digest(native,products.get("dist/order-native.node"));
        require("./build-content.js")(dir, p, a);
        fs.copyFileSync(native,path.join(dir,"dist/order-native.node"),fs.constants.COPYFILE_EXCL);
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
        for (const [name, expected] of products) digest(path.join(dir, name), expected, name !== bundle);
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
        const contents = path.join(buildPath, "拾页.app", "Contents");
        const resources = path.join(contents, "Resources");
        const stale = path.join(resources, "electron.icns");
        if (fs.existsSync(stale)) fs.unlinkSync(stale);
        const plist = fs.readFileSync(path.join(contents, "Info.plist"), "utf8");
        if (!/<key>CFBundleIconFile<\/key>\s*<string>PageNest\.icns<\/string>/.test(plist))
          throw Error("Info.plist 图标配置不符");
        digest(path.join(resources, "PageNest.icns"), appIconDigest);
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
packager(options).then(console.log).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
