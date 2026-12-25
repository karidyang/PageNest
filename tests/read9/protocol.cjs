// 使用签名包内模块与真实助手。直接记录原报文标签的指纹；不加载容量观测器。
// 复制小件通常没有原生秒级进度，模拟行在真实 done 到达后、业务收到它之前插入。
const { pkg, modules } = require("../package-bound");
const fs = require("node:fs"),
  cp = require("node:child_process"),
  rl = require("node:readline"),
  { join } = require("node:path"),
  assert = require("node:assert/strict"),
  { createHash, randomUUID } = require("node:crypto");
const hash = (b) => createHash("sha256").update(b).digest("hex");
const root = process.cwd(),
  real = fs.realpathSync;
assert.match(root, /^\/private\/tmp\/shiye-r9-[a-zA-Z0-9_-]+$/);
for (const k of ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "MAC_CHROMIUM_TMPDIR"])
  assert.equal(
    real(process.env[k]),
    root + (k.endsWith("TMPDIR") ? "/tmp" : ""),
  );
assert.equal(fs.statSync(root).mode & 0o077, 0);
const [src, kind, mode] = process.argv.slice(2);
assert(
  ["progress", "reply", "request"].includes(kind) &&
    ["normal", "session", "serial", "old"].includes(mode),
);
const Old = require(join(modules(src, false), "library")).Library;
const { upgrade, inspect, registered } = require(join(pkg, "protection"));
const api = require(join(pkg, "capacity")),
  capacity = api.capacity;
api.capacity = async (...args) => {
  const s = await capacity(...args);
  return {
    ...s,
    record: { ...s.record, target: { ...s.record.target, apfs: false } },
  };
};
const log = (event, data = {}) =>
  console.log(
    JSON.stringify({
      event,
      us: String(process.hrtime.bigint() / 1000n),
      kind,
      mode,
      ...data,
    }),
  );
const spawn = cp.spawn,
  create = rl.createInterface;
