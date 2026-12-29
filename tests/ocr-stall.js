const assert = require("node:assert/strict"),
  cp = require("node:child_process"),
  fs = require("node:fs"),
  { resolve, join } = require("node:path");
const pkg = resolve(process.argv[2]),
  file = resolve(process.argv[3]),
  exec = cp.execFile;
const start = performance.now();
let attempts = 0;
// 只暂停本测试创建的首个识别进程，模拟首次进入 Vision 后不再返回。
cp.execFile = function (tool, args, ...rest) {
  const child = exec.call(cp, tool, args, ...rest);
  if (tool === join(pkg, "recognize") && args[0] === file) {
    const n = ++attempts;
    if (n === 1) child.kill("SIGSTOP");
    child.once("close", (code, signal) =>
      console.log({
        n,
        code,
        signal,
        elapsed: Math.round(performance.now() - start),
      }),
    );
  }
  return child;
};
(async () => {
  const result = await require(join(pkg, "read-text")).readText(
    { name: "16.jpg", size: fs.statSync(file).size },
    () => file,
  );
  console.log({ error: result.error, attempts });
  assert.equal(result.error, undefined);
  assert.equal(attempts, 2);
  for (const q of ["上海斯格威", "大酒店", "打浦路15号", "花园公寓"])
    assert(result.parts.some((p) => p.text.includes(q)));
  assert(performance.now() - start < 90000);
})();
