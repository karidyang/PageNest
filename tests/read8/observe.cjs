// 仅供隔离容量驱动在 recover 前通过 app.evaluate 安装。与逐块故障探针分开，避免改变读节奏。
module.exports = function observe({ app }, c) {
  const req = process
    .getBuiltinModule("module")
    .createRequire(app.getAppPath() + "/main.js");
  const fs = req("node:fs"),
    fp = fs.promises,
    path = req("node:path"),
    cp = req("node:child_process"),
    assert = req("node:assert/strict");
  const proto = req("node:crypto").Hash.prototype,
    { update, digest } = proto;
  const { spawn } = cp,
    { open } = fp;
  const {
    operation_id,
    launch_id,
    source,
    witness,
    dest,
    profile,
    volumes,
    keys,
  } = c;
  assert.equal(app.getPath("userData"), profile);
  assert.equal(new Set(keys).size, 3);
  assert(keys.every((k) => /^[a-f0-9-]{36}$/.test(k)));
  for (const p of [source, witness, dest, profile])
    assert.equal(fs.realpathSync(p), p);
  const log = fs.openSync(c.output, "wx", 0o600);
  let seq = 0,
    child,
    command,
    intent = false,
    tx = null,
    round = 0,
    index = 0,
    last,
    from,
    to;
  const live = () =>
    Boolean(child && child.exitCode === null && child.signalCode === null);
  const emit = (event, info = {}) =>
    fs.writeFileSync(
      log,
      JSON.stringify({
        operation_id,
        launch_id,
        tx,
        seq: ++seq,
        mono_ns: String(process.hrtime.bigint()),
        pid: process.pid,
        helper: child?.pid,
        helper_alive: live(),
        event,
        ...info,
      }) + "\n",
    );
  const stat = (s) => {
    const dev = String(s.dev);
    assert(volumes[dev]);
    return {
      dev,
      volume: volumes[dev],
      inode: String(s.ino),
      size: Number(s.size),
      allocated: Number(s.blocks * 512n),
    };
  };
  const info = (p) => stat(fs.lstatSync(p, { bigint: true }));
  const dir = path.join(source, "files", keys.at(-1)),
    names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  last = path.join(dir, names[0]);
  const sample = (phase, ok) =>
    emit("allocation", {
      phase,
      key: keys.at(-1),
      original: info(last),
      input: from && info(from),
      target: to && fs.existsSync(to) ? info(to) : null,
      ok,
    });
  sample("initial");
  cp.spawn = function (tool, args, ...rest) {
    if (args?.[0] !== "hold") return spawn.call(this, tool, args, ...rest);
    assert(!child);
    assert.equal(tool, path.join(app.getAppPath(), "publish"));
    assert.equal(args[1], dest);
    assert.equal(args[3], profile);
    child = spawn.call(this, tool, args, ...rest);
    emit("holder");
    child.once("exit", (code, signal) => emit("exit", { code, signal }));
    child.once("close", () => {
      cp.spawn = spawn;
      fp.open = open;
      proto.update = update;
      proto.digest = digest;
      // 流可能仍在异步关闭，日志由本次隔离进程退出时统一收尾。
    });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (b, ...args) => {
      const n = b.indexOf(10),
        [op, name] = b.subarray(0, n).toString().split(" ");
      const tag = b.subarray(0, n).toString().split("\t").at(-1);
      const serial = Number(tag.split(":")[1]);
      command = { op, serial };
      emit("command", { op, serial });
      if (op === "save" && name.endsWith(".intent")) command.intent = true;
      if (op === "mkdir" || op === "clone" || op === "copy") {
        const body = JSON.parse(b.subarray(n + 1));
        const match = body.path.match(/^(?:snapshot-|\.stage-)([a-f0-9-]{36})/);
        if (match) {
          tx ??= match[1];
          assert.equal(tx, match[1]);
        }
        if (
          (op === "clone" || op === "copy") &&
          path.basename(path.dirname(body.path)) === keys.at(-1)
        ) {
          command.track = true;
          from = body.from;
          to = path.join(dest, body.path);
          assert(
            to.startsWith(dest + "/") &&
              (from.startsWith(source + "/") || from.startsWith(dest + "/")),
          );
          sample("pre_" + op);
        }
      }
      return write(b, ...args);
    };
    let pending = "";
    child.stdout.on("data", (b) => {
      pending += String(b);
      while (pending.includes("\n")) {
        const n = pending.indexOf("\n"),
          v = pending
            .slice(0, n)
            .trim()
            .replace(/^[a-f0-9-]{36}:\d+ /, "");
        pending = pending.slice(n + 1);
        if (v.startsWith("progress ")) {
          emit("copied", { serial: command.serial, bytes: Number(v.slice(9)) });
          continue;
        }
        emit("reply", {
          op: command?.op || "hold",
          serial: command?.serial || 0,
          result: v,
        });
        if (command?.track) sample("post_" + command.op, v === "done");
        if (command?.intent && v === "saved") {
          intent = true;
          emit("intent");
        }
        if (v === "published") {
          emit("published", { round });
          if (to) to = to.replace("/.stage-" + tx + "/", "/Shiye-" + tx + "/");
          sample("final");
        }
      }
    });
    return child;
  };
  const buffers = new WeakMap(),
    hashes = new WeakMap();
  fp.open = async function (p, ...args) {
    const h = await open.call(this, p, ...args);
    if (!intent || typeof p !== "string" || !p.startsWith(witness + "/files/"))
      return h;
    const key = path.basename(path.dirname(p));
    assert.equal(keys[index], key);
    if (index === 0) {
      round++;
      assert(round <= 2);
      emit("begin", {
        round,
        phase: round === 1 ? "after_intent" : "before_publish",
      });
    }
    const meta = {
      round,
      key,
      ...stat(fs.fstatSync(h.fd, { bigint: true })),
      fd: h.fd,
    };
    let offset = 0,
      reported = 0,
      time = process.hrtime.bigint();
    const flush = () => {
      if (offset > reported)
        emit("read", {
          ...meta,
          offset: reported,
          bytes_read: offset - reported,
        });
      reported = offset;
      time = process.hrtime.bigint();
    };
    // 等待下一块期间也保留已消费的末尾增量，定时器本身不算进展。
    const timer = setInterval(flush, 1000);
    timer.unref();
    const close = h.close.bind(h);
    h.close = async () => {
      clearInterval(timer);
      flush();
      return close();
    };
    const track = {
      add(bytes) {
        offset += bytes;
        if (
          offset - reported >= 64 * 1024 * 1024 ||
          process.hrtime.bigint() - time >= 1000000000n
        )
          flush();
      },
      finish(sha256) {
        flush();
        assert.equal(offset, meta.size);
        emit("file_end", { ...meta, sha256, bytes: offset });
        if (++index === keys.length) {
          index = 0;
          emit("end", { round });
        }
      },
    };
    const read = h.read.bind(h);
    h.read = (buf, ...rest) => {
      buffers.set(buf.buffer, track);
      return read(buf, ...rest);
    };
    emit("file_begin", meta);
    return h;
  };
  proto.update = function (data, ...args) {
    const out = update.call(this, data, ...args);
    const t = Buffer.isBuffer(data) && buffers.get(data.buffer);
    if (t) {
      hashes.set(this, t);
      t.add(data.length);
    }
    return out;
  };
  proto.digest = function (...args) {
    const out = digest.apply(this, args);
    hashes.get(this)?.finish(out);
    return out;
  };
};
