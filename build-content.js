const { join, isAbsolute } = require("node:path"),
  fs = require("node:fs"),
  { execFileSync } = require("node:child_process");
function compile(dir, platform, arch) {
  if (platform !== "darwin") {
    fs.mkdirSync(dir, { recursive: true });
    return generate(dir, platform, arch);
  }
  // 开发只管理 dist 内三个固定输出。打包必须从本轮复制后的干净目录开始。
  if (arch !== "arm64" && arch !== "x64")
    throw Error("不支持的 Mac 架构 " + arch);
  const dev = require.main === module;
  const root = dev ? __dirname : dir;
  const dist = join(root, "dist");
  const lookup = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
  function directory(p) {
    const s = fs.lstatSync(p);
    if (!isAbsolute(p) || fs.realpathSync(p) !== p || !s.isDirectory() ||
        s.uid !== process.getuid() || (s.mode & 0o022))
      throw Error("拒绝异常构建目录 " + p);
  }
  directory(root);
  if (!dev && (root === __dirname || lookup(dist) || lookup(join(root, "publish"))))
    throw Error("拒绝复用旧打包目录");
  if (!lookup(dist)) fs.mkdirSync(dist);
  directory(dist);
  const names = ["extract.bundle.js", "recognize", "publish"];
  const output = (name) => join(name === "publish" ? dist : dir, name);
  function check(p, name) {
    const s = fs.lstatSync(p);
    if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid() ||
        !s.size || (s.mode & 0o7022) ||
        (name !== "extract.bundle.js" && !(s.mode & 0o100)))
      throw Error("拒绝异常构建文件 " + p);
  }
  function inspect(name) {
    const p = output(name);
    if (lookup(p)) {
      if (!dev) throw Error("拒绝已有打包输出 " + p);
      check(p, name);
    }
  }
  names.forEach(inspect);
  // 只发布本轮确实生成的三件，编译器不直接写旧目标，助手最后替换。
  const tmp = fs.mkdtempSync(join(dist, ".build-"));
  // Electron 仍按 x64 选包，原生工具需要 Darwin 的架构名。
  generate(tmp, platform, arch === "x64" ? "x86_64" : arch);
  for (const name of names) check(join(tmp, name), name);
  directory(root);
  directory(dist);
  // 编译期间出现的异常目标应在首件替换前拦住，之后每次替换仍需复核。
  names.forEach(inspect);
  for (const name of names) {
    inspect(name);
    fs.renameSync(join(tmp, name), output(name));
  }
  // 只收成功后已经空出的本轮目录，失败时保留原现场。
  fs.rmdirSync(tmp);
}
function generate(dir, platform, arch) {
  const input = (name) => platform === "darwin" ? join(__dirname, name) : name;
  // 打包时不包含依赖目录，随解析器保留上游许可。
  const licenses = ["yauzl", "pend", "xmlchars"].map(
    (name) =>
      name +
      "\n" +
      fs.readFileSync(input(join("node_modules", name, "LICENSE")), "utf8"),
  );
  // 两份 ISC 都要求保留各自的版权行，正文相同也不能合写署名。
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
    // 本版两处 MIT 通知的版权行、条件和免责逐行相同，明确共用全文以免改编来源失去对应。
    `yauzl/fd-slicer.js
This was adapted from https://github.com/andrewrk/node-fd-slicer by Andrew Kelley under the MIT License.
The Andrew Kelley MIT notice under pend above is also included for fd-slicer.
`,
    // 即使优先调用 zlib，随包的回退实现仍需保留原许可。
    `yauzl/crc32.js
Adapted from https://github.com/brianloveswords/buffer-crc32/blob/v0.2.13/index.js

The MIT License

Copyright (c) 2013 Brian J. Brennan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
`,
    // 生成件保留了这版运行时的辅助函数，单列其许可，避免误指整份输出。
    `esbuild 0.28.2 (generated CommonJS helpers)
MIT License

Copyright (c) 2020 Evan Wallace

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
  );
  require("esbuild").buildSync({
    banner: { js: "/*!\n" + licenses.join("\n") + "*/" },
    entryPoints: [input("extract.js")],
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
      input("publish.c"),
      "-o",
      join(dir, "publish"),
    ]);
  if (platform === "darwin")
    execFileSync("swiftc", [
      "-O",
      "-target",
      (arch === "arm64" ? "arm64" : "x86_64") + "-apple-macosx13.0",
      input("recognize.swift"),
      "-o",
      join(dir, "recognize"),
    ]);
}
if (require.main === module)
  compile(process.platform === "darwin" ? join(__dirname, "dist") : "dist", process.platform, process.arch);
module.exports = compile;
