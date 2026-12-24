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
for (const phase of ["隔离原件", "隔离替换件", "恢复建链后", "隔离清理后"]) {
  test("09 跨卷强杀后核对来源 · " + phase, async (t) => {
    const root = await fs.mkdtemp(path.resolve(".test-kill-"));
    const temp = await fs.mkdtemp(
      path.join(require("node:os").tmpdir(), "shiye-kill-"),
    );
    t.after(async () => {
      for (const p of [root, temp])
        await fs.rm(p, { recursive: true, force: true });
    });
    if ((await fs.stat(root)).dev === (await fs.stat(temp)).dev)
      return t.skip("缺少第二卷");
    const lib = await Library.create(path.join(temp, "库"), "local");
    const p = path.join(root, "来源.txt");
    await fs.writeFile(p, "旧版本");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
const fs=require('node:fs/promises'),{Library}=require('./library');
(async()=>{
const [phase,p,root]=process.argv.slice(1);
const lib=await Library.open(root,'local'), f=await lib.describe(p);
const crash=()=>process.kill(process.pid,'SIGKILL');
const {rename,link,unlink}=fs;
fs.rename=async(from,to)=>{
 if(from!==p)return rename(from,to);
 if(phase==='隔离替换件'||phase==='恢复建链后'){
  await rename(p,p+'.old');
  await fs.writeFile(p,'新版本',{flag:'wx'});
 }
 await rename(p,to);
 if(phase==='隔离原件'||phase==='隔离替换件')crash();
};
fs.link=async(from,to)=>{await link(from,to);if(to===p&&phase==='恢复建链后')crash()};
fs.unlink=async file=>{await unlink(file);if(file.endsWith('original')&&phase==='隔离清理后')crash()};
await lib.save({title:'测试',text:'',note:'',src:'',p:-1,dir:0,files:[f]});
})()
`,
        phase,
        p,
        lib.root,
      ],
      { stdio: "inherit" },
    );
    const [code, signal] = await new Promise((resolve) =>
      child.on("exit", (...a) => resolve(a)),
    );
    assert.ok(
      signal === "SIGKILL" || (process.platform === "win32" && code !== 0),
    );
    if (phase === "隔离原件") await fs.writeFile(p, "第三版", { flag: "wx" });
    let next = await Library.open(lib.root, "local");
    const f = next.db.items[0].files[0];
    if (phase === "隔离清理后") {
      assert.ok(!f.pending);
      assert.equal(await exists(p), false);
    } else {
      assert.ok(next.warnings.some((s) => s.includes(f.pending.hold)));
      if (phase === "隔离原件") {
        await next.clean(f.key);
        assert.equal(await fs.readFile(p, "utf8"), "第三版");
      } else {
        await assert.rejects(next.clean(f.key), /恢复至/);
        assert.equal(await fs.readFile(p, "utf8"), "新版本");
      }
      assert.equal(await exists(f.pending.hold), false);
    }
    next = await Library.open(lib.root, "local");
    assert.equal(next.db.items.length, 1);
    assert.equal(await fs.readFile(await next.verify(f), "utf8"), "旧版本");
  });
}
