// 此函数由 Playwright 序列化到主进程，不能捕获驱动的模块变量。
module.exports = function install({ app, dialog }, c) {
  const req = process
    .getBuiltinModule("module")
    .createRequire(c.pkg + "/main.js");
  const fs = req("node:fs"),
    fsp = req("node:fs/promises"),
    cp = req("node:child_process"),
    path = req("node:path"),
    assert = req("node:assert/strict");
  const real = (p) => fs.realpathSync(p);
  assert.equal(real(process.env.HOME), c.root);
  assert.equal(real(process.env.TMPDIR), c.root + "/tmp");
  if (app) {
    assert.deepEqual(
      [
        app.getAppPath(),
        app.getPath("home"),
        app.getPath("userData"),
        app.getPath("exe"),
      ].map(real),
      [c.pkg, c.root, c.profile, c.exe],
    );
    const choices = [c.source, c.dest, c.witness];
    dialog.showOpenDialog = async () => {
      assert(choices.length);
      return { filePaths: [choices.shift()] };
    };
    dialog.showMessageBox = async (_, opts) => {
      assert.match(opts.message, /完整复制|从已封存的旧版快照另建资料库/);
      return { response: 1 };
    };
  }
  if (c.mode === "clean") return;
  const now = () => Number(process.hrtime.bigint() / 1000n);
  const emit = (event, fields = {}) =>
    fs.appendFileSync(
      c.log,
      JSON.stringify({ event, pid: process.pid, us: now(), ...fields }) + "\n",
      { mode: 0o600 },
    );
  let holder,
    command,
    intent = false,
    pass = 0,
    armed = false,
    exitWait;
  const live = () =>
    holder && holder.exitCode === null && holder.signalCode === null;
  emit("installed", {
    node: process.versions.node,
    electron: process.versions.electron,
    mode: c.mode,
    round: c.round,
  });
  const spawn = cp.spawn;
  cp.spawn = function (tool, args, ...rest) {
    if (args?.[0] !== "hold") return spawn.call(this, tool, args, ...rest);
    // 只允许给这个进程本次刚创建的助手发信号，不接收外部 PID。
    assert(!holder);
    assert.equal(real(tool), c.pkg + "/publish");
    assert.deepEqual([real(args[1]), real(args[3])], [c.dest, c.profile]);
    holder = spawn.call(this, tool, args, ...rest);
    assert(holder.pid > 1);
    emit("holder", { child: holder.pid });
    exitWait = new Promise((resolve) =>
      holder.once("exit", (code, signal) => {
        emit("holderExit", { code, signal, child: holder.pid });
        resolve();
      }),
    );
    const write = holder.stdin.write.bind(holder.stdin);
    holder.stdin.write = (b, ...a) => {
      const [op, file] = String(b).split("\n")[0].split(" ");
      command = { op, file };
      emit("send", { ...command, live: live() });
      return write(b, ...a);
    };
    let pending = "";
    holder.stdout.on("data", (buf) => {
      pending += String(buf);
      while (pending.includes("\n")) {
        const i = pending.indexOf("\n"),
          value = pending
            .slice(0, i)
            .trim()
            .replace(/^[a-f0-9-]{36}:\d+ /, "");
        pending = pending.slice(i + 1);
        emit("reply", { ...command, value, live: live() });
        if (value === "saved" && command?.file.endsWith(".intent")) {
          intent = true;
          emit("intent", { file: command.file });
        }
      }
    });
    return holder;
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function gate(ctx) {
    assert(live());
    emit("gate", { ...ctx, mode: c.mode });
    if (["loss", "late"].includes(c.mode)) {
      assert(holder.kill("SIGTERM"));
      await exitWait;
      assert(!live() && holder.signalCode === "SIGTERM");
      if (c.mode === "late") await wait(3000);
    } else if (c.mode === "channel") {
      emit("disconnect", { live: live() });
      holder.stdout.destroy();
      return new Promise(() => {});
    } else if (c.mode === "stall") {
      return new Promise(() => {});
    } else if (c.mode === "eio") {
      // 仅模拟下一次读结果无法交付。到时主动注入错误以收尾，不能计作产品自身超时。
      await wait(5000);
      emit("forcedError", ctx);
      throw Object.assign(Error("诊断结束，模拟读取停滞"), { code: "EIO" });
    } else if (c.mode === "delay") await wait(3000);
    emit("resume", { ...ctx, live: live() });
  }
  // 只有真正进入摘要的字节计作消费。回调和交付可能已在业务返回之后。
  const inputs = new WeakMap(),
    proto = req("node:crypto").Hash.prototype,
    update = proto.update;
  proto.update = function (chunk, ...args) {
    const out = update.call(this, chunk, ...args);
    if (Buffer.isBuffer(chunk)) inputs.get(chunk.buffer)?.(chunk.length);
    return out;
  };
  const open = fsp.open;
  fsp.open = async function (file, ...a) {
    const h = await open.call(this, file, ...a);
    if (!intent || typeof file !== "string" || !file.endsWith("/s2.bin"))
      return h;
    const role = ["source", "witness", "snapshot", "stage"].find((k) =>
      file.startsWith(
        {
          source: c.source + "/",
          witness: c.witness + "/",
          snapshot: c.dest + "/snapshot-",
          stage: c.dest + "/.stage-",
        }[k],
      ),
    );
    if (!role) return h;
    const read = h.read.bind(h),
      close = h.close.bind(h);

    const s = fs.fstatSync(h.fd, { bigint: true }),
      round = role === "witness" ? ++pass : 0;
    const meta = {
      role,
      round,
      fd: h.fd,
      ino: String(s.ino),
      dev: String(s.dev),
      size: Number(s.size),
    };
    emit("open", meta);
    let requests = 0,
      delivered = 0,
      consumed = 0;
    h.close = async () => {
      await close();
      emit("closed", { ...meta, consumed });
    };
    h.read = function (...params) {
      inputs.set(params[0].buffer, (n) => {
        consumed += n;
        emit("consumed", { ...meta, consumed });
      });
      const id = ++requests,
        ctx = { ...meta, id };
      emit("request", { ...ctx, offset: delivered, length: params[2] });
      return read(...params).then(
        async (result) => {
          emit("callback", { ...ctx, bytes: result.bytesRead });
          if (
            !armed &&
            round === c.round &&
            role === "witness" &&
            id === 2 &&
            result.bytesRead > 0 &&
            ["delay", "loss", "late", "stall", "channel", "eio"].includes(
              c.mode,
            )
          ) {
            armed = true;
            await gate(ctx);
          }
          if (
            c.mode === "slow" &&
            round === c.round &&
            role === "witness" &&
            result.bytesRead > 0
          ) {
            const start = now();
            await wait(500);
            emit("slowChunk", { ...ctx, delayUs: now() - start });
          }
          delivered += result.bytesRead;
          emit("deliver", { ...ctx, delivered });
          if (!result.bytesRead)
            emit("eof", { ...meta, consumed, delivered, requests });
          return result;
        },
        (err) => {
          emit("readError", { ...ctx, error: err.message });
          throw err;
        },
      );
    };
    return h;
  };
  if (c.mode !== "quiet") {
    let last = now();
    const timer = setInterval(() => {
      const t = now();
      emit("heartbeat", {
        gapUs: t - last,
        child: holder?.pid,
        live: live(),
        pass,
      });
      last = t;
    }, 250);
    timer.unref();
    globalThis.__finishProbe = () => clearInterval(timer);
  }
};
