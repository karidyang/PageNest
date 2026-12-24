const { join } = require("node:path"),
  fs = require("node:fs"),
  { execFileSync } = require("node:child_process");
function compile(dir, platform, arch) {
  fs.mkdirSync(dir, { recursive: true });
  // 打包时不包含依赖目录，随解析器保留上游许可。
  const licenses = ["yauzl", "pend", "xmlchars"].map(
    (name) =>
      name +
      "\n" +
      fs.readFileSync(join("node_modules", name, "LICENSE"), "utf8"),
  );
  licenses.push(
    "saxes / sax\nCopyright (c) Contributors, Isaac Z. Schlueter and Contributors\n" +
      `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`,
  );
  require("esbuild").buildSync({
    banner: { js: "/*!\n" + licenses.join("\n") + "*/" },
    entryPoints: ["extract.js"],
    platform: "node",
    bundle: true,
    outfile: join(dir, "extract.bundle.js"),
  });
  if (platform === "darwin")
    execFileSync("clang", [
      "-O2",
      "-arch",
      arch,
      "-mmacosx-version-min=13.0",
      "-x",
      "objective-c",
      "-framework",
      "Foundation",
      "publish.c",
      "-o",
      join(dir, "publish"),
    ]);
  if (platform === "darwin")
    execFileSync("swiftc", [
      "-O",
      "-target",
      (arch === "arm64" ? "arm64" : "x86_64") + "-apple-macosx13.0",
      "recognize.swift",
      "-o",
      join(dir, "recognize"),
    ]);
}
if (require.main === module) compile("dist", process.platform, process.arch);
module.exports = compile;
