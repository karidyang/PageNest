const { pkg } = require("./package-bound"),
  fs = require("node:fs/promises"),
  assert = require("node:assert/strict"),
  { join, resolve } = require("node:path");
const { rollbackCopy } = require(join(pkg, "migration")),
  { registered, inspect } = require(join(pkg, "protection"));
(async () => {
  const p = join(process.argv[2], "profile");
  const lib = await registered(p),
    before = await inspect(lib.root, "library.json");
  for (const fault of ["edit", "replace", "occupy", "retry"]) {
    const delta = await fs.mkdtemp(resolve(".delta-")),
      dest = await fs.mkdtemp(resolve(".restore-"));
    let confirmed = false,
      issued = false;
    const run = () =>
      rollbackCopy(
        p,
        lib,
        delta,
        dest,
        async () => {
          confirmed = true;
          await assert.rejects(
            lib.commit((db) => (db.prefill = !db.prefill)),
            /冻结/,
          );
          const file = join(delta, "v2-backup", "backup.json");
          if (fault === "replace") {
            await fs.copyFile(file, file + ".swap");
            await fs.rename(file + ".swap", file);
          }
          if (fault === "occupy")
            await fs.writeFile(join(dest, "other"), "保留");
          return true;
        },
        async () => {
          issued = true;
        },
      );
    if (["replace", "occupy"].includes(fault))
      await assert.rejects(run(), /增量|交接|占用/);
    else await run();
    assert(confirmed);
    assert.equal(issued, ["edit", "retry"].includes(fault));
    assert.equal(
      (await inspect(lib.root, "library.json")).evidence,
      before.evidence,
    );
    console.log(JSON.stringify({ fault, delta, dest, confirmed, issued }));
  }
})();
