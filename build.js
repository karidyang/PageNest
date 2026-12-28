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
  "actions.js": "87df022f7fedaf1ab93ba6f35d39e4f8409cc5ae92c83788ad6107fe2c0b1f98",
  "adapter.cjs": "be40b73192f3f7b938e02611cf3613368f7590e37ea3200c88e7599290b54ed7",
  "ai-content.js": "4c810e179a8fd75a3deec4126deaa1ccfe689fa5a69235364141658c509a6781",
  "capacity.js": "f445a4ed75874506cf42bb7c05cdb569423db0b0a0e1501a396c6a1f868f62d2",
  "chunks.js": "372c7bf0d87cacf4013893b237cfc3214de2145ae832f4559f289b22300fe661",
  "cleanup-inventory.cjs": "378268910b5150cb59e5fba22054103d5650bbe68108e0161bb97283bd4d8f31",
  "cli-proxy.js": "f917ba8464b9eb9831e208cdc1d5194819ecb0a519e9d07fa170742fd90b907f",
  "content.js": "92c0ffb072c3c5469d16ef86ec0308ef7b9b1b0fd941866b1763332694207276",
  "guard.js": "6a7b7c8b10eed894bfc6fc334b9ef2caa6394cbc999b4ff16389a8db831357dc",
  "holder-session.js": "754c892ee5f91ee695cef28d5fcc943cdbd85040e74023497dbbccebdfe21cf1",
  "index-lifecycle.js": "acf626b3d03fd5328006eb32e374e30af9f92ecec59f6b63a3967e15a0a703d6",
  "index-list.cjs": "c09699737c73fabb60b9ae7c81f098bb1859fc969f4253c3095ef60714f196dd",
  "index-resume.cjs": "b7a12dd9c8408a232277e90f8ffd8b0e2dc5b821c9940f3dcbe7b392706005cf",
  "index-worker.js": "f37ea81b2bb635b9109cd94457db1562f2005ec924d8bd0d32c702ff4585707b",
  "index.html": "2f3c47911d643dd91552b1a4f3c9738a802bf48d16f4f54630bbbba7047ca9ce",
  "install-anchor.cjs": "07faa8375ef053b0599ec9b2c6aef512000172182a6339256ba91bd961d4550e",
  "ledger.cjs": "be3fffc6a94e19fad435fe095a7e0d4917ca5a78642793c9d755768cc7cdb38a",
  "library.js": "e457e0adc964e3729e5621016109e8dabc8050e0840016e0eba567367808572d",
  "local-files.cjs": "aa46c2c728d91ce28e583414c915226d1675233c8b96f7ee9e6344f47f224fd0",
  "main.js": "a75baf059fb5b9526c475b0713b396800e28177f3ef127505d13b782915b5955",
  "migration.js": "239ffa46e3f40153af4297f243546114463c1b1826ea8da9d619ba657a2fa18b",
  "model-cli.js": "7c2a8728e937018e8a9459c908a43322bcd975fb7a2ff7020f2c4682ec9c52cf",
  "model-ui.js": "83326c40dad6c776b8ba95ba6b689d9476dfcaa817c644f6f35f7a968a846117",
  "order-host.cjs": "e9a262203d5c0dbf39a752e1428afa51cbf616dc0a63c91c80ce5bb9a08ae856",
  "order-install.cjs": "fc737d3f87fc083a11beda717781cf858a223b93407a9504d31c9d879c74c6b8",
  "order-wiring.cjs": "a1c84b9c5fc9ed863d62ad454672da3d185fa9cc7799a51fc3fec1c5e86dbc06",
  "package.json": "00fe651499a001fb27074aa3dd1c7973ef2caceafccd9cd1d6d3d205b27dc5ce",
  "preload.js": "b6ca2bd7658404d6de3060c0b4fc1e56b504ca7b60c7b2ed93981e4509041d6c",
  "private.cjs": "da24ef4bd64fc87d9602c30b634c59aa7cf426b57220275a019bbdedcb05b6b2",
  "protection.js": "26825e80b0f6de73009db52547702ebd21eeafff0e802b4ef0d01abfb4c8ab4b",
  "providers.js": "50a01fff87c7364611c81b0faa3bdde0a3373d740efededcf85ed028b1c05550",
  "read-session.js": "00ef72d8ee724cd80713209f578403142093e1a79147d409d5adf3f43e801248",
  "read-text.js": "d052f444bbcc025aab006e3b56bc4f01a165bcb78d6eb249bf0e84cad9b561fc",
  "rebuild-action.cjs": "f4001dd5c286fd8b8092d3a220deb3404dc44f47f50f6ed5a4f9a381ae42d7dc",
  "records.cjs": "f7debe1446b1ffefbd9045748a4f9a03382ea26a4684df3718b5f6e6847f2a5b",
  "renderer.js": "530a66bf47544aae287bb85a9fde021256aaf6e2aa0bb2ccf16ae54184779484",
  "reopen.cjs": "87136939beaff714140d915abe39d43768183e246ecb328baa9594c5f6f05c04",
  "schema.sql": "c6645397283bd7af486cc6de86db6ed516aff12365f84fe45b8af59faed24b44",
  "store.cjs": "390702d9daf1f7d037e89e16a467dbf228299a5566c0003c2cf1542691f4a432",
  "style.css": "9be91d6a5ceab6238658239dbac880253c13e78c7a2e9d4c90ea6d119ca43f37"
}));
const relocated = new Map(Object.entries({
  "install-anchor.cjs": "fbece6c729894df0290de1c00d1ab421ddfbf7687925b373337a21c9db1273d2",
  "cleanup-inventory.cjs": "4c1bcac9deadc589325c0bbcb66f37f4dee3a5cf167d1aff644dcd19b0445f64"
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
