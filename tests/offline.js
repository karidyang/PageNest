const fs = require("node:fs/promises"),
  { join, resolve } = require("node:path"),
  { execFileSync } = require("node:child_process");
// 仅对本次测试新建的离线副本加保护，原库和原版备份一直保留在外部。
async function offline(origin, backup) {
  const base = await fs.mkdtemp(resolve(".offline-")),
    witness = join(base, "witness"),
    source = join(base, "backup");
  await fs.cp(origin, witness, {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
  await fs.rename(join(witness, "library.json"), join(witness, "witness.json"));
  await fs.cp(backup, source, {
    recursive: true,
    errorOnExist: true,
    force: false,
  });
  execFileSync("/usr/bin/chflags", ["-R", "uchg", base]);
  return { source, witness };
}
module.exports = { offline };
