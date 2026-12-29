const { pkg } = require("./package-bound");
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  { join } = require("node:path");
const { readText } = require(join(pkg, "read-text"));
async function parse(name) {
  const file = join(process.argv[2], name);
  const r = await readText({ name, size: fs.statSync(file).size }, () => file);
  console.log(JSON.stringify({ name, ...r }));
  return r;
}
(async () => {
  for (const n of [59999999, 60000000, 60000001, 60008000]) {
    const r = await parse(n + ".png");
    if (n > 60000000) assert.match(r.error, /超过 6000 万像素/);
    else if (n === 60000000) assert(!r.error);
    else {
      assert.doesNotMatch(r.error || "", /超过/);
      if (r.error) assert.match(r.error, /长边/);
    }
  }
  const page = await parse("column.pdf");
  assert(
    page.parts.some(
      (x) => x.page === 1 && x.text === "Verified heading" && x.box[2] < 0.5,
    ),
  );
  assert(page.parts.some((x) => x.page === 1 && x.partial && !x.box));
  const r = await parse("missing.pdf");
  assert(r.parts.some((x) => x.page === 1 && x.text === "Verified heading"));
  assert(r.parts.some((x) => x.page === 2 && x.partial && !x.box));
})();
