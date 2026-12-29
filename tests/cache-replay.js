const { pkg } = require("./package-bound");
const fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { Library } = require(join(pkg, "library")),
  { ContentIndex } = require(join(pkg, "content"));
const { prepareAttachments } = require(join(pkg, "ai-content"));
const { DatabaseSync } = require("node:sqlite");
const { hash } = require(join(pkg, "chunks"));
const marker = "RiverDawn874311";
async function main() {
  const root = fs.mkdtempSync(resolve(".test-replay-")),
    dir = join(root, "lib");
  const lib = await Library.create(dir);
  const inputs = [
    join(root, "marker.txt"),
    join(process.argv[2], "60000001.png"),
    join(process.argv[2], "missing.pdf"),
  ];
  fs.writeFileSync(inputs[0], marker);
  for (const p of inputs)
    await lib.save({
      title: "试验",
      p: -1,
      dir: 0,
      note: "",
      text: p === inputs[0] ? "甲😀  乙甲" : "",
      src: "",
      transfer: "copy",
      files: [await lib.describe(p)],
    });
  await lib.backup(join(root, "backup"));
  const file = lib.db.items.find((i) => i.files[0].name === "marker.txt")
    .files[0];
  const index = new ContentIndex(root),
    { cache } = index.paths(lib);
  async function ready(action) {
    index.sync(lib, action);
    for (let i = 0; i < 300; i++) {
      const s = await index.query(marker);
      if (s.done === 4) {
        assert.equal(s.hits.length, 1);
        assert.equal(s.errors.length, 2);
        assert(s.errors.some((x) => /部分完成/.test(x.error)));
        assert(s.errors.some((x) => /超过 6000 万/.test(x.error)));
        return;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw Error("重建未完成");
  }
  const fingerprints = [];
  try {
    for (let i = 0; i < 3; i++) {
      const { Worker } = require("node:worker_threads"),
        send = Worker.prototype.postMessage;
      // 不改主库，只打乱提交给真实索引工作线程的文件队列。
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message.files) {
          if (i === 1) message.files.reverse();
          if (i === 2) message.files.push(message.files.shift());
          console.log(
            JSON.stringify({
              round: i,
              order: message.files.map((x) => x.key),
            }),
          );
        }
        return send.call(this, message, ...rest);
      };
      try {
        await ready(i ? "rebuild" : undefined);
      } finally {
        Worker.prototype.postMessage = send;
      }
      await index.close();
      const db = new DatabaseSync(cache, { readOnly: true });
      const rows = db
        .prepare("SELECT key,meta,body FROM chunks ORDER BY key,rowid")
        .all();
      assert(rows.some((x) => x.body === marker));
      assert(rows.some((x) => x.body === "Verified heading"));
      fingerprints.push(hash(rows));
      db.close();
    }
    console.log(JSON.stringify({ fingerprints }));
    assert.equal(new Set(fingerprints).size, 1);
    const altered = new DatabaseSync(cache);
    const stamp = altered
      .prepare("SELECT stamp FROM files WHERE key=?")
      .get(file.key).stamp;
    altered
      .prepare("UPDATE files SET stamp=? WHERE key=?")
      .run("失效指纹", file.key);
    altered.close();
    await ready();
    const again = new DatabaseSync(cache, { readOnly: true });
    assert.equal(
      again.prepare("SELECT stamp FROM files WHERE key=?").get(file.key).stamp,
      stamp,
    );
    again.close();
    console.log("旧指纹已失效并从原件重建");
    const item = {
      library: lib.db.id,
      rev: lib.db.rev,
      itemId: lib.db.items.find((i) => i.files.includes(file)).id,
      files: [file],
    };
    const prepared = await prepareAttachments(
      lib,
      index,
      new Map(),
      item,
      new AbortController().signal,
    );
    assert(prepared.attachments[0].text.includes(marker));
    // 已入库的永久拒绝件必须跳过重试，临时缺区件可以重新识别。
    const observer = new DatabaseSync(cache);
    observer.exec(
      "CREATE TABLE check_retry(k TEXT); CREATE TRIGGER watch AFTER INSERT ON files BEGIN INSERT INTO check_retry VALUES(new.key); END",
    );
    await ready("retry");
    const retried = observer
      .prepare("SELECT k FROM check_retry")
      .all()
      .map((r) => r.k);
    assert.deepEqual(retried, [
      lib.db.items.find((i) => i.files[0].name === "missing.pdf").files[0].key,
    ]);
    observer.close();
    const child = spawnSync(
      process.execPath,
      [__filename, "delete", dir, item.itemId],
      { encoding: "utf8" },
    );
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.equal((await index.query(marker)).hits.length, 0);
    assert.equal(await index.validate(file.key), false);
    assert(
      (await index.excerpt(file.key, 500, new AbortController().signal)).error,
    );
    await assert.rejects(prepared.revalidate());
    await index.close();
    for (let i = 0; i < 2; i++) {
      const fresh = await Library.open(dir);
      index.sync(fresh);
      assert.equal((await index.query(marker)).hits.length, 0);
      await index.close();
      for (const n of fs.readdirSync(index.paths(fresh).dir))
        assert(
          !fs.readFileSync(join(index.paths(fresh).dir, n)).includes(marker),
        );
      await fresh.verify(file);
    }
    assert.equal(
      fs.readFileSync(
        join(root, "backup", "files", file.key, file.name),
        "utf8",
      ),
      marker,
    );
    console.log(
      JSON.stringify({
        retry: "仅缺区",
        deleted: "提交后强杀",
        restarts: 2,
        stale: "查询、验证、摘录和已准备载荷均拒绝",
        residual: false,
      }),
    );
  } finally {
    await index.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (process.argv[2] === "delete") {
  Library.open(process.argv[3]).then(async (lib) => {
    await lib.commit(
      (db) =>
        (db.items.find((i) => i.id === Number(process.argv[4])).deleted =
          Date.now()),
    );
    process.kill(process.pid, "SIGKILL");
  });
} else main();
