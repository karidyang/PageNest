const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

// 将 I/O 全部留在内存里，确保故障只发生在目标调用，不改变真实库和宿主权限。
function load(name, mocks, tail = "") {
  const source = readFileSync(join(__dirname, "..", name), "utf8");
  const module = { exports: {} };
  vm.runInNewContext(source + tail, {
    module,
    require: (k) => {
      if (k in mocks) return mocks[k];
      // 生命周期与分区计算须走生产模块。每份守卫都要有自己的接线闭包，不能复用另一份 VM 的单例。
      if (k === "./index-lifecycle") return require("../index-lifecycle");
      if (k === "./records.cjs") return require("../records.cjs");
      if (k === "./index-resume.cjs") return require("../index-resume.cjs");
      if (k === "./order-wiring.cjs" && name === "guard.js") {
        const child = { exports: {}, parent: { filename: "/app/guard.js" } };
        vm.runInNewContext(require("node:fs").readFileSync(join(__dirname, "..", "order-wiring.cjs"), "utf8"), {
          module: child, __dirname: "/app", Buffer,
          require(id) {
            if (id === "./private.cjs") return require("../private.cjs");
            if (id === "node:worker_threads") return { isMainThread: true };
            throw Error(id);
          },
        });
        // 只在助手命令两例补齐顺序证明。真实 guard 仍要核验目录、文件、摘要与最终参数。
        const io = mocks["node:fs"], inspect = io.lstatSync;
        const bytes = Buffer.from("fixture-config-lock-v1"), executable = "/app/dist/publish";
        const file = p => ({ isDirectory: () => p === "/private", isFile: () => p === executable,
          dev: 1n, ino: p === "/private" ? 7n : 8n, birthtimeNs: 1n, ctimeNs: 2n, mtimeNs: 2n,
          uid: 501n, gid: 20n, nlink: 1n, size: BigInt(bytes.length), mode: p === "/private" ? 448n : 320n });
        Object.assign(io, {
          constants: require("node:fs").constants, realpathSync: p => p,
          lstatSync: p => p === "/private" || p === executable ? file(p) : inspect(p),
          accessSync: p => assert(p === "/private" || p === executable),
          openSync: p => { assert.equal(p, executable); return p; },
          fstatSync: file, closeSync: p => assert.equal(p, executable),
          readFileSync: p => { assert.equal(p, executable); return bytes; },
        });
        return { connect(...args) {
          const port = child.exports.connect(...args);
          return { ...port, authority(profile, helper) {
            assert(profile === "/private" && helper === executable);
            return { profile, helper, ready: true, identity: "1:7:1", command: "config-lock-v1",
              sha256: require("node:crypto").createHash("sha256").update(bytes).digest("hex") };
          } };
        } };
      }
      if (["node:path", "node:crypto"].includes(k)) return require(k);
      throw Error(k);
    },
    process: { platform: "darwin", getuid: () => 501, geteuid: () => 501,
      getgid: () => 20, getegid: () => 20, hrtime: process.hrtime },
    __dirname: "/app",
    window: new EventTarget(),
    queueMicrotask, Int32Array, SharedArrayBuffer, setTimeout, clearTimeout, structuredClone,
    Buffer,
    AbortController, Uint8Array,
    console,
  });
  return module.exports;
}
function fixture(failure, ordinary = false) {
  const lib = { root: "/A", db: { rev: 1, id: "A", items: [] } };
  const files = new Map(),
    calls = [];
  let closed = 0,
    fail = failure;
  const fault = (k) => {
    if (fail === k) {
      fail = null;
      throw Object.assign(Error("EIO"), { code: "EIO" });
    }
  };
  let denied = 0;
  const deniedPartitions = new Set(), grants = new Map(), cleared = new Map();
  // 只给预先列出的分区装入独立的正证。物理停建件丢失、未知实例或清后无决定都不能按路径猜测授权。
  function initial(owner) {
    const p=i.paths(owner);
    const mode = ordinary===true || ordinary===owner.db.id ? "ordinary":"managed";
    assert(!grants.has(p.id) && !files.has(p.stop));
    if(mode==="managed")files.set(p.stop,"found-v1");
    grants.set(p.id,{mode,marker:files.get(p.stop),root:owner.root,id:owner.db.id});
  }
  const hooks = { arm(stage) { fail = stage; } };
  const fs = {
    constants: { O_RDWR: 2, O_NOFOLLOW: 256 },
    realpathSync: (p) => p,
    lstatSync(p, options) {
      if (!files.has(p) && !options)
        throw Object.assign(Error(), { code: "ENOENT" });
      return files.has(p)
        ? {
            isFile: () => !hooks.symlink?.(p) && files.get(p) !== null,
            isDirectory: () => files.get(p) === null,
            uid: hooks.uid?.(p) ?? 501,
            mode: hooks.mode?.(p) ?? (files.get(p) === null ? 448 : 384),
            nlink: hooks.links?.(p) ?? 1,
            size: files.get(p)?.length ?? 0,
          }
        : undefined;
    },
    readFileSync: (p) => files.get(p),
    writeFileSync(p, x) {
      if (hooks.deny?.(p, x)) throw Error("EIO");
      if (
        fail === "all" ||
        (fail === "primary" && p.includes("/paused-") && x === "clearing")
      ) {
        denied++;
        throw Object.assign(Error("EIO"), { code: "EIO" });
      }
      if (hooks.write) hooks.write(p, x);
      files.set(p, x);
      fault("file");
    },
    renameSync(p, q) {
      fault("rename");
      files.set(q, files.get(p));
      files.delete(p);
      fault("after");
    },
    openSync: () => 3,
    fsyncSync: () => fault("dir"),
    closeSync() {},
    unlinkSync(p) {
      hooks.unlink?.(p);
      if (!files.has(p)) throw Object.assign(Error(), { code: "ENOENT" });
      calls.push(p);
      files.delete(p);
    },
    mkdirSync(p) {
      files.set(p, null);
    },
  };
  // 内存 Worker 同样须区分请求退场、关库和 exit，不能按发出请求就直接清槽。
  class Worker {
    constructor({ retire, epoch, cache }) {
      this.cache = cache;
      this.epoch = epoch;
      this.exits = [];
      Atomics.waitAsync(retire, 0, 0).value.then(async () => {
        if (hooks.exit) await hooks.exit();
        if (Atomics.load(retire, 0) !== 1) return;
        Atomics.store(retire, 1, 1);
        Atomics.notify(retire, 1);
        closed++;
        for (const cb of this.exits) cb(0);
      });
    }
    once(name, cb) {
      assert.equal(name, "exit");
      this.exits.push(cb);
    }
    on(k, f) {
      this[k] = f;
    }
    postMessage({ id, nonce, q, validate, ticket, files: list, generation }) {
      if (ticket && list) {
        this.ticket = ticket;
        const { dir } = this.guard;
        Buffer.from(hash([this.guard.owned(dir, true), this.guard.owned(this.cache)]), "hex")
          .copy(Buffer.from(this.epoch.buffer, 12));
        Atomics.store(this.epoch, 2, 1);
        Atomics.add(ticket.choices, 0, 1);
        // 维护只答当代，不能把命中载荷当成维护成功。
        assert.equal(generation, Atomics.load(this.epoch, 0));
        queueMicrotask(() => this.message({ id, result: { generation } }));
        return;
      }
      if (!id) return;
      const t = this.ticket, key = validate ?? "k";
      const proof = { id, nonce, request: hash([id, nonce, q, validate]),
        partition: t.partition, generation: Atomics.load(this.epoch, 0),
        revision: this.guard.local.revision(), image: this.guard.cacheStamp(this.cache),
        serial: Atomics.load(t.choices, 0), progress: new Int32Array(new SharedArrayBuffer(4)),
        sources: [{ key, read: new Int32Array(new SharedArrayBuffer(4)) }] };
      queueMicrotask(() => this.message({ id, proof,
        result: { hits: [{ key, id: 1, docId: 1 }], errors: [], done: 1, total: 1, valid: true } }));
    }
    terminate() {
      closed++;
      return Promise.resolve();
    }
  }
  const hash = require("../chunks").hash;
  function fresh() {
    let index, lease, block, token, gate, inventory, receipt;
    const actions = require("../rebuild-action.cjs");
    const owner = Symbol(), publisher = Symbol();
    function facts(scope) {
      assert(valid(scope) && guard.local.route(scope) === "cleared");
      const p = index.paths(index.lib);
      assert(!index.live && !index.closing && files.get(p.stop) === "paused");
      return { ...scope, currentId: scope.library, entity: guard.owned(scope.root), lineage: p.id,
        rev: index.lib.db.rev, manifest: scope.digest, session: index.lib.secret,
        registration: scope.digest, cache: guard.owned(p.dir), access: scope.library,
        localReaders: [scope.profile], stop: { value: "paused", entity: guard.owned(p.stop) },
        blocks: Object.fromEntries(["question","clear","cancel","quarantine","handoff","conflict","oldRoots"].map(k=>[k,null])) };
    }
    const valid = scope => index.lib && scope.profile===index.profile && scope.root===index.lib.root &&
      scope.library===index.lib.db.id && scope.session === index.publicationSession &&
      scope.session?.(index.lib) && scope.partition === index.paths(index.lib).id &&
      scope.digest === hash(index.lib.db);
    const guard = {
      orderTurn: require("../guard").orderTurn,
      orderBusy: () => false, bindingFailed() {}, bindingScope() {},
      watchOrderFailure: (fail, scope, healthy) => healthy(),
      manifest: (root, digest) => root === index.lib.root && digest === hash(index.lib.db),
      spawnIndex(data) {
        assert(data.registered && data.lease === lease.lease && data.epoch === lease.epoch);
        const worker = new Worker(data);
        worker.guard = this;
        this.dir = lease.dir;
        return worker;
      },
      watchIndex(profile, worker) {
        assert(profile === index.profile && worker === lease.worker);
        return new Int32Array(new SharedArrayBuffer(12));
      },
      indexBinding(profile, lib, digest, gate) {
        assert(profile === index.profile && lib === lease.owner && gate === lease.gate);
        return { digest, gate, partition: index.paths(lib).id };
      },
      indexCurrent(profile, root, t) {
        return profile === index.profile && root === index.lib.root &&
          this.manifest(root, t.digest) && t.gate === lease?.gate && !t.gate[0];
      },
      cacheStamp(p) { return hash([this.owned(p), files.get(p)]); },
      review(owner, receipt, keys) {
        if (owner !== lease?.owner || receipt.connection !== lease) return null;
        return new Set([...keys].filter(k => !receipt.proof.sources.some(s => s.key === k)));
      },
      local: {
        route(scope) {
          if (!valid(scope)) return;
          const state = index.stopState(index.lib);
          const p=index.paths(index.lib), grant=grants.get(p.id);
          if(state==="paused" && cleared.get(p.id)===guard.owned(p.stop) && !grant)return "cleared";
          if(grant?.id===scope.library && grant.root===scope.root && grant.marker===files.get(p.stop) &&
             (state??undefined)===grant.marker && !deniedPartitions.has(p.id))return grant.mode;
        },
        prepareAction(scope) {
          const mode = this.route(scope);
          if (mode === "managed") return { mode };
          const start = facts(scope);
          return { mode, proof: actions.basis(scope, owner, publisher, start, start.stop.entity, 1) };
        },
        record(scope, intent) {
          if (intent.kind === "rebuild") {
            const source = actions.provider(scope);
            const decision = source.take(source.claim(intent));
            actions.recheck(decision, owner, publisher, facts(scope));
            assert.equal(decision.notice, "338/e5175");
            grants.set(scope.partition,{id:scope.library,root:scope.root,marker:"paused",mode:"managed",decision});
            deniedPartitions.delete(scope.partition);
            if (block === scope.partition) block = undefined;
          } else if (intent.kind === "cleared") {
            assert(receipt && intent.marker === receipt.marker && intent.previous === token.request);
          } else {
            assert(token && token.token === intent.token && token.request === intent.request);
            index.checkQuestion(index.lib, intent.token);
          }
        },
        use(scope, run) {
          const mode=this.route(scope);
          if(block===scope.partition || !["ordinary","managed"].includes(mode))return;
          return run(mode);
        },
        revision: () => index.lib.db.rev,
        item(scope, ref, purpose, run) {
          if (!valid(scope) || purpose !== "retain" || !ref.result || ref.key !== "k") return false;
          run();
          return true;
        },
      },
      bytes(root, file) {
        assert(root === index.lib.root && index.lib.db.items.some(r => r.files.includes(file)));
        return Buffer.from(files.get(lease.cache));
      },
      block(scope, intent) {
        assert(valid(scope) && intent.current() && intent.token.created);
        index.checkQuestion(index.lib, intent.token);
        block = scope.partition;
        deniedPartitions.add(block);
        grants.delete(block);
        token = intent;
        hooks.confirmed = intent.token;
      },
    };
    function manage(target, owner, op, { live } = {}) {
      assert(target === index && owner === index.lib);
      if (op === "start") { assert(!lease && live.owner === owner); lease = live; return; }
      if (op === "retire") { assert(live === lease && live.exited); lease = null; return; }
      if (op === "next") return { phase: "open", stage: block ? "block" : "birth" };
      if (op === "create" && live === lease) {
        if (!files.has(live.dir)) fs.mkdirSync(live.dir);
        if (!files.has(live.cache)) files.set(live.cache,"old");
        return guard.owned(live.cache);
      }
      const { cleaning, command, args } = arguments[3];
      assert(!lease && !index.live && !index.closing && cleaning.created && token?.token === cleaning);
      assert.equal(command, token.kind === "clear" ? "clearIndex" : "pauseIndex");
      const p = index.paths(owner);
      if (op === "drain") {
        const stage = p.stop + ".tmp";
        fs.writeFileSync(stage,"clearing",{ mode:384, flush:true });
        fs.renameSync(stage,p.stop);
        guard.flush(index.profile);
        return gate = { origin:token.request, fence:cleaning.identity };
      }
      // 只登记本夹具创建的内容库，未知件不在清册内。
      if (op === "capture" && gate) {
        assert.equal(files.get(p.stop),"clearing");
        assert.equal(files.get(p.cache),"old");
        assert.deepEqual([...files.keys()].filter(k=>k.startsWith(p.dir+"/")),[p.cache]);
        return inventory = { items:[{ kind:"cache", key:guard.owned(p.cache) }],
          inventoryDigest:guard.cacheStamp(p.cache) };
      }
      if (op === "remove" && inventory) {
        assert.equal(guard.cacheStamp(p.cache),inventory.inventoryDigest);
        fs.unlinkSync(p.cache);
        return {remaining:0};
      }
      if (op === "complete" && inventory && !files.has(p.cache)) {
        fs.writeFileSync(p.stop,"paused",{ mode:384, flush:true });
        guard.flush(index.profile);
        cleared.set(p.id,guard.owned(p.stop));
        return receipt = { ...gate, inventoryDigest:inventory.inventoryDigest, marker:guard.owned(p.stop) };
      }
      if (op === "verify" && receipt && args[0] === receipt)
        return !files.has(p.cache) && files.get(p.stop) === "paused" && guard.owned(p.stop) === receipt.marker;
      throw Error("缺少经核实的独立清册 " + op);
    }
    const { ContentIndex } = load("content.js", {
      "node:fs": fs,
      "node:worker_threads": { Worker },
      "./chunks": {
        environmentFor: require("../chunks").environmentFor, officeVersion: require("../chunks").officeVersion,
        hash: (v) =>
          require("node:crypto")
            .createHash("sha256")
            .update(JSON.stringify(v))
            .digest("hex"),
      },
      "./guard": Object.assign(guard, {
        clean() {},
        flush: (dir) => {
          hooks.flush?.(dir);
          fault("dir");
        },
        owned: (p) =>
          p.replace("cancel.pending", "guard.pending") +
          (hooks.identity?.(p) ?? 1),
        publishRequest(dir, tmp, kind = "clear") {
          hooks.publish?.();
          const to = join(dir, kind + ".pending");
          if (files.has(to)) throw Error("EEXIST");
          fs.renameSync(tmp, to);
          hooks.published?.();
        },
      }),
    });
    index = new ContentIndex("/private");
    index.installPublisher(() => {}, manage);
    index.lib = lib;
    const session = owner => owner === index.lib && index.publicationSession === session &&
      (owner === lib || owner.root === "/B" && owner.db.id === "B");
    index.publicationSession = session;
    return { index, guard };
  }
  const { index: i, guard } = fresh(),
    p = i.paths(lib);
  files.set("/private", null);
  files.set(p.dir, null);
  files.set(p.cache, "old");
  initial(lib);
  initial({root:"/B",db:{id:"B"}});
  return {
    i,
    p,
    files,
    calls,
    lib,
    closed: () => closed,
    hooks,
    denied: () => denied,
    recover: () => {
      fail = null;
    },
    // 冷启模型不能沿用主进程模块内的撤权集合。
    guard, again: () => fresh().index,
    priorClear(owner){
      const q=i.paths(owner);
      assert(files.get(q.dir)===null && !files.has(q.cache));
      grants.delete(q.id);
      files.set(q.stop,"paused");
      cleared.set(q.id,guard.owned(q.stop));
    },
    activate(owner) {
      assert(!i.live && !i.closing && i.lib === owner && owner.root === "/B" && owner.db.id === "B");
      const session = key => key===owner && i.lib===key && i.publicationSession===session;
      i.publicationSession=session;
    },
  };
}
for (const stage of ["file", "rename", "after", "dir"])
  test("清空持久化失败禁读 " + stage, async () => {
    const { i, p, lib, files, calls, closed, again, hooks, guard } = fixture();
    i.sync(lib);
    assert.equal((await i.query("old")).hits.length, 1);
    const token = i.prepareClear(lib);
    guard.block(i.localScope(lib), {kind:"clear",token,current:()=>true,request:"clear"});
    hooks.arm(stage);
    const queued = i.query("old"),
      late = i.excerpt("k", 20, new AbortController().signal);
    await assert.rejects(i.stop(lib, true, token), /EIO/);
    i.sync(lib);
    const first = await queued;
    const status = await i.query("old");
    console.log({
      stage,
      late: first.hits.length,
      current: status.hits.length,
      worker: !!i.worker,
      stop: files.get(p.stop),
      closed: closed(),
    });
    assert.equal(first.hits.length, 0);
    assert(!(await late).text);
    assert.equal(closed(), 1);
    assert.equal((await i.query("old")).hits.length, 0);
    assert.equal(await i.validate("k"), false);
    assert(!(await i.excerpt("k", 20, new AbortController().signal)).text);
    assert(!calls.includes(p.cache) && files.has(p.cache));
    assert((await i.query("")).residual);
    assert.equal(i.sync(lib, "rebuild"), false);
    assert(i.blocked(lib));
    const cold = again();
    assert.equal(files.get(p.stop), stage==="after" ? "clearing" : "found-v1");
    if (stage === "after") await assert.rejects(cold.resume(lib), /未核实/);
    else await cold.resume(lib);
    cold.sync(lib);
    assert(!cold.worker);
    assert(files.has(p.cache));
    assert.equal(cold.sync(lib,"rebuild"),false);
    await assert.rejects(i.stop(lib,true), /授权|待确认/);
    assert(files.has(p.cache));
  });
test("只续清可信登记分区并保留未知件", async () => {
  const { i, p, lib, files, again } = fixture();
  files.set(p.cache+"-journal","old");
  files.set(p.cache+"-unknown","keep");
  files.set(p.stop, "clearing");
  await assert.rejects(i.resume(lib), /未核实/);
  assert.equal(files.get(p.stop),"clearing");
  assert(files.has(p.cache) && files.has(p.cache+"-journal"));
  assert.equal(files.get(p.cache+"-unknown"),"keep");
  for (let n = 0; n < 2; n++) {
    const c = again();
    await assert.rejects(c.resume(lib),/未核实/);
    c.sync(lib);
    assert(files.has(p.cache) && files.has(p.cache+"-journal") && files.get(p.cache+"-unknown")==="keep");
    assert(!c.worker);
  }
});
test("未知意图不得覆盖、删除或重建", async () => {
  const { i, p, lib, files } = fixture();
  files.set(p.stop, "foreign");
  await assert.rejects(i.resume(lib));
  await assert.rejects(i.stop(lib, true));
  assert.equal(files.get(p.stop), "foreign");
  assert(files.has(p.cache));
  assert.equal(i.sync(lib, "rebuild"), false);
    assert(i.blocked(lib));
});
test("删改事务提交后优化、回收，失败不清偿，重启先补做", () => {
  const calls = [];
  let debt = 0,
    full = true;
  class DB {
    isTransaction = false;
    close() {}
    exec(sql) {
      calls.push(sql);
      if (sql.startsWith("BEGIN")) this.isTransaction = true;
      if (sql === "COMMIT" || sql === "ROLLBACK") this.isTransaction = false;
      if (sql.startsWith("PRAGMA application_id="))
        debt = Number(sql.split("=")[1]);
      if (sql === "VACUUM" && full) throw Error("FULL");
    }
    prepare(sql) {
      return {
        get: () => ({ application_id: debt, timeout: 0 }),
        all: () => sql === "SELECT * FROM files" ? [...rows.values()] : [],
        run: key => {
          if (sql === "DELETE FROM files WHERE key=?") rows.delete(key);
          calls.push(sql);
        },
      };
    }
  }
  // 启动会从库内恢复选择，不能只在 JS 映射里种一条随后即被清空的旧记录。
  const rows = new Map(), chunk = require("../chunks");
  let seat, lock;
  const mocks = {
    "node:fs": { existsSync: () => true, statSync: () => ({ size: 0 }),
      lstatSync: p => p === "/A/library.json" ? { dev: 1n, ino: 2n } : undefined },
    "node:worker_threads": {
      parentPort: { on() {}, once() {}, ref() {}, close() {} },
      workerData: { cache: "/x/index-x/content.sqlite", cacheId: "cache", root: "/A", partition: "x", registered: true,
        epoch: new Int32Array(new SharedArrayBuffer(44)),
        cancelParse: new Int32Array(new SharedArrayBuffer(4)),
        retire: new Int32Array(new SharedArrayBuffer(8)) },
    },
    "node:sqlite": { DatabaseSync: DB },
    "./read-text": {},
    "./guard": {
      orderBusy:()=>false,
      watchWorkerOrderFailure(fail){assert.equal(typeof fail,"function");return true;},
      bindWorker(owner, proof) { assert(owner && Object.isFrozen(proof)); },
      manifest: (p, h) => p === "/A" && h === seat.digest,
      indexCurrent: (p, root, t) => t === seat && root === "/A" && p === "/x",
      sameRegistration(p, root, t) { return this.indexCurrent(p, root, t); },
      owned: (path, dir) => dir ? "folder" : "cache",
      completeList: (p, h, list) => p === "/A" && h === seat.digest && !list.length,
      requireOrder(p) { assert.equal(p, "/x"); },
      publicationOrder(p) {
        assert(!lock && p === "/x");
        return lock = () => { assert(lock); lock = null; };
      },
      local: {
        use(scope, run) { assert.equal(scope.ticket, seat); return run("managed"); },
        during(leave, run) { assert.equal(leave, lock); return run(); },
      },
      publishIndex(t, fn) { assert(t === seat && !t.invalid && t.gate[1] === 1); return fn(); },
      failPublication() { seat.invalid = true; },
    },
    "./ai-content": {},
    "./chunks": chunk,
  };
  function open() {
    const slots = n => new Int32Array(new SharedArrayBuffer(n * 4));
    const library="one",partition=require("../records.cjs").part("/A",library);
    seat = { digest: chunk.hash([]), gate: slots(3), partition, library, rev:1, row:chunk.hash([library,1]), choices: slots(1),
      dispute: new Uint8Array(new SharedArrayBuffer(33)) };
    const data = mocks["node:worker_threads"].workerData;
    data.partition=partition;
    data.cache="/x/index-"+partition+"/content.sqlite";
    data.epoch = slots(11); data.epoch[0] = 1; data.retire = slots(2);data.cancelParse=slots(1);
    // 新线程收票后才进入第一次维护。重开的补偿同样只能在该入口触发。
    const api = load("index-worker.js", mocks,
      "\nmodule.exports={records,reconcile,receive};");
    api.receive({ticket:seat,files:[],digest:seat.digest,generation:1});
    assert(seat.choices[0]>0 && !seat.invalid && data.epoch[2]===1);
    return api;
  }
  const x = open();
  x.records.set("old", { stamp: "1" });
  rows.set("old", { key: "old", ...x.records.get("old") });
  assert.throws(() => x.reconcile([], false, false, 1), /FULL/);
  assert(debt);
  full = false;
  open();
  assert.equal(debt, 0);
  assert.equal(calls.filter((x) => x === "VACUUM").length, 2);
  assert(
    calls.indexOf("COMMIT") <
      calls.indexOf("INSERT INTO search(search) VALUES('optimize')"),
  );
});
test("停建再重建不得恢复旧载荷的发送权", async () => {
  const { prepareAttachments } = load("ai-content.js", {
    "node:fs/promises": {},
    "node:os": {},
    "./read-text": {},
    "./model-cli": {
      check(ok, message) {
        if (!ok) throw Error(message);
      },
      ModelError: Error,
    },
  });
  const index = {
    generation: 1,
    excerpt: async () => ({ text: "旧摘录", body: true }),
    validate: async () => true,
  };
  const lib = {
    db: { id: "A", rev: 1, items: [{ id: 1, files: [{ key: "K" }] }] },
  };
  require("./phase2.cjs").receipts(index, lib.db.items[0].files);
  const prep = () =>
    prepareAttachments(
      lib,
      index,
      new Map(),
      { library: "A", rev: 1, itemId: 1, files: [{ key: "K" }] },
      new AbortController().signal,
    );
  const old = await prep();
  index.generation++;
  await assert.rejects(old.revalidate(), /失效/);
  await (await prep()).revalidate();
});
test("关库未返回不能重建或删除", async () => {
  const { i, p, lib, files, hooks, guard } = fixture();
  assert(await i.sync(lib));
  const token=i.prepareClear(lib), exit=Promise.withResolvers(),waiting=Promise.withResolvers();
  guard.block(i.localScope(lib),{token,current:()=>true,kind:"clear",request:"clear"});
  let finish;
  hooks.exit=()=>{waiting.resolve(); return exit.promise};
  finish=exit.resolve;
  const stopping = i.stop(lib,true,token);
  // 旧用例在同步断言之后才等待异步失败。提前订阅同一个 Promise，防止错误跨案。
  stopping.catch(() => {});
  await waiting.promise;
  assert(i.stopping && files.has(p.question) && files.get(p.stop)==="found-v1");
  assert(files.has(p.cache));
  await assert.rejects(i.stop(lib, true, token), /正在清理/);
  assert.equal(i.sync(lib, "rebuild"), false);
    assert(i.blocked(lib));
  assert(!(await i.query("old")).hits.length);
  finish();
  await stopping;
  assert(!files.has(p.cache));
  assert.equal(files.get(p.stop),"paused");
  assert.deepEqual([...files.keys()].filter(k=>k.startsWith(p.dir+"/")),[]);
});

