"use strict";

// 只核原清单和原选择的事实，不能代替授权。缺少正文的笔记也必须保留活动键。
function complete(db, files, hash) {
  const byKey = new Map(files.map(f => [f.key, f]));
  if (byKey.size !== files.length) return false;
  for (const row of db.items) {
    if (row.deleted) continue;
    const take = key => {
      const f = byKey.get(key);
      byKey.delete(key);
      return f && f.docId === row.id && f.library === db.id ? f : null;
    };
    for (const file of row.files) {
      const f = take(file.key);
      if (!f || f.note !== undefined || f.text !== undefined ||
          f.hash !== file.hash || f.name !== file.name || f.size !== file.size) return false;
    }
    if (row.text?.trim()) {
      const f = take("note-" + row.id);
      if (!f || f.note !== true || f.hash !== hash(row.text) ||
          (f.text !== undefined && f.text !== row.text)) return false;
    }
  }
  return byKey.size === 0;
}

// 仅在受保护的逐件回调内进一步收紧。未决不能借旧选择读取，空缺不能从错误或半成品推断。
function matches(decision, f, record, row, pending, hash) {
  if (pending !== undefined || !f.stamp) return false;
  if (decision === "build") return record === undefined && row === undefined &&
    (!f.note || (typeof f.text === "string" && hash(f.text) === f.hash));
  return decision === "retain" && !!row && !!record && !record.unconfirmed &&
    record.pendingId === undefined && record.error === "" && row.error === "" &&
    typeof row.attempt === "string" && /^[a-f0-9]{64}$/.test(row.attempt) &&
    row.attempt === record.attempt && row.stamp === f.stamp && record.stamp === f.stamp;
}
module.exports = Object.freeze({ complete, matches });
