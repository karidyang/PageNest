const fs = require("node:fs"),
  { join, extname } = require("node:path"),
  { createHash, randomUUID } = require("node:crypto");
const { hash } = require("./chunks");
function check(ok) {
  if (!ok) throw Error("对象、内容或权限已变化");
}
const tag = (s) => [s.dev, s.ino, s.birthtimeNs].join(":");
const fingerprint = (s) =>
  [tag(s), s.size, s.ctimeNs, s.mtimeNs, s.mode, s.uid, s.gid].join(":");
function opened(path, read) {
  const before = fs.lstatSync(path, { bigint: true });
  check(before.isFile() && before.nlink === 1n);
  fs.accessSync(path, fs.constants.R_OK);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const same = () =>
      fingerprint(before) === fingerprint(fs.fstatSync(fd, { bigint: true })) &&
      fingerprint(before) === fingerprint(fs.lstatSync(path, { bigint: true }));
    check(same());
    const value = read(fd, before);
    check(same());
    return value;
  } finally {
    fs.closeSync(fd);
  }
}
function manifest(root, digest) {
  try {
    return opened(join(root, "library.json"), (fd) => {
      const { db, checksum } = JSON.parse(fs.readFileSync(fd));
      return checksum === digest && hash(db) === digest;
    });
  } catch {
    return false;
  }
}
function bytes(root, f) {
  const base = join(root, "files"),
    dir = join(base, f.key);
  for (const path of [root, base, dir]) check(fs.lstatSync(path).isDirectory());
  return opened(join(dir, f.name), (fd, s) => {
    check(s.size === BigInt(f.size) && s.size <= 64000000n);
    const data = fs.readFileSync(fd);
    check(createHash("sha256").update(data).digest("hex") === f.hash);
    return data;
  });
}
function owned(path, folder = false) {
  const s = fs.lstatSync(path, { bigint: true });
  check(
    (folder ? s.isDirectory() : s.isFile() && s.nlink === 1n) &&
      s.uid === BigInt(process.getuid()) &&
      (s.mode & 0o077n) === 0n,
  );
  return tag(s);
}
function flush(dir) {
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function clean(dir, kind) {
  const marker = join(dir, kind + ".pending");
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })) return;
  owned(dir, true);
  owned(marker);
  const { name, id } = JSON.parse(fs.readFileSync(marker));
  check(/^[0-9a-f-]{36}\.[a-zA-Z0-9]{1,12}$/.test(name));
  const path = join(dir, name);
  if (fs.lstatSync(path, { throwIfNoEntry: false })) {
    check(owned(path) === id);
    fs.unlinkSync(path);
  }
  fs.unlinkSync(marker);
  flush(dir);
}
async function staged(dir, kind, name, data, fn) {
  owned(dir, true);
  const file = randomUUID() + extname(name),
    path = join(dir, file),
    marker = join(dir, kind + ".pending");
  check(/^[0-9a-f-]{36}\.[a-zA-Z0-9]{1,12}$/.test(file));
  const fd = fs.openSync(path, "wx", 0o600);
  let registered = false;
  try {
    const id = tag(fs.fstatSync(fd, { bigint: true }));
    // 先登记空文件身份，确保崩溃后没有未登记的明文。
    fs.writeFileSync(marker, JSON.stringify({ name: file, id }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    registered = true;
    flush(dir);
    fs.writeFileSync(fd, data);
    const expected = fingerprint(fs.fstatSync(fd, { bigint: true }));
    const verify = () =>
      check(fingerprint(fs.lstatSync(path, { bigint: true })) === expected);
    verify();
    const value = await fn(path);
    verify();
    return value;
  } finally {
    try {
      if (registered) clean(dir, kind);
      else if (owned(path) === tag(fs.fstatSync(fd, { bigint: true })))
        fs.unlinkSync(path);
    } finally {
      fs.closeSync(fd);
    }
  }
}
// 普通改名会替换竞入者，硬链接方案在中断后又可能让两个名字同时指向请求。
function publishRequest(dir, tmp, kind = "clear") {
  check(["clear", "guard", "cancel"].includes(kind));
  const folder = owned(dir, true),
    file = owned(tmp);
  const name = require("node:path").basename(tmp);
  check(
    join(dir, name) === tmp &&
      (kind === "cancel"
        ? name === "guard.pending"
        : name.startsWith(kind + "-") &&
          /^(clear|guard)-[0-9a-f-]{36}\.tmp$/.test(name)),
  );
  require("node:child_process").execFileSync(
    join(__dirname, "publish"),
    [kind + "-request", dir, folder, name, file],
    { stdio: "ignore", timeout: 5000 },
  );
  check(
    owned(dir, true) === folder && owned(join(dir, kind + ".pending")) === file,
  );
}
module.exports = {
  publishRequest,
  manifest,
  bytes,
  owned,
  staged,
  clean,
  flush,
};