test("两次正式标记均写失败，重开不复用旧代，恢复写入后续清并保持停建", async () => {
  const t=fixture("primary"), { i,p,lib,files,again,denied,recover }=t;
  assert(await i.sync(lib));
  assert.equal((await i.query("old")).hits.length,1);
  const token=i.prepareClear(lib);
  t.guard.block(i.localScope(lib),{token,current:()=>true,kind:"clear",request:"clear"});
  await assert.rejects(i.stop(lib,true,token),/未完成/);
  await assert.rejects(i.stop(lib,true,token),/未完成/);
  assert.equal(denied(),1);
  assert(i.needsHandoff(lib) && files.get(p.stop)==="found-v1" && files.has(p.cache));
  assert.throws(()=>i.handoff(lib,token),/待确认/);
  // 第二次使用同一令牌已在写前被阻断。另取独立本代，覆盖正式改名后失败以及重开提示。
  const cut=fixture(), q=cut.i.prepareClear(cut.lib);
  cut.guard.block(cut.i.localScope(cut.lib),{token:q,current:()=>true,kind:"clear",request:"clear"});
  cut.hooks.arm("after");
  await assert.rejects(cut.i.stop(cut.lib,true,q),/EIO/);
  assert.equal(cut.files.get(cut.p.stop),"clearing");
  // 未获同代完成凭据，不能拿冷开当成重做删除。
  const other = { root: "/B", db: { ...lib.db, id: "B" } };
  for (let n = 0; n < 2; n++) {
    const cold = again();
    await cold.resume(lib);
    cold.sync(lib);
    const result=await cold.query("old");
    assert(!result.hits.length && result.paused);
    const after=cut.again();
    await assert.rejects(after.resume(cut.lib),/清理未核实/);
    const r=await after.query("old");
    assert(!r.hits.length && r.paused && r.residual && !after.worker);
    assert(cut.files.has(cut.p.cache));
    assert(!cold.worker && cold.blocked(lib));
    assert.equal(await cold.validate("k"),false);
    assert(!(await cold.excerpt("k",10,new AbortController().signal)).text);
    assert.equal(cold.sync(lib,"rebuild"),false);
    assert(files.has(p.cache));
    await cold.resume(other);
    assert(await cold.sync(other));
    assert(cold.worker && !cold.blocked(other));
    await cold.close();
  }
  recover();
  assert.throws(()=>i.handoff(lib,token),/待确认/);
  assert(files.has(p.cache));
  await assert.rejects(i.stop(lib,true),/授权/);
  assert(i.blocked(lib));
  for(let n=0;n<2;n++){
    const cold=again();
    await cold.resume(lib);
    await cold.sync(lib);
    assert(!cold.worker && cold.blocked(lib) && files.has(p.cache));
    assert.equal(cold.sync(lib,"rebuild"),false);
  }
  // 对照已核清的完整决定及重启沿革，不能在争议现场伪造恢复。
  const ok=fixture(), c=channel(ok);
  assert.equal((await c.call("clearIndex")).data,true);
  for(let n=0;n<2;n++){
    const cold=ok.again();
    await cold.resume(ok.lib);
    await cold.sync(ok.lib);
    assert(!cold.worker && cold.blocked(ok.lib) && !ok.files.has(ok.p.cache));
    assert.equal(ok.files.get(ok.p.stop),"paused");
  }
  assert.equal((await c.rebuild()).data,true);
  assert(ok.i.worker && ok.i.maintained);
  await ok.i.close();
  const fresh=ok.again();
  await fresh.resume(ok.lib);
  assert(await fresh.sync(ok.lib));
  assert(fresh.worker && fresh.maintained);
  await fresh.close();
});
test("正式标记与独立请求均不可写时只保证本进程禁读", async () => {
  const { i, p, lib, files, again } = fixture("all");
  i.sync(lib);
  assert.throws(()=>i.prepareClear(lib),/EIO/);
  await assert.rejects(i.stop(lib,true),/无本代清理授权/);
  assert(i.blocked(lib) && files.has(p.cache) && files.get(p.stop)==="found-v1");
  const cold = again();
  assert.equal(cold.stopState(lib),"found-v1");
  const plain=fixture("all",true);
  assert.throws(()=>plain.i.prepareClear(plain.lib),/EIO/);
  await assert.rejects(plain.i.stop(plain.lib,true),/无本代清理授权/);
  assert(plain.i.blocked(plain.lib) && plain.files.has(plain.p.cache));
  assert.equal(plain.again().stopState(plain.lib),null);
});
test("没有清空请求的正常重启仍可索引", async () => {
  const { lib, again } = fixture();
  const cold = again();
  await cold.resume(lib);
  cold.sync(lib);
  assert.equal((await cold.query("old")).hits.length, 1);
});

async function interrupted(t) {
  const {i,lib,guard,p,files}=t;
  const token=i.prepareClear(lib);
  guard.block(i.localScope(lib),{token,current:()=>true,kind:"clear",request:"clear"});
  await i.close();
  const original=i.close;
  i.close=async()=>{throw Error("关库回执中断")};
  try { await assert.rejects(i.stop(lib,true,token),/关库回执中断/); }
  finally { i.close=original; }
  assert(files.has(p.cache) && files.has(p.question) && i.needsHandoff(lib));
  return ()=>i.handoff(lib,token);
}
test("补写请求只表明待清理，不能越过正式意图失败直接删除或恢复旧授权", async () => {
  const t=fixture("primary"), { i, lib, p, files, recover, again } = t;
  i.sync(lib);
  const stale = i.excerpt("k", 10, new AbortController().signal);
  const send=await interrupted(t);
  send();
  assert(!(await stale).text);
  assert(files.has(p.request) && files.has(p.cache) && files.get(p.stop)==="found-v1");
  const early = again();
  early.sync(lib);
  assert(!early.worker && early.blocked(lib));
  recover();
  await assert.rejects(i.stop(lib,true),/授权/);
  assert(files.has(p.request) && files.has(p.cache));
  const cold = again();
  await assert.rejects(cold.resume(lib),/未核实/);
  cold.sync(lib);
  assert(!cold.worker && cold.blocked(lib));
});
test("请求归属不符时保留现场且不允许重建", async () => {
  const t=fixture("primary"),{i,p,files,lib,again}=t;
  i.sync(lib);
  (await interrupted(t))();
  const other = { ...lib, root: "/B" },
    b = i.paths(other);
  files.set(b.dir, null);
  files.set(b.cache, "other");
  files.set(b.request, files.get(p.request));
  const cold = again();
  await assert.rejects(cold.resume(other), /归属/);
  cold.sync(other);
  assert(!cold.worker && cold.blocked(other));
  assert.equal(cold.sync(other, "rebuild"), undefined);
  assert(cold.blocked(other));
  assert.equal(files.get(b.cache), "other");
  assert.equal(files.get(b.request), files.get(p.request));
});

test("无正式标记时即使首次重开已恢复写入，也要先续清再停建", async () => {
  const t=fixture("primary"),{i,p,files,lib,recover,again}=t;
  i.sync(lib);
  (await interrupted(t))();
  files.set(p.cache+"-unknown","keep");
  recover();
  for (let n = 0; n < 2; n++) {
    const cold = again();
    await assert.rejects(cold.resume(lib),/未核实/);
    cold.sync(lib);
    const r = await cold.query("old");
    assert.equal(r.hits.length, 0);
    assert(
      r.paused && !cold.worker && files.has(p.cache) && files.has(p.request),
    );
    assert(files.get(p.stop)==="found-v1");
    assert.equal(files.get(p.cache + "-unknown"), "keep");
  }
});

for (const cut of [
  "empty",
  "short",
  "file-sync",
  "collision",
  "before",
  "after",
  "dir-sync",
]) {
  test("补写独占发布 " + cut, async () => {
    const t=fixture("primary"),{i,p,lib,files,hooks,recover,again}=t;
    const send=await interrupted(t);
    hooks.write = (path, data) => {
      if (["empty", "short", "file-sync"].includes(cut)) {
        files.set(
          path,
          cut === "empty" ? "" : cut === "short" ? data.slice(0, 5) : data,
        );
        throw Error("ENOSPC");
      }
      if (cut === "collision") files.set(p.request, "foreign");
    };
    hooks.publish = () => {
      if (cut === "before") throw Error("EIO");
    };
    hooks.published = () => {
      if (cut === "after") throw Error("EIO");
    };
    hooks.flush = (d) => {
      if (cut === "dir-sync" && d === p.dir) throw Error("EIO");
    };
    assert.throws(send,/人工核对/);
    assert(files.has(p.cache) && files.get(p.stop)==="found-v1");
    if (cut === "collision") {
      assert.equal(files.get(p.request), "foreign");
      return;
    }
    if (["after", "dir-sync"].includes(cut))
      assert.equal(files.get(p.request), "clearing:" + p.id);
    else assert(!files.has(p.request));
    recover();
    for (const k of Object.keys(hooks)) delete hooks[k];
    send();
    assert(files.has(p.cache) && files.has(p.request));
    const cold=again();
    await assert.rejects(cold.resume(lib),/未核实/);
    cold.sync(lib);
    assert(!cold.worker && cold.blocked(lib));
  });
}
for (const invalid of [
  "mode",
  "links",
  "empty",
  "short",
  "directory",
  "uid",
  "symlink",
]) {
  test("不接管未知清理请求 " + invalid, async () => {
    const { i, p, lib, files, hooks } = fixture();
    files.set(
      p.request,
      invalid === "directory"
        ? null
        : invalid === "empty"
          ? ""
          : invalid === "short"
            ? "clear"
            : "clearing:" + p.id,
    );
    if (invalid === "uid") hooks.uid = (x) => (x === p.request ? 502 : 501);
    if (invalid === "symlink") hooks.symlink = (x) => x === p.request;
    if (invalid === "mode") hooks.mode = (x) => (x === p.request ? 448 : 384);
    if (invalid === "links") hooks.links = (x) => (x === p.request ? 2 : 1);
    await assert.rejects(i.resume(lib), /人工核对.*clear.pending/);
    assert.throws(()=>i.prepareClear(lib),/人工核对.*clear.pending/);
    await assert.rejects(i.stop(lib, true), /无本代清理授权/);
    assert(i.blocked(lib));
    assert(files.has(p.request) && files.has(p.cache));
  });
}

test("独占发布只接受同分区临时件并复核落点身份", () => {
  const dir = "/private/index-" + "a".repeat(64),
    name = "clear-" + require("node:crypto").randomUUID() + ".tmp",
    tmp = join(dir, name);
  let calls = 0,
    swapped = false;
  const g = load("guard.js", {
    "./chunks": {},
    "node:fs": {
      lstatSync: (p) => ({
        dev: 1n,
        ino: p === dir ? 2n : swapped && p.endsWith(".pending") ? 4n : 3n,
        birthtimeNs: 5n,
        mode: 384n,
        nlink: 1n,
        uid: 501n,
        isFile: () => p !== dir,
        isDirectory: () => p === dir,
      }),
    },
    "node:child_process": {
      execFileSync: (tool, args) => {
        calls++;
        assert.equal(tool, "/app/dist/publish");
        assert.equal(
          Array.from(args).join("|"),
          ["clear-request", dir, "1:2:5", name, "1:3:5"].join("|"),
        );
      },
    },
  });
  assert.throws(() => g.publishRequest(dir, "/else/" + name));
  g.publishRequest(dir, tmp);
  swapped = true;
  assert.throws(() => g.publishRequest(dir, tmp));
  assert.equal(calls, 2);
});

// 直接取主进程的授权判断，避免仅凭查询无命中推断预览和模型也已停用。
test("双拒后主进程拒绝预览与按次勾选，重试并显式重建才恢复", async () => {
  const t=fixture(), { i, lib, recover, guard: reader }=t;
  const source = readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const sender = { mainFrame: {} },
    event = { sender, senderFrame: sender.mainFrame };
  let suggest,
    reads = 0,
    runs = 0;
  const context = {
    lib,
    content: i,
    win: { webContents: sender },
    accessToken: "t",
    hash: () => "synthetic",
    ensure: (ok, message) => {
      if (!ok) throw Error(message);
    },
    guard: {
      manifest: () => true,
      bytes: () => {
        reads++;
        return Buffer.from("old");
      },
    },
    ipcMain: {
      handle: (k, f) => {
        assert.equal(k, "models");
        suggest = f;
      },
    },
    models: { run: async () => ++runs },
    ModelError: Error,
  };
  vm.runInNewContext(
    source.slice(
      source.indexOf("function activeFile("),
      source.indexOf('ipcMain.on("cancelMigration"'),
    ),
    context,
  );
  lib.db.items = [{ id: 1, files: [{ key: "k", name: "doc.txt" }] }];
  reader.bytes = context.guard.bytes;
  const preview = () =>
    // 预览已迁到经过窗口末检的入口。不能再让已移除的 dispatch 分支触发默认写操作。
    channel({ i, lib, guard: {} }).call("preview", { key: "k", token: "t", rev: 1 })
      .then(r => { if (r.error) throw Error(r.error); return r.data; });
  const send = () => suggest(event, "suggest", { includeText: true }, "t");
  i.sync(lib);
  assert.equal(await preview(), "old");
  assert.match((await send()).error,/停用/);
  const selection=fixture(undefined,true);
  channel(selection);
  context.content=selection.i;
  context.lib=selection.lib;
  assert.equal((await send()).data, 1);
  const ask=selection.i.prepareClear(selection.lib);
  selection.guard.block(selection.i.localScope(selection.lib),{kind:"clear",token:ask,current:()=>true,request:"clear"});
  selection.hooks.arm("all");
  await assert.rejects(selection.i.stop(selection.lib,true,ask),/未完成/);
  assert.match((await send()).error,/停用/);
  context.content=i;
  context.lib=lib;
  const c=channel(t);
  reader.bytes = context.guard.bytes;
  const token=i.prepareClear(lib);
  t.hooks.arm("all");
  reader.block(i.localScope(lib),{kind:"clear",token,current:()=>true,request:"clear"});
  await assert.rejects(i.stop(lib,true,token),/未完成/);
  for (const retry of [false,true]) {
    if (retry) {
      recover();
      await assert.rejects(i.stop(lib,true),/无本代清理授权/);
      assert(t.files.has(t.p.cache));
    }
    i.sync(lib);
    await assert.rejects(preview(), /停用/);
    assert.match((await send()).error, /停用/);
    await assert.rejects(
      i.temporary(lib, "doc.txt", Buffer.alloc(0), () => assert.fail()),
      /失效/,
    );
    assert.equal(reads, 1);
    assert.equal(runs, 1);
  }
  assert.equal(i.sync(lib, "rebuild"),false);
  await assert.rejects(preview(), /停用/);
  const positive=fixture(), yes=channel(positive);
  assert.equal((await yes.call("clearIndex")).data,true);
  assert(positive.i.blocked(positive.lib));
  assert.equal((await yes.rebuild()).data,true);
  context.content=positive.i;
  context.lib=positive.lib;
  assert.equal((await yes.call("preview",{key:"k",token:"t",rev:1})).data,"old");
  assert.equal(positive.i.stopState(positive.lib),"paused");
  assert.match((await send()).error,/停用/);
  assert.equal(runs,1);
  assert.equal((await suggest(event,"suggest",{includeText:false},"t")).data,2);
  await positive.i.close();
  await i.close();
});

// 只替换窗口和登记 I/O，让两个 IPC 入口与旧代访问判断都来自同一版主程序。
const channel=require("./channel.cjs");
async function access(t, c) {
  const { i, lib } = t;
  return [
    (await i.query("old")).hits.length,
    !!i.worker,
    await i.validate("k"),
    !!(await i.excerpt("k", 20, new AbortController().signal)).text,
    !!(await c.call("preview", { key: "k", token: "t", rev: 1 })).data,
    !!(await c.suggest()).data,
  ];
}
const deniedAccess = [0, false, false, false, false, false];
function restart(image) {
  const t = fixture();
  t.files.clear();
  for (const [k, v] of structuredClone(image)) t.files.set(k, v);
  return t;
}
async function refuseThree() {
  const t = fixture(),
    order = [];
  const close=t.i.close.bind(t.i);
  let cut = true;
  t.i.close=async()=>{ await close(); if(cut) { cut=false; throw Error("关闭回执中断"); } };
  const c = channel(t, async () => {
    t.files.set(t.p.cache+"-unknown","keep");
    t.hooks.deny = (p) => {
      order.push(p.includes("/paused-") ? "正式" : "备用");
      return true;
    };
    return true;
  });
  t.i.sync(t.lib);
  assert.deepEqual(await access(t, c), [1, true, true, false, true, false]);
  assert.match((await c.call("clearIndex")).error, /未完成/);
  assert.deepEqual(order, []);
  // 首次关库失败在写前退回，退出只能补交同一请求，连续拒写也不得删保护或消费旧代。
  for(let n=0;n<3;n++) {
    assert.throws(()=>t.i.handoff(t.lib,t.hooks.confirmed),/EIO/);
    assert(t.i.needsHandoff(t.lib) && t.files.has(t.p.question) && t.files.has(t.p.cache));
  }
  assert.deepEqual(order, ["备用","备用","备用"]);
  assert(t.files.has(t.p.question) && t.files.has(t.p.cache));
  assert(!t.files.has(t.p.request) && t.files.get(t.p.stop)==="found-v1");
  assert.deepEqual(await access(t, c), deniedAccess);
  return { t, c };
}
test("真实确认后三写均拒，直接中断的两次独立重载禁读且不得擅删", async () => {
  const { t } = await refuseThree();
  let image = structuredClone(t.files);
  const actual = [];
  for (let n = 0; n < 2; n++) {
    const r = restart(image),
      c = channel(r);
    await r.i.resume(r.lib);
    r.i.sync(r.lib);
    actual.push(await access(r, c));
    assert(r.files.has(r.p.cache));
    image = structuredClone(r.files);
  }
  assert.deepEqual(actual, [deniedAccess, deniedAccess]);
});

for (const cmd of ["pauseIndex", "clearIndex"]) {
  test(cmd + " 询问前先持久禁读，正常取消仅撤销本次保护", async () => {
    const t = fixture();
    t.i.sync(t.lib);
    let seen = 0;
    const c = channel(t, async () => {
      seen++;
      assert.equal(t.files.get(t.p.question), "question:" + t.p.id);
      assert(t.i.blocked(t.lib));
      assert(t.files.get(t.p.stop)==="found-v1" && !t.files.has(t.p.request));
      return false;
    });
    const late = t.i.query("old");
    assert.equal((await c.call(cmd)).data, false);
    await late;
    assert.equal(seen, 1);
    assert(!t.files.has(t.p.question) && t.files.has(t.p.cache));
    assert.equal((await t.i.query("old")).hits.length, 1);
  });
  test(cmd + " 预置失败不显示确认框也不接受清理", async () => {
    const t = fixture("all");
    const c = channel(t, async () => assert.fail());
    assert.match((await c.call(cmd)).error, /未受理/);
    assert(!t.files.has(t.p.question) && t.files.has(t.p.cache));
  });
}
test("弹窗中断只禁读，两次重载不删除不重建，明确取消才恢复", async () => {
  const t = fixture();
  let image;
  const c = channel(t, async () => {
    image = structuredClone(t.files);
    throw Error("cut");
  });
  assert.match((await c.call("clearIndex")).error, /cut/);
  await c.ctx.finishClears();
  assert.deepEqual(t.files, image);
  for (let n = 0; n < 2; n++) {
    const r = restart(image),
      d = channel(r);
    await r.i.resume(r.lib);
    r.i.sync(r.lib);
    const q = await r.i.query("");
    assert(q.awaiting && q.paused && q.residual.includes("待确认"));
    assert.deepEqual(await access(r, d), deniedAccess);
    assert.equal(r.i.sync(r.lib, "rebuild"), false);
    assert(r.i.blocked(r.lib));
    await assert.rejects(r.i.stop(r.lib, true), /待确认/);
    assert.deepEqual(r.files, image);
    if (n) {
      assert.equal((await d.call("cancelPending")).data, true);
      assert.equal((await r.i.query("old")).hits.length, 1);
    }
  }
});
test("待确认重开再次取消询问不能撤旧保护，重新确认后显式重建", async () => {
  const t = fixture();
  t.i.prepareClear(t.lib);
  const r = restart(t.files);
  let answer = false;
  const c = channel(r, async () => answer);
  assert.match((await c.call("clearIndex")).error, /先取消待确认/);
  assert.equal((await c.call("cancelPending")).data, false);
  assert(r.files.has(r.p.question));
  assert(r.files.has(r.p.cache));
  answer = true;
  assert.match((await c.call("clearIndex")).error, /先取消待确认/);
  assert.equal((await c.call("cancelPending")).data, true);
  assert(!r.files.has(r.p.question) && r.files.has(r.p.cache));
  assert.equal((await c.call("clearIndex")).data, true);
  assert(!r.files.has(r.p.question) && !r.files.has(r.p.cache));
  assert.equal(r.files.get(r.p.stop), "paused");
  assert.deepEqual(await access(r, c), deniedAccess);
  assert.match((await c.call("rebuildIndex")).error,/当前重建入口/);
  const accepted = await c.rebuild();
  assert.equal(accepted.data, true, accepted.error);
  assert.equal((await r.i.query("old")).hits.length, 1);
});
for (const failure of [
  "write",
  "foreign",
  "mode",
  "link",
  "parent",
  "flush",
  "cancel",
  "late-cancel",
  "swap",
]) {
  test("待确认异常保全 " + failure, async () => {
    const t = fixture(),
      { i, lib, p, files, hooks } = t;
    let offers = 0;
    const c = channel(t, async () => {
      offers++;
      if (failure === "cancel" || failure === "late-cancel") {
        let n = 0;
        hooks.flush = () => {
          if (++n === (failure === "cancel" ? 1 : 2)) throw Error("EIO");
        };
      }
      if (failure === "swap") hooks.identity = () => 2;
      return false;
    });
    if (["foreign", "mode", "link", "parent"].includes(failure))
      files.set(
        p.question,
        "question:" + (failure === "foreign" ? "b".repeat(64) : p.id),
      );
    if (failure === "mode")
      hooks.mode = (x) => (x === p.question ? 420 : undefined);
    if (failure === "link") hooks.links = (x) => (x === p.question ? 2 : 1);
    if (failure === "parent")
      hooks.mode = (x) => (x === p.dir ? 493 : undefined);
    if (failure === "write")
      hooks.write = () => {
        throw Error("ENOSPC");
      };
    if (failure === "flush")
      hooks.flush = () => {
        throw Error("EIO");
      };
    const warnings = [];
    c.ctx.dialog = { showMessageBox: async (_, o) => warnings.push(o.message) };
    const result = await c.call("clearIndex");
    // 二刷发生在独占改名、目录刷盘与身份回核之后，此时取消已提交，不能再捏造待确认请求。
    if (failure === "late-cancel") {
      assert.equal(offers, 1);
      assert.equal(result.data, false);
      assert.deepEqual(warnings, ["取消已提交"]);
      assert(
        !i.blocked(lib) &&
          files.has(p.cache) &&
          !files.has(p.request) &&
          files.get(p.stop)==="found-v1",
      );
      return;
    }
    assert(result.error);
    assert.equal(
      offers,
      ["cancel", "late-cancel", "swap"].includes(failure) ? 1 : 0,
    );
    assert(files.has(p.cache) && files.get(p.stop)==="found-v1" && !files.has(p.request));
    if (failure !== "write") {
      assert(
        i.blocked(lib) && (files.has(p.question) || files.has(p.cancelling)),
      );
      const r = restart(files);
      await r.i.resume(r.lib).catch(() => {});
      r.i.sync(r.lib);
      assert(!r.i.worker && r.files.has(p.cache));
    }
  });
}
for (const kind of ["恢复", "持续拒写", "身份改变", "切库"]) {
  test("可控关闭仅补交，关库后再退出 " + kind, async () => {
    const { t, c } = await refuseThree();
    if (kind !== "持续拒写") delete t.hooks.deny;
    if (kind === "身份改变") c.row.identity = "other";
    if (kind === "切库") {
      const b = { root: "/B", db: { id: "B", rev: 1, items: [] } };
      c.ctx.lib = b;
      await t.i.resume(b);
      t.activate(b);
      await t.i.sync(b);
      assert(t.i.worker && !t.i.blocked(b));
    }
    const gate = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const close=t.i.close.bind(t.i);
    t.i.close=async()=>{ await gate.promise; await close(); };
    let alarms = 0,
      exits = 0;
    c.ctx.dialog = { showMessageBox: async o => {assert.match(o.message,/收尾未完成/);alarms++;finish.resolve();} };
    c.ctx.win.close = () => {
      exits++;
      finish.resolve();
    };
    for (let n = 0; n < 2; n++) c.ctx.closeWithIntent({ preventDefault() {} });
    await Promise.resolve();
    assert.equal(exits, 0);
    assert(!t.files.has(t.p.request));
    gate.resolve();
    await finish.promise;
    const saved = kind === "恢复" || kind === "切库";
    if (saved) c.ctx.closeWithIntent({ preventDefault: () => assert.fail() });
    assert.equal(exits, saved ? 1 : 0);
    assert.equal(alarms, saved ? 0 : 1);
    assert.equal(t.files.has(t.p.request), saved);
    assert(t.files.has(t.p.cache));
    let image = t.files;
    for (let n = 0; n < 2; n++) {
      const r = restart(image),
        d = channel(r);
      if(saved) await assert.rejects(r.i.resume(r.lib),/未核实/);
      else await r.i.resume(r.lib);
      r.i.sync(r.lib);
      assert.deepEqual(await access(r, d), deniedAccess);
      assert(r.files.has(r.p.cache) && r.files.has(r.p.question));
      assert.equal(r.files.has(r.p.request),saved);
      assert.equal(r.files.get(r.p.cache + "-unknown"), "keep");
      image = r.files;
    }
  });
}

