// 仅由隔离驱动传入签名应用的主进程。先完成系统调用，再扣住 JS 返回值，不阻塞内核。
module.exports = function install({ app, dialog, ipcMain }, c) {
  const req = process
    .getBuiltinModule("module")
    .createRequire(c.pkg + "/main.js");
  const fs = req("node:fs"),
    fp = fs.promises,
    cp = req("node:child_process"),
    rl = req("node:readline"),
    assert = req("node:assert/strict");
  assert.deepEqual(
    [
      app.getAppPath(),
      app.getPath("home"),
      app.getPath("userData"),
      app.getPath("exe"),
      process.env.TMPDIR,
      process.env.MAC_CHROMIUM_TMPDIR,
      process.env.CFFIXED_USER_HOME,
    ].map((x) => fs.realpathSync(x)),
    [c.pkg, c.root, c.profile, c.exe, c.root + "/tmp", c.root + "/tmp", c.root],
  );
  const log = (event, data = {}) =>
    fs.appendFileSync(
      c.log,
      JSON.stringify({
        event,
        pid: process.pid,
        us: Number(process.hrtime.bigint() / 1000n),
        ...data,
      }) + "\n",
      { mode: 0o600 },
    );
  const proto = req("./content").ContentIndex.prototype;
  const sync = proto.sync;
  proto.sync = function (...args) {
    log("indexSync", { active: !!args[0] });
    return sync.apply(this, args);
  };
  const choices = [c.source, c.dest, c.witness];
  dialog.showOpenDialog = async () => {
    assert(choices.length);
    return { filePaths: [choices.shift()] };
  };
  dialog.showMessageBox = async (_, opt) => {
    assert.match(opt.message, /完整复制|从已封存的旧版快照另建资料库/);
    log("consent", { kind: opt.message.includes("完整复制") ? "copy" : "new" });
    return { response: 1 };
  };
  ipcMain.on("cancelMigration", () => log("cancel"));
  let first,
    epoch = 0,
    armed = false,
    pass = 0,
    tx,
    point,
    release,
    held = false,
    fd = null;
  const alive = () =>
    !!first && first.exitCode === null && first.signalCode === null;
  const stop = () => {
    assert(first.pid > 1 && alive());
    assert(first.kill("SIGTERM"));
    log("signal", { child: first.pid });
  };
  function unblock() {
    assert(held);
    held = false;
    log("release", { point });
    release();
  }
  async function gate(name) {
    assert(!point && alive());
    point = name;
    held = true;
    const result = new Promise((r) => (release = r));
    log("gate", { point, pass, fd, child: first.pid, alive: alive() });
    if (/(Loss|Error)$/.test(c.mode) || c.mode === "readLate") stop();
    if (c.mode.endsWith("Pipe") || c.mode === "exitLag") {
      log("disconnect");
      first.stdout.destroy();
    }
    await result;
    log("late", { point, epoch, alive: alive() });
    if (c.mode.endsWith("Error")) throw Error("门控退回迟到异常");
  }
  globalThis.__wait9 = (cmd) => {
    if (cmd === "release") unblock();
    if (cmd === "stop") stop();
    if (cmd === "open") {
      assert(tx);
      choices.push(c.dest + "/Shiye-" + tx + "/library");
    }
    if (cmd === "again") choices.push(c.source, c.other, c.witness);
    return {
      point,
      held,
      fd,
      epoch,
      pass,
      alive: alive(),
      connected: alive() && first.stdin.writable && first.stdout.readable,
    };
  };
  if (c.mode === "copyLong") {
    // 同卷小件走真实完整复制，沿用原预算与确认。延迟的仅是成功回执交付。
    const api = req("./capacity"),
      orig = api.capacity;
    api.capacity = async (...args) => {
      const r = await orig(...args);
      return {
        ...r,
        record: { ...r.record, target: { ...r.record.target, apfs: false } },
      };
    };
  }
  const { spawn } = cp,
    { createInterface } = rl,
    contexts = new WeakMap();
  cp.spawn = function (tool, args, ...rest) {
    if (args?.[0] !== "hold") return spawn.call(this, tool, args, ...rest);
    const gen = ++epoch;
    assert(gen <= 2);
    assert.equal(tool, c.pkg + "/publish");
    assert.equal(
      args[1],
      gen === 2 && !c.mode.startsWith("ack") ? c.other : c.dest,
    );
    assert.equal(args[3], c.profile);
    const h = spawn.call(this, tool, args, ...rest);
    assert(h.pid > 1 && h.spawnfile === tool);
    if (gen === 1) first = h;
    const kill = h.kill.bind(h);
    h.kill = (signal) => {
      log("killRequest", { gen, signal });
      return kill(signal);
    };
    if (gen === 1 && c.mode === "exitLag") {
      // 只推迟向 JS 交付真实退出事件，验证未证停机期间仍不允许重入。
      const emit = h.emit.bind(h);
      h.emit = (name, ...a) => {
        if (name !== "exit") return emit(name, ...a);
        log("exitDeferred");
        setTimeout(() => {
          log("exitDelivered");
          emit(name, ...a);
        }, 3000);
        return true;
      };
    }
    const state = { gen, op: "locked", serial: 0, uuid: args[5] };
    contexts.set(h.stdout, state);
    log("holder", { gen, child: h.pid, ppid: process.pid });
    h.once("exit", (code, signal) =>
      log("exit", { gen, child: h.pid, code, signal }),
    );
    const write = h.stdin.write.bind(h.stdin);
    h.stdin.write = (b, ...a) => {
      const [op, name] = b.subarray(0, b.indexOf(10)).toString().split(" ");
      const tag = b.subarray(0, b.indexOf(10)).toString().split("\t").at(-1);
      assert.equal(tag, state.uuid + ":" + ++state.serial);
      state.op = op;
      state.intent = op === "save" && name.endsWith(".intent");
      if (gen === 1 && state.intent) tx = name.slice(0, -7);
      if (gen === 1 && op === "publish" && c.mode === "unsent") {
        // 命令被测试层截下。没有向助手传递任何发布字节。
        log("dropped", { gen, op });
        void gate("unsent");
        return true;
      }
      log("send", { gen, op, intent: state.intent });
      return write(b, ...a);
    };
    return h;
  };
  rl.createInterface = function (opts, ...rest) {
    const r = createInterface.call(this, opts, ...rest),
      state = contexts.get(opts?.input);
    if (!state) return r;
    const orig = r[Symbol.asyncIterator].bind(r);
    r[Symbol.asyncIterator] = () => {
      const it = orig(),
        next = it.next.bind(it);
      it.next = async (...args) => {
        const result = await next(...args),
          v = result.value?.replace(/^[a-f0-9-]{36}:\d+ /, ""),
          { gen, op } = state;
        if (!result.done) {
          assert(
            result.value.startsWith(state.uuid + ":" + state.serial + " "),
          );
          log("raw", {
            gen,
            op,
            serial: state.serial,
            ok: [
              "locked",
              "done",
              "published",
              "saved",
              "activated",
              "released",
            ].includes(v),
          });
          if (gen === 1 && state.intent && v === "saved") {
            armed = true;
            log("intent");
          }
          if (
            gen === 1 &&
            op === "publish" &&
            v === "published" &&
            c.mode.startsWith("ack")
          )
            await gate("published");
          if (
            gen === 1 &&
            op === "copy" &&
            v === "done" &&
            c.mode === "copyLong" &&
            !point
          )
            await gate("copy");
          if (gen === 2 && v === "locked" && held) unblock();
          log("delivered", { gen, op });
        }
        return result;
      };
      return it;
    };
    return r;
  };
  const { lstat, open } = fp;
  const selected = (p) =>
    armed &&
    epoch === 1 &&
    typeof p === "string" &&
    p.startsWith(c.witness + "/files/") &&
    p.endsWith("/s2.bin");
  fp.lstat = async function (p, ...args) {
    // 同一文件还会被 guardTree 检查保护位。仅匹配固定版本的 identity 调用栈。
    const identity =
      selected(p) && new Error().stack.includes("library.js:118:");
    const s = await lstat.call(this, p, ...args);
    if (identity) {
      const side = fd === null ? "pre" : "post";
      if (side === "pre") pass++;
      log("stat", { side, pass, fd, ino: String(s.ino), size: String(s.size) });
      if (
        pass === c.round &&
        (c.mode.startsWith(side) || (c.mode === "exitLag" && side === "pre"))
      )
        await gate(side);
    }
    return s;
  };
  fp.open = async function (p, ...a) {
    const h = await open.call(this, p, ...a);
    if (!selected(p)) return h;
    const { read, close } = h;
    fd = h.fd;
    let bytes = 0;
    log("open", { pass, fd });
    h.read = async function (...args) {
      const r = await read.apply(this, args);
      bytes += r.bytesRead;
      if (c.mode === "readLate" && pass === c.round && bytes === 131072)
        await gate("read");
      if (!r.bytesRead) log("eof", { pass, bytes, fd });
      return r;
    };
    h.close = async function () {
      await close.call(this);
      log("closed", { pass, fd, bytes });
      fd = null;
    };
    return h;
  };
  log("installed");
};
