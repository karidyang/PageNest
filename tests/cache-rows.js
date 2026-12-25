const assert = require("node:assert/strict");
// 两张表的 rowid 集合相同也可能串件，必须同时核对正文、FTS 原文和 MATCH 回指。
module.exports = function checkRows(expected, chunks, fts, match) {
  assert.equal(chunks.length, expected.size);
  assert.equal(fts.length, chunks.length);
  assert.equal(new Set(chunks.map((r) => r.key)).size, expected.size);
  for (const [n, r] of chunks.entries()) {
    const text = expected.get(r.key);
    assert.equal(r.body, text);
    assert.equal(fts[n].rowid, r.rowid);
    assert.equal(fts[n].body, text.toLowerCase());
    assert.deepEqual(match(text), [r.rowid]);
  }
};