test("确认窗口异常消失不解释为取消或已授权删除", async () => {
  const t = fixture();
  const c = channel(t, async () => {
    c.ctx.win.webContents.isCrashed = () => true;
    return false;
  });
  assert.match((await c.call("clearIndex")).error, /窗口已中断/);
  await c.ctx.finishClears();
  assert(
    t.files.has(t.p.question) &&
      t.files.has(t.p.cache) &&
      !t.files.has(t.p.request),
  );
});
test("既有停建在取消后保留，可靠意图与询问并存时优先续清", async () => {
  const t = fixture();
  t.files.set(t.p.stop, "paused");
  const c = channel(t, async () => false);
  assert.equal((await c.call("pauseIndex")).data, false);
  assert.equal(t.files.get(t.p.stop), "paused");
  assert(!t.files.has(t.p.question));
  assert(t.i.blocked(t.lib));
  t.i.prepareClear(t.lib);
  t.files.set(t.p.stop, "clearing");
  const r = restart(t.files);
  await assert.rejects(r.i.resume(r.lib),/未核实/);
  assert(r.files.has(r.p.question) && r.files.has(r.p.cache));
  assert.equal(r.files.get(r.p.stop),"clearing");
  assert(r.i.blocked(r.lib));
});
test("正式两错保留备用请求，确认保护不得抢走续清优先级", async () => {
  const t = fixture("primary"),
    c = channel(t);
  assert.match((await c.call("clearIndex")).error, /未完成/);
  assert(!t.files.has(t.p.question) && !t.files.has(t.p.request));
  assert(t.i.blocked(t.lib) && !t.i.publicationSession);
  assert((await c.call("cancelPending")).error);
  const cold=t.again();
  await cold.resume(t.lib);
  cold.sync(t.lib);
  assert(t.files.has(t.p.cache) && cold.blocked(t.lib) && !cold.worker);
  const r=fixture(),send=await interrupted(r);
  send();
  assert(r.files.has(r.p.question) && r.files.has(r.p.request));
  const reopened=restart(r.files),d=channel(reopened);
  await assert.rejects(reopened.i.resume(reopened.lib),/清理未核实/);
  assert.match((await d.call("cancelPending")).error,/没有可取消/);
  assert.deepEqual(reopened.files,r.files);
  assert.deepEqual(await access(reopened,d),deniedAccess);
});
test("关窗之外的退出等待关库，恢复写入只提交请求，不递归退出", async () => {
  const { t, c } = await refuseThree();
  delete t.hooks.deny;
  const done = Promise.withResolvers();
  c.ctx.win.isDestroyed = () => true;
  c.ctx.app = {
    quit() {
      c.ctx.closeWithIntent({ preventDefault: () => assert.fail() });
      done.resolve();
    },
  };
  c.ctx.closeWithIntent({ preventDefault() {} });
  await done.promise;
  assert(t.files.has(t.p.request) && t.files.has(t.p.cache));
});
test("取消改名后刷盘失败且拒绝创建文件，两个独立重载仍禁读", async () => {
  const t = fixture(),
    c = channel(t, async () => {
      let n = 0;
      t.hooks.flush = () => {
        if (++n === 1) {
          t.hooks.deny = () => true;
          throw Error("EIO");
        }
      };
      return false;
    });
  assert.match((await c.call("clearIndex")).error, /EIO/);
  assert(t.files.has(t.p.cancelling));
  for (let n = 0; n < 2; n++) {
    const r = restart(t.files);
    await r.i.resume(r.lib);
    r.i.sync(r.lib);
    assert(
      !r.i.worker && r.files.has(r.p.cache) && r.files.has(r.p.cancelling),
    );
    if (n) assert.equal((await channel(r).call("cancelPending")).data, true);
  }
});

test("取消落点竞入，两个同值保护也不得择一接管", async () => {
  const t = fixture(),
    c = channel(t, async () => {
      t.hooks.publish = () =>
        t.files.set(t.p.cancelling, t.files.get(t.p.question));
      return false;
    });
  assert.match((await c.call("clearIndex")).error, /EEXIST/);
  const r = restart(t.files);
  await assert.rejects(r.i.resume(r.lib), /冲突/);
  r.i.sync(r.lib);
  assert(
    !r.i.worker &&
      r.files.has(r.p.question) &&
      r.files.has(r.p.cancelling) &&
      r.files.has(r.p.cache),
  );
  assert.equal(r.i.sync(r.lib, "rebuild"), false);
    assert(r.i.blocked(r.lib));
});
test("预置后登记被换，拒绝提交或清退", async () => {
  const t = fixture(),
    c = channel(t, async () => {
      c.row.secret = "other";
      return true;
    });
  assert.match((await c.call("clearIndex")).error, /绑定/);
  await c.ctx.finishClears();
  assert(t.files.has(t.p.question) && t.files.has(t.p.cache));
  assert(t.files.get(t.p.stop)==="found-v1" && !t.files.has(t.p.request));
});
test("助手询问、取消与正式请求不能混用命令或落点", () => {
  const dir = "/private/index-" + "a".repeat(64),
    tmp = join(dir, "guard-" + require("node:crypto").randomUUID() + ".tmp"),
    q = join(dir, "guard.pending");
  const calls = [];
  const g = load("guard.js", {
    "./chunks": {},
    "node:fs": {
      lstatSync: (p) => ({
        dev: 1n,
        ino: p === dir ? 2n : 3n,
        birthtimeNs: 5n,
        mode: p === dir ? 448n : 384n,
        nlink: 1n,
        uid: 501n,
        isFile: () => p !== dir,
        isDirectory: () => p === dir,
      }),
    },
    "node:child_process": {
      execFileSync: (path, args) => {
        assert.equal(path, "/app/dist/publish");
        calls.push(args[0]);
      },
    },
  });
  assert.throws(() => g.publishRequest(dir, tmp));
  assert.throws(() => g.publishRequest(dir, tmp, "cancel"));
  assert.throws(() => g.publishRequest(dir, q, "clear"));
  assert.throws(() => g.publishRequest(dir, q, "guard"));
  g.publishRequest(dir, tmp, "guard");
  g.publishRequest(dir, q, "cancel");
  assert.deepEqual(calls, ["guard-request", "cancel-request"]);
});

// 设置页只根据 indexStatus.awaiting 显示取消按钮。若显示，实际点击必须能走完验证。
async function cancellationStatus(c) {
  const { data } = await c.call("indexStatus");
  const renderer = readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const button = {};
  vm.runInNewContext(
    renderer.slice(
      renderer.indexOf("cancelPending.hidden = r.awaiting"),
      renderer.indexOf(";", renderer.indexOf("cancelPending.hidden = r.awaiting")) + 1,
    ),
    { cancelPending: button, r: data },
  );
  return { shown: !button.hidden, paused: data.paused };
}
for (const cmd of ["pauseIndex", "clearIndex", "cancelPending"]) {
  test(cmd + " 取消已提交，退役二刷和重发均拒时不能提供空令牌", async () => {
    const t = fixture(),
      alerts = [];
    let writes = 0,
      flushes = 0;
    const c = channel(t, async () => {
      t.hooks.flush = () => {
        if (++flushes === 2) {
          t.hooks.deny = () => {
            writes++;
            return true;
          };
          throw Error("EIO");
        }
      };
      return cmd === "cancelPending";
    });
    c.ctx.dialog = {
      showMessageBox: async (_, o) => alerts.push(o.message + " " + o.detail),
    };
    t.i.sync(t.lib);
    if (cmd === "cancelPending") t.i.prepareClear(t.lib);
    const reply = await c.call(cmd);
    // 二刷仍在删名后失败。修复版只多一次补刷，不再申请创建文件。
    assert.equal(flushes, 3);
    assert(
      !t.files.has(t.p.question) &&
        !t.files.has(t.p.cancelling) &&
        t.files.has(t.p.cache),
    );
    const status = await cancellationStatus(c);
    const image = structuredClone(t.files);
    const restarts = [];
    for (let n = 0; n < 2; n++) {
      const r = restart(image),
        d = channel(r);
      await r.i.resume(r.lib);
      r.i.sync(r.lib);
      restarts.push(await access(r, d));
    }
    const live = await access(t, c);
    const retry = status.shown ? await c.call("cancelPending") : null;
    console.log({ cmd, status, writes, live, restarts, retry: retry?.error });
    assert.deepEqual(status, { shown: false, paused: false });
    assert.equal(reply.data, cmd === "cancelPending");
    assert.equal(writes, 0);
    assert.match(alerts.join(" "), /取消已提交.*退役.*重启/);
    for (const a of [live, ...restarts])
      assert.deepEqual(a, [1, true, true, false, true, false]);
  });
}

// 分别装入详情和搜索窗口的实际撤权回调。仅替换 DOM、计时器和传输，避免用查询零命中代替旧视图消失。
function oldView(modal) {
  const part = (name, a, b) => {
    const s = readFileSync(join(__dirname, "..", name), "utf8");
    return s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));
  };
  const nodes = {
    overlay: { innerHTML: "旧详情", contains:()=>false }, indexState:{contains:()=>false},
    matches: { innerHTML: "旧命中", setAttribute() {}, contains:()=>false },
    q: { value: "old" },
  };
  let notify;
  const ctx = {
    modal, document:{}, settingsView:null,
    switching: false,
    accessToken: "t",
    analysisJob: {},
    draft: [],
    modelCall: () => {}, clearRebuildMessage() {},
    desktop: { dirty() {}, indexDisabled: (f) => (notify = f) },
    $: (id) => nodes[id] ?? {},
    clearTimeout() {},
    setTimeout() {},
    renderMatches: (q, hits) => {
      if (!hits.size) nodes.matches.innerHTML = "";
    },
  };
  vm.runInNewContext(
    [
      part("model-ui.js", "function stopAnalysis(", "function modelButtons("),
      part("renderer.js", "function closeDialog(", "function options("),
      part("actions.js", "let lookupToken =", "function highlight("),
      part(
        "actions.js",
        "let previewGeneration =",
        "function loadAttachments(",
      ),
    ].join("\n"),
    ctx,
  );
  return {
    notify,
    visible: () =>
      !!nodes[modal === "detail" ? "overlay" : "matches"].innerHTML,
    active: () => !!ctx.analysisJob,
  };
}
for (const cmd of ["pauseIndex", "clearIndex"])
  for (const cut of ["before", "published", "flush"]) {
    test(
      cmd + " 预置故障只在留下保护时撤回旧视图和本地授权 " + cut,
      async () => {
        const t = fixture(undefined,true),
          c = channel(t, async () => assert.fail("不得进入确认"));
        const views = ["detail", "search"].map(oldView);
        let cancelled = 0;
        c.ctx.models.cancel = () => cancelled++;
        c.ctx.win.webContents.send = (name, stamp) => {
          assert.equal(name, "indexDisabled");
          for (const v of views) v.notify(stamp);
        };
        assert.equal(t.i.localMode(t.lib),"ordinary");
        assert(!t.i.worker && !t.i.stopState(t.lib));
        const { prepareAttachments } = load("ai-content.js", {
          "node:fs/promises": {},
          "node:os": {},
          "./read-text": {},
          "./model-cli": {
            check: (ok, msg) => {
              if (!ok) throw Error(msg);
            },
            ModelError: Error,
          },
        });
        assert(!(await t.i.excerpt("k", 20, new AbortController().signal)).text);
        const selected=t.lib.db.items[0].files[0], grant=t.i.publicationSession;
        const allowed=()=>grant===t.i.publicationSession && grant(t.lib) && !t.i.blocked(t.lib) &&
          t.i.localMode(t.lib)==="ordinary" && !t.i.stopState(t.lib) && t.lib.db.items[0].files[0]===selected;
        const reading = require("./phase2.cjs").receipts({
          get generation() { return t.i.generation; },
          blocked: lib => lib!==t.lib || !allowed(),
          excerpt: async key => {
            assert(allowed() && key===selected.key);
            return {text:"old"};
          },
          validate: async key=>allowed() && key===selected.key,
        }, [selected],allowed);
        const prepared = await prepareAttachments(
          t.lib,
          reading,
          new Map(),
          { library: "A", rev: 1, itemId:1, files: [{ key: "k" }] },
          new AbortController().signal,
        );
        assert.equal(prepared.attachments[0].text, "old");
        const gate = Promise.withResolvers();
        c.ctx.models.run = () => gate.promise;
        const pending = c.suggest();
        t.hooks[cut === "before" ? "publish" : cut] = () => {
          throw Error("EIO");
        };
        const reply = await c.call(cmd);
        gate.resolve(true);
        const result = await pending;
        const blocked = cut !== "before";
        assert.match(reply.error, /未受理/);
        assert.equal(t.files.has(t.p.question), blocked);
        assert(
          t.files.has(t.p.cache) &&
            !t.files.has(t.p.stop) &&
            !t.files.has(t.p.request),
        );
        if (blocked) {
          await assert.rejects(prepared.revalidate(), /失效/);
          assert.match(result.error, /失效/);
          assert.deepEqual(await access(t, c), deniedAccess);
        } else {
          await prepared.revalidate();
          assert.equal(result.data, true);
          assert.doesNotMatch(reply.error, /已禁读|已停用/);
        }
        assert.deepEqual(
          [cancelled, ...views.flatMap((v) => [v.visible(), v.active()])],
          blocked
            ? [1, false, false, false, false]
            : [0, true, true, true, true],
        );
        if (blocked) assert.match(reply.error, /已禁读/);
      },
    );
  }

for (const paused of [false, true])
  test(
    "取消已提交后删名即中断，两次独立重载恢复原停建值 " + paused,
    async () => {
      const t = fixture();
      if (paused) t.files.set(t.p.stop, "paused");
      let image,
        flushes = 0;
      const c = channel(t, async () => {
        t.hooks.flush = () => {
          if (++flushes === 2) {
            image = structuredClone(t.files);
            throw Error("EIO");
          }
          if (flushes > 2) throw Error("EIO");
        };
        return false;
      });
      c.ctx.dialog = { showMessageBox: async () => {} };
      t.i.sync(t.lib);
      assert.equal((await c.call("clearIndex")).data, false);
      assert(
        image.has(t.p.cache) &&
          !image.has(t.p.cancelling) &&
          !image.has(t.p.question),
      );
      assert.deepEqual(await cancellationStatus(c), { shown: false, paused });
      for (let n = 0; n < 2; n++) {
        const r = restart(image),
          d = channel(r);
        await r.i.resume(r.lib);
        r.i.sync(r.lib);
        assert.deepEqual(await cancellationStatus(d), { shown: false, paused });
        assert.deepEqual(
          await access(r, d),
          paused ? deniedAccess : [1, true, true, false, true, false],
        );
        assert(r.files.has(r.p.cache));
        image = structuredClone(r.files);
      }
    },
  );
for (const action of ["cancelPending", "clearIndex"])
  test("取消已提交但退役残留，设置可继续 " + action, async () => {
    const t = fixture(),
      c = channel(t, async () => false);
    t.hooks.unlink = (p) => {
      if (p === t.p.cancelling) throw Error("EIO");
    };
    assert.match((await c.call("clearIndex")).error, /取消已提交.*残留/);
    assert.deepEqual(await cancellationStatus(c), {
      shown: true,
      paused: true,
    });
    assert.deepEqual(await access(t, c), deniedAccess);
    assert(t.files.has(t.p.cache));
    let image = t.files;
    for (let n = 0; n < 2; n++) {
      const r = restart(image),
        d = channel(r);
      await r.i.resume(r.lib);
      r.i.sync(r.lib);
      assert.deepEqual(await cancellationStatus(d), {
        shown: true,
        paused: true,
      });
      if (n) {
        if (action === "clearIndex") {
          assert.match((await d.call(action)).error,/先取消待确认/);
          assert(r.files.has(r.p.cancelling) && r.files.has(r.p.cache));
          assert.equal((await d.call("cancelPending")).data,true);
        }
        assert.equal((await d.call(action)).data, true);
        assert(!r.files.has(r.p.cancelling));
        assert.equal(r.files.has(r.p.cache), action === "cancelPending");
        assert.equal(r.i.blocked(r.lib), action === "clearIndex");
      }
      image = r.files;
    }
  });
for (const fault of ["folder", "swapped", "foreign", "clearing", "paused"])
  test("退役后复核保护与停建 " + fault, async () => {
    const t = fixture(),
      c = channel(t, async () => {
        let n = 0;
        t.hooks.flush = () => {
          if (++n !== 2) return;
          if (fault === "folder")
            t.hooks.identity = (p) => (p === t.p.dir ? 2 : 1);
          if (fault === "swapped") {
            t.files.set(t.p.cancelling, "question:" + t.p.id);
            t.hooks.identity = (p) => (p === t.p.cancelling ? 2 : 1);
          }
          if (fault === "foreign") t.files.set(t.p.cancelling, "foreign");
          if (["paused", "clearing"].includes(fault))
            t.files.set(t.p.stop, fault);
          throw Error("EIO");
        };
        return false;
      });
    c.ctx.dialog = { showMessageBox: async () => {} };
    t.i.sync(t.lib);
    const reply = await c.call("pauseIndex");
    assert.deepEqual(await cancellationStatus(c), {
      shown: false,
      paused: true,
    });
    assert.deepEqual(await access(t, c), deniedAccess);
    assert(t.files.has(t.p.cache));
    if (["paused", "clearing"].includes(fault)) {
      assert.equal(reply.data, false);
      assert.equal(t.files.get(t.p.stop), fault);
      return;
    }
    assert.match(reply.error, /复核/);
    assert((await c.call("cancelPending")).error);
    if(fault==="folder") {
      assert.equal(t.i.sync(t.lib, "rebuild"),undefined);
      assert(!t.i.live || t.i.closing);
    } else assert.equal(t.i.sync(t.lib, "rebuild"),false);
    assert(t.i.blocked(t.lib));
    const b = { root: "/B", db: { id: "B", rev: 1, items: [] } };
    await t.i.close();
    // 活动目录实体被替换时，原发布者不能转用其他分区。冷启另核正常 B。
    if(fault==="folder") assert(!t.i.publishing && t.i.isolated.has(t.p.stop));
    const next = fault==="folder" ? t.again() : t.i;
    await next.resume(b);
    if (next===t.i) t.activate(b);
    await next.sync(b);
    assert(!next.blocked(b) && next.worker);
    await next.close();
    if (fault === "folder") {
      delete t.hooks.identity;
      const cold=t.again();
      await cold.resume(t.lib);
      assert(await cold.sync(t.lib));
      assert(!cold.blocked(t.lib) && cold.worker);
      await cold.close();
    } else {
      await assert.rejects(t.i.resume(t.lib));
      assert(t.files.has(t.p.cancelling));
    }
  });

for (const missing of ["guard", "paused"])
  test("取消提交前撤换保护依据不能恢复旧代 " + missing, async () => {
    const t = fixture();
    if (missing === "paused") t.files.set(t.p.stop, "paused");
    const c = channel(t, async () => {
      t.files.delete(missing === "guard" ? t.p.question : t.p.stop);
      return false;
    });
    t.i.sync(t.lib);
    assert.match((await c.call("clearIndex")).error, /凭据变化/);
    assert.deepEqual(await cancellationStatus(c), {
      shown: false,
      paused: true,
    });
    assert.deepEqual(await access(t, c), deniedAccess);
    assert((await c.call("cancelPending")).error);
    assert(t.files.has(t.p.cache));
  });

// 只延后桥接交付，保留原 IPC、弹窗收尾和模型取消回调，避免把模拟顺序误当成系统调度保证。
async function delayedView(ordinary=false) {
  const t = fixture(undefined,ordinary),
    c = channel(t);
  const section = (file, from, to) => {
    const s = readFileSync(join(__dirname, "..", file + ".js"), "utf8");
    const a = s.indexOf(from),
      b = s.indexOf(to, a);
    assert(a >= 0 && b > a);
    return s.slice(a, b);
  };
  Object.assign(c.ctx, {
    randomUUID: require("node:crypto").randomUUID,
    free: async () => 1,
  });
  vm.runInNewContext(
    section("main", "async function activate(", "const findFile"),
    c.ctx,
  );
  const events = [],
    replies = [],
    timers = [];
  let listener,
    lost,
    desktop,
    hold = false,
    cancels = 0;
  c.ctx.win.webContents.send = (name, ...args) => {
    assert.equal(name, "indexDisabled");
    events.push(() => listener({}, ...args));
  };
  load("preload.js", {
    electron: {
      contextBridge: { exposeInMainWorld: (_, value) => (desktop = value) },
      ipcRenderer: {
        send(k, ...args) {
          assert.equal(k, "dirty");
          c.signal(k, ...args);
        },
        on(name, fn) {
          if (name === "indexDisabled") listener = fn;
        },
        async invoke(name, cmd, arg, session) {
          if (name === "models") {
            assert.equal(cmd, "cancel");
            cancels++;
            return c.raw(name, cmd, arg, session);
          }
          assert.equal(name, "library");
          // Electron 跨进程应答复制对象，避免渲染层的日期格式化写到内存主库。
          const reply = structuredClone(await c.raw(name, cmd, arg, session));
          if (lost === cmd) throw Error("IPC closed");
          if (!hold || (typeof hold === "string" && hold !== cmd)) return reply;
          return new Promise((resolve) => replies.push(() => resolve(reply)));
        },
      },
    },
  });
  const nodes = {
    overlay: {},
    matches: { setAttribute() {}, contains() { return false; } },
    q: { value: "old" },
    indexState: { querySelector() {}, contains() { return false; } },
    saveStatus: { dataset: {} },
  };
  const listeners = {};
  const upload = () => ({
    files: [],
    cloneNode: upload,
    replaceWith(n) {
      nodes.upload = n;
    },
    click() {},
  });
  nodes.upload = upload();
  nodes.toast = {
    set textContent(text) {
      this.text = text;
      if (this.button) this.button.isConnected = false;
      this.button = null;
    },
    get textContent() {
      return this.text;
    },
    insertAdjacentHTML(_, html) {
      this.button = {
        isConnected: true,
        dataset: { a: html.match(/data-a="([^"]+)"/)[1] },
        classList: { contains: () => false },
        closest() {
          return this;
        },
      };
    },
    get lastElementChild() {
      return this.button;
    },
  };
  const ui = {
    desktop,
    timer: undefined,
    settingsView: null,
    bindRebuildControl() {},
    rebuildControl: (id) => '<button id="' + id + '"></button>',
    showRebuildMessage(round, message) { throw Error(message); },
    innerWidth: 1000,
    picks: null,
    discarding: false,
    document: {
      addEventListener: (k, f) => (listeners[k] = f),
      querySelectorAll: () => [],
    },
    modal: "",
    analysisJob: null,
    draft: [],
    window: { addEventListener() {} },
    $: (id) => nodes[id] ?? {},
    get() {},
    fmtTime() {},
    isImg: (name) => name.endsWith(".png"),
    isText: (name) => name.endsWith(".txt"),
    esc: String,
    textView: (_, s) => s,
    fileCard: (name) => name,
    openDialog() {},
    render() {},
    localStorage: { getItem() {} },
    names: { home: true },
    page: "home",
    clearTimeout() {},
    setTimeout: (f) => timers.push(f),
    renderMatches: (_, hits) => {
      nodes.matches.innerHTML = hits.size ? "命中" : "";
    },
  };
  vm.runInNewContext(
    [
      section("actions", "const pc =", "function setupDialog("),
      section(
        "actions",
        "let previewGeneration =",
        "function loadAttachments(",
      ),
      section("actions", "let lookupToken =", "function highlight("),
      section("actions", "async function extra(", "function attachmentList("),
      section(
        "actions",
        "function loadAttachments(",
        "async function addFiles(",
      ),
      section("renderer", "function msg(", "function terms("),
      section("renderer", "let rebuildRound =", "function showRebuildMessage("),
      section("renderer", "function closeDialog(", "function options("),
      section(
        "renderer",
        'document.addEventListener("click"',
        "let compactWidth",
      ),
      section("renderer", "function go(", "function openDialog("),
      section("renderer", "function capture(", "function newDiskName("),
      section("actions", "async function applyPlan(", "async function purge("),
      section(
        "renderer",
        "async function act(",
        'document.addEventListener("click"',
      ),
      section("model-ui", "const modelCall =", "function providerLabel("),
      section("model-ui", "function stopAnalysis(", "function modelButtons("),
    ].join("\n"),
    ui,
  );
  async function open(root, id) {
    const next = {
      ...t.lib,
      root,
      bound: true,
      warnings: [],
      db: { ...t.lib.db, id },
    };
    await c.ctx.activate(next);
    const state = await c.ctx.state();
    await t.i.sync(next);
    ui.ready(state);
  }
  t.lib.warnings = [];
  if(ordinary===true)assert(!t.i.blocked(t.lib) && !t.i.worker);
  else assert(await t.i.sync(t.lib));
  ui.ready(await c.ctx.state());
  function show(kind) {
    ui.modal = kind;
    nodes.overlay.innerHTML = "详情";
    nodes.matches.innerHTML = "命中";
    ui.analysisJob = {};
  }
  const snapshot = () => [
    ui.modal,
    nodes.overlay.innerHTML,
    nodes.matches.innerHTML,
    !!ui.analysisJob,
    cancels,
    timers.length,
  ];
  return {
    t,
    c,
    ui,
    events,
    show,
    open,
    snapshot,
    timers,
    nodes,
    listeners,
    section,
    lose: (cmd) => (lost = cmd),
    hold: (v) => (hold = v),
    release: async () => {
      for(let n=0;n<100 && !replies.length;n++) await new Promise(r=>setTimeout(r,1));
      assert.equal(replies.length, 1);
      replies.shift()();
    },
  };
}
for (const cmd of ["pauseIndex", "clearIndex"])
  for (const cut of ["published", "flush"]) {
    test(cmd + " " + cut + " 应答先撤回 A，迟到通知不撤 B", async () => {
      const v = await delayedView("B");
      v.show("detail");
      v.t.hooks[cut] = () => {
        throw Error("EIO");
      };
      await assert.rejects(v.ui.act(cmd), /已禁读/);
      assert.equal(v.events.length, 1);
      const a = v.snapshot();
      delete v.t.hooks[cut];
      await v.open("/B", "B");
      v.show("detail");
      const b = v.snapshot();
      v.events[0]();
      assert.deepEqual([a, v.snapshot()], [["", "", "命中", false, 1, 0], b]);
      assert.equal((await v.c.suggest()).data, true);
    });
  }
for (const [root, id] of [
  ["/B", "B"],
  ["/other", "A"],
  ["/A", "A"],
])
  test("旧应答和重复通知不刷新新会话 " + root, async () => {
    const v = await delayedView();
    v.show("detail");
    v.hold(true);
    const late = v.ui.act("clearIndex");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(v.events.length, 1);
    if (root === "/A") await v.open("/B", "B");
    await v.open(root, id);
    v.show("search");
    const current = v.snapshot();
    v.hold(false);
    await v.release();
    await late;
    v.events[0]();
    v.events[0]();
    assert.deepEqual(v.snapshot(), current);
  });
