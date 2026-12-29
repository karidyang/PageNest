const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs/promises"),
  path = require("node:path");
const { spawn } = require("node:child_process");
const { Library, exists } = require("../library");
for (const phase of [
  "stage",
  "registered",
  "partial",
  "copy-stage",
  "copy-registered",
]) {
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
 const copy=phase.startsWith('copy-')
 const commit=lib.commit.bind(lib)
 lib.commit=async fn=>{const x=await commit(fn);if(phase==='copy-registered'&&lib.db.items.length)crash();return x}
 await lib.save({transfer:copy?'copy':'move',title:'崩溃恢复',text:'',src:'',note:'',p:-1,dir:0,files},(name,n)=>{if(n&&phase.endsWith('stage'))crash()})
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
    assert.equal(next.db.items.length, phase.endsWith("stage") ? 0 : 1);
    assert.equal(await exists(path.join(root, "a")), phase !== "partial");
    assert.equal(await exists(path.join(root, "b")), true);
    if (!phase.endsWith("stage")) {
      for (const f of next.db.items[0].files) {
        assert.equal(await fs.readFile(await next.verify(f), "utf8"), f.name);
        if (phase.startsWith("copy-")) assert.equal(f.pending, undefined);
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
await lib.save({transfer:'move',title:'测试',text:'',note:'',src:'',p:-1,dir:0,files:[f]});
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

for (const merge of [false, true])
  for (const undo of [false, true])
    for (const published of [false, true]) {
      test(
        (undo ? "撤销" : "") +
          (merge ? "合并清单替换" : "拆分清单替换") +
          (published ? "后" : "前") +
          "强制退出，重启只出现完整状态",
        async (t) => {
          const root = await fs.mkdtemp(path.resolve(".test-split-kill-"));
          t.after(() => fs.rm(root, { recursive: true, force: true }));
          const lib = await Library.create(path.join(root, "库"));
          const files = ["甲", "乙", "丙", "丁"].map((name) => ({
            name,
            bytes: Buffer.from(name),
            size: 3,
          }));
          for (const batch of merge ? files.map((f) => [f]) : [files])
            await lib.save({
              title: "原资料",
              text: "",
              note: "",
              src: "",
              p: -1,
              dir: 0,
              files: batch,
            });
          const before = structuredClone(lib.db.items);
          if (undo) {
            if (merge)
              await lib.merge({
                ids: [4, 3, 2, 1],
                title: "组合",
                p: -1,
                dir: 0,
                rev: lib.db.rev,
              });
            else await lib.split(1, lib.db.rev);
          }
          const child = spawn(
            process.execPath,
            [
              "-e",
              `
const fs=require('node:fs/promises'),{Library}=require('./library')
;(async()=>{
const lib=await Library.open(process.argv[1]),rename=fs.rename
fs.rename=async(p,q)=>{
 if(!q.endsWith('library.json'))return rename(p,q)
 if(process.argv[2]==="true")await rename(p,q)
 process.kill(process.pid,'SIGKILL')
}
if(process.argv[4]==="true"){
  if(process.argv[3]==="true")await lib.undoMerge(lib.db.mergeHistory[0].token)
  else await lib.merge({ids:[4,3,2,1],title:"组合",p:-1,dir:0,rev:lib.db.rev})
}else if(process.argv[3]==="true")await lib.undoSplit(lib.db.splitHistory[0].token)
else await lib.split(1,lib.db.rev)
})()
`,
              lib.root,
              String(published),
              String(undo),
              String(merge),
            ],
            { stdio: "inherit" },
          );
          const [code, signal] = await new Promise((resolve) =>
            child.on("exit", (...args) => resolve(args)),
          );
          assert.ok(
            signal === "SIGKILL" ||
              (process.platform === "win32" && code !== 0),
          );
          const next = await Library.open(lib.root);
          assert.equal(
            next.db.items.length,
            (published !== undo) !== merge ? 4 : 1,
          );
          assert.equal(
            (merge ? next.db.mergeHistory : next.db.splitHistory)?.length || 0,
            published !== undo ? 1 : 0,
          );
          if (published === undo) assert.deepEqual(next.db.items, before);
          assert.deepEqual(
            next.db.items.flatMap((r) => r.files),
            before.flatMap((r) => r.files),
          );
          for (const f of next.db.items.flatMap((r) => r.files))
            await next.verify(f);
        },
      );
    }
