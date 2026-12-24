const assert = require("node:assert/strict");
const { execFile } = require("node:child_process"),
  { resolve, join } = require("node:path");
(async () => {
  const pkg = resolve(process.argv[2]),
    raw = JSON.parse(
      (
        await require("node:util").promisify(execFile)(join(pkg, "recognize"), [
          resolve(process.argv[3]),
        ])
      ).stdout,
    );
  const rows = require(join(pkg, "chunks")).merge(raw);
  console.log(JSON.stringify({ raw, rows }));
  // 固定版面来自 tests/mixed.py，独立标注裁剪区内的标题、页码和两列扫描文字。
  const gold = [
    [
      [0.32, 0.1, 0.68, 0.14],
      [0.48, 0.96, 0.5, 0.98],
      [0.06, 0.34, 0.35, 0.4],
      [0.56, 0.34, 0.85, 0.4],
    ],
    [
      [0.86, 0.32, 0.9, 0.68],
      [0.02, 0.48, 0.04, 0.5],
      [0.6, 0.06, 0.66, 0.35],
      [0.6, 0.56, 0.66, 0.85],
    ],
    [
      [0.32, 0.86, 0.68, 0.9],
      [0.5, 0.02, 0.52, 0.04],
      [0.15, 0.6, 0.44, 0.66],
      [0.65, 0.6, 0.94, 0.66],
    ],
    [
      [0.1, 0.32, 0.14, 0.68],
      [0.96, 0.5, 0.98, 0.52],
      [0.34, 0.15, 0.4, 0.44],
      [0.34, 0.65, 0.4, 0.94],
    ],
  ];
  for (const [i, boxes] of gold.entries()) {
    const page = rows.filter((r) => r.page === i + 1);
    const title = page.filter((r) => r.text === "山河风景记录"),
      num = page.filter((r) => r.text === String(i + 1)),
      cols = page.filter((r) => r.text === "江南春雨");
    assert.deepEqual(
      [title.length, num.length, cols.length],
      [1, 1, 2],
      i * 90 + "° 标题、页码和双栏数量",
    );
    assert.equal(title[0].source, "text");
    assert.deepEqual(title[0].sources, ["text", "ocr"]);
    assert(cols.every((r) => r.source === "ocr"));
    for (const [n, r] of [...title, ...num, ...cols].entries()) {
      assert(
        r.box.every(
          (v, k) => v >= 0 && v <= 1 && Math.abs(v - boxes[n][k]) <= 0.02,
        ),
        JSON.stringify(r),
      );
    }
  }
})();