test("显式重建隔离乱序通知，当前通知仍须撤回且只撤一次", async () => {
  const v = await delayedView();
  await v.c.call("clearIndex");
  await v.ui.act("rebuildIndex", v.c.rebuild);
  v.show("detail");
  const before = v.snapshot();
  v.events[0]();
  assert.deepEqual(v.snapshot(), before);
  await v.c.call("pauseIndex");
  v.events[1]();
  assert.equal(v.ui.modal, "");
  v.show("detail");
  const now = v.snapshot();
  for (const n of [1, 0]) v.events[n]();
  assert.deepEqual(v.snapshot(), now);
});
test("撤权应答先于事件时，晚到旧查询不得补回命中", async () => {
  const v = await delayedView();
  v.show("search");
  v.hold(true);
  v.ui.lookup();
  const stale = v.timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  v.hold(false);
  v.t.hooks.published = () => {
    throw Error("EIO");
  };
  await assert.rejects(v.ui.act("pauseIndex"), /已禁读/);
  await v.release();
  await stale;
  assert.equal(v.nodes.matches.innerHTML, "");
  assert(!v.ui.analysisJob);
  const before = v.snapshot();
  v.events[0]();
  assert.deepEqual(v.snapshot(), before);
});

// 三处分别挂起摘录准备、交付前再校验和已交付后的返回。生成函数只记录本地调用，不接触模型。
for (const phase of ["prepare", "revalidate", "return"])
  test("旧授权在 " + phase + " 阶段被撤回，不取消新库任务", async () => {
    const v = await delayedView(true),
      { ctx } = v.c;
    const code = readFileSync(join(__dirname, "..", "providers.js"), "utf8");
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    let attempts = 0;
    const pause = async (stage) => {
      if (stage === phase) {
        started.resolve();
        await release.promise;
      }
    };
    ctx.models = vm.runInNewContext(
      "(new class {" +
        code.slice(
          code.indexOf("  cancel() {"),
          code.indexOf("module.exports ="),
        ) +
        ")",
      {
        AbortController,
        setTimeout,
        clearTimeout,
        ModelError: Error,
        check: assert,
        payload: () => ({}),
        generate: async () => {
          attempts++;
          await pause("return");
          return {};
        },
      },
    );
    ctx.models.config = { mode: "api", api: {} };
    ctx.models.timeout = 1000;
    ctx.prepareAttachments = async signal => {
      const { lib, content } = ctx, { generation } = content;
      await pause("prepare");
      return { revalidate: () => pause("revalidate"),
        authorize: () => !signal.aborted && ctx.lib === lib && ctx.content === content &&
          content.generation === generation && !content.blocked(lib) && !content.stopState(lib) };
    };
    const pending = v.c.suggest();
    // 入口拒绝时不可能再触发阶段屏障，直接暴露这次真实拒因。
    await Promise.race([started.promise, pending.then(r => { throw Error(r.error || "缺少阶段回执"); })]);
    v.t.hooks.published = () => {
      throw Error("EIO");
    };
    await assert.rejects(v.ui.act("clearIndex"), /已禁读/);
    assert(ctx.models.active.signal.aborted);
    delete v.t.hooks.published;
    await v.open("/B", "B");
    v.show("detail");
    const current = v.snapshot();
    const b = v.c.suggest();
    v.events[0]();
    release.resolve();
    assert.match((await pending).error, /已取消/);
    assert((await b).data);
    assert.equal(attempts, phase === "return" ? 2 : 1);
    assert.deepEqual(v.snapshot(), current);
  });
test("通知先到仍撤回当前授权，应答迟到不影响切回原根的新任务", async () => {
  const v = await delayedView(true);
  const old = await v.c.ctx.state();
  v.show("detail");
  v.hold(true);
  v.t.hooks.flush = () => {
    throw Error("EIO");
  };
  const stale = v.ui.act("clearIndex");
  await new Promise((resolve) => setImmediate(resolve));
  v.events[0]();
  assert(!v.ui.modal && !v.ui.analysisJob);
  delete v.t.hooks.flush;
  v.hold(false);
  await v.ui.act("cancelPending");
  v.show("detail");
  const active = v.snapshot();
  v.events[0]();
  assert.deepEqual(v.snapshot(), active);
  await v.open("/A", "A");
  v.show("detail");
  const reopened = v.snapshot();
  v.ui.ready(old);
  await v.release();
  await stale;
  v.events[0]();
  assert.deepEqual(v.snapshot(), reopened);
  assert.equal((await v.c.suggest()).data, true);
});
test("预置未发布时失败应答不撤当前视图及分析", async () => {
  const v = await delayedView();
  v.show("detail");
  const before = v.snapshot();
  v.t.hooks.publish = () => {
    throw Error("EIO");
  };
  await assert.rejects(v.ui.act("pauseIndex"), /未受理/);
  assert.deepEqual(v.snapshot(), before);
  assert.equal(v.events.length, 0);
});
// 三类请求共用主进程的取消入口，旧通知不能向新会话转发取消。
for (const cmd of ["list", "test", "suggest"])
  test("迟到通知不打断 B 的本地模型回调 " + cmd, async () => {
    const v = await delayedView("B");
    await v.c.call("pauseIndex");
    await v.open("/B", "B");
    v.show("detail");
    const gate = Promise.withResolvers();
    v.c.ctx.models.run = async (k) => {
      assert.equal(k, cmd);
      return gate.promise;
    };
    v.c.ctx.models.cancel = () => gate.resolve(false);
    const pending = v.c.model(cmd, { includeText: true });
    v.events[0]();
    gate.resolve(true);
    assert.equal((await pending).data, true);
    assert(v.ui.analysisJob);
  });

// 从真实的打开命令进入，刻意把进程内激活和界面接收分开，避免直接 ready 掩盖错投。
async function transition(fail = false, id = "B", root = "/B") {
  const v = await delayedView(),
    { ctx } = v.c;
  const next = {
    root,
    bound: true,
    secret: "synthetic",
    warnings: [],
    db: { ...v.t.lib.db, id },
  };
  const p = v.t.i.paths(next);
  v.t.files.set(p.dir, null);
  v.t.priorClear(next);
  const original = ctx.protection.load;
  ctx.protection.load = async () => ({
    roots: { ...(await original()).roots, [id]: { ...v.c.row, root } },
  });
  ctx.select = async () => root;
  ctx.fs = {
    realpath: async (x) => x,
    statfs: async () => {
      if (fail) throw Error("statfs EIO");
      return { bavail: 1, bsize: 1 };
    },
  };
  const src = readFileSync(join(__dirname, "..", "library.js"), "utf8");
  vm.runInNewContext(
    src.slice(
      src.indexOf("async function free("),
      src.indexOf("const allFiles"),
    ),
    ctx,
  );
  ctx.protectedMigration = () => assert.fail();
  ctx.protection.registered = async () => next;
  v.ui.page = "settings";
  const token = ctx.accessToken;
  if (!fail) v.hold("open");
  const done = v.ui.act("open").catch((e) => e.message);
  await new Promise((resolve) => setImmediate(resolve));
  for(let n=0;n<100 && (ctx.lib!==next || ctx.busy);n++) await new Promise(r=>setTimeout(r,1));
  assert.equal(ctx.lib, next);
  assert.equal(ctx.busy, false);
  assert(ctx.accessToken !== token);
  assert.equal(v.t.files.get(p.stop), "paused");
  return { ...v, p, token, done };
}
for (const fail of [false, true])
  for (const cmd of ["clearIndex", "pauseIndex", "rebuildIndex"]) {
    test(
      (fail ? "statfs 失败" : "扣住 open") + " 时 A 不得对 B 执行 " + cmd,
      async () => {
        const v = await transition(fail);
        let cancelled = 0;
        v.c.ctx.models.cancel = () => cancelled++;
        const before = v.t.i.generation;
        const response = await v.c.raw("library", cmd, undefined, v.token);
        assert.deepEqual(
          [
            !!response.error,
            v.t.files.get(v.p.stop),
            v.t.files.has(v.p.question),
            !!v.t.i.worker,
            v.t.i.generation === before,
            cancelled,
          ],
          [true, "paused", false, false, true, 0],
        );
        if (!fail) await v.release();
        await v.done;
        assert.equal(v.ui.page, "home");
        await v.ui.act("rebuildIndex", v.c.rebuild);
        assert(v.t.i.worker && v.t.i.maintained && v.t.files.get(v.p.stop) === "paused");
      },
    );
  }
