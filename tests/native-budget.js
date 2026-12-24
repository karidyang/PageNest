const fs = require("node:fs"),
  { join, resolve } = require("node:path"),
  { execFileSync, spawnSync } = require("node:child_process"),
  assert = require("node:assert/strict");
const dir = fs.mkdtempSync(resolve(".native-")),
  source = fs.readFileSync(join(__dirname, "../recognize.swift"), "utf8");
const extract = (re) => source.match(re)[0];
// 只抽取生产计数函数和原结构体。在 OCR 前无法精确控制系统返回的字符数量。
const fixture = [
  "import Foundation",
  extract(/struct Part: Codable \{[^}]*\}/),
  extract(/func fail[^}]+\}/),
  extract(/var parts = \[Part\]\(\)[\s\S]*?\n\}/),
  "let n=Int(CommandLine.arguments[1])!",
  'add("test",String(repeating:"字",count:n/3)+String(repeating:"X",count:n%3),"text",1,nil)',
  "print(bytes)",
].join("\n");
fs.writeFileSync(join(dir, "check.swift"), fixture);
execFileSync("swiftc", [join(dir, "check.swift"), "-o", join(dir, "check")]);
for (const n of [3999999, 4000000, 4000001]) {
  const r = spawnSync(join(dir, "check"), [String(n)], { encoding: "utf8" });
  assert.equal(r.status, n > 4000000 ? 4 : 0);
  if (!r.status) assert.equal(Number(r.stdout), n);
  console.log({ n, status: r.status });
}
