const { realpathSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
function modules(path, strict = true) {
  const root = realpathSync(path);
  if (!root.endsWith(".app/Contents/Resources/app"))
    throw Error("必须指定包内模块，禁止回退源码");
  const bundle = resolve(root, "../../..");
  const digest = createHash("sha256")
    .update(readFileSync(join(root, "library.js")))
    .digest("hex");
  if (strict)
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      bundle,
    ]);
  console.log(JSON.stringify({ root, digest, strict }));
  return root;
}
const pkg = modules(process.env.SHIYE_MODULES);
const exe = realpathSync(join(pkg, "../../MacOS/拾页"));
if (
  process.env.SHIYE_EXECUTABLE &&
  realpathSync(process.env.SHIYE_EXECUTABLE) !== exe
)
  throw Error("启动包和受验模块不一致");
module.exports = { pkg, exe, modules };