test("激活后旧设置仍可点击时不能把重建投给新库", async () => {
  const v = await transition();
  await v.ui.act("rebuildIndex", v.c.rebuild).catch(() => {});
  assert.equal(v.t.files.get(v.p.stop), "paused");
  await v.release();
  await v.done;
  await v.ui.act("rebuildIndex", v.c.rebuild);
  assert(v.t.i.worker && v.t.i.maintained && v.t.files.get(v.p.stop) === "paused");
});
test("旧会话与缺参不能查询新库、取消模型或修改保护", async () => {
  const v = await transition(false, "A", "/other");
  let models = 0;
  v.c.ctx.models.run = v.c.ctx.models.cancel = () => {
    models++;
  };
  for (const session of [v.token, undefined, null, ""]) {
    for (const cmd of [
      "indexStatus",
      "contentQuery",
      "cancelPending",
      "retryIndex",
      "preview",
      "release",
      "describe",
      "open",
      "save",
    ]) {
      const res = await v.c.raw("library", cmd, [], session);
      assert.match(res.error || "", /会话/, cmd);
    }
    for (const cmd of ["cancel", "suggest", "test", "list"])
      assert.match(
        (await v.c.raw("models", cmd, {}, session)).error || "",
        /会话/,
      );
    v.c.signal("dirty", true, session);
    v.c.signal("cancel", session);
  }
  assert(!v.c.ctx.dirty && !v.c.ctx.cancelled && !models);
  await v.release();
  await v.done;
});
for (const name of ["one.png", "one.pdf", "one.txt"])
  test("禁读时不将可信附件误报为缺件 " + name, async () => {
    const v = await delayedView();
    const f = v.t.lib.db.items[0].files[0];
    f.name = name;
    v.t.files.set(v.t.p.stop, "paused");
    let reads = 0;
    v.c.ctx.guard.bytes = () => {
      reads++;
      return Buffer.from("old");
    };
    const el = (v.nodes["file-k"] = {
      isConnected: true,
      closest: () => ({ open: true }),
      querySelector: () => null,
    });
    v.ui.loadAttachments({ files: [f] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 0);
    assert.doesNotMatch(el.innerHTML, /缺失|重新定位|old/);
    assert.match(el.innerHTML, /停用|暂停/);
  });

test("初始无库只允许引导命令，绑定后缺参不能重新启动或查询", async () => {
  const v = await delayedView(),
    { ctx, raw } = v.c;
  ctx.lib = null;
  await v.t.i.close();
  ctx.models.view = () => ({ mode: "off" });
  assert.equal((await raw("models", "view")).data.mode, "off");
  for (const cmd of [
    "clearIndex",
    "rebuildIndex",
    "contentQuery",
    "cancelPending",
  ])
    assert.match((await raw("library", cmd)).error, cmd === "rebuildIndex" ? /请从当前重建入口操作/ : /会话/);
  ctx.protectedMigration = () => assert.fail();
  ctx.protection.registered = async () => ({
    ...v.t.lib,
    bound: true,
    warnings: [],
  });
  const result = await raw("library", "start");
  assert(result.data.accessToken);
  assert((await raw("library", "start")).error);
  assert((await raw("library", "contentQuery", "old")).error);
  assert.equal(
    (await raw("library", "contentQuery", "old", result.data.accessToken)).data
      .hits.length,
    1,
  );
});
for (const outcome of ["cancel", "fail"])
  test("选择未完成时冻结，" + outcome + " 后原会话仍有效", async () => {
    const v = await delayedView(),
      { ctx } = v.c,
      gate = Promise.withResolvers();
    const token = ctx.accessToken;
    assert.equal((await v.c.call("clearIndex")).data,true);
    assert.equal((await v.c.rebuild()).data,true);
    assert.equal(v.t.i.rebuildRoute(v.t.lib),"managed");
    assert(v.t.i.maintained && !v.t.i.starting);
    ctx.select = async () => "/B";
    ctx.confirm = () => gate.promise;
    ctx.fs = { realpath: async (x) => x };
    ctx.protectedMigration = () => assert.fail();
    ctx.protection.registered = async () => {
      throw Error("EIO");
    };
    let cancels = 0;
    ctx.models.cancel = () => cancels++;
    const before = v.t.i.generation;
    const pending = v.ui.act("open");
    await new Promise((resolve) => setImmediate(resolve));
    assert(ctx.busy);
    assert.match((await v.c.call("contentQuery", "old")).error, /会话/);
    assert.match((await v.c.model("cancel")).error, /会话/);
    await v.ui.act("rebuildIndex", v.c.rebuild);
    gate.resolve(outcome === "fail");
    if (outcome === "fail") await assert.rejects(pending, /EIO/);
    else await pending;
    assert(ctx.accessToken === token);
    assert.equal(cancels, 0);
    assert(v.t.i.generation > before);
    assert.equal((await v.c.call("contentQuery", "old")).data.hits.length, 1);
    await v.ui.act("rebuildIndex", v.c.rebuild);
    assert(v.t.i.generation > before);
  });
for (const error of [true, false])
  test(
    "切走后旧预览" + (error ? "错误" : "成功") + "不得覆盖新内容",
    async () => {
      const v = await delayedView();
      if (error) v.t.files.set(v.t.p.stop, "paused");
      const el = (v.nodes["file-k"] = {
        isConnected: true,
        closest: () => ({ open: true }),
        querySelector: () => null,
      });
      v.hold("preview");
      v.ui.loadAttachments(v.t.lib.db.items[0]);
      await new Promise((resolve) => setImmediate(resolve));
      await v.open("/B", "B");
      el.innerHTML = "B";
      await v.release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(el.innerHTML, "B");
    },
  );
test("切回原根也拒绝首个会话的取消和重建", async () => {
  const v = await transition();
  await v.release();
  await v.done;
  await v.open("/A", "A");
  const ctx = v.c.ctx;
  v.t.i.prepareClear(ctx.lib);
  const previous = v.t.files.get(v.t.p.question);
  for (const cmd of ["cancelPending", "rebuildIndex", "clearIndex"]) {
    assert.match(
      (await v.c.raw("library", cmd, undefined, v.token)).error,
      cmd === "rebuildIndex" ? /请从当前重建入口操作/ : /会话/,
    );
    assert.equal(v.t.files.get(v.t.p.question), previous);
  }
  await v.ui.act("cancelPending");
  assert(!v.t.files.has(v.t.p.question));
});
test("仅通知到达仍撤回当前授权，不借失败应答恢复旧详情", async () => {
  const v = await delayedView();
  v.show("detail");
  v.lose("pauseIndex");
  v.t.hooks.published = () => {
    throw Error("EIO");
  };
  await assert.rejects(v.ui.act("pauseIndex"), /IPC closed/);
  assert.equal(v.events.length, 1);
  v.events[0]();
  assert(!v.ui.analysisJob && !v.ui.modal && v.t.files.has(v.t.p.question));
});
test("切换应答丢失时旧操作保持冻结，重载只按新库停建凭据处理", async () => {
  const v = await delayedView(),
    { ctx } = v.c;
  const next = {
    ...v.t.lib,
    bound: true,
    root: "/B",
    db: { ...v.t.lib.db, id: "B" },
    warnings: [],
  };
  const p = v.t.i.paths(next);
  v.t.files.set(p.dir, null);
  v.t.priorClear(next);
  ctx.protection.registered = async () => next;
  ctx.select = async () => next.root;
  ctx.protectedMigration = () => assert.fail();
  ctx.fs = { realpath: async (p) => p };
  v.lose("open");
  await assert.rejects(v.ui.act("open"), /重新打开/);
  assert.equal(ctx.lib, next);
  const before = v.t.i.generation;
  await v.ui.act("rebuildIndex", v.c.rebuild);
  assert.equal(v.t.i.generation, before);
  const fresh = v.t.again();
  await fresh.resume(next);
  fresh.sync(next);
  assert(!fresh.worker && fresh.blocked(next));
  assert.equal(v.t.files.get(p.stop), "paused");
});
test("旧折叠卡迟到展开不得借用新会话预览同键", async () => {
  const v = await delayedView();
  let toggle,
    reads = 0;
  v.c.ctx.guard.bytes = () => {
    reads++;
    return Buffer.from("other");
  };
  v.nodes["file-k"] = {
    isConnected: true,
    closest: () => ({ open: false, addEventListener: (_, f) => (toggle = f) }),
    querySelector: () => null,
  };
  v.ui.loadAttachments(v.t.lib.db.items[0]);
  await v.open("/B", "B");
  await toggle();
  assert.equal(reads, 0);
});
test("有权的当前预览和真正缺件仍保留原有提示", async () => {
  const v = await delayedView(),
    f = v.t.lib.db.items[0].files[0];
  const el = (v.nodes["file-k"] = {
    isConnected: true,
    closest: () => ({ open: true }),
    querySelector: () => null,
  });
  v.ui.loadAttachments({ files: [f] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(el.innerHTML, "old");
  v.c.ctx.guard.bytes = () => {
    throw Object.assign(Error("找不到文件"), { code: "ENOENT" });
  };
  v.ui.loadAttachments({ files: [f] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(el.innerHTML, /重新定位/);
});

// 同号记录和独立归档历史让错投产生可观察写入，不能仅凭提示消失判断撤销安全。
async function noticeScene(kind, id = "B") {
  const v = await delayedView(),
    { ctx } = v.c,
    { ui, section } = v;
  const { organize } = vm.runInNewContext(
    "({" + section("library", "  async organize(", "  async backup(") + "})",
    {
      uuid: ctx.randomUUID,
      ensure: ctx.ensure,
      validDest: () => true,
      checkDest() {},
    },
  );
  const make = (root, id) => ({
    root,
    bound: true,
    warnings: [],
    writes: 0,
    organize,
    db: {
      id,
      rev: 1,
      items: [
        {
          id: 1,
          title: root,
          p: -1,
          dir: 0,
          files: [],
          removed: [],
          deleted: false,
          moveRev: 0,
        },
      ],
      projects: [{}],
      folders: [],
    },
    async commit(fn) {
      const db = structuredClone(this.db),
        result = fn(db);
      db.rev++;
      this.db = db;
      this.writes++;
      return result;
    },
  });
  const a = make("/A", "A"),
    b = make("/B", id);
  Object.assign(ctx, {
    validDest: () => true,
    fs: { realpath: async (p) => p },
    protectedMigration: () => assert.fail(),
    select: async () => (ctx.lib === a ? b.root : a.root),
  });
  ctx.protection.bind = async () => {};
  ctx.protection.registered = async (_, root) => (root === a.root ? a : b);
  Object.assign(ui, {
    pathName: () => "",
    get: (n) => vm.runInContext("items", ui).find((r) => r.id == n),
    batchCount() {},
    projectId: () => -1,
  });
  await ctx.activate(a);
  await v.t.i.sync(a);
  ui.ready(await ctx.state());
  const move = { id: 1, fp: -1, fh: 0, tp: 0, th: 0, rev: 0 };
  if (kind === "archive") await b.organize([move]);
  else Object.assign(b.db.items[0], { deleted: 123, moveRev: 1 });
  Object.assign(v.nodes.toast,{classList:{add(){},remove(){}},contains:()=>false,removeAttribute(){}});
  v.nodes.privacyStatus={focus(){},scrollIntoView(){}};
  v.nodes.body={querySelector:()=>({focus(){}}),firstElementChild:{}};
  Object.assign(ui,{footer:()=>"",openDialog(kind){ui.modal=kind;v.nodes.overlay.firstElementChild={contains:()=>false}}});
  async function offer() {
    if (kind === "archive") {
      ui.plan = [{ r: ui.get(1), to: "0|0", before: "-1|0" }];
      await ui.applyPlan();
    } else {
      await ui.act("trashIt:1");
      assert(!v.nodes.toast.button && !a.writes);
      await ui.act("del:1");
      assert.equal(ui.modal,"delete");
      await ui.act("trashIt:1");
    }
    const button = v.nodes.toast.button;
    assert(button);
    await ui.act("go:settings");
    return button;
  }
  async function click(button) {
    v.listeners.click({ target: button });
    await new Promise((r) => setImmediate(r));
  }
  return { ...v, a, b, offer, click };
}
for (const kind of ["archive", "trash"]) {
  for (const id of ["A", "B"])
    test(kind + " 旧提示不改新库同号记录 " + id, async () => {
      const v = await noticeScene(kind, id),
        button = await v.offer();
      const writes = v.b.writes,
        db = structuredClone(v.b.db);
      await v.ui.act("open");
      for(let n=0;n<100 && v.c.ctx.lib!==v.b;n++) await new Promise(r=>setTimeout(r,1));
    assert.equal(v.c.ctx.lib, v.b);
      await v.click(button);
      assert.deepEqual(
        [v.b.writes, structuredClone(v.b.db), !!v.nodes.toast.button],
        [writes, db, false],
      );
    });
  test(kind + " 取消切换保留同库撤销", async () => {
    const v = await noticeScene(kind),
      button = await v.offer();
    v.c.ctx.confirm = async () => false;
    await v.ui.act("open");
    await v.click(button);
    assert.equal(v.a.writes, 2);
    assert(!v.a.db.items[0].deleted && v.a.db.items[0].p === -1);
  });
  test(kind + " 回原根后旧按钮及旧计时器均无效", async () => {
    const v = await noticeScene(kind),
      button = await v.offer(),
      expire = v.timers.at(-1);
    await v.ui.act("open");
    await v.ui.act("open");
    v.ui.msg("新会话提示");
    expire();
    await v.click(button);
    assert.deepEqual(
      [v.nodes.toast.textContent, v.a.writes],
      ["新会话提示", 1],
    );
  });
}
async function inputScene() {
  const v = await noticeScene("trash"),
    { ui, nodes } = v;
  Object.assign(ui, {
    train() {},
    pathValue() {},
    i() {},
    options() {},
    kinds: [],
    openDialog: (k) => (ui.modal = k),
    syncKind() {},
    renameUI() {},
    attachments() {},
    draftHints() {},
    formState: () => "draft",
    search: () => (ui.modal = "search"),
    addFiles: () => (ui.accepted = true),
  });
  for (const n of [
    "title",
    "text",
    "note",
    "tags",
    "summary",
    "src",
    "kind",
    "dest",
    "drop",
  ])
    nodes[n] = { focus() {} };
  return v;
}
for (const type of ["paste", "drop", "keydown", "upload", "capture"])
  test("扣住打开回执时拒收 " + type, async () => {
    const v = await inputScene();
    v.hold("open");
    const pending = v.ui.act("open");
    await new Promise((resolve) => setImmediate(resolve));
    for(let n=0;n<100 && v.c.ctx.lib!==v.b;n++) await new Promise(r=>setTimeout(r,1));
    assert.equal(v.c.ctx.lib, v.b);
    const data = { files: [], getData: () => "临时原文" },
      event = {
        target: { closest() {}, files: [{}] },
        clipboardData: data,
        dataTransfer: data,
        key: "k",
        metaKey: true,
        preventDefault() {
          this.prevented = true;
        },
      };
    if (type === "upload") v.nodes.upload.onchange(event);
    else if (type === "capture") v.ui.capture();
    else v.listeners[type](event);
    const snapshot = [v.ui.modal, !!v.ui.accepted, !!v.c.ctx.dirty];
    await v.release();
    await pending;
    assert.deepEqual(snapshot, ["", false, false]);
  });
for (const failure of ["hold", "lost"]) {
  test(failure + " 切换时直接搜索也不能输出本地字段", async () => {
    const v = await inputScene(),
      { ui, nodes, section } = v;
    Object.assign(ui, {
      listed: () => [v.a.db.items[0]],
      row: (r) => r.title,
      limit: 60,
    });
    Object.assign(v.a.db.items[0], { text: "A旧正文", note: "", kind: "笔记" });
    nodes.q.focus = () => {};
    vm.runInContext(
      section("renderer", "function search(", "async function act(") +
        section("actions", "function highlight(", "let limit ="),
      ui,
    );
    if (failure === "lost") v.lose("open");
    else v.hold("open");
    const pending = ui.act("open").catch((e) => e.message);
    await new Promise((resolve) => setImmediate(resolve));
    nodes.q.value = "旧正文";
    await ui.act("search");
    ui.search();
    ui.lookup();
    assert.doesNotMatch(nodes.matches.innerHTML || "", /旧正文/);
    if (failure === "hold") await v.release();
    await pending;
  });
}
for (const same of [false, true])
  test(
    "inspect 失败不把文件名显示在" + (same ? "新表单" : "新库"),
    async () => {
      const v = await inputScene(),
        { ui, nodes, section } = v;
      vm.runInContext(
        section(
          "actions",
          "async function addFiles(",
          "function importOptions(",
        ),
        ui,
      );
      const wait = Promise.withResolvers();
      ui.desktop.inspect = () => wait.promise;
      nodes.files = {};
      const pending = ui.addFiles([{ name: "A保密文件" }]);
      if (same) nodes.files = {};
      else await ui.act("open");
      ui.msg("当前提示");
      wait.reject(Error("EIO"));
      await pending;
      assert.equal(nodes.toast.textContent, "当前提示");
    },
  );
test("未保存草稿的 dirty 已被主进程接受，切换和窗口关闭均保留", async () => {
  const v = await inputScene(),
    { ctx } = v.c;
  v.ui.capture(null, -1, "草稿");
  assert.equal(ctx.dirty, true);
  await v.ui.act("open");
  let asked = false,
    prevented = false;
  ctx.win.on = (name, fn) => fn({ preventDefault: () => (prevented = true) });
  ctx.dialog = {
    showMessageBoxSync() {
      asked = true;
      return 0;
    },
  };
  vm.runInContext(
    v.section("main", '    win.on("close",', "    await win.loadFile("),
    ctx,
  );
  assert.deepEqual(
    [ctx.lib.root, v.ui.modal, ctx.dirty, asked, prevented],
    ["/A", "capture", true, true, true],
  );
});
test("无库时首次 statfs 失败仍返回引导及明确的未知容量", async () => {
  const v = await delayedView(),
    { ctx } = v.c;
  ctx.lib = null;
  ctx.protection.registered = async () => null;
  ctx.protectedMigration = () => assert.fail();
  ctx.defaultPath = "/synthetic/new";
  ctx.dirname = require("node:path").dirname;
  ctx.free = async () => {
    throw Error("statfs EIO");
  };
  const result = await v.c.raw("library", "start");
  assert.equal(result.data?.path, ctx.defaultPath);
  assert.equal(result.data.free, null);
  assert.match(result.data.error, /空间/);
});
test("旧文件选择回调不得在 B 创建草稿", async () => {
  const v = await inputScene(),
    upload = v.nodes.upload,
    callback = upload.onchange;
  await v.ui.act("open");
  callback({ target: Object.assign(upload, { files: [{}] }) });
  assert(!v.ui.modal && !v.ui.accepted && !v.c.ctx.dirty);
});
test("旧内部拖动不得移动新库同号记录或变成文字草稿", async () => {
  const v = await inputScene(),
    data = new Map();
  const event = {
    preventDefault() {},
    target: { closest: () => ({ dataset: { id: "1", p: "0" } }) },
    dataTransfer: {
      setData: (k, t) => data.set(k, t),
      getData: (k) => data.get(k),
      files: [],
      get types() {
        return [...data.keys()];
      },
    },
  };
  v.b.db.items[0].deleted = false;
  v.listeners.dragstart(event);
  await v.ui.act("open");
  v.listeners.drop(event);
  await new Promise((resolve) => setImmediate(resolve));
  assert(!v.b.writes && !v.ui.modal && !v.c.ctx.dirty);
});
for (const kind of ["archive", "trash"])
  test(kind + " 同库记录已被后续操作替换时旧按钮不再生效", async () => {
    const v = await noticeScene(kind),
      button = await v.offer();
    if (kind === "archive") v.a.db.undo.batch = "next";
    else v.a.db.items[0].moveRev++;
    v.ui.sync(structuredClone(v.a.db));
    await v.click(button);
    assert.equal(v.a.writes, 1);
  });
test("dirty 防线在主进程也先于选择和激活，继续编辑后仍可正常切库", async () => {
  const v = await inputScene();
  v.ui.capture(null, -1, "未保存");
  const select = v.c.ctx.select;
  let selected = 0;
  v.c.ctx.select = () => {
    selected++;
    return null;
  };
  const result = await v.c.call("open");
  assert.equal(selected, 0);
  assert.match(result.error, /保存/);
  assert(v.c.ctx.dirty);
  v.c.ctx.select = select;
  await v.ui.act("discard");
  assert(!v.c.ctx.dirty);
  await v.ui.act("open");
  assert.equal(v.c.ctx.lib, v.b);
});
test("空窗内迟到查询不回填，取消后仍可重新查原库", async () => {
  const v = await inputScene(),
    gate = Promise.withResolvers();
  v.ui.modal = "search";
  const query = v.t.i.query.bind(v.t.i);
  v.t.i.query = query;
  v.hold("contentQuery");
  v.ui.lookup();
  const pending = v.timers.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  v.c.ctx.confirm = () => gate.promise;
  const opening = v.ui.act("open");
  await v.release();
  await pending;
  assert.equal(v.nodes.matches.innerHTML, "");
  gate.resolve(false);
  v.hold(false);
  await opening;
  await v.timers.at(-1)();
  assert.equal(v.nodes.matches.innerHTML, "命中");
});
test("旧表单迟到的空检查结果不能继续读取剪贴板字节", async () => {
  const v = await inputScene(),
    wait = Promise.withResolvers();
  vm.runInContext(
    v.section("actions", "async function addFiles(", "function importOptions("),
    v.ui,
  );
  v.nodes.files = {};
  v.ui.desktop.inspect = () => wait.promise;
  let reads = 0;
  const pending = v.ui.addFiles([
    {
      arrayBuffer: async () => {
        reads++;
        return new ArrayBuffer(1);
      },
    },
  ]);
  v.nodes.files = {};
  wait.resolve({ data: null });
  await pending;
  assert.equal(reads, 0);
});
test("切换取消后，粘贴、文件选择和检索仍走当前会话", async () => {
  const v = await inputScene();
  v.c.ctx.confirm = async () => false;
  await v.ui.act("open");
  v.listeners.paste({
    clipboardData: { files: [], getData: () => "当前正文" },
    target: {},
    preventDefault() {},
  });
  assert.equal(v.nodes.text.value, "当前正文");
  assert(v.c.ctx.dirty);
  await v.ui.act("discard");
  v.nodes.upload.onchange({ target: { files: [{}] } });
  assert(v.ui.accepted && v.c.ctx.dirty);
  await v.ui.act("discard");
  await v.ui.act("search");
  assert.equal(v.ui.modal, "search");
});
test("旧选择器回到同库另一表单也不能添加附件", async () => {
  const v = await inputScene(),
    input = v.nodes.upload;
  v.nodes.files = {};
  input.onclick?.();
  v.nodes.files = {};
  input.onchange({ target: { files: [{}] } });
  assert(!v.ui.accepted && !v.c.ctx.dirty);
});
test("当前表单在检查成功与失败后分别接收附件和本次提示", async () => {
  const v = await inputScene(),
    { ui, nodes } = v;
  vm.runInContext(
    v.section("actions", "async function addFiles(", "function importOptions("),
    ui,
  );
  nodes.fileIssues = { textContent: "" };
  const before = nodes.toast.textContent;
  nodes.files = {};
  ui.desktop.inspect = async (file) =>
    file.ok
      ? { data: { name: "current.txt", size: 1 } }
      : { error: "校验失败" };
  await ui.addFiles([{ ok: true }, { name: "本次文件" }]);
  assert.equal(ui.draft[0].name, "current.txt");
  assert.match(nodes.fileIssues.textContent, /本次文件.*校验失败/);
  assert.equal(nodes.toast.textContent, before);
});

// 拖放的 FileList 会在事件返回后失效。只替换 DOM 和桥接回执，实际走监听器和收集表单。
async function attachmentScene() {
  const v = await inputScene(), { ui, nodes, section, listeners } = v;
  vm.runInContext(section("actions", "async function addFiles(", "function importOptions("), ui);
  const renders = [];
  ui.attachments = () => renders.push(ui.draft.map((f) => f.name));
  ui.openDialog = (kind, title, html) => {
    ui.modal = kind;
    assert.match(html, /role="status" aria-live="polite"/);
    for (const name of ["files", "fileProgress", "fileIssues", "dismissFiles"]) {
      assert(html.includes('id="' + name + '"'));
      nodes[name] = {
        textContent: "", hidden: name === "dismissFiles",
        set innerHTML(value) { assert.fail("反馈不得解析 HTML"); },
      };
    }
    assert(html.includes('data-a="dismissFiles"'));
  };
  nodes.saveStatus = { dataset: { blocked: "1", attachmentReview: "1" }, textContent: "待核对" };
  const drop = (where, files) => {
    const target = {
      dataset: { p: "-1" },
      classList: { add() {}, contains: (k) => where === "快速区" && k === "drop-pad" },
    };
    const event = {
      target: { closest: () => ["快速区", "收集箱"].includes(where) ? target : null },
      dataTransfer: { files, types: ["Files"], getData: () => assert.fail("不能降为文字") },
      preventDefault() {},
    };
    listeners.dragover(event);
    listeners.drop(event);
    files.length = 0;
  };
  return { ...v, drop, renders };
}
const markerHint = "所在目录或上级目录存在资料库或备份标记，请从库外的本地目录选择副本";
const attachmentTick = () => new Promise((resolve) => setImmediate(resolve));

for (const where of ["收集箱", "快速区", "普通页面", "已开弹窗"])
  test("附件反馈：" + where + " 允许、拒绝、混合与延迟均保留正确表单状态", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const mode of ["允许", "拒绝", "混合"]) {
      const { ui, nodes, drop, renders } = await attachmentScene();
      Object.assign(ui, { setTimeout, clearTimeout });
      if (where === "已开弹窗") ui.capture();
      const gate = Promise.withResolvers();
      let reads = 0, checks = 0;
      ui.desktop.inspect = async (f) => {
        checks++;
        await gate.promise;
        return f.ok ? { data: { name: "正确.txt", size: 3, source: "/隐藏路径/正确.txt", ticket: "ok" } }
          : { error: "拒绝 /隐藏路径", attachmentReason: "library-marker" };
      };
      const files = [];
      if (mode !== "允许") files.push({ name: "异常.txt", arrayBuffer() { reads++; } });
      if (mode !== "拒绝") files.push({ name: "正确.txt", ok: true });
      drop(where, files);
      assert.equal(ui.modal, "capture");
      assert.equal(checks, 1);
      assert.equal(nodes.fileProgress.textContent, "正在检查附件");
      gate.resolve();
      await attachmentTick();
      assert.equal(checks, mode === "混合" ? 2 : 1);
      assert.equal(reads, 0);
      assert.equal(nodes.fileProgress.textContent, "");
      assert.deepEqual([...renders.at(-1)], mode === "拒绝" ? [] : ["正确.txt"]);
      const expected = mode === "允许" ? "" : "异常.txt · " + markerHint;
      assert.equal(nodes.fileIssues.textContent, expected);
      ui.msg("无关通知");
      t.mock.timers.tick(3200);
      assert.equal(nodes.toast.textContent, "");
      assert.equal(nodes.fileIssues.textContent, expected);
      assert.equal(nodes.dismissFiles.hidden, !expected);
      assert.equal(nodes.saveStatus.textContent, "待核对");
      assert.equal(nodes.saveStatus.dataset.blocked, "1");
    }
  });

test("附件反馈：并发逆序完成，逐件保留，主动关闭和重新添加只清除本次提示", async () => {
  const { ui, nodes } = await attachmentScene();
  ui.capture();
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  ui.desktop.inspect = (f) => f.name === "甲" ? a.promise : b.promise;
  const first = ui.addFiles([{ name: "甲" }]);
  const second = ui.addFiles([{ name: "乙" }]);
  b.resolve({ error: "拒绝", attachmentReason: "inside-library" });
  await second;
  assert.match(nodes.fileIssues.textContent, /乙.*当前资料库/);
  assert.equal(nodes.fileProgress.textContent, "正在检查附件");
  a.resolve({ error: "拒绝", attachmentReason: "suspect-marker" });
  await first;
  assert.match(nodes.fileIssues.textContent, /乙.*当前资料库/);
  assert(nodes.fileIssues.textContent.includes("甲 · " + markerHint.replace("存在", "存在疑似")));
  assert.equal(nodes.fileProgress.textContent, "");
  await ui.act("dismissFiles");
  assert.equal(nodes.fileIssues.textContent, "");
  assert(nodes.dismissFiles.hidden);
  await ui.addFiles([{ name: "甲" }]);
  const waiting = Promise.withResolvers();
  ui.desktop.inspect = () => waiting.promise;
  const retry = ui.addFiles([{ name: "丙" }]);
  assert.equal(nodes.fileIssues.textContent, "");
  waiting.resolve({ data: { name: "丙", size: 1 } });
  await retry;
  assert.equal(nodes.fileIssues.textContent, "");
  assert.equal(ui.draft.length, 1);
});

test("附件反馈：选择与粘贴共用反馈，不暴露路径，只有临时内容失败给一次另存建议", async () => {
  const { ui, nodes, listeners } = await attachmentScene();
  ui.capture();
  ui.desktop.inspect = async () => ({ error: "读取失败 /隐藏位置/原件" });
  nodes.upload.onclick();
  nodes.upload.files = [{ name: "/隐藏位置/<样本>.txt" }];
  nodes.upload.onchange({ target: nodes.upload });
  await attachmentTick();
  assert.match(nodes.fileIssues.textContent, /<样本>\.txt/);
  assert.doesNotMatch(nodes.fileIssues.textContent, /隐藏位置|另存/);
  let reads = 0;
  const paste = () => listeners.paste({
    clipboardData: { files: [{ name: "片段", async arrayBuffer() { reads++; throw Error("/隐藏位置"); } }] },
    preventDefault() {},
  });
  ui.desktop.inspect = async () => ({ error: "没有访问权限" });
  paste();
  await attachmentTick();
  assert.equal(reads, 0);
  assert.equal(nodes.fileIssues.textContent, "片段 · 没有访问权限");
  for (const error of ["共享或同步位置可能传播删除，请另存到本地普通目录",
    "无法确认本地磁盘，请另存到本地普通目录"]) {
    ui.desktop.inspect = async () => ({ error });
    paste();
    await attachmentTick();
    assert.equal(reads, 0);
    assert.match(nodes.fileIssues.textContent, /本机普通目录/);
    assert.doesNotMatch(nodes.fileIssues.textContent, /另存/);
  }
  ui.desktop.inspect = async () => ({ data: null });
  paste();
  await attachmentTick();
  assert.equal(reads, 1);
  assert.equal(nodes.fileIssues.textContent, "片段 · 无法读取临时内容，请先另存至本地");
  ui.desktop.inspect = async () => ({ data: null, attachmentReason: "suspect-marker" });
  paste();
  await attachmentTick();
  assert.equal(reads, 1);
  assert.match(nodes.fileIssues.textContent, /疑似/);
  assert.equal(ui.draft.length, 0);
});

for (const change of ["切库", "关窗重开"])
  test("附件反馈：" + change + "后旧回执不改新表单的检查状态和错误", async () => {
    const { ui, nodes, open } = await attachmentScene();
    ui.capture();
    const old = Promise.withResolvers(), next = Promise.withResolvers();
    ui.desktop.inspect = () => old.promise;
    const previous = ui.addFiles([{ name: "前一张表单" }]);
    if (change === "切库") await open("/B", "B");
    else ui.closeDialog();
    ui.capture();
    ui.desktop.inspect = () => next.promise;
    const pending = ui.addFiles([{ name: "新表单" }]);
    old.reject(Error("旧错误"));
    await previous;
    assert.equal(nodes.fileProgress.textContent, "正在检查附件");
    assert.equal(nodes.fileIssues.textContent, "");
    next.resolve({ error: "没有访问权限" });
    await pending;
    assert.equal(nodes.fileIssues.textContent, "新表单 · 没有访问权限");
    assert.equal(nodes.fileProgress.textContent, "");
  });

test("附件反馈：并发已收录回执不关窗，重复和已关闭表单的有效票据各退一次", async () => {
  const { ui, nodes } = await attachmentScene();
  ui.capture();
  const wait = Promise.withResolvers(), released = [];
  ui.desktop.request = async (cmd, tickets) => {
    assert.equal(cmd, "release");
    released.push(...tickets);
    return {};
  };
  ui.desktop.inspect = async (f) => f.existing ? { data: { owner: 1 } } : wait.promise;
  const first = ui.addFiles([{ name: "正常" }]);
  await ui.addFiles([{ name: "已收录", existing: true }]);
  assert.equal(ui.modal, "capture");
  assert.match(nodes.fileIssues.textContent, /已收录.*已在资料库中/);
  wait.resolve({ data: { ticket: "a", name: "正常", size: 2, source: "/来源" } });
  await first;
  assert.equal(ui.draft.length, 1);
  ui.desktop.inspect = async () => ({ data: { ticket: "b", name: "重复", size: 2, source: "/来源" } });
  await ui.addFiles([{ name: "重复" }]);
  assert.match(nodes.fileIssues.textContent, /忽略重复来源/);
  assert.deepEqual(released, ["b"]);
  const late = Promise.withResolvers();
  ui.desktop.inspect = () => late.promise;
  const pending = ui.addFiles([{ name: "迟到" }]);
  ui.closeDialog();
  ui.capture();
  late.resolve({ data: { ticket: "c", name: "迟到", size: 2, source: "/另一个" } });
  await pending;
  assert.deepEqual(released, ["b", "a", "c"]);
  assert.equal(nodes.fileIssues.textContent, "");
  assert.equal(ui.draft.length, 0);
});

// 复用原详情入口和撤权回调。模拟节点跟随弹窗断开，避免只检查已经脱离页面的提示内容。
async function fileDetail(names, request) {
  const v = await delayedView(), { ui, nodes, section } = v;
  const calls = [], panels = [], record = {
    id: 7, removed: [],
    files: names.map((name, n) => ({ name, original: name, hash: "h" + n, key: "k" + n, size: 8 })),
  };
  const status = () => ({
    isConnected: true, textContent: "",
    set innerHTML(_) { assert.fail("状态区不能解析 HTML"); },
  });
  nodes.detailNotice = status();
  nodes.dismissDetailNotice = { hidden: true };
  nodes.body = { querySelectorAll: () => [], querySelector: () => null };
  nodes.overlay.querySelector = nodes.matches.querySelector = () => null;
  Object.assign(ui, {
    mode: "grid", get: id => id == record.id ? record : undefined,
    persist() {}, i: () => "", kb: () => "8 B", fm: () => "访达",
    extInfo: () => ({ label: "文档" }), isText: name => /\.(txt|md|markdown)$/i.test(name),
    desktop: { ...ui.desktop, request: async (cmd, arg, session) => {
      calls.push({ cmd, arg, session });
      return request(cmd, arg);
    } },
    detail: r => ui.attachmentList(r),
    openDialog(kind, title, html) {
      ui.modal = kind;
      nodes.overlay.innerHTML = html;
      for (const f of record.files) {
        const panel = {
          open: record.files.length === 1, isConnected: true,
          addEventListener(k, fn, opts) {
            assert.equal(k, "toggle");
            assert(opts.once);
            this.expand = fn;
          },
        };
        panels.push(panel);
        nodes["file-" + f.key] = { isConnected: true, closest: () => panel, querySelector() {} };
        nodes["fileError-" + f.key] = status();
      }
    },
  });
  vm.runInContext(
    section("actions", "function attachmentList(", "let previewGeneration =") +
    section("renderer", "async function showDetail(", "let rebuildRound ="), ui,
  );
  const close = ui.closeDialog;
  ui.closeDialog = () => {
    for (const panel of panels) panel.isConnected = false;
    for (const f of record.files) {
      nodes["file-" + f.key].isConnected = false;
      nodes["fileError-" + f.key].isConnected = false;
    }
    close();
  };
  const show = async (fromSearch = false) => {
    ui.modal = fromSearch ? "search" : "";
    await ui.showDetail(record.id);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { ui, nodes, show, calls, panels, record };
}

const stoppedPreview = { error: "索引已停用，不能读取附件预览" };
for (const suffix of ["pdf", "docx", "xlsx", "pptx", "doc", "xls", "other"])
  test("文件详情：普通 " + suffix + " 只画元信息，显式打开才发送键", async () => {
    const { show, ui, calls, nodes } = await fileDetail(["sample." + suffix], () => ({ data: undefined }));
    await show();
    assert.deepEqual(calls, []);
    assert.equal(ui.modal, "detail");
    assert.equal(nodes["file-k0"].isConnected, true);
    assert.match(nodes["file-k0"].innerHTML, /sample\./);
    const html = nodes.overlay.innerHTML;
    assert.match(html, /文档 · 8 B/);
    assert.match(html, /用系统默认应用打开.*在访达中显示.*另存为.*role="status" aria-live="polite".*id="file-k0"/s);
    await ui.act("openFile:k0");
    assert.deepEqual(calls.map(x => [x.cmd, x.arg]), [["openFile", "k0"]]);
    assert(calls[0].session);
  });

for (const name of ["a.txt", "a.md", "a.markdown", "a.png", "搜索.pdf"])
  test("文件详情：整库拒读撤回并在页内提示 " + name, async () => {
    const { show, ui, calls, nodes } = await fileDetail([name], () => stoppedPreview);
    await show(name.startsWith("搜索"));
    assert.deepEqual(calls.map(x => x.cmd), ["preview"]);
    assert.equal(ui.modal, "");
    assert.equal(nodes.overlay.innerHTML, "");
    assert(!nodes["file-k0"].isConnected);
    assert.match(nodes.detailNotice.textContent, /索引.*关闭/);
    assert(!nodes.dismissDetailNotice.hidden);
    await ui.act("dismissDetailNotice");
    assert.equal(nodes.detailNotice.textContent, "");
    assert(nodes.dismissDetailNotice.hidden);
  });

test("文件详情：混合附件按项展开，拒读时撤掉同窗全部副本", async () => {
  const { show, calls, panels, nodes } = await fileDetail(["a.pdf", "b.txt", "c.png"], () => stoppedPreview);
  await show();
  await panels[0].expand();
  assert.equal(calls.length, 0);
  assert.match(nodes["file-k0"].innerHTML, /a.pdf/);
  await panels[1].expand();
  assert.deepEqual(calls.map(x => x.arg.key), ["k1"]);
  assert(panels.every(p => !p.isConnected));
  await panels[2].expand();
  assert.equal(calls.length, 1);
  assert(nodes.detailNotice.textContent);
});

test("文件详情：独立通知先到，旧成功或拒读不能影响新面板", async () => {
  for (const result of [{ data: "旧正文" }, stoppedPreview]) {
    const late = Promise.withResolvers();
    const { show, ui, nodes, record } = await fileDetail(["a.txt"], () => late.promise);
    await show();
    const old = nodes["file-k0"];
    vm.runInContext("disableIndex({token:accessToken,generation:indexGeneration+1})", ui);
    assert(!old.isConnected && nodes.detailNotice.textContent);
    record.files[0].name = "next.pdf";
    await show();
    late.resolve(result);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.modal, "detail");
    assert.equal(nodes.detailNotice.textContent, "");
    assert.doesNotMatch(nodes["file-k0"].innerHTML, /旧正文|停用/);
  }
});

test("文件详情：单件缺件保留重新定位，改动或无原因码不显示重新定位且不误作整库停用", async () => {
  const missing = await fileDetail(["a.txt"], () => ({ error: "附件已变化", reason: "file-missing" }));
  await missing.show();
  assert.equal(missing.ui.modal, "detail");
  assert.match(missing.nodes["file-k0"].innerHTML, /重新定位/);
  assert.equal(missing.nodes.detailNotice.textContent, "");
  for (const reply of [{ error: "附件已变化", reason: "file-modified" }, { error: "附件已变化" }]) {
    const v = await fileDetail(["a.txt"], () => reply);
    await v.show();
    assert.equal(v.ui.modal, "detail");
    assert.doesNotMatch(v.nodes["file-k0"].innerHTML || "", /重新定位|liberr/);
    assert.equal(v.nodes.detailNotice.textContent, "");
  }
});

test("文件详情：系统拒绝和旧文件转换要求留在本件，未知错误不泄露路径", async () => {
  for (const error of ["无法打开文件，请检查默认应用或在文件管理器中显示", "请用可信软件另存为 DOCX 或 XLSX", "旧版文档请先转换", "/private/path"]) {
    const { show, nodes, ui, calls } = await fileDetail(["file.doc"], () => ({ error }));
    await show();
    await ui.act("openFile:k0");
    const hint = nodes["fileError-k0"].textContent;
    assert.equal(ui.modal, "detail");
    assert(hint && !hint.includes("/private/"));
    if (!error.startsWith("/")) assert.equal(hint, error);
    assert.equal(calls.length, 1);
    assert.match(nodes.overlay.innerHTML, /reveal:k0.*export:k0/);
  }
});

test("文件详情：同一附件并发打开与重开面板不接收旧失败", async () => {
  for (const reopen of [false, true]) {
    const late = Promise.withResolvers();
    let n = 0;
    const { show, ui, nodes } = await fileDetail(["sample.pdf"], () => ++n === 1 ? late.promise : { data: undefined });
    await show();
    const pending = ui.act("openFile:k0");
    if (reopen) { ui.closeDialog(); await show(); }
    await ui.act("openFile:k0");
    late.resolve({ error: "旧版文档请先转换" });
    await pending;
    assert.equal(n, 2);
    assert.equal(nodes["fileError-k0"].textContent, "");
  }
});

for (const count of [1, 2])
  test("文件详情：同坐标快速连击保护，保留键盘和稍后点击 " + count, async () => {
    const { ui, show } = await fileDetail(["doc.pdf"], () => assert.fail("不得自动打开"));
    await show();
    const base = { clientX: 350, clientY: 290, button: 0, pointerId: 3, detail: 1, timeStamp: 100 };
    ui.rememberDetailClick(base);
    const tap = (changes, blocked) => {
      let prevented = 0, stopped = 0;
      ui.guardDetailClick({
        ...base, type: "click", timeStamp: 200, detail: count, target: { closest: () => ({}) },
        preventDefault: () => prevented++, stopImmediatePropagation: () => stopped++, ...changes,
      });
      assert.equal(prevented, +blocked);
      assert.equal(stopped, +blocked);
    };
    tap({ type: "pointerdown", detail: 0 }, true);
    tap({ timeStamp: 700 }, true);
    tap({ clientX: 353 }, true);
    tap({ detail: 0 }, false);
    tap({ pointerId: 4 }, false);
    tap({ clientY: 320 }, false);
    tap({ timeStamp: 600 }, false);
    vm.runInContext("dialogRound++", ui);
    tap({}, false);
  });

// 采用真实合成库、登记、受保护节点与生产 IPC 切片，测试替身只接管
// 测试排序宿主、系统选择框和系统动作，不能替主进程决定是否放行。
async function originalFixture(t, names = ["图.png", "摘录.txt", "档.pdf"]) {
  const fs = require("node:fs/promises");
  const root = await fs.mkdtemp(join(require("node:os").tmpdir(), "original-"));
  let host;
  t.after(async () => {
    await host?.index.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const lib = await require("../library").Library.create(join(root, "资料"), "key");
  const files = [];
  for (const name of names) {
    const path = join(root, name);
    await fs.writeFile(path, name === "旧头.docx" ? Buffer.from("d0cf11e0a1b11ae1", "hex") : "原件正文");
    files.push(await lib.describe(path));
  }
  await lib.save({ transfer: "copy", title: "样本", text: "", note: "", src: "", p: -1, dir: 0, files });
  host = require("./session.cjs").sessionIndex(root, lib);
  const i = host.index, calls = [];
  await fs.mkdir(i.paths(lib).dir, { mode: 0o700 });
  const c = require("./channel.cjs")({ i, lib, guard: { ...host.guard } }, async () => true, false);
  const ctx = c.ctx;
  Object.assign(ctx, {
    guard: { ...host.guard, requireOrder: ctx.guard.requireOrder },
    fs, protection: require("../protection"),
    shell: {
      async openPath(p) { calls.push(["open", p]); return ""; },
      showItemInFolder(p) { calls.push(["reveal", p]); },
    },
    dialog: { async showSaveDialog() { return { filePath: join(root, "副本") }; } },
  });
  const request = () => ({
    rev: lib.db.rev, id: lib.db.items[0].id,
    files: lib.db.items[0].files.map(({ key, hash }) => ({ key, hash })),
  });
  const access = async (arg = request()) => (await c.call("fileAccess", arg)).data;
  const allow = async (mode = "file-actions-only") => {
    const permit = await access();
    assert(permit.ticket && !JSON.stringify(permit).includes(root));
    assert.deepEqual(Array.from(permit.files, x => x.mode), request().files.map(() => mode));
    return permit;
  };
  const act = (permit, cmd = "openFile", n = 0) =>
    c.call(cmd, { ticket: permit.ticket, key: permit.files[n].key });
  return { fs, root, lib, i, host, c, ctx, calls, request, access, allow, act };
}

test("原件核准：未建、已清空、已核准未同步与同步后，图文及 PDF 分态且不自动续建", async t => {
  const { lib, i, host, allow, act, calls, c } = await originalFixture(t);
  for (const route of ["untracked", "cleared", "unsynced", "preview"]) {
    if (route === "cleared") await host.clear();
    if (route === "unsynced") host.approve();
    if (route === "preview") {
      assert(await i.sync(lib, undefined, true));
      // 同步会先交回版次，正文的在用回执要等线程完成选代。
      let result;
      for (let n = 0; n < 100; n++) {
        result = await i.query("原件正文");
        if (result.working === false) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(result.working, false);
      assert(result.hits.some(hit => hit.key === lib.db.items[0].files[1].key));
    }
    assert.equal(i.originalRoute(lib), route);
    const before = calls.length, generation = i.generation, worker = i.worker;
    const permit = await allow(route === "preview" ? route : undefined);
    assert.equal(calls.length, before);
    for (const [n, { key }] of permit.files.entries()) {
      const result = await c.call("preview", { key, token: "t", rev: lib.db.rev });
      if (route !== "preview") assert.equal(result.error, stoppedPreview.error);
      else if (n === 1) assert.equal(result.data, "原件正文", JSON.stringify(result));
      else assert.equal(result.data, null);
      assert.equal((await act(permit, "openFile", n)).error, undefined);
      assert.equal(calls.at(-1)[1], await lib.file(lib.db.items[0].files[n]));
    }
    assert.equal(calls.length, before + 3);
    assert.equal(i.generation, generation);
    assert.equal(i.worker, worker);
    assert.equal(i.originalRoute(lib), route);
  }
});

test("原件核准：未知、失权、清理、保护件、登记异常及未建分区残留均无操作许可", async t => {
  const { fs, i, host, lib, access, allow, ctx, calls, act } = await originalFixture(t);
  const permit = await allow(), local = host.guard.local, probe = local.untracked;
  const { stop, dir } = i.paths(lib);
  const denied = async () => assert.equal((await access()).mode, "deny");
  local.untracked = () => false;
  assert((await act(permit)).error);
  await denied();
  local.untracked = () => { throw Error("权限未知"); };
  await denied();
  local.untracked = probe;
  i.stopping = true;
  await denied();
  i.stopping = false;
  for (const group of [i.isolated, i.awaitingRetry, i.unavailable]) {
    group.add(stop);
    await denied();
    group.delete(stop);
  }
  for (const p of [join(dir, "cancel.pending"), join(dir, "content.sqlite"), stop]) {
    await fs.writeFile(p, "clearing", { mode: 0o600 });
    await denied();
    await fs.unlink(p);
  }
  const session = i.publicationSession;
  i.publicationSession = () => false;
  await denied();
  i.publicationSession = session;
  await allow();
  ctx.guard.requireOrder = () => { throw Error("失权"); };
  await denied();
  assert.deepEqual(calls, []);
});

test("原件核准：同键已移除或已回收，即使清单、登记已共同更新仍拒绝", async t => {
  const { lib, host, request, access, allow, act, calls, c } = await originalFixture(t);
  const first = await allow(), old = request();
  await lib.commit(db => { const row = db.items[0]; row.removed.push(row.files.pop()); });
  host.register();
  assert.equal((await access({ ...old, rev: lib.db.rev })).mode, "deny");
  assert((await act(first, "reveal", 2)).error);
  const next = await allow();
  assert((await c.call("export", { key: old.files[2].key, ticket: next.ticket })).error);
  await lib.commit(db => { db.items[0].deleted = 1; });
  host.register();
  assert((await act(next)).error);
  assert.equal((await access()).mode, "deny");
  assert.deepEqual(calls, []);
});

test("原件核准：会话、主帧、版次、附件摘要、登记或清单不符均不得沿用旧票", async t => {
  const { root, lib, c, ctx, request, access, allow, act, fs, calls, i } = await originalFixture(t);
  assert((await c.raw("library", "fileAccess", request(), "old")).error);
  for (const arg of [{ ...request(), rev: 0 }, { ...request(), id: -1 }, { ...request(), files: [] }])
    assert.equal((await access(arg)).mode, "deny");
  const forged = request();
  forged.files[1].hash = "0".repeat(64);
  assert.equal((await access(forged)).mode, "deny");
  const frame = ctx.win.webContents.mainFrame;
  const permit = await allow();
  frame.frameToken = "other";
  assert((await act(permit)).error);
  frame.url = "about:blank";
  assert.equal((await access()).mode, "deny");
  frame.url = "file:///app/index.html";
  const prior = await allow();
  ctx.accessToken = "new";
  assert((await act(prior)).error);
  const p = await allow();
  i.invalidate();
  assert((await act(p)).error);
  const q = await allow();
  lib.db.rev++;
  assert((await act(q)).error);
  lib.db.rev--;
  for (const file of [join(lib.root, "library.json"), join(root, "location-v2.json")]) {
    const ticket = await allow();
    const bytes = await fs.readFile(file);
    await fs.writeFile(file, "{}");
    assert((await act(ticket)).error);
    assert.equal((await access()).mode, "deny");
    await fs.writeFile(file, bytes);
  }
  assert.deepEqual(calls, []);
});

test("原件核准：关闭、新详情及裸键无法借用先前许可，三个动作均核回原件", async t => {
  const { c, fs, root, calls, allow, act } = await originalFixture(t);
  const old = await allow(), p = await allow();
  for (const cmd of ["openFile", "export", "reveal"]) {
    assert((await c.call(cmd, p.files[0].key)).error);
    assert((await act(old, cmd)).error);
  }
  assert.deepEqual(calls, []);
  assert.equal((await act(p, "reveal")).error, undefined);
  assert.equal((await act(p, "export")).error, undefined);
  assert.equal(await fs.readFile(join(root, "副本"), "utf8"), "原件正文");
  await c.call("fileDismiss", p.ticket);
  assert((await act(p)).error);
  assert.deepEqual(calls.map(x => x[0]), ["reveal"]);
});

test("原件核准：同长一字节篡改，选择前后均不能打开、定位或导出", async t => {
  const { fs, root, lib, calls, allow, act } = await originalFixture(t);
  const path = await lib.file(lib.db.items[0].files[1]);
  const p = await allow();
  const data = await fs.readFile(path);
  data[0] ^= 1;
  await fs.writeFile(path, data);
  assert((await act(p, "openFile", 1)).error);
  for (const cmd of ["openFile", "reveal", "export"]) {
    const next = await allow();
    assert((await act(next, cmd, 1)).error);
  }
  await assert.rejects(fs.stat(join(root, "副本")), { code: "ENOENT" });
  assert.deepEqual(calls, []);
});

test("原件核准：混合附件里的换件和缺件只撤本件，同内容换节点不能沿用", async t => {
  const { lib, fs, calls, access, allow, act } = await originalFixture(t);
  const p = await allow(), file = await lib.file(lib.db.items[0].files[0]);
  await fs.rename(file, file + ".old");
  await fs.copyFile(file + ".old", file);
  assert.match((await act(p)).error, /附件已变化/);
  assert.equal((await act(p, "openFile", 2)).error, undefined);
  await fs.unlink(file);
  const q = await access();
  assert.deepEqual(Array.from(q.files, x => x.mode), ["deny", "file-actions-only", "file-actions-only"]);
  assert((await act(q)).error);
  assert.equal((await act(q, "reveal", 1)).error, undefined);
  assert.deepEqual(calls.map(x => x[0]), ["open", "reveal"]);
});

for (const ext of ["ppt", "csv"])
  test("原件核准：异步确认后重验帧、授权及原件 " + ext, async t => {
    const { ctx, i, fs, lib, allow, act, calls } = await originalFixture(t, ["测试." + ext]);
    const file = await lib.file(lib.db.items[0].files[0]);
    let confirmed = 0;
    for (const change of [
      () => { ctx.win.webContents.mainFrame.frameToken += "-"; },
      () => i.invalidate(),
      async () => { const bytes = await fs.readFile(file); bytes[0] ^= 1; await fs.writeFile(file, bytes); },
    ]) {
      const p = await allow();
      ctx.confirm = async () => { confirmed++; await attachmentTick(); await change(); return true; };
      assert((await act(p)).error);
    }
    assert.equal(confirmed, 3);
    assert.deepEqual(calls, []);
  });

test("原件核准：另存选择或整件核验等待时换代，不允许落盘和系统调用", async t => {
  const { ctx, fs, root, i, lib, calls, allow, act } = await originalFixture(t);
  const p = await allow();
  const dest = join(root, "不可写");
  ctx.dialog.showSaveDialog = async () => { i.invalidate(); return { filePath: dest }; };
  assert((await act(p, "export")).error);
  await assert.rejects(fs.stat(dest), { code: "ENOENT" });
  const next = await allow(), verify = lib.verify.bind(lib);
  lib.verify = async f => { const path = await verify(f); i.invalidate(); return path; };
  assert((await act(next, "reveal")).error);
  assert.deepEqual(calls, []);
});

test("原件核准：旧格式、伪装 OLE 与未知后缀保持拒绝，系统错误不泄露路径", async t => {
  const { ctx, allow, act, calls } = await originalFixture(t,
    ["旧.doc", "旧.xls", "旧头.docx", "未知.xyz", "新.pdf"]);
  const p = await allow();
  for (const [j, pattern] of [/DOCX/, /XLSX/, /旧版文档/, /文件管理器/].entries())
    assert.match((await act(p, "openFile", j)).error, pattern);
  assert.deepEqual(calls, []);
  ctx.shell.openPath = async path => "错误路径 " + path;
  assert.equal((await act(p, "openFile", 4)).error, "无法打开文件，请检查默认应用或在文件管理器中显示");
});

async function ordinaryClick(view) {
  await view.ui.showDetail(view.record.id, -1, 0, { detail: 1, pointerId: 2 });
  await attachmentTick();
}
const originalReply = (...modes) => ({ data: modes.map((mode, i) => ({ key: "k" + i, mode })) });

for (const name of ["a.png", "a.txt", "a.md", "a.pdf"])
  test("普通详情核准：仅操作时不发预览或写入大图与正文 " + name, async () => {
    const v = await fileDetail([name], cmd => {
      assert.equal(cmd, "fileAccess");
      return originalReply("file-actions-only");
    });
    await ordinaryClick(v);
    assert.deepEqual(v.calls.map(x => x.cmd), ["fileAccess"]);
    assert.equal(v.calls[0].arg.files[0].hash, "h0");
    assert.equal(v.ui.modal, "detail");
    assert.match(v.nodes["file-k0"].textContent, /本地索引未就绪.*默认应用/);
    assert.equal(v.nodes["file-k0"].innerHTML, undefined);
  });

test("普通详情核准：明确拒绝、空答复和未知状态不能触发内览或补授权", async () => {
  for (const reply of [originalReply("deny"), originalReply("unknown"), { error: "拒绝" }, { data: [] }]) {
    const v = await fileDetail(["a.txt"], () => reply);
    await ordinaryClick(v);
    assert.deepEqual(v.calls.map(x => x.cmd), ["fileAccess"]);
    assert.match(v.nodes["file-k0"].textContent, /暂时无法确认这个文件的状态|请检查资料库后重新点开/);
    assert.equal(v.nodes["file-k0"].innerHTML, undefined);
  }
});

test("普通详情核准：混合多件独立展开，单件拒绝不撤其余可用项", async () => {
  const v = await fileDetail(["a.png", "b.txt", "c.pdf"], cmd => {
    assert.equal(cmd, "fileAccess");
    return originalReply("deny", "file-actions-only", "file-actions-only");
  });
  await ordinaryClick(v);
  for (const panel of v.panels) await panel.expand();
  assert.deepEqual(v.calls.map(x => x.cmd), ["fileAccess"]);
  assert.match(v.nodes["file-k0"].textContent, /暂时无法确认这个文件的状态|请检查资料库后重新点开/);
  for (const key of ["k1", "k2"]) assert.match(v.nodes["file-" + key].textContent, /默认应用/);
  assert(v.panels.every(panel => panel.isConnected));
});

test("普通详情核准：搜索命中来源和详情重绘在禁读时只撤回，不能补发文件操作查询", async () => {
  for (const kind of ["search", "detail"]) {
    const v = await fileDetail(["命中.txt"], () => stoppedPreview);
    v.ui.modal = kind;
    if (kind === "detail")
      v.nodes.overlay.querySelector = q => q === ".full[data-search]" ? {} : null;
    await ordinaryClick(v);
    assert.deepEqual(v.calls.map(x => x.cmd), ["preview"]);
    assert.equal(v.ui.modal, "");
    assert.match(v.nodes.detailNotice.textContent, /索引.*关闭/);
  }
});

test("普通详情核准：已批预览遇整库禁读立刻撤销，不改读原件或保留按钮", async () => {
  const v = await fileDetail(["a.png"], cmd => cmd === "fileAccess" ? originalReply("preview") : stoppedPreview);
  await ordinaryClick(v);
  assert.deepEqual(v.calls.map(x => x.cmd), ["fileAccess", "preview"]);
  assert.equal(v.ui.modal, "");
  assert(!v.nodes["file-k0"].isConnected);
  assert.equal(v.nodes.overlay.innerHTML, "");
});

for (const pending of ["fileAccess", "preview"])
  test("普通详情核准：停用后重新点击新建节点，忽略原视图迟到的 " + pending, async () => {
    const late = Promise.withResolvers();
    let first = true;
    const v = await fileDetail(["a.txt"], cmd =>
      !first ? originalReply("file-actions-only") : cmd === pending ? late.promise : originalReply("preview"));
    await ordinaryClick(v);
    const old = v.nodes["file-k0"];
    vm.runInContext("disableIndex({token:accessToken,generation:indexGeneration+1})", v.ui);
    assert(!old.isConnected && !v.nodes.overlay.innerHTML && v.nodes.detailNotice.textContent);
    first = false;
    await ordinaryClick(v);
    const current = v.nodes["file-k0"];
    assert.notEqual(current, old);
    late.resolve(pending === "preview" ? { data: "过期正文" } : originalReply("preview"));
    await attachmentTick();
    assert.equal(v.ui.modal, "detail");
    assert.match(current.textContent, /默认应用/);
    assert.equal(current.innerHTML, undefined);
    assert.equal(v.calls.filter(x => x.cmd === "preview").length, +(pending === "preview"));
  });

test("普通详情核准：单件版本更换后迟到的许可失效", async () => {
  const late = Promise.withResolvers();
  const v = await fileDetail(["a.txt"], () => late.promise);
  await ordinaryClick(v);
  v.record.files[0] = { ...v.record.files[0], hash: "新摘要" };
  late.resolve(originalReply("preview"));
  await attachmentTick();
  assert.equal(v.calls.length, 1);
  assert.equal(v.nodes["file-k0"].innerHTML, undefined);
  assert.equal(v.nodes["file-k0"].textContent, undefined);
});

test("普通详情核准：仅操作时系统错误在详情内持久提示，保留其余按钮", async () => {
  const reason = "无法打开文件，请检查默认应用或在文件管理器中显示";
  const v = await fileDetail(["a.txt"], cmd =>
    cmd === "fileAccess" ? originalReply("file-actions-only") : { error: reason });
  await ordinaryClick(v);
  await v.ui.act("openFile:k0");
  await attachmentTick();
  assert.equal(v.nodes["fileError-k0"].textContent, reason);
  assert.match(v.nodes.overlay.innerHTML, /reveal:k0.*export:k0/);
  assert.equal(v.ui.modal, "detail");
  assert.deepEqual(v.calls.map(x => x.cmd), ["fileAccess", "openFile"]);
});

test("普通详情核准：脚本、模型或批量任务不能通过页面桥伪造用户点击和操作票", async () => {
  let api;
  const calls = [];
  vm.runInNewContext(readFileSync(join(__dirname, "..", "preload.js"), "utf8"), {
    window: new EventTarget(),
    process: { isMainFrame: true, contextIsolated: true, sandboxed: true },
    require: () => ({
      contextBridge: { exposeInMainWorld(_, value) { api = value; } },
      ipcRenderer: { invoke(...args) { calls.push(args); } },
    }),
  });
  for (const cmd of ["fileAccess", "openFile", "reveal", "export"]) {
    const result = await api.request(cmd, { id: 7, ordinary: true, key: "k0", ticket: "fake" }, "t");
    assert(result.error);
  }
  await assert.rejects(api.request("fileDismiss", "fake", "t"));
  assert.deepEqual(calls, []);
});

// 每次查验都通过内部查询和原 preview 取得回执，不能用页面的“已同步”字段代替。
function searchRequest(v, n = 0, panel = require("node:crypto").randomUUID()) {
  const search = { ...v.request(), panel };
  return { search, token: "t", rev: search.rev, key: search.files[n].key };
}
async function waitOriginalText(v) {
  await v.host.clear();
  v.host.approve();
  assert(await v.i.sync(v.lib, undefined, true));
  for (let n = 0; n < 100; n++) {
    const result = await v.i.query("原件正文");
    if (result.working === false && result.hits.length) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("未等到真实正文命中");
}

test("搜索原件：同步后逐件通过预览才允许三动作，重绘重新核准并废旧票", async t => {
  const v = await originalFixture(t, ["图.png", "摘录.txt", "档.pdf", "摘要.md"]);
  await waitOriginalText(v);
  const first = searchRequest(v);
  const p = await v.c.call("preview", first);
  assert.equal(p.data, null);
  assert(p.ticket && p.stamp);
  const missing = { ticket: p.ticket, key: v.request().files[1].key };
  assert((await v.c.call("openFile", missing)).error);
  for (const n of [1, 2, 3]) {
    const req = searchRequest(v, n, first.search.panel);
    const answer = await v.c.call("preview", req);
    assert.equal(answer.ticket, p.ticket);
    assert.equal(answer.data, n === 2 ? null : "原件正文");
    assert.equal((await v.c.call("openFile", { ticket: p.ticket, key: req.key })).error, undefined);
  }
  for (const command of ["reveal", "export"])
    assert.equal((await v.c.call(command, missing)).error, undefined);
  assert.equal(await v.fs.readFile(join(v.root, "副本"), "utf8"), "原件正文");
  const update = await v.c.call("preview", searchRequest(v, 1));
  assert(update.ticket && update.ticket !== p.ticket);
  assert((await v.c.call("openFile", missing)).error);
  assert.equal((await v.c.call("openFile", { ...missing, ticket: update.ticket })).error, undefined);
  assert.deepEqual(v.calls.map(q => q[0]), ["open", "open", "open", "reveal", "open"]);
});

test("搜索原件：未建、清理中、已清空和未同步不得降级或返回票据", async t => {
  const v = await originalFixture(t);
  for (const phase of ["untracked", "clearing", "cleared", "unsynced"]) {
    if (phase === "clearing") v.i.stopping = true;
    if (phase === "cleared") { v.i.stopping = false; await v.host.clear(); }
    if (phase === "unsynced") v.host.approve();
    for (const n of [0, 1, 2]) {
      const reply = await v.c.call("preview", searchRequest(v, n));
      assert.equal(reply.error, stoppedPreview.error);
      assert.deepEqual(Object.keys(reply), ["error"]);
    }
  }
  assert.deepEqual(v.calls, []);
});

test("搜索原件：同步后原预览拒绝、清理撤权、移除和回收记录无票", async t => {
  const v = await originalFixture(t);
  await waitOriginalText(v);
  const req = searchRequest(v, 1), success = await v.c.call("preview", req);
  assert(success.ticket);
  const original = v.i.preview;
  v.i.preview = () => null;
  const denied = await v.c.call("preview", req);
  assert.equal(denied.error, "附件已变化");
  assert(!denied.ticket && !denied.data);
  assert((await v.c.call("openFile", { ticket: success.ticket, key: req.key })).error);
  v.i.preview = original;
  const next = await v.c.call("preview", searchRequest(v, 2));
  assert(next.ticket);
  await v.host.clear();
  assert((await v.c.call("reveal", { ticket: next.ticket, key: v.request().files[2].key })).error);
  await v.lib.commit(db => { const row = db.items[0]; row.removed.push(row.files.splice(1, 1)[0]); });
  v.host.register();
  const removed = { ...searchRequest(v), key: req.key };
  assert(!(await v.c.call("preview", removed)).ticket);
  await v.lib.commit(db => { db.items[0].deleted = 1; });
  v.host.register();
  assert(!(await v.c.call("preview", searchRequest(v))).ticket);
  assert.deepEqual(v.calls, []);
});

test("搜索原件：预览等待期间换代不得交出正文或许可", async t => {
  const v = await originalFixture(t);
  await waitOriginalText(v);
  const previous = v.i.request.bind(v.i);
  v.i.request = async (...args) => {
    const result = await previous(...args);
    v.i.invalidate();
    return result;
  };
  const r = await v.c.call("preview", searchRequest(v, 1));
  assert(r.error && !r.ticket && !r.data);
  assert.deepEqual(v.calls, []);
});

test("搜索原件：收藏提交新版后独立核回，换节点及撤权不续用", async t => {
  const v = await originalFixture(t);
  const old = await v.allow(), before = v.lib.db.rev;
  await v.lib.commit(db => { db.items[0].fav = true; });
  v.host.register();
  assert.equal(v.lib.db.rev, before + 1);
  assert((await v.act(old)).error);
  const request = v.request();
  request.files.forEach((f, n) => { f.prior = old.files[n].stamp; });
  const updated = await v.access(request);
  assert(updated.ticket && updated.ticket !== old.ticket);
  assert.equal((await v.act(updated)).error, undefined);
  const file = await v.lib.file(v.lib.db.items[0].files[0]);
  await v.fs.rename(file, file + ".old");
  await v.fs.copyFile(file + ".old", file);
  const changed = await v.access(request);
  assert.equal(changed.files[0].mode, "deny");
  assert((await v.act(changed)).error);
  v.i.publicationSession = () => false;
  assert.equal((await v.access(request)).mode, "deny");
  assert.equal(v.calls.length, 1);
});

// 隔离桥单测仅模拟事件形状和节点归属，真实可信输入另由 Electron 窗口验证。
function originalBridge() {
  const listeners = {}, calls = [], commands = [], id = 7, files = [{ key: "k", hash: "h" }];
  let api, panel, origin, rev = 1, sequence = 0;
  const node = action => ({
    isConnected: true, dataset: { a: action }, parentElement: { dataset: {}, matches: () => false },
    matches(s) { return s.includes(".file-actions") && /^(openFile|reveal|export):/.test(action); },
    closest(s) {
      if (s === "button[data-a]") return this;
      if (s.includes("#matches")) return action.startsWith("hit:") ? origin : null;
    },
  });
  const hit = node("hit:7:0"), row = node("detail:7"), q = { matches: s => s.endsWith("#q") };
  const list = { querySelector: s => s.includes("hit:") ? hit : row };
  const dom = {
    querySelector(s) {
      if (s.endsWith("#matches")) return list;
      if (s.endsWith(".full")) return panel;
      if (s === "#overlay .dialog") return origin;
    },
    getElementById: k => k === "file-k" ? panel?.body : {},
  };
  function show(search) {
    if (origin) origin.isConnected = false;
    if (panel) panel.isConnected = false;
    origin = { isConnected: true };
    const buttons = ["openFile", "reveal", "export"].map(k => node(k + ":k"));
    const body = { closest: () => ({ querySelectorAll: () => buttons }) };
    const fav = node("fav:7"), check = node("checkOriginal:7");
    panel = {
      body, buttons, fav, check, isConnected: true, dataset: { record: "7", rev: String(rev) },
      hasAttribute: s => s === "data-search" && search,
      contains: b => [body, ...buttons, fav, check].includes(b),
    };
    return panel;
  }
  origin = { isConnected: true };
  vm.runInNewContext(readFileSync(join(__dirname, "..", "preload.js"), "utf8"), {
    window: { document: dom, addEventListener(k, fn) { (listeners[k] ||= []).push(fn); } },
    document: dom, crypto: require("node:crypto"),
    MutationObserver: class { observe() {} disconnect() {} },
    process: { isMainFrame: true, contextIsolated: true, sandboxed: true },
    require: () => ({
      contextBridge: { exposeInMainWorld(_, value) { api = value; } },
      ipcRenderer: { async invoke(channel, cmd, arg, session) {
        assert.equal(channel, "library");
        calls.push({ cmd, arg, session });
        if (cmd === "fav") return { data: { rev: ++rev } };
        if (cmd === "preview") return arg.search
          ? { data: "正文", ticket: "s" + ++sequence, stamp: "原节点" }
          : { data: "正文" };
        if (cmd === "fileAccess") return { data: { ticket: "a" + ++sequence,
          files: [{ mode: "file-actions-only", key: "k", stamp: "原节点" }] } };
        commands.push({ cmd, arg });
        return { data: true };
      } },
    }),
  });
  function gesture(target, trusted = true) {
    dom.activeElement = target;
    for (const type of target === q ? ["keydown"] : ["pointerdown", "click"]) {
      const event = { target, type, eventPhase: 2, button: 0, pointerId: 3, isPrimary: true,
        detail: 1, key: type === "keydown" ? "Enter" : undefined, isTrusted: trusted,
        composedPath: () => [target] };
      for (const f of listeners[type]) f(event);
    }
  }
  const prepare = () => api.prepareDetail(id, rev, "t", files);
  const preview = () => api.request("preview", { key: "k", rev, token: "t", search: { fake: true } }, "t");
  const access = () => api.request("fileAccess", { id, rev, files }, "t");
  return { api, calls, commands, show, gesture, prepare, preview, access, hit, q };
}

for (const method of ["hit", "q"])
  test("搜索原件：隔离桥仅在可信选择并通过预览后允许三动作 " + method, async () => {
    const v = originalBridge();
    v.gesture(v[method]);
    const bind = v.prepare();
    const panel = v.show(true);
    assert(bind());
    assert(!v.api.searchReady("k", "t"));
    const result = await v.preview();
    assert.deepEqual(Object.keys(result), ["data"]);
    assert(v.api.searchReady("k", "t"));
    assert(v.calls[0].arg.search.panel && !v.calls[0].arg.search.fake);
    for (const button of panel.buttons) {
      const cmd = button.dataset.a.split(":")[0];
      v.gesture(button);
      assert((await v.api.request(cmd, "k", "t")).data);
    }
    assert.deepEqual(v.commands.map(x => x.cmd), ["openFile", "reveal", "export"]);
    assert(v.commands.every(x => x.arg.ticket === "s1"));
    const renew = v.prepare();
    const redraw = v.show(true);
    assert(renew());
    assert(!v.api.searchReady("k", "t"));
    await v.preview();
    v.gesture(redraw.buttons[0]);
    await v.api.request("openFile", "k", "t");
    assert.equal(v.commands.at(-1).arg.ticket, "s2");
  });

test("搜索原件：合成点击和回车不能建立搜索票或伪造查询来源", async () => {
  for (const method of ["hit", "q"]) {
    const v = originalBridge();
    v.gesture(v[method], false);
    assert(!v.prepare());
    const panel = v.show(true);
    await v.preview();
    assert(!v.calls[0].arg.search && !v.api.searchReady("k", "t"));
    v.gesture(panel.buttons[0]);
    assert((await v.api.request("openFile", "k", "t")).error);
    assert.equal(v.commands.length, 0);
  }
});

test("搜索原件：重复拖入后需真实核验，收藏只交接新版依据，不继承旧票", async () => {
  const v = originalBridge(), initial = v.show(false);
  assert((await v.access()).error);
  v.gesture(initial.check, false);
  assert(!v.prepare());
  v.gesture(initial.check);
  const bind = v.prepare(), first = v.show(false);
  assert(bind());
  assert.equal((await v.access()).data[0].mode, "file-actions-only");
  v.gesture(first.fav);
  await v.api.request("fav", { id: 7 }, "t");
  const renew = v.prepare(), current = v.show(false);
  assert(renew());
  assert((await v.access()).data);
  assert.equal(v.calls.at(-1).arg.rev, 2);
  assert.equal(v.calls.at(-1).arg.files[0].prior, "原节点");
  v.gesture(first.buttons[0]);
  assert((await v.api.request("openFile", "k", "t")).error);
  v.gesture(current.buttons[0]);
  await v.api.request("openFile", "k", "t");
  assert.equal(v.commands[0].arg.ticket, "a2");
  v.gesture(current.fav, false);
  await v.api.request("fav", { id: 7 }, "t");
  assert(!v.prepare());
});

test("搜索原件：自动定位图片或文本不发预览，面板有可键盘操作的核验入口", async () => {
  for (const name of ["a.png", "a.txt", "a.pdf"]) {
    const v = await fileDetail([name], () => assert.fail("自动定位不能申请许可"));
    await v.ui.showDetail(7, -1, 0, undefined, true);
    assert.deepEqual(v.calls, []);
    assert.match(v.nodes.overlay.innerHTML, /这份附件已在资料库中.*<button[^>]*data-a="checkOriginal:7">重新检查文件/);
    assert.match(v.nodes["file-k0"].textContent, /请先点击/);
  }
});

test("搜索原件：回收站不出现核验入口", async () => {
  const v = await fileDetail(["已删.txt"], () => ({ error: "附件已失效" }));
  v.record.deleted = 1;
  await ordinaryClick(v);
  assert.doesNotMatch(v.nodes.overlay.innerHTML, /checkOriginal/);
  assert.deepEqual(v.calls.map(x => x.cmd), ["preview"]);
});

test("搜索原件：同件后发预览拒绝后，旧回执不能重新授票", async t => {
  const v = await originalFixture(t);
  await waitOriginalText(v);
  const request = searchRequest(v, 1);
  const wait = Promise.withResolvers(), entered = Promise.withResolvers();
  const previous = v.i.request.bind(v.i);
  let count = 0;
  v.i.request = async (...args) => {
    if (++count > 1) return { valid: false };
    const result = await previous(...args);
    entered.resolve();
    await wait.promise;
    return result;
  };
  const slow = v.c.call("preview", request);
  await entered.promise;
  const denied = await v.c.call("preview", request);
  wait.resolve();
  const late = await slow;
  assert(denied.error && !denied.ticket);
  assert(late.error && !late.ticket && !late.data);
  assert.deepEqual(v.calls, []);
});

// 测试宿主的登记和正文落在磁盘上，但原先两端没有争用同一个目录。
// 用与发布助手 flock 互斥的 Darwin O_EXLOCK，固定答复早于退持的顺序，避免靠延时碰运气。
function previewLock(root) {
  const fs = require("node:fs");
  if (process.platform === "darwin") {
    const c = fs.constants, exclusive = 0x20;
    const fd = fs.openSync(root, c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW | c.O_NONBLOCK | exclusive);
    return () => fs.closeSync(fd);
  }
  const path = join(root, ".preview-lock");
  const fd = fs.openSync(path, "wx", 0o600);
  return () => { fs.closeSync(fd); fs.rmSync(path, { force: true }); };
}

async function heldPreview(t, names, selected, search, interrupt) {
  const v = await originalFixture(t, names);
  await waitOriginalText(v);
  const { host, i, lib, ctx } = v;
  const request = searchRequest(v, selected);
  if (!search) delete request.search;
  const before = require("../guard").registration(i.profile, lib);
  const original = i.request.bind(i), current = host.guard.indexCurrent;
  const turn = ctx.guard.orderTurn;
  let outstanding, returned, deadline, attempts = 0, waited = 0, injected = false;
  // 给真实工作线程的原回执增加一个尚未结束的持有期，不替换原回执或跳过逐件核验。
  i.request = async (...args) => {
    const reply = await original(...args);
    if (!args[0].validate) return reply;
    assert.equal(args[0].validate, request.key);
    assert.equal(reply.valid, true);
    attempts++;
    deadline = args[3];
    outstanding = previewLock(i.profile);
    assert.throws(() => previewLock(i.profile), { code: process.platform === "darwin" ? "EAGAIN" : "EEXIST" });
    returned = new Promise(resolve => setImmediate(() => {
      outstanding();
      outstanding = null;
      resolve();
    }));
    return reply;
  };
  host.guard.indexCurrent = (...args) => {
    if (!attempts) return current(...args);
    const leave = previewLock(i.profile);
    try { return current(...args); }
    finally { leave(); }
  };
  ctx.guard.orderTurn = async (until, urgent) => {
    if (returned) {
      assert(outstanding);
      assert.equal(typeof deadline, "bigint");
      assert.equal(until, deadline);
      assert(!urgent);
      waited++;
      await returned;
      assert.equal(require("../guard").registration(i.profile, lib).stamp, before.stamp);
      if (interrupt) {
        await interrupt(v, request);
        injected = true;
      }
    }
    return turn(deadline && v.expired ? 0n : until, urgent);
  };
  const result = await v.c.call("preview", request);
  await returned;
  assert.equal(attempts, 1);
  assert.equal(waited, 1);
  assert.deepEqual(v.calls, []);
  if (interrupt) {
    assert(injected);
    assert(result.error);
    assert(!result.data && !result.ticket && !result.stamp);
  } else {
    assert.equal(result.data, "原件正文");
    assert.equal(!!result.ticket, search);
    if (search) assert(result.stamp);
  }
}

test("预览退持：单件 TXT 验证早答后在原期限内复核", async t => {
  await heldPreview(t, ["单件.txt"], 0, false);
});
test("预览退持：MD 与 TXT 混合库逐件重核 Markdown", async t => {
  await heldPreview(t, ["原件.txt", "文稿.md", "其他.txt"], 1, false);
});
test("预览退持：正文搜索命中经过原回执复核才能授票", async t => {
  await heldPreview(t, ["图.png", "末段.txt"], 1, true);
});
test("预览退持：让路时撤销发布代次不返回正文或搜索票", async t => {
  await heldPreview(t, ["资料.txt"], 0, true, v => v.i.suspend());
});
test("预览退持：真实清空完成后不得复用已退线程的答复", async t => {
  await heldPreview(t, ["资料.md"], 0, true, v => v.host.clear());
});
test("预览退持：换库和会话更新后原件不能接收旧答复", async t => {
  await heldPreview(t, ["资料.txt"], 0, false, async v => {
    v.ctx.lib = await require("../library").Library.create(join(v.root, "新库"), "other");
    v.ctx.accessToken = "new";
  });
});
test("预览退持：预览前同长篡改一个字节不能通过整件验真", async t => {
  await heldPreview(t, ["资料.txt"], 0, true, async v => {
    const file = await v.lib.file(v.lib.db.items[0].files[0]);
    const bytes = await v.fs.readFile(file);
    bytes[0] ^= 1;
    await v.fs.writeFile(file, bytes);
  });
});
test("预览退持：再次取得目录顺序失败时不返正文也不补票", async t => {
  await heldPreview(t, ["资料.md"], 0, true, v => { v.expired = true; });
});
test("预览退持：登记被同字节新节点替换时拒绝原文", async t => {
  await heldPreview(t, ["资料.txt"], 0, false, async v => {
    const path = join(v.i.profile, "location-v2.json");
    await v.fs.writeFile(path + ".new", await v.fs.readFile(path), { flag: "wx", mode: 0o600 });
    await v.fs.rename(path + ".new", path);
  });
});

test("预览退持：目录被另一独立引用抢占时拒绝读取", async t => {
  await heldPreview(t, ["资料.txt"], 0, true, v => {
    const leave = previewLock(v.i.profile);
    t.after(leave);
  });
});
test("预览退持：整读后回执被撤销不能把已读字节交给搜索面板", async t => {
  let read = false;
  await heldPreview(t, ["资料.md"], 0, true, v => {
    const preview = v.i.preview.bind(v.i);
    v.i.preview = (...args) => {
      const data = preview(...args);
      read = data?.toString() === "原件正文";
      v.i.suspend();
      return data;
    };
  });
  assert(read);
});

test("预览退持：停建完成后原回执不可再用于搜索", async t => {
  await heldPreview(t, ["资料.txt"], 0, true, v => v.host.clear(false));
});

test("回归 R2：真实 order-host 与 store 对干净未完成接入返 uninitialized 且不误停发，篡改或残留必触发 stop", async (t) => {
  const fs = require("node:fs"), os = require("node:os"), { randomUUID } = require("node:crypto");
  const prevMask = process.umask(0o077);
  t.after(() => process.umask(prevMask));
  const P = require("../private.cjs"), R = require("../records.cjs");
  const hostMod = require("../order-host.cjs");
  const { hash } = require("../chunks");
  async function setup(name) {
    const base = fs.mkdtempSync(join(os.tmpdir(), "r2-" + name + "-"));
    fs.chmodSync(base, 0o700);
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const controlRoot = join(base, "control"), profile = join(base, "profile"), libDir = join(base, "lib");
    fs.mkdirSync(controlRoot, { mode: 0o700 });
    fs.mkdirSync(profile, { mode: 0o700 });
    const lib = await require("../library").Library.create(libDir);
    const installation = hostMod.initialize(controlRoot, profile, () => true);
    const profileId = P.directory(profile), rootEntity = P.directory(lib.root);
    const part = R.part(lib.root, lib.db.id, null);
    const regData = {
      id: lib.db.id,
      roots: { [lib.db.id]: { root: lib.root, identity: rootEntity, priorRoots: [], secret: lib.secret, rev: lib.db.rev, checksum: hash(lib.db) } },
    };
    const checksum = hash(regData), regFile = join(profile, "location-v2.json");
    const row = P.freeze(R.describe(profile, lib.db.id, regData.roots[lib.db.id], false));
    const writer = randomUUID(), session = randomUUID();
    const derive = (role) => hash(JSON.stringify([role, installation, lib.db.id, rootEntity, part, profileId]));
    const intent = P.freeze({
      dir: profile, dirId: profileId, writer, request: randomUUID(), activeId: lib.db.id,
      kind: "create", mode: "create", operation: null, prevStamp: null, prevChecksum: null, checksum, rows: [row],
    });
    let frameNow, stopped = 0;
    const h = hostMod.create({
      root: controlRoot, installation, profile, side: "main",
      paired: () => true,
      take: (method, input) => frameNow = Object.freeze({ method, input, facts: frameNow.facts, pin: frameNow.pin }),
      live: () => true,
      digest: (v) => hash(JSON.stringify(v)),
      helper: (p, file) => Object.freeze({ profile: p, helper: file, identity: profileId, command: "config-lock-v1", ready: true, sha256: "a".repeat(64) }),
      record: () => undefined,
      onStop: () => { stopped++; },
    });
    const pin = Object.freeze({});
    const regFacts = (stage) => Object.freeze({
      side: "main", owner: true, held: true, exclusive: true, installation, dir: profile, dirId: profileId,
      writer, activeId: lib.db.id, cause: stage, purpose: "registry", approved: true, closed: true, retired: true, fresh: true,
    });
    const prep = Object.freeze({ stage: "prepare", intent, stamp: null, root: lib.root, previousRoot: null });
    frameNow = { facts: regFacts("prepare"), pin };
    h.orderAuthority.registryUpdate(prep);
    fs.writeFileSync(regFile, JSON.stringify({ data: regData, checksum }), { flag: "wx", mode: 0o600, flush: true });
    const stamp = R.registryStamp(profile);
    const commit = Object.freeze({ stage: "commit", intent, stamp, root: lib.root, previousRoot: null });
    frameNow = { facts: regFacts("commit"), pin };
    h.orderAuthority.registryUpdate(commit);
    const probe = (customStamp = stamp) => {
      const q = Object.freeze({ dir: profile, dirId: profileId, library: lib.db.id, root: lib.root, partition: part, entity: rootEntity, registry: customStamp, side: "main", writer, session, pending: null, purpose: "probe" });
      frameNow = {
        pin: Object.freeze({}),
        facts: P.freeze({
          side: "main", owner: true, held: true, exclusive: true, installation, dir: profile, dirId: profileId,
          library: lib.db.id, root: lib.root, partition: part, partitions: [part], entity: rootEntity,
          registry: customStamp, writer, session, purpose: "probe", permission: true, instance: null,
          before: R.summary(row), lineage: derive("lineage"), access: derive("access"), cache: derive("cache"),
          blocks: Object.fromEntries(R.barriers.map(k => [k, null])),
        }),
      };
      return h.orderAuthority.localEvidence(q);
    };
    const dbPath = join(controlRoot, installation, "authority.sqlite");
    return { base, profile, part, lib, installation, regFile, dbPath, probe, getStopped: () => stopped };
  }
  const clean = await setup("clean");
  const reply = clean.probe();
  assert.equal(reply.type, "library-denied");
  assert.equal(reply.reason, "uninitialized");
  assert.equal(clean.getStopped(), 0);
  const { DatabaseSync } = require("node:sqlite");
  for (const mode of ["only-w", "stray-history", "paused", "index", "corrupt-reg"]) {
    const s = await setup(mode);
    if (mode === "only-w" || mode === "stray-history") {
      const db = new DatabaseSync(s.dbPath);
      const k = JSON.stringify([s.installation, s.lib.db.id]);
      if (mode === "only-w") db.prepare("INSERT INTO authority VALUES(?,?)").run(k, JSON.stringify({ key: k, version: 0 }));
      else {
        db.exec("PRAGMA foreign_keys = OFF");
        db.prepare("INSERT INTO history VALUES(?,?,?,?,?)").run(k, 0, "birth", hash(""), JSON.stringify({ key: k, version: 0 }));
      }
      db.close();
    } else if (mode === "paused") {
      fs.writeFileSync(join(s.profile, "paused-" + s.part), "paused", { mode: 0o600 });
    } else if (mode === "index") {
      fs.mkdirSync(join(s.profile, "index-" + s.part), { mode: 0o700 });
    } else {
      fs.writeFileSync(s.regFile, "{}", { mode: 0o600 });
    }
    assert.throws(() => s.probe());
    assert.equal(s.getStopped(), 1, mode + " must trigger stop");
  }
});

test("回归 R3：activate 首次接入调用无创世 birthLibrary 并建空分区，异常残留拒建且零删改", async (t) => {
  const fs = require("node:fs"), os = require("node:os");
  const base = fs.mkdtempSync(join(os.tmpdir(), "r3-adopt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const libDir = join(base, "lib"), profile = join(base, "profile");
  fs.mkdirSync(profile, { mode: 0o700 });
  const lib = await require("../library").Library.create(libDir);
  lib.bound = true; lib.secret = "sec"; lib.warnings = [];
  const calls = [], part = require("../records.cjs").part(lib.root, lib.db.id, null);
  const partDir = join(profile, "index-" + part), stopFile = join(profile, "paused-" + part);
  const index = {
    profile, publishing: true, failures: new Set(), publicationSession: null,
    paths: () => ({ id: part, dir: partDir, stop: stopFile }),
    close: async () => {}, resume: async () => {},
  };
  let adoptFlag = true;
  const ctx = {
    config: profile, content: index, lib: null, dirty: false, closing: false, switchingLibrary: false,
    accessToken: "", handoffs: new Map(), randomUUID: require("node:crypto").randomUUID,
    win: { isDestroyed: () => false, webContents: { isDestroyed: () => false, isCrashed: () => false } },
    models: { cancel() {} }, tickets: new Map(),
    ensure: (ok, msg) => { if (!ok) throw Error(msg); },
    message: (e) => e.message, hash: require("../chunks").hash,
    allFiles: (db) => db.items.flatMap((r) => r.files || []),
    protection: {
      takeRelocation: () => false, takeUpgrade: () => false,
      takeAdoption: () => { const v = adoptFlag; adoptFlag = false; return v; },
      takeCreation: () => assert.fail("adopt must not takeCreation"),
    },
    guard: { requireOrder() {}, flush() {}, manifest: () => true },
    managementCall: (_i, owner, op, details) => calls.push({ owner, op, genesis: details.genesis }),
    require: (id) => require(id.startsWith("./") ? join("..", id) : id),
  };
  const src = readFileSync(join(__dirname, "..", "main.js"), "utf8");
  vm.runInNewContext(src.slice(src.indexOf("async function activate("), src.indexOf("async function state(")), ctx);
  await ctx.activate(lib);
  assert.deepEqual(calls.map((c) => c.op), ["birthLibrary", "birth"]);
  assert.equal(calls[0].genesis, undefined);
  assert(fs.statSync(partDir).isDirectory() && fs.readdirSync(partDir).length === 0);
  // Residual check must fail closed without deleting residual file
  fs.rmSync(partDir, { recursive: true });
  fs.writeFileSync(stopFile, "paused", { mode: 0o600 });
  adoptFlag = true;
  await assert.rejects(ctx.activate(lib), /历史索引残留或状态异常/);
  assert.equal(index.publicationSession, null);
  assert.equal(fs.readFileSync(stopFile, "utf8"), "paused");
});

test("回归 R4：.form-done 查看资料首击放行，合成事件与非 done 弹窗返回 gesture-required", async () => {
  function doneBridge(selectorAllowed, trusted = true) {
    const listeners = {}, calls = [], files = [{ key: "k", hash: "h" }];
    let api, panel, origin;
    const node = (action, cls = "") => ({
      isConnected: true, dataset: { a: action }, parentElement: { dataset: {}, matches: () => false },
      matches(s) {
        if (s.includes(".dialog.form-done")) return selectorAllowed && action === "detail:7";
        return s.includes(".file-actions") && /^(openFile|reveal|export):/.test(action);
      },
      closest(s) { return s === "button[data-a]" ? this : null; },
    });
    const doneBtn = node("detail:7");
    const dom = {
      querySelector(s) { return s.endsWith(".full") ? panel : s === "#overlay .dialog" ? origin : null; },
      getElementById: (k) => k === "file-k" ? panel?.body : {},
    };
    origin = { isConnected: true };
    vm.runInNewContext(readFileSync(join(__dirname, "..", "preload.js"), "utf8"), {
      window: { document: dom, addEventListener(k, fn) { (listeners[k] ||= []).push(fn); } },
      document: dom, crypto: require("node:crypto"),
      MutationObserver: class { observe() {} disconnect() {} },
      process: { isMainFrame: true, contextIsolated: true, sandboxed: true },
      require: () => ({
        contextBridge: { exposeInMainWorld(_, value) { api = value; } },
        ipcRenderer: { async invoke(_ch, cmd, arg) {
          calls.push({ cmd, arg });
          return { data: { ticket: "d1", files: [{ key: "k", mode: "file-actions-only", stamp: "s" }] } };
        } },
      }),
    });
    dom.activeElement = doneBtn;
    for (const type of ["pointerdown", "click"]) {
      const ev = { target: doneBtn, type, eventPhase: 2, button: 0, pointerId: 1, isPrimary: true, detail: 1, isTrusted: trusted, composedPath: () => [doneBtn] };
      for (const f of listeners[type]) f(ev);
    }
    const bind = api.prepareDetail(7, 1, "t", files);
    if (bind) {
      origin.isConnected = false;
      const buttons = ["openFile", "reveal", "export"].map((k) => node(k + ":k"));
      const body = { closest: () => ({ querySelectorAll: () => buttons }) };
      panel = { body, buttons, isConnected: true, dataset: { record: "7", rev: "1" }, hasAttribute: () => false, contains: (b) => [body, ...buttons].includes(b) };
      assert.equal(bind(), true);
    } else {
      panel = { isConnected: true, dataset: { record: "7", rev: "1" }, hasAttribute: () => false, contains: () => false };
    }
    return { api, calls };
  }
  const ok = doneBridge(true, true);
  const res = await ok.api.request("fileAccess", { id: 7, rev: 1, files: [{ key: "k", hash: "h" }] }, "t");
  assert.equal(ok.calls.length, 1);
  assert.equal(res.data[0].mode, "file-actions-only");
  for (const [allowed, trusted] of [[true, false], [false, true]]) {
    const bad = doneBridge(allowed, trusted);
    const r = await bad.api.request("fileAccess", { id: 7, rev: 1, files: [{ key: "k", hash: "h" }] }, "t");
    assert.equal(bad.calls.length, 0);
    assert.equal(r.reason, "gesture-required");
  }
});

test("回归 R5：originalStatus 区分同步瞬态与未完成初始化，originalRoute 仍返 undefined", async (t) => {
  const { i, lib, host } = await originalFixture(t);
  assert.equal(typeof i.originalStatus, "function");
  for (const patch of [
    () => { i.starting = {}; },
    () => { i.closing = Promise.resolve(); },
    () => { i.resetting = {}; },
    () => { i.temporaryJobs.add({}); },
  ]) {
    const saved = { s: i.starting, c: i.closing, r: i.resetting };
    patch();
    assert.equal(i.originalStatus(lib).reason, "index-syncing");
    assert.equal(i.originalRoute(lib), undefined);
    i.starting = saved.s; i.closing = saved.c; i.resetting = saved.r; i.temporaryJobs.clear();
  }
  await host.clear();
  host.approve();
  assert(await i.sync(lib, undefined, true));
  i.rev = lib.db.rev + 1;
  assert.equal(i.originalStatus(lib).reason, "index-syncing");
  assert.equal(i.originalRoute(lib), undefined);
  await host.clear();
  i.stopping = true;
  assert.equal(i.originalStatus(lib).reason, "index-pending-clear");
  i.stopping = false;
  i.isolated.add(i.paths(lib).stop);
  assert.equal(i.originalStatus(lib).reason, "index-quarantined");
  i.isolated.delete(i.paths(lib).stop);
  host.guard.local.uninitialized = () => true;
  host.guard.local.untracked = () => false;
  const origStopState = i.stopState;
  i.stopState = () => null;
  assert.equal(i.originalStatus(lib).reason, "library-not-initialized");
  assert.equal(i.originalRoute(lib), undefined);
  i.stopState = origStopState;
});

test("回归 R6：fileAccess 返回独立原因码且不泄路径，UI 按可重试白话提示渲染内联按钮", async (t) => {
  const { fs, root, lib, i, ctx, access, allow, act, request, host } = await originalFixture(t, ["图.jpg"]);
  const firstPermit = await allow();
  const file = await lib.file(lib.db.items[0].files[0]);
  const data = await fs.readFile(file);
  data[0] ^= 1;
  await fs.writeFile(file, data);
  assert.equal((await act(firstPermit, "openFile", 0)).error, "附件已变化，请重新检查后再打开");
  const withPrior = request();
  withPrior.files[0].prior = firstPermit.files[0].stamp;
  const modPrior = await access(withPrior);
  assert.equal(modPrior.files[0].reason, "file-modified");
  assert(!JSON.stringify(modPrior).includes(root));
  await fs.writeFile(file, Buffer.concat([data, Buffer.from("x")]));
  const mod = await access();
  assert.equal(mod.files[0].reason, "file-modified");
  assert(!JSON.stringify(mod).includes(root));
  await fs.unlink(file);
  const miss = await access();
  assert.equal(miss.files[0].reason, "file-missing");
  assert(!JSON.stringify(miss).includes(root));
  const mf = join(lib.root, "library.json"), rawMf = await fs.readFile(mf);
  await fs.writeFile(mf, "{}");
  const badMf = await access();
  assert.equal(badMf.mode, "deny");
  assert(!JSON.stringify(badMf).includes(root));
  await fs.writeFile(mf, rawMf);
  lib.db.stage = {};
  const staged = await access();
  assert.equal(staged.reason, "manifest-changed");
  delete lib.db.stage;
  i.starting = {};
  assert.equal((await access()).reason, "index-syncing");
  i.starting = null;
  i.stopping = true;
  assert.equal((await access()).reason, "index-pending-clear");
  i.stopping = false;
  i.isolated.add(i.paths(lib).stop);
  assert.equal((await access()).reason, "index-quarantined");
  i.isolated.delete(i.paths(lib).stop);
  const origTurn = ctx.guard.orderTurn;
  ctx.guard.orderTurn = () => Promise.reject(Object.assign(Error("busy"), { name: "Deferred" }));
  ctx.guard.localYield = () => true;
  assert.equal((await access()).reason, "lock-busy");
  ctx.guard.orderTurn = origTurn;
  host.guard.local.uninitialized = () => true;
  host.guard.local.untracked = () => false;
  assert.equal((await access()).reason, "library-not-initialized");

  // UI check for all 11 reason codes + unknown + healthy
  const retryable = new Set(["library-not-initialized", "gesture-required", "index-syncing", "lock-busy", "view-changed"]);
  const allCodes = [
    "library-not-initialized", "gesture-required", "index-syncing", "index-quarantined",
    "index-pending-clear", "file-missing", "file-modified", "file-unreadable",
    "manifest-changed", "lock-busy", "view-changed", "unexpected-code",
  ];
  const seenTexts = new Set();
  for (const code of allCodes) {
    const v = await fileDetail(["a.jpg"], () => ({ data: [{ key: "k0", mode: "deny", reason: code }] }));
    v.nodes["fileRetry-k0"] = { isConnected: true, innerHTML: "" };
    await ordinaryClick(v);
    const text = v.nodes["file-k0"].textContent;
    assert(!/无法核实|原件操作|核验/.test(text), code + ": " + text);
    assert(!seenTexts.has(text), "duplicate text for " + code);
    seenTexts.add(text);
    const retryHtml = v.nodes["fileRetry-k0"].innerHTML;
    if (retryable.has(code)) assert.match(retryHtml, /checkOriginal:7.*重新检查文件/);
    else assert.equal(retryHtml, "", code + " must not show retry");
  }
  const ok = await fileDetail(["a.jpg"], () => originalReply("file-actions-only"));
  ok.nodes["fileRetry-k0"] = { isConnected: true, innerHTML: "" };
  await ordinaryClick(ok);
  assert.equal(ok.nodes["fileRetry-k0"].innerHTML, "");
});

test("回归 R7：无手势 showDetail 明确提示 gesture-required 并渲染内联重试按钮", async () => {
  const v = await fileDetail(["a.jpg"], () => assert.fail("无手势不得发送 IPC"));
  v.nodes["fileRetry-k0"] = { isConnected: true, innerHTML: "" };
  await v.ui.showDetail(7, -1, 0, undefined, false, true);
  await attachmentTick();
  assert.deepEqual(v.calls, []);
  assert.match(v.nodes["file-k0"].textContent, /不是直接从资料列表点开/);
  assert.match(v.nodes["fileRetry-k0"].innerHTML, /checkOriginal:7.*重新检查文件/);
  const actionsSrc = readFileSync(join(__dirname, "..", "actions.js"), "utf8");
  const rendererSrc = readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  assert.equal((actionsSrc.match(/showDetail\([^;]*,\s*true\);/g) || []).length, 5);
  assert.match(rendererSrc, /case "backDetail":\s*showDetail\(x, -1, 0, undefined, false, true\);/);
  assert.match(rendererSrc, /case "detail":\s*showDetail\(x, -1, 0, pointer, false, !pointer\);/);
  assert.match(rendererSrc, /showDetail\(x, -1, 0, undefined, false, true\);/);
});

test("回归 R8：详情底栏无孤立按钮、extInfo 映射完整、窄屏批量栏换行及按钮自适应高度", async () => {
  const v = await fileDetail(["a.jpg"], () => originalReply("file-actions-only"));
  v.ui.detail = (r) => v.ui.attachmentList(r) + '<div class="row actions"></div>';
  await ordinaryClick(v);
  assert.doesNotMatch(v.nodes.overlay.innerHTML, /checkOriginal/);
  assert.match(v.nodes.overlay.innerHTML, /<div class="row actions"><\/div><\/div>$/);
  const rendererSrc = readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const extOfFn = rendererSrc.slice(rendererSrc.indexOf("function extOf("), rendererSrc.indexOf("const directory ="));
  const extInfoFn = rendererSrc.slice(rendererSrc.indexOf("function extInfo("), rendererSrc.indexOf("function fileCard("));
  const extBox = {};
  vm.runInNewContext(extOfFn + "\n" + extInfoFn + "\nthis.extInfo = extInfo;", extBox);
  for (const ext of ["jpg", "jpeg", "png", "gif", "webp", "bmp", "avif", "heic"])
    assert.equal(extBox.extInfo("a." + ext).label, "图片");
  assert.equal(extBox.extInfo("a.txt").label, "文本");
  assert.equal(extBox.extInfo("a.md").label, "Markdown");
  assert.equal(extBox.extInfo("a.markdown").label, "Markdown");
  const css = readFileSync(join(__dirname, "..", "style.css"), "utf8");
  assert.match(css, /\.btn,\s*\.outline\s*\{[^}]*min-height:\s*34px;[^}]*height:\s*auto;/);
  assert.match(css, /\.primary,\s*\.forest\s*\{[^}]*min-height:\s*34px;[^}]*height:\s*auto;/);
  assert.match(css, /\.form-detail \.full > \.actions\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(css, /\.form-batch \.actions\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(css, /@media \(max-width: 540px\) \{[\s\S]*\.form-batch \.actions[\s\S]*flex-wrap:\s*wrap;/);
});

test("回归 R9：同形黑话提示已白话化且不弱化阻断语义", async () => {
  const actionsSrc = readFileSync(join(__dirname, "..", "actions.js"), "utf8");
  const mainSrc = readFileSync(join(__dirname, "..", "main.js"), "utf8");
  assert(!mainSrc.includes("升级快照归属无法核实"));
  assert(!mainSrc.includes("停建登记未确认"));
  assert(!mainSrc.includes("停建登记尚未核实"));
  assert(!mainSrc.includes("当前附件或权限已变化"));
  const box = { items: [{ deleted: 0, files: [{ key: "k1", name: "doc.pdf" }] }] };
  vm.runInNewContext(
    actionsSrc.slice(actionsSrc.indexOf("function indexIssues("), actionsSrc.indexOf("const retryingHere =")),
    box,
  );
  const rawErr = "本次刷新未通过原件核验，索引未更新。请核对原件和读取权限。";
  const parsed = box.indexIssues([{ key: "k1", error: rawErr }]);
  assert.match(parsed.summary, /有 1 个文件未能读取或已被改动，搜索索引未更新/);
  assert(!parsed.summary.includes("原件核验"));
  const translated = box.issueReason({ key: "k1", error: rawErr }, false, "doc.pdf");
  assert.match(translated, /这个文件未能读取或已被改动/);
  assert(!translated.includes("原件核验"));
});

async function managedPreviewDetail(name, previewReply) {
  const buttons = [{ disabled: true }, { disabled: true }, { disabled: true }];
  const v = await fileDetail([name], (cmd) =>
    cmd === "fileAccess" ? originalReply("preview") : previewReply(),
  );
  v.nodes["fileRetry-k0"] = { isConnected: true, innerHTML: "" };
  const origOpenDialog = v.ui.openDialog;
  v.ui.openDialog = (kind, title, html) => {
    origOpenDialog(kind, title, html);
    const base = v.nodes["file-k0"].closest();
    v.nodes["file-k0"].closest = () => Object.assign(base, { querySelectorAll: () => buttons });
  };
  return { ...v, buttons };
}

function loadWorkerValidateHint(overrides = {}) {
  const src = readFileSync(join(__dirname, "..", "index-worker.js"), "utf8");
  const start = src.indexOf("function validateHint(");
  const end = src.indexOf("function receive({");
  assert(start >= 0 && end > start, "missing validateHint helper");
  const box = {
    active: new Map(), records: new Map(), inFlight: null, queue: [],
    refreshing: new Set(), staged: () => undefined,
    ...overrides,
  };
  vm.runInNewContext(src.slice(start, end) + "\nthis.validateHint = validateHint;", box);
  return box.validateHint;
}

test("回归 3Z9-1：B1 排队未入库、B4 并发推进与 B5 localYield 返回 preview-indexing 且普通详情保留三按钮与重试", async (t) => {
  const f = { key: "k1" };
  const hint = loadWorkerValidateHint({ active: new Map([["k1", f]]) });
  assert.equal(hint("k1"), "preview-indexing");
  const workerSrc = readFileSync(join(__dirname, "..", "index-worker.js"), "utf8");
  assert.match(workerSrc, /typeof packet\.validate === "string" \? \{ reason: "preview-indexing" \} : \{\}/);
  assert.match(workerSrc, /typeof validate === "string" && current\(\) && !Atomics\.load\(ticket\.dispute, 0\)\s*\?\s*\{ \.\.\.denied, reason: "preview-indexing" \}/);

  const v = await originalFixture(t, ["aes.txt"]);
  await waitOriginalText(v);
  const req = { key: v.lib.db.items[0].files[0].key, token: "t", rev: v.lib.db.rev };
  v.i.localMode = () => "managed";
  v.i.request = async () => ({ failed: true, hits: [], errors: [], reason: "preview-indexing" });
  const r1 = await v.c.call("preview", req);
  assert.equal(r1.error, "附件已变化");
  assert.equal(r1.reason, "preview-indexing");
  assert(!r1.data);

  v.i.request = async () => ({ valid: true });
  v.i.accepts = () => false;
  const r4 = await v.c.call("preview", req);
  assert.equal(r4.error, "附件已变化");
  assert.equal(r4.reason, "preview-indexing");
  assert(!r4.data);

  const origTurn = v.c.ctx.guard.orderTurn;
  let turns = 0;
  v.c.ctx.guard.orderTurn = async (...args) => {
    if (++turns >= 2) throw Object.assign(Error("busy"), { name: "Deferred" });
    return origTurn(...args);
  };
  v.c.ctx.guard.localYield = () => true;
  const r5 = await v.c.call("preview", req);
  v.c.ctx.guard.orderTurn = origTurn;
  assert.equal(r5.reason, "preview-indexing");

  const ui = await managedPreviewDetail("aes.txt", () => ({ error: "附件已变化", reason: "preview-indexing" }));
  await ordinaryClick(ui);
  assert.deepEqual(ui.buttons.map((b) => b.disabled), [false, false, false]);
  assert.match(ui.nodes["file-k0"].textContent, /索引仍在处理中.*系统默认应用/);
  assert.doesNotMatch(ui.nodes["file-k0"].innerHTML || "", /liberr|重新定位/);
  assert.match(ui.nodes["fileRetry-k0"].innerHTML, /checkOriginal:7.*重新检查文件/);
});

test("回归 3Z9-2：B2 GBK 与纯空白 66B 文本返回 preview-encoding，普通详情启用三按钮且无重试/重新定位", async (t) => {
  const f = { key: "k1" };
  for (const err of ["请转换为 UTF-8 文本", "不支持的文本编码", "未识别到文字"]) {
    const hint = loadWorkerValidateHint({ active: new Map([["k1", f]]), records: new Map([["k1", { error: err, unconfirmed: true }]]) });
    assert.equal(hint("k1"), "preview-encoding");
  }
  const v = await originalFixture(t, ["aes.txt", "blank.txt"]);
  await waitOriginalText(v);
  const gbk = Buffer.concat([Buffer.from("c3dc", "hex"), Buffer.alloc(64, 0x61)]);
  const blank = Buffer.alloc(66, 0x20);
  const files = v.lib.db.items[0].files;
  await v.fs.writeFile(await v.lib.file(files[0]), gbk);
  await v.fs.writeFile(await v.lib.file(files[1]), blank);
  await v.lib.commit((db) => {
    db.items[0].files[0].size = gbk.length;
    db.items[0].files[0].hash = require("node:crypto").createHash("sha256").update(gbk).digest("hex");
    db.items[0].files[1].size = blank.length;
    db.items[0].files[1].hash = require("node:crypto").createHash("sha256").update(blank).digest("hex");
  });
  await v.i.close();
  v.host.register();
  await v.host.clear();
  v.host.approve();
  assert(await v.i.sync(v.lib, undefined, true));
  v.i.localMode = () => "managed";
  v.i.request = async () => ({ failed: true, hits: [], errors: [], reason: "preview-encoding" });
  const permit = await v.allow("preview");
  for (let idx = 0; idx < 2; idx++) {
    const r = await v.c.call("preview", { key: files[idx].key, token: "t", rev: v.lib.db.rev });
    assert.equal(r.error, "附件已变化");
    assert.equal(r.reason, "preview-encoding");
    assert(!r.data);
  }
  assert.equal((await v.act(permit, "openFile", 0)).error, undefined);
  assert.equal(v.calls[0][0], "open");

  const ui = await managedPreviewDetail("aes.txt", () => ({ error: "附件已变化", reason: "preview-encoding" }));
  await ordinaryClick(ui);
  assert.deepEqual(ui.buttons.map((b) => b.disabled), [false, false, false]);
  assert.match(ui.nodes["file-k0"].textContent, /不是 UTF-8 编码|暂无可提取文字/);
  assert.doesNotMatch(ui.nodes["file-k0"].innerHTML || "", /liberr|重新定位/);
  assert.equal(ui.nodes["fileRetry-k0"].innerHTML, "");
});

test("回归 3Z9-3：B3 chmod 元数据漂移返回 preview-index-stale，普通详情保留三按钮且无重新定位", async (t) => {
  const f = { key: "k1" };
  const hint = loadWorkerValidateHint({
    active: new Map([["k1", f]]),
    records: new Map([["k1", { error: "索引待核对", unconfirmed: true }]]),
  });
  assert.equal(hint("k1"), "preview-index-stale");
  const v = await originalFixture(t, ["aes.txt"]);
  await waitOriginalText(v);
  const file = v.lib.db.items[0].files[0];
  await v.fs.chmod(await v.lib.file(file), 0o644);
  v.i.localMode = () => "managed";
  v.i.request = async () => ({ failed: true, hits: [], errors: [], reason: "preview-index-stale" });
  const r = await v.c.call("preview", { key: file.key, token: "t", rev: v.lib.db.rev });
  assert.equal(r.reason, "preview-index-stale");
  assert(!r.data);

  const ui = await managedPreviewDetail("aes.txt", () => ({ error: "附件已变化", reason: "preview-index-stale" }));
  await ordinaryClick(ui);
  assert.deepEqual(ui.buttons.map((b) => b.disabled), [false, false, false]);
  assert.match(ui.nodes["file-k0"].textContent, /原文件完整未改动.*索引记录待核对/);
  assert.doesNotMatch(ui.nodes["file-k0"].innerHTML || "", /liberr|重新定位/);
  assert.equal(ui.nodes["fileRetry-k0"].innerHTML, "");
});

test("回归 3Z9-4：B6 同长 1 字节篡改独立 SHA-256 失败后立即撤票禁三按钮且不显示重新定位", async (t) => {
  const v = await originalFixture(t, ["aes.txt"]);
  await waitOriginalText(v);
  const file = v.lib.db.items[0].files[0];
  const permit = await v.allow("preview");
  const disk = await v.fs.readFile(await v.lib.file(file));
  disk[0] ^= 1;
  await v.fs.writeFile(await v.lib.file(file), disk);
  v.i.localMode = () => "managed";
  v.i.request = async () => ({ failed: true, hits: [], errors: [], reason: "preview-encoding" });
  const r = await v.c.call("preview", { key: file.key, token: "t", rev: v.lib.db.rev });
  assert.equal(r.error, "附件已变化");
  assert.equal(r.reason, "file-modified");
  assert((await v.act(permit, "openFile", 0)).error);

  const ui = await managedPreviewDetail("aes.txt", () => ({ error: "附件已变化", reason: "file-modified" }));
  await ordinaryClick(ui);
  assert.deepEqual(ui.buttons.map((b) => b.disabled), [true, true, true]);
  assert.match(ui.nodes["file-k0"].textContent, /外部被改动过.*禁止打开和自动覆盖/);
  assert.doesNotMatch(ui.nodes["file-k0"].innerHTML || "", /liberr|重新定位/);
});

test("回归 3Z9-5：Loop 1 仅 file-missing 显示重新定位，relink 拒覆盖含文件名且零路径，recover 文案拆分", async (t) => {
  const missAccess = await fileDetail(["aes.txt"], () => ({ data: [{ key: "k0", mode: "deny", reason: "file-missing" }] }));
  missAccess.nodes["fileRetry-k0"] = { isConnected: true, innerHTML: "" };
  await ordinaryClick(missAccess);
  assert.match(missAccess.nodes["file-k0"].innerHTML, /relink:k0.*重新定位/);
  assert.equal(missAccess.nodes["fileRetry-k0"].innerHTML, "");

  const missPreview = await managedPreviewDetail("aes.txt", () => ({ error: "附件已变化", reason: "file-missing" }));
  await ordinaryClick(missPreview);
  assert.deepEqual(missPreview.buttons.map((b) => b.disabled), [true, true, true]);
  assert.match(missPreview.nodes["file-k0"].innerHTML, /relink:k0.*重新定位/);

  for (const code of ["file-modified", "file-unreadable", "preview-indexing", "preview-encoding", "preview-index-stale"]) {
    const ui = await managedPreviewDetail("aes.txt", () => ({ error: "附件已变化", reason: code }));
    await ordinaryClick(ui);
    assert.doesNotMatch(ui.nodes["file-k0"].innerHTML || "", /重新定位|liberr/);
  }

  const v = await originalFixture(t, ["aes.txt"]);
  const file = v.lib.db.items[0].files[0];
  const srcPath = join(v.root, "copy-aes.txt");
  await v.fs.copyFile(await v.lib.file(file), srcPath);
  const mainSrc = readFileSync(join(__dirname, "..", "main.js"), "utf8");
  const relinkBlock = mainSrc.slice(mainSrc.indexOf('case "relink": {'), mainSrc.indexOf('case "purge": {'));
  let caught = "";
  try {
    await vm.runInNewContext(
      "(async () => { switch (cmd) { " + relinkBlock + " } })()",
      {
        cmd: "relink", a: file.key, lib: v.lib, fs: v.fs,
        findFile: () => file,
        select: async () => srcPath,
        stream: async () => file.hash,
        exists: async () => true,
        ensure: (ok, m) => { if (!ok) throw Error(m); },
      },
    );
  } catch (e) { caught = e.message; }
  assert.match(caught, /库内已存在同名文件「aes\.txt」/);
  assert(!caught.includes(v.root));

  const libSrc = readFileSync(join(__dirname, "..", "library.js"), "utf8");
  assert.match(libSrc, /missing \? " 缺失，请在详情重新定位" : " 已变化或损坏，请在详情核对原件"/);
  const target = await v.lib.file(file);
  await v.fs.writeFile(target, "x");
  v.lib.warnings = [];
  await v.lib.recover();
  assert.match(v.lib.warnings.join("\n"), /已变化或损坏，请在详情核对原件/);
  assert.doesNotMatch(v.lib.warnings.join("\n"), /缺失，请在详情重新定位/);
  await v.fs.unlink(target);
  v.lib.warnings = [];
  await v.lib.recover();
  assert.match(v.lib.warnings.join("\n"), /缺失，请在详情重新定位/);
});

test("回归 3Z9-6：Loop 2 重定位换 inode 触发索引待核对后，preview 经 SHA-256 核验返回 preview-index-stale 且三按钮可用", async (t) => {
  const v = await originalFixture(t, ["aes.txt"]);
  await waitOriginalText(v);
  const file = v.lib.db.items[0].files[0];
  const target = await v.lib.file(file);
  await v.fs.rename(target, target + ".bak");
  await v.fs.copyFile(target + ".bak", target);
  const hint = loadWorkerValidateHint({
    active: new Map([[file.key, file]]),
    records: new Map([[file.key, { error: "索引待核对", unconfirmed: true }]]),
  });
  const workerHint = hint(file.key);
  assert.equal(workerHint, "preview-index-stale");
  v.i.localMode = () => "managed";
  v.i.request = async () => ({ failed: true, hits: [], errors: [], reason: workerHint });
  const r = await v.c.call("preview", { key: file.key, token: "t", rev: v.lib.db.rev });
  assert.equal(r.reason, "preview-index-stale");
  assert(!r.data);
  const ui = await managedPreviewDetail("aes.txt", () => r);
  await ordinaryClick(ui);
  assert.deepEqual(ui.buttons.map((b) => b.disabled), [false, false, false]);
  assert.match(ui.nodes["file-k0"].textContent, /原文件完整未改动/);
  assert.doesNotMatch(ui.nodes["file-k0"].textContent, /附件已变化/);
  assert.doesNotMatch(ui.nodes["file-k0"].innerHTML || "", /重新定位|liberr/);
});

test("回归 3Z9-7：撤权停建仍返回精确单键停用应答，preload 过滤未知路径错误，搜索无票不启按钮", async (t) => {
  const v = await originalFixture(t, ["aes.txt"]);
  await waitOriginalText(v);
  const file = v.lib.db.items[0].files[0];
  const permit = await v.allow("preview");
  v.i.localMode = () => "managed";
  v.i.request = async () => {
    v.i.isolated.add(v.i.paths(v.lib).stop);
    return { failed: true, hits: [], errors: [], reason: "preview-encoding" };
  };
  const stopped = await v.c.call("preview", { key: file.key, token: "t", rev: v.lib.db.rev });
  assert.deepEqual({ ...stopped }, { error: "索引已停用，不能读取附件预览" });
  assert.equal(Object.keys(stopped).length, 1);
  assert((await v.act(permit, "openFile", 0)).error);

  const preloadSrc = readFileSync(join(__dirname, "..", "preload.js"), "utf8");
  assert.match(preloadSrc, /const previewReasons = new Set\(\["preview-indexing", "preview-encoding", "preview-index-stale"\]\);/);
  const deleted = [];
  const view = {
    search: false, session: "s", rev: 1,
    stamps: new Map([["k0", "st0"]]),
    files: [{ key: "k0" }],
  };
  const origDel = view.stamps.delete.bind(view.stamps);
  view.stamps.delete = (k) => { deleted.push(k); return origDel(k); };
  const pBox = {
    isolated: () => true,
    details: new WeakMap(),
    currentPanel: () => panelObj,
    current: () => true,
    document: { getElementById: () => null },
    ipcRenderer: { invoke: async () => nextReply },
    fileReasons: new Set(["file-modified", "preview-encoding"]),
    previewReasons: new Set(["preview-indexing", "preview-encoding", "preview-index-stale"]),
    deniedFile: (r) => ({ error: "denied", ...(r ? { reason: r } : {}) }),
    bindFile: () => false,
  };
  const panelObj = {};
  pBox.details.set(panelObj, view);
  let nextReply;
  vm.runInNewContext(
    preloadSrc.slice(preloadSrc.indexOf("async function previewRequest("), preloadSrc.indexOf("async function fileRequest(")) +
      "\nthis.previewRequest = previewRequest;",
    pBox,
  );
  nextReply = { error: "读取失败 /Users/alice/secret.txt", reason: "ENOENT:/Users/alice" };
  const clean = await pBox.previewRequest({ key: "k0", token: "s", rev: 1 }, "s");
  assert.deepEqual({ ...clean }, { error: "附件已变化" });
  assert.equal(Object.keys(clean).length, 1);
  assert.deepEqual(deleted, ["k0"]);
  nextReply = { error: "索引已停用，不能读取附件预览" };
  assert.equal(Object.is(await pBox.previewRequest({ key: "k0", token: "s", rev: 1 }, "s"), nextReply), true);

  const searchUi = await fileDetail(["aes.txt"], () => ({ error: "附件已变化", reason: "preview-encoding" }));
  const buttons = [{ disabled: true }, { disabled: true }, { disabled: true }];
  searchUi.ui.openDialog = (kind, title, html) => {
    searchUi.ui.modal = kind;
    searchUi.nodes.overlay.innerHTML = html;
    searchUi.nodes["file-k0"] = {
      isConnected: true, querySelector: () => null,
      closest: () => ({ open: true, isConnected: true, querySelectorAll: () => buttons }),
    };
    searchUi.nodes["fileRetry-k0"] = { isConnected: true, innerHTML: "" };
  };
  searchUi.nodes.overlay.querySelector = () => ({});
  await searchUi.ui.showDetail(7, -1, 0, { detail: 1, pointerId: 2 });
  await attachmentTick();
  assert.deepEqual(buttons.map((b) => b.disabled), [true, true, true]);
});

test("回归 3Z9-8：设置页旧库 untracked 且非 firstIndex 时置灰重建并高亮清空，firstIndex 保持启用且保留 controls 结构", async () => {
  const rendererSrc = readFileSync(join(__dirname, "..", "renderer.js"), "utf8");
  const preloadSrc = readFileSync(join(__dirname, "..", "preload.js"), "utf8");
  assert.match(rendererSrc, /id="untrackedGuide" hidden>请先确认清空本库缓存，再重建索引。/);
  assert.match(preloadSrc, /text\.parentElement\.children\.length !== 2/);
  const settingsPageFn = rendererSrc.slice(rendererSrc.indexOf("function settingsPage()"), rendererSrc.indexOf("function go("));
  assert.match(settingsPageFn, /id="untrackedGuide" hidden[\s\S]*rebuildControl\("settingsRebuild", "primary"\)/);
  assert.match(settingsPageFn, /rebuildControl\("settingsRebuild", "primary"\)/);

  const runStatus = async (statusReply) => {
    const classSet = new Set(["outline"]);
    const clearBtn = {
      hidden: false,
      classList: {
        toggle(cls, on) { if (on) classSet.add(cls); else classSet.delete(cls); },
        has(cls) { return classSet.has(cls); },
      },
    };
    const rebuildBtn = { disabled: false };
    const guide = { hidden: true };
    const nodes = {
      privacyStatus: { isConnected: true, textContent: "", hasAttribute: () => false },
      cancelPending: {
        hidden: true,
        parentElement: {
          querySelector: (s) => (s.includes("clearIndex") ? clearBtn : null),
          querySelectorAll: () => [clearBtn],
        },
      },
      untrackedGuide: guide,
      settingsRebuild: { nextElementSibling: rebuildBtn },
      rollbackButton: { innerHTML: "", hidden: true },
      snapshotTime: { textContent: "", hidden: true },
    };
    const box = {
      $: (id) => nodes[id],
      settingsView: undefined,
      accessToken: "s", indexGeneration: 1, settings: { id: "lib", rev: 1 },
      device: { lib: { path: "/tmp/lib" } }, page: "settings", switching: false,
      modal: null, document: { activeElement: null },
      checkingRollback: "checking", updatingIndex: () => false,
      stoppingHere: new Map(), retryingHere: new Map(),
      validProgress: () => true, indexProgress: () => "", indexIssues: () => ({ summary: "" }),
      bindRebuildControl: () => {}, settingsForeground: () => false, focusSettingsStatus: () => {},
      revealRebuild: () => {}, btn: () => "", call: async () => statusReply,
    };
    vm.runInNewContext(
      rendererSrc.slice(rendererSrc.indexOf("function refreshSettingsStatus()"), rendererSrc.indexOf("function go(")) +
        "\nthis.refreshSettingsStatus = refreshSettingsStatus;",
      box,
    );
    await box.refreshSettingsStatus();
    return { guide, rebuildBtn, clearBtn };
  };

  const adopted = await runStatus({ untracked: true, firstIndex: false, awaiting: false, paused: true, cache: "/c", size: 0, errors: [] });
  assert.equal(adopted.rebuildBtn.disabled, true);
  assert.equal(adopted.guide.hidden, false);
  assert.equal(adopted.clearBtn.classList.has("primary"), true);
  assert.equal(adopted.clearBtn.classList.has("outline"), false);

  const fresh = await runStatus({ untracked: true, firstIndex: true, awaiting: false, paused: false, cache: "/c", size: 0, errors: [] });
  assert.equal(fresh.rebuildBtn.disabled, false);
  assert.equal(fresh.guide.hidden, true);
  assert.equal(fresh.clearBtn.classList.has("outline"), true);

  const cleared = await runStatus({ untracked: false, firstIndex: false, awaiting: false, paused: true, cache: "/c", size: 0, errors: [] });
  assert.equal(cleared.rebuildBtn.disabled, false);
  assert.equal(cleared.guide.hidden, true);
  assert.equal(cleared.clearBtn.classList.has("outline"), true);
});
