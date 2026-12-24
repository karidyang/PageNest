const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  path = require("node:path");
const { spawn } = require("node:child_process");
const { Library, exists } = require("../library");
for (const phase of ["stage", "registered", "partial"]) {
  test("导入期间强制结束子进程后打开资料库 · " + phase, async (t) => {
    const root = await fs.mkdtemp(path.resolve(".test-kill-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const library = await Library.create(path.join(root, "library"), "local");
    for (const n of ["a", "b"]) await fs.writeFile(path.join(root, n), n);
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
const {Library}=require('./library')
;(async()=>{
 const phase=process.argv[1],root=process.argv[2]
 const lib=await Library.open(root+'/library','local')
 const files=await Promise.all(['a','b'].map(n=>lib.describe(root+'/'+n)))
 const clean=lib.clean.bind(lib)
 const crash=()=>process.kill(process.pid,'SIGKILL')
 let i=0
 lib.clean=async key=>{if(phase==='registered'||phase==='partial'&&++i===2)crash();return clean(key)}
 await lib.save({title:'崩溃恢复',text:'',src:'',note:'',p:-1,dir:0,files},(name,n)=>{if(n&&phase==='stage')crash()})
})()
`,
        phase,
        root,
      ],
      { stdio: "inherit" },
    );
    const [code, signal] = await new Promise((resolve) =>
      child.on("exit", (...args) => resolve(args)),
    );
    assert.ok(
      signal === "SIGKILL" || (process.platform === "win32" && code !== 0),
    );
    const next = await Library.open(library.root, "local");
    assert.equal(next.db.items.length, phase === "stage" ? 0 : 1);
    assert.equal(await exists(path.join(root, "a")), phase !== "partial");
    assert.equal(await exists(path.join(root, "b")), true);
    if (phase !== "stage") {
      for (const f of next.db.items[0].files) {
        assert.equal(await fs.readFile(await next.verify(f), "utf8"), f.name);
        if (f.pending) await next.clean(f.key);
      }
      assert.equal(
        (await Library.open(library.root, "local")).db.items.length,
        1,
      );
    }
  });
}
