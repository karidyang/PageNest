const fs = require("node:fs"),
  path = require("node:path"),
  { createHash } = require("node:crypto");
const platform = "darwin", arch = "arm64", version = "45.8.2";
const cache = path.join(__dirname, "dist", "mirror");
const zip = path.join(cache, "electron-v45.8.2-darwin-arm64.zip");
const zipDigest = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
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
];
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
if (new Set(include).size !== 40 || include.length !== 40) throw Error("运行文件清单不完整");
// 待签清单由同一冻结底本产生，不能在运行打包器时自行接受陌生输入。
const originals = new Map(Object.entries({
  "actions.js": "31771ebdce8026fd08ec3370fae6635e94306af182921c8e5e4731d25bce6a29",
  "adapter.cjs": "070a06893313a40f63625ec1a09ce9a473c20b2da1698f916b77f4156ffeab26",
  "ai-content.js": "077c5e44ac9e7147041781e6ed4db496cef9ae92f6b749aede7f332a867de34a",
  "capacity.js": "f445a4ed75874506cf42bb7c05cdb569423db0b0a0e1501a396c6a1f868f62d2",
  "chunks.js": "372c7bf0d87cacf4013893b237cfc3214de2145ae832f4559f289b22300fe661",
  "cleanup-inventory.cjs": "e35ead5960b4b29b31c1fc846dc6156bb33c72b85534201a7b6ccf28f0082454",
  "cli-proxy.js": "f917ba8464b9eb9831e208cdc1d5194819ecb0a519e9d07fa170742fd90b907f",
  "content.js": "91223387fda14ef426dccb38ffe378e43b21be14b5ae8baecab983214f6e6b3d",
  "guard.js": "a51ad727f09e100237461ed8b00abf99b6c49ee46e4e22cb590ac9a5166763c4",
  "holder-session.js": "754c892ee5f91ee695cef28d5fcc943cdbd85040e74023497dbbccebdfe21cf1",
  "index-lifecycle.js": "acf626b3d03fd5328006eb32e374e30af9f92ecec59f6b63a3967e15a0a703d6",
  "index-list.cjs": "c09699737c73fabb60b9ae7c81f098bb1859fc969f4253c3095ef60714f196dd",
  "index-resume.cjs": "62ccaa9c305a304f22df070f2d14edd3882b4344cb58d10a1afc5acc733853e6",
  "index-worker.js": "492fe4df6274cafeaa562af9a2ed82bbb338d0ae728e02471ecb92240e9bfcd3",
  "index.html": "b8431a498ccbaf3aa393037b8ddfcdec86c9952ea0c663c4b8cb6f94321ddc19",
  "install-anchor.cjs": "07faa8375ef053b0599ec9b2c6aef512000172182a6339256ba91bd961d4550e",
  "ledger.cjs": "be3fffc6a94e19fad435fe095a7e0d4917ca5a78642793c9d755768cc7cdb38a",
  "library.js": "41477de8d4462717654562d8df6779dc0932c5248ae136eaa3ea5848920c7dc8",
  "local-files.cjs": "9262bbac581042bbc78e3264636369af5b2d2c728e31c050447c372b7aad2d1e",
  "main.js": "3dbc16865ade9b449ee629ef3871c8e5599e1605fbb1d8b32e7524801c6ec531",
  "migration.js": "239ffa46e3f40153af4297f243546114463c1b1826ea8da9d619ba657a2fa18b",
  "model-cli.js": "7c2a8728e937018e8a9459c908a43322bcd975fb7a2ff7020f2c4682ec9c52cf",
  "model-ui.js": "83326c40dad6c776b8ba95ba6b689d9476dfcaa817c644f6f35f7a968a846117",
  "order-host.cjs": "899754028e3bf07390fc857f0064bd235de6b75d832655dacd28ee97ae76d742",
  "order-install.cjs": "fc737d3f87fc083a11beda717781cf858a223b93407a9504d31c9d879c74c6b8",
  "order-wiring.cjs": "fea9da9d24380ef01a4cdfbc760d60b6c6527f61d053eb0e9cc1ad2f4603fa87",
  "package.json": "00fe651499a001fb27074aa3dd1c7973ef2caceafccd9cd1d6d3d205b27dc5ce",
  "preload.js": "b6ca2bd7658404d6de3060c0b4fc1e56b504ca7b60c7b2ed93981e4509041d6c",
  "private.cjs": "da24ef4bd64fc87d9602c30b634c59aa7cf426b57220275a019bbdedcb05b6b2",
  "protection.js": "404f6a55726529143c6c8f3961f523d9bd5bf28a6b449daf5e616a1e61a95fc7",
  "providers.js": "50a01fff87c7364611c81b0faa3bdde0a3373d740efededcf85ed028b1c05550",
  "read-session.js": "00ef72d8ee724cd80713209f578403142093e1a79147d409d5adf3f43e801248",
  "read-text.js": "37390874dfe8a696a434d48b6f9b7c181aec319c3f79757c454ee654cd366d39",
  "rebuild-action.cjs": "3ca56ad5ddec12f69bbccca5f883a2e8e0f78fd13a789295470fd008648f6de9",
  "records.cjs": "0cc4a3bcdedb9526d523dd957569ebb155eb861f5bc622cb0e818e106840b910",
  "renderer.js": "fc39594e7ff8143836cb4b2389b9af3062754c7646210e0f6ec2d0235b9a51db",
  "reopen.cjs": "87136939beaff714140d915abe39d43768183e246ecb328baa9594c5f6f05c04",
  "schema.sql": "c6645397283bd7af486cc6de86db6ed516aff12365f84fe45b8af59faed24b44",
  "store.cjs": "dc99b7e7dc7fc4bae01e8bc13699338bbcfca1ac71c7c00371f2cc38db9c0cfc",
  "style.css": "285164d3bb5b83f88cad7225a06c6988f65e94da4aa3ea07ee81f2643c95c162"
}));
const relocated = new Map(Object.entries({
  "install-anchor.cjs": "fbece6c729894df0290de1c00d1ab421ddfbf7687925b373337a21c9db1273d2",
  "cleanup-inventory.cjs": "260376191d8e645347a8f80b0cb83dbe2f7294b8711c2cf0fbaacb4e678eac37"
}));
for (const n of include) {
  if (!originals.has(n)) throw Error("未钉住运行件");
  digest(path.join(__dirname,n), originals.get(n));
}
const native = path.join(__dirname,"order-native.node");
digest(native,products.get("dist/order-native.node"));
if ((regular(native).mode & 0o7777n) !== 0o755n) throw Error("原生件模式不符");
const pinned = metadata("package.json").devDependencies;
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
  prune: false,
  afterCopy: [
    (dir, v, p, a, done) => {
      try {
        target(v, p, a);
        exact(dir, include);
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
        exact(dir, [...include, bundle, "recognize", "dist"]);
        exact(path.join(dir, "dist"), ["publish","order-native.node"]);
        for (const [name, expected] of originals) digest(path.join(dir, name), relocated.get(name) ?? expected);
        for (const [name, expected] of products) digest(path.join(dir, name), expected, name !== bundle);
      } catch (error) {
        return done(error);
      }
      done();
    },
  ],
  ignore: (p) => {
    const name = p.replace(/^[/\\]/, "");
    return !!name && !include.includes(name);
  },
};
const { packager } = require("./node_modules/@electron/packager");
packager(options).then(console.log).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
