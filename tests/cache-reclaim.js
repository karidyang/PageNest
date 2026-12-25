const { pkg } = require("./package-bound");
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  { resolve, join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Library } = require(join(pkg, "library")),
  { ContentIndex } = require(join(pkg, "content"));
const { setTimeout: delay } = require("node:timers/promises");
const marker = "QzxRiver81729";
async function run() {
  const root = fs.mkdtempSync(resolve(".test-reclaim-")),
    profile = join(root, "profile"),
    src = join(root, "same.txt");
  fs.mkdirSync(profile, { mode: 0o700 });
  fs.writeFileSync(src, marker, { mode: 0o600 });
  const a = await Library.create(join(root, "A")),
    i = new ContentIndex(profile),
    { cache, dir } = i.paths(a);
  for (let n = 0; n < 2; n++)
    await a.save({
      title: String(n),
      note: "",
      text: "",
      p: -1,
      dir: 0,
      src: "",
      transfer: "copy",
      files: [await a.describe(src)],
    });
  const [x, y] = a.db.items.map((r) => r.files[0]);
  assert.equal(x.hash, y.hash);
  assert.notEqual(x.key, y.key);
  await a.backup(join(root, "backup"));
  async function check(phase, keys, action) {
    i.sync(a, action);
    let r;
    for (let n = 0; n < 300; n++) {
      r = await i.query(marker);
      assert(!r.failed);
      if (r.done === keys.length && r.total === keys.length) break;
      await delay(25);
    }
    assert.equal(r.done, keys.length);
    assert.equal(r.total, keys.length);
    assert.deepEqual(r.hits.map((x) => x.key).sort(), [...keys].sort());
    await i.close();
    const db = new DatabaseSync(cache, { readOnly: true });
    try {
      db.exec(
        "CREATE VIRTUAL TABLE temp.words USING fts5vocab('main','search','instance')",
      );
      const vocab = db
        .prepare("SELECT COUNT(*) n FROM words WHERE term='qzx'")
        .get().n;
      const fts = db
        .prepare("SELECT COUNT(*) n FROM search WHERE search MATCH ?")
        .get(marker).n;
      const body = db
        .prepare("SELECT key FROM chunks WHERE body=?")
        .all(marker)
        .map((x) => x.key)
        .sort();
      const stats = Object.fromEntries(
        [
          "journal_mode",
          "freelist_count",
          "application_id",
          "page_count",
          "integrity_check",
        ].map((k) => [k, db.prepare("PRAGMA " + k).get()[k]]),
      );
      console.log(
        JSON.stringify({
          phase,
          root,
          vocab,
          fts,
          body,
          stats,
          bytes: fs.statSync(cache).size,
        }),
      );
      assert.equal(stats.integrity_check, "ok");
      assert.equal(stats.application_id, 0);
      assert.equal(stats.journal_mode, "delete");
      if (phase === "last") assert.equal(stats.freelist_count, 0);
      assert.deepEqual(body, [...keys].sort());
      assert.equal(vocab, keys.length);
      assert.equal(fts, keys.length);
    } finally {
      db.close();
    }
    // 尚有合法引用时必须保留字节，只有最后一个引用消失后才要求无残留。
    let found = false;
    for (const n of fs.readdirSync(dir)) {
      const p = join(dir, n);
      assert(fs.lstatSync(p).isFile());
      const b = fs.readFileSync(p);
      const hit = [marker, marker.toLowerCase()].some((x) =>
        ["utf8", "utf16le"].some((enc) => b.includes(Buffer.from(x, enc))),
      );
      console.log(JSON.stringify({ phase, n, hit }));
      found ||= hit;
    }
    assert.equal(found, !!keys.length);
    for (const f of [x, y]) {
      await a.verify(f);
      assert.equal(
        fs.readFileSync(join(root, "backup/files", f.key, f.name), "utf8"),
        marker,
      );
    }
  }
  async function mapping(phase, expected) {
    i.sync(a);
    let ready = false;
    for (let n = 0; n < 300; n++) {
      const state = await i.query("");
      assert(!state.failed);
      if (state.done === expected.size && state.total === expected.size) {
        ready = true;
        break;
      }
      await delay(25);
    }
    assert(ready);
    for (const [key, word] of expected)
      assert.deepEqual(
        (await i.query(word)).hits.map((h) => h.key),
        [key],
      );
    await i.close();
    const db = new DatabaseSync(cache, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT rowid,key,body FROM chunks ORDER BY rowid")
        .all();
      const fts = db
        .prepare("SELECT rowid,body FROM search ORDER BY rowid")
        .all();
      const match = (text) =>
        db
          .prepare(
            "SELECT rowid FROM search WHERE search MATCH ? ORDER BY rowid",
          )
          .all(text)
          .map((r) => r.rowid);
      console.log(JSON.stringify({ phase, rows, fts }));
      require("./cache-rows")(expected, rows, fts, match);
      assert.equal(db.prepare("PRAGMA application_id").get().application_id, 0);
      return rows;
    } finally {
      db.close();
    }
  }
  try {
    await check("both", [x.key, y.key]);
    const change = (key, deleted) =>
      a.commit((db) => {
        db.items.find((r) => r.files[0].key === key).deleted = deleted;
      });
    await change(x.key, Date.now());
    await check("shared", [y.key]);
    await change(y.key, Date.now());
    await check("last", []);
    await change(x.key, false);
    await check("restored", [x.key]);
    await i.stop(a, true);
    i.sync(a);
    assert(!i.worker && !fs.existsSync(cache));
    await check("explicit", [x.key], "rebuild");
    // 取实际中间行删除，避免把资料显示顺序当作 SQLite 插入顺序。
    const words = new Map([[x.key, marker]]);
    for (const text of ["Dawn817", "Dusk459", "Sky246"]) {
      await a.save({
        title: "异词对照",
        text,
        note: "",
        src: "",
        dir: 0,
        p: -1,
        files: [],
        transfer: "copy",
      });
      words.set("note-" + a.db.items.find((r) => r.text === text).id, text);
    }
    const before = await mapping("before-gap", words);
    const middle = before[1];
    assert(middle.key.startsWith("note-"));
    await a.commit((db) => {
      db.items.find((r) => "note-" + r.id === middle.key).deleted = Date.now();
    });
    words.delete(middle.key);
    const after = await mapping("after-gap", words);
    assert.deepEqual(
      after.map((r) => r.rowid),
      before.filter((r) => r.key !== middle.key).map((r) => r.rowid),
    );
    assert(after[0].rowid < middle.rowid && after[1].rowid > middle.rowid);
    await mapping("reopen-gap", words);
  } finally {
    await i.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
