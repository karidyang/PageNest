const { pkg } = require("./package-bound"),
  fs = require("node:fs"),
  { resolve, join } = require("node:path"),
  assert = require("node:assert/strict");
const root = fs.mkdtempSync(resolve(".test-legacy-"));
let delegated = 0;
// 旧格式只能查看文件名。故意不含任何有效指令或可访问地址，捕获解析委托即失败。
const denied = () => {
  delegated++;
  throw Error("禁止委托旧文档");
};
for (const key of ["execFile", "spawn", "exec", "fork"])
  require("node:child_process")[key] = denied;
require("node:worker_threads").Worker = class {
  constructor() {
    denied();
  }
};
const { readText } = require(join(pkg, "read-text"));
(async () => {
  for (const ext of ["doc", "xls"]) {
    const name = "附件." + ext,
      path = join(root, name);
    const content = Buffer.concat([
      Buffer.from("d0cf11e0a1b11ae1", "hex"),
      Buffer.alloc(512),
      Buffer.from("VBA/Macros\0ExternalLink\0urn:offline:synthetic"),
    ]);
    fs.writeFileSync(path, content);
    const result = await readText({ name, size: content.length }, () => path);
    assert.match(result.error, /仅可按文件名搜索/);
    assert(result.error.endsWith(ext.toUpperCase() + "X"));
    assert.equal(delegated, 0);
    assert.deepEqual(fs.readFileSync(path), content);
    console.log(JSON.stringify({ ext, delegated, result }));
  }
})();
