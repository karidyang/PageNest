// 只给原有的两种分池模拟提供明确的无配额回执。实际持锁助手继续检查真实卷。
const cp = require("node:child_process"),
  { promisify } = require("node:util"),
  { join, basename } = require("node:path");
if (!["fifth-budget.js", "space-phases.js"].includes(basename(process.argv[1])))
  throw Error("仅用于分池模拟");
const exec = cp.execFile,
  real = promisify(exec),
  wrapped = (...args) => exec(...args);
wrapped[promisify.custom] = async (cmd, args, ...opts) => {
  if (
    cmd === join(process.env.SHIYE_MODULES, "publish") &&
    args[0] === "quota"
  ) {
    console.log(
      JSON.stringify({ simulated: true, quota: "off", path: args[1] }),
    );
    return { stdout: "off\n" };
  }
  return real(cmd, args, ...opts);
};
cp.execFile = wrapped;