let state, old;
function wire(tag) {
  const [key, num] = tag.split(":");
  return { session: hash(key), serial: Number(num) };
}
function replacement(st) {
  if (mode === "old") {
    assert.equal(old.seq, st.seq);
    assert.notEqual(old.nonce, st.nonce);
    return old.tag;
  }
  return (
    (mode === "session" ? randomUUID() : st.nonce) +
    ":" +
    (mode === "serial" ? 999 : st.seq)
  );
}
cp.spawn = function (tool, args, ...rest) {
  if (args[0] !== "hold") return spawn.call(this, tool, args, ...rest);
  const st = state;
  assert.equal(tool, join(pkg, "publish"));
  assert.equal(args[1], st.dest);
  assert.equal(args[3], st.profile);
  assert(!st.h);
  st.nonce = args[5];
  st.seq = 0;
  const h = (st.h = spawn.call(this, tool, args, ...rest));
  h.once("exit", (code, signal) => {
    st.exit = true;
    log("exit", { code, signal, pid: h.pid });
  });
  const send = h.stdin.write.bind(h.stdin);
  h.stdin.write = (buf, ...more) => {
    const line = buf.subarray(0, buf.indexOf(10)).toString(),
      [cmd, tag] = line.split("\t");
    st.op = cmd.split(" ")[0];
    assert.equal(tag, st.nonce + ":" + ++st.seq);
    if (st.hit) st.follow++;
    let actual = tag;
    if (st.op === "publish" && kind === "request") {
      st.hit = { tag, nonce: st.nonce, seq: st.seq };
      actual = st.prime ? tag : replacement(st);
      buf = Buffer.from(cmd + "\t" + actual + "\n");
    }
    if (st.op === "copy")
      st.copy = JSON.parse(buf.subarray(buf.indexOf(10) + 1));
    log("request", {
      op: st.op,
      prime: st.prime,
      expected: wire(tag),
      actual: wire(actual),
    });
    return send(buf, ...more);
  };
  return h;
};
rl.createInterface = function (opts, ...rest) {
  const reader = create.call(this, opts, ...rest),
    st = state;
  if (opts.input !== st.h?.stdout) return reader;
  const it = reader[Symbol.asyncIterator](),
    next = it.next.bind(it);
  let saved;
  it.next = async () => {
    if (saved) {
      const row = saved;
      saved = null;
      return row;
    }
    const row = await next();
    if (row.done) return row;
    const [tag, result] = row.value.split(" ");
    assert.equal(tag, st.nonce + ":" + st.seq);
    log("native", { op: st.op || "hold", tag: wire(tag), result });
    if (
      !st.hit &&
      ((kind === "reply" && result === "published") ||
        (kind === "progress" && st.op === "copy" && result === "done"))
    ) {
      let answer = result;
      if (kind === "progress") {
        const dst = join(st.dest, st.copy.path);
        assert.equal(fs.statSync(dst).size, st.copy.size);
        assert.equal(
          hash(fs.readFileSync(dst)),
          hash(fs.readFileSync(st.copy.from)),
        );
        saved = row;
        answer = "progress " + st.copy.size;
      }
      st.hit = { nonce: st.nonce, seq: st.seq, tag };
      if (st.prime) old = st.hit;
      const actual = st.prime ? tag : replacement(st);
      log("delivery", {
        prime: st.prime,
        expected: wire(tag),
        actual: wire(actual),
        answer,
      });
      return { value: actual + " " + answer, done: false };
    }
    return row;
  };
  reader[Symbol.asyncIterator] = () => it;
  return reader;
};
async function run(prime) {
  const dir = fs.mkdtempSync(root + "/case-"),
    dest = join(dir, "dest"),
    profile = join(dir, "profile");
  for (const p of [dest, profile]) fs.mkdirSync(p, { mode: 0o700 });
  const st = (state = { prime, dest, profile, follow: 0 });
  const lib = await Old.create(join(dir, "old")),
    backup = join(dir, "backup"),
    input = join(dir, "x.bin");
  fs.writeFileSync(input, Buffer.alloc(8192, 37));
  await lib.save({
    title: "合成",
    text: "",
    note: "",
    p: -1,
    dir: 0,
    src: "",
    files: [await lib.describe(input)],
    transfer: "copy",
  });
  await lib.backup(backup);
  const { source, witness } = await require("../offline").offline(
    lib.root,
    backup,
  );
  const originals = () =>
    Promise.all(
      [
        [source, "backup.json"],
        [witness, "witness.json"],
        [backup, "backup.json"],
        [lib.root, "library.json"],
      ].map(async ([p, n]) => (await inspect(p, n)).evidence),
    );
  const before = await originals();
  let error, result;
  try {
    result = await upgrade(source, dest, profile, async () => true, witness);
  } catch (e) {
    error = e.message;
  }
  assert(st.exit && st.hit);
  if (prime) old = st.hit;
  const ok = prime || mode === "normal",
    names = fs.readdirSync(dest),
    logs = fs.readdirSync(profile);
  assert.equal(!!result, ok, error);
  assert.equal(logs.includes("location-v2.json"), ok);
  const published = names.find((n) => n.startsWith("Shiye-")),
    stage = names.find((n) => n.startsWith(".stage-"));
  assert.equal(!!published, ok || kind === "reply");
  assert.equal(!!stage, !ok && kind === "request");
  assert.equal(
    logs.some((n) => n.endsWith(".intent")),
    !ok && kind !== "progress",
  );
  for (const suffix of [".activated", ".retired", ".unseal"])
    assert.equal(
      logs.some((n) => n.endsWith(suffix)),
      ok,
    );
  const read = (p) => JSON.parse(fs.readFileSync(p));
  const snap = join(
    dest,
    names.find((n) => n.startsWith("snapshot-")),
  );
  let O = read(join(source, "backup.json")).checksum,
    N;
  if (kind !== "progress" || ok) {
    assert.equal(read(join(snap, "backup.json")).checksum, O);
    await inspect(snap);
    const target = join(dest, published || stage, "library");
    const actual = await inspect(target, "library.json");
    N = hash(JSON.stringify(actual.db));
    const proof = read(
      join(
        profile,
        logs.find((n) => n.endsWith(ok ? ".activated" : ".intent")),
      ),
    );
    assert.equal(proof.checksum, hash(JSON.stringify(proof.data)));
    assert.equal(proof.data.N, N);
    assert.equal(proof.data.O, O);
  } else assert(!logs.length && !published && !stage);
  if (!ok) {
    assert.equal(st.follow, 0);
    assert.match(error, kind === "request" ? /失锁/ : /回执/);
    assert.equal(await registered(profile), null);
  }
  assert.deepEqual(await originals(), before);
  log("verdict", {
    prime,
    ok,
    follow: st.follow,
    error,
    stopped: st.exit,
    O,
    N,
    published: !!published,
    stage: !!stage,
    logs,
    originals: before,
  });
}
(async () => {
  if (mode === "old") await run(true);
  await run(false);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
