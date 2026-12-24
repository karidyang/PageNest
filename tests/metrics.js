const fs = require("node:fs"),
  { join } = require("node:path"),
  { execFileSync } = require("node:child_process");
function monitor(app, profile, phase, started) {
  // 只输出本次应用及其后代的资源总数，避免记录其他进程名称或参数。
  const timer = setInterval(() => {
    const stats = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss=,%cpu="], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((s) => s.trim().split(/\s+/).map(Number));
    const ids = new Set([app.process().pid]);
    for (let i = 0; i < 6; i++)
      for (const [pid, ppid] of stats) if (ids.has(ppid)) ids.add(pid);
    let treeKiB = 0,
      cpuPct = 0;
    for (const [pid, , rss, cpu] of stats)
      if (ids.has(pid)) {
        treeKiB += rss;
        cpuPct += cpu;
      }
    let index = 0,
      scratch = 0;
    for (const name of fs.readdirSync(profile)) {
      const dir = join(profile, name);
      if (
        name.startsWith("index-") &&
        fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
      ) {
        for (const file of fs.readdirSync(dir)) {
          const bytes =
            fs.lstatSync(join(dir, file), { throwIfNoEntry: false })?.size || 0;
          if (file === "content.sqlite") index += bytes;
          else scratch += bytes;
        }
      } else if (name.startsWith("content-v1-")) {
        const bytes = fs.lstatSync(dir, { throwIfNoEntry: false })?.size || 0;
        if (name.endsWith(".sqlite")) index += bytes;
        else scratch += bytes;
      }
    }
    console.log(
      JSON.stringify({
        phase,
        ms: Date.now() - started,
        treeKiB,
        cpuPct,
        index,
        scratch,
      }),
    );
  }, 500);
  app.once("close", () => clearInterval(timer));
  timer.unref();
}
module.exports = { monitor };
