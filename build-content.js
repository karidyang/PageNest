"use strict";

const { join, isAbsolute } = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

function compile(dir, platform, arch) {
  if (platform !== "darwin") {
    fs.mkdirSync(dir, { recursive: true });
    return generate(dir, platform, arch);
  }
  if (arch !== "arm64" && arch !== "x64") {
    throw Error("不支持的 Mac 架构 " + arch);
  }
  const dev = require.main === module;
  const root = dev ? __dirname : dir;
  const dist = join(root, "dist");
  const lookup = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
  function directory(p) {
    const s = fs.lstatSync(p);
    if (
      !isAbsolute(p) ||
      fs.realpathSync(p) !== p ||
      !s.isDirectory() ||
      s.uid !== process.getuid()
    ) {
      throw Error("拒绝异常构建目录 " + p);
    }
  }
  directory(root);
  if (!dev && (root === __dirname || lookup(dist))) {
    throw Error("拒绝复用旧打包目录");
  }
  if (!lookup(dist)) fs.mkdirSync(dist, { recursive: true });
  directory(dist);

  const names = ["extract.bundle.js", "recognize"];
  const output = (name) => join(dir, name);
  function check(p, name) {
    const s = fs.lstatSync(p);
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.uid !== process.getuid() ||
      !s.size ||
      (name !== "extract.bundle.js" && !(s.mode & 0o100))
    ) {
      throw Error("拒绝异常构建文件 " + p);
    }
  }
  for (const name of names) {
    const p = output(name);
    if (lookup(p)) {
      if (!dev) throw Error("拒绝已有打包输出 " + p);
      check(p, name);
    }
  }

  const tmp = fs.mkdtempSync(join(dist, ".build-"));
  try {
    generate(tmp, platform, arch === "x64" ? "x86_64" : arch);
    for (const name of names) check(join(tmp, name), name);
    for (const name of names) {
      fs.renameSync(join(tmp, name), output(name));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (!dev) {
    fs.rmSync(dist, { recursive: true, force: true });
  }
}

function generate(dir, platform, arch) {
  const input = (name) => (platform === "darwin" ? join(__dirname, name) : name);
  const licenses = ["yauzl", "pend", "xmlchars"].map(
    (name) => name + "\n" + fs.readFileSync(input(join("node_modules", name, "LICENSE")), "utf8"),
  );
  const isc = `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`;
  licenses.push(
    "saxes\nThe ISC License\n\nCopyright (c) Contributors\n\n" + isc,
    "sax (via saxes)\nThe ISC License\n\nCopyright (c) Isaac Z. Schlueter and Contributors\n\n" + isc,
    `yauzl/fd-slicer.js
This was adapted from https://github.com/andrewrk/node-fd-slicer by Andrew Kelley under the MIT License.
The Andrew Kelley MIT notice under pend above is also included for fd-slicer.
`,
    `yauzl/crc32.js
Adapted from https://github.com/brianloveswords/buffer-crc32/blob/v0.2.13/index.js
MIT License - Copyright (c) 2013 Brian J. Brennan
`,
    `esbuild 0.28.2 (generated CommonJS helpers)
MIT License - Copyright (c) 2020 Evan Wallace
`,
  );

  require("esbuild").buildSync({
    banner: { js: "/*!\n" + licenses.join("\n") + "*/" },
    entryPoints: [input("extract.js")],
    platform: "node",
    bundle: true,
    outfile: join(dir, "extract.bundle.js"),
  });

  if (platform === "darwin") {
    execFileSync(
      "swiftc",
      [
        "-O",
        "-target",
        (arch === "arm64" ? "arm64" : "x86_64") + "-apple-macosx13.0",
        input("recognize.swift"),
        "-o",
        join(dir, "recognize"),
      ],
      { stdio: "inherit" },
    );
  }
}

if (require.main === module) {
  compile(
    process.platform === "darwin" ? join(__dirname, "dist") : "dist",
    process.platform,
    process.arch,
  );
}

module.exports = compile;
