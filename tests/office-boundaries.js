const { pkg } = require("./package-bound"),
  { join } = require("node:path");
const { readText } = require(join(pkg, "read-text")),
  { chunks, hash } = require(join(pkg, "chunks"));
const fs = require("node:fs"),
  assert = require("node:assert/strict");
(async () => {
  const dir = process.argv[2],
    limits = {
      entries: 3000,
      single: 16000000,
      expanded: 64000000,
      total: 32000000,
      sheets: 256,
    };
  const results = [];
  for (const [group, limit] of Object.entries(limits))
    for (const delta of [-1, 0, 1]) {
      const n = limit + delta,
        name = group + "-" + n + (group === "sheets" ? ".xlsx" : ".docx"),
        file = join(dir, name);
      const { parts, error } = await readText(
        { name, size: fs.statSync(file).size },
        () => file,
      );
      console.log(JSON.stringify({ group, n, error, count: parts?.length }));
      if (delta === 1) {
        assert(error?.includes(String(limit)));
        continue;
      }
      assert.equal(error, undefined);
      if (group === "sheets") {
        assert.equal(parts.length, 2 * n);
        for (let i = 0; i < n; i++) {
          const [title, cell] = parts.slice(i * 2, i * 2 + 2);
          assert.equal(title.sheet, "表" + (n - i - 1));
          assert.equal(title.sheetIndex, i + 1);
          assert.equal(title.cell, undefined);
          assert.equal(cell.cell, "A1");
          assert.equal(cell.text, String(n - i - 1));
        }
      } else
        assert.deepEqual(
          parts.map((p) => [p.paragraph, p.text]),
          [
            [1, "重复词"],
            [2, "重复词"],
          ],
        );
      results.push([name, parts]);
    }
  // 固定输入身份，只改变处理结束顺序，比较有序块和全部位置。
  function build(entries) {
    return entries
      .flatMap(([key, parts]) =>
        chunks(
          { key, hash: hash(parts), docId: 1, library: "fixed" },
          parts,
          "partition",
        ),
      )
      .sort(
        (a, b) =>
          a.meta.fileId.localeCompare(b.meta.fileId) ||
          a.meta.order - b.meta.order,
      );
  }
  const a = build(results);
  for (const order of [
    results.toReversed(),
    results.slice(4).concat(results.slice(0, 4)),
  ])
    assert.deepEqual(build(order), a);
  assert.equal(new Set(a.map((p) => p.meta.chunk_id)).size, a.length);
  console.log(JSON.stringify({ orders: 3, count: a.length, hash: hash(a) }));
})();
