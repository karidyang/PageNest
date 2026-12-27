const test = require("node:test"),
  assert = require("node:assert/strict"),
  vm = require("node:vm");
const { join } = require("node:path"),
  { createHash } = require("node:crypto");
const hash = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const profile = "/profile",
  reg = profile + "/location-v2.json";
function load(name, mocks) {
  const source = require("node:fs").readFileSync(
    join(__dirname, "..", name + ".js"),
    "utf8",
  );
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    require: (k) => {
      if (k in mocks) return mocks[k];
      // 复用生产生命周期和分区规则，系统边界保留在本案内存中。
      if (k === "./index-lifecycle") return require("../index-lifecycle");
      if (k === "./records.cjs") return require("../records.cjs");
      if (["node:path", "node:crypto"].includes(k)) return require(k);
      throw Error(k);
    },
    process: { getuid: () => 501, hrtime: process.hrtime },
    __dirname: "/app",
    Buffer,
    AbortController, structuredClone, setTimeout, clearTimeout, Int32Array, SharedArrayBuffer, queueMicrotask,
  });
  return module.exports;
}
// 只替换系统边界；登记校验、确认、分区计算、续清和消息分派均用实际代码。
async function setup(state, disk) {
  const files = new Map(),
    db = { id: "one", version: 2, rev: 1, items: [] };
  const flushed = new Map(),
    committed = [];
  let serial = disk?.serial ?? 0,
    starts = 0,
    fail,
    active = disk?.active ?? "/A";
  const roots = new Set([active]);
  const target = disk?.target
    ? structuredClone(disk.target)
    : { dev: 3, ino: 9, birthtimeNs: 42 };
  // 每个分支只复制当时可见的持久对象，不共享进程里的登记锁、模块、对象和授权。
  let current = disk?.current, pending = disk?.pending;
  const proposed = disk?.proposed || new Map();
  const snapshot = () => structuredClone({ files, serial, active, target, current, pending, proposed, flushed });
  const hooks = {};
  let checks = 0,
    writes = 0;
  function conflict(root = "/B", identity = "3:17:43") {
    const data = JSON.parse(files.get(reg).s).data;
    data.roots.two = { root, identity };
    write(reg, JSON.stringify({ data, checksum: hash(data) }));
  }
  function fault(step) {
    if (fail === step) {
      fail = null;
      throw Error("cut:" + step);
    }
  }
  const write = (p, s) => files.set(p, { ino: ++serial, s });
  const fs = {
    constants: { O_RDWR: 2, R_OK: 4, X_OK: 1 },
    realpathSync: (p) => p,
    lstatSync(p, o) {
      if (!files.has(p)) {
        if (o?.throwIfNoEntry === false) return;
        throw Object.assign(Error(), { code: "ENOENT" });
      }
      const { s, ino } = files.get(p);
      return {
        isDirectory: () => s === null,
        isFile: () => s !== null,
        nlink: 1,
        uid: 501,
        mode: s === null ? 448 : 384,
        dev: 3,
        ino,
        size: s?.length,
      };
    },
    writeFileSync(p, s, o) {
      if (fail === "deny-all") throw Error("EIO");
      if (fail === "deny-stop" && p.startsWith(profile + "/paused-"))
        throw Error("EIO");
      if (o.flag === "wx") assert(!files.has(p));
      assert.equal(o.flush, true);
      hooks.write?.(p);
      fault("before-marker");
      write(p, s);
      fault("after-marker");
    },
    mkdirSync(p) {
      write(p, null);
    },
    readFileSync: (p) => files.get(p).s,
    readdirSync: dir => [...files.keys()].filter(p => require("node:path").dirname(p) === dir)
      .map(p => require("node:path").basename(p)),
    renameSync(p, q) {
      files.set(q, files.get(p));
      files.delete(p);
    },
    unlinkSync(p) {
      files.delete(p);
    },
    openSync: (p) => p,
    fsyncSync() {},
    closeSync() {},
  };
  const metadata = {
    async lstat(p, opts) {
      if (files.has(p) && opts?.bigint) return stat(files.get(p));
      if (p === reg) return fs.lstatSync(p);
      assert(roots.has(p) || p === active + "/files" || p === "/other/files");
      return {
        isDirectory: () => true,
        ...target,
        ino: p.endsWith("/files") ? 11 : target.ino,
      };
    },
    realpath: async (p) => p,
    stat: async () => ({ dev: fail === "offline" ? 7 : 3 }),
    readdir: async (p) => {
      return p === active ? ["library.json", "files"] : [];
    },
  };
  class Library {
    constructor(root, db, secret) {
      this.root = root;
      this.db = db;
      this.secret = secret || require("node:crypto").randomUUID();
    }
    static async open(root, secret) {
      return new Library(root, db, secret);
    }
  }
  class Worker {
    constructor({epoch,retire,cache}) {
      starts++;
      this.exits=[];
      this.postMessage=({id,files:list,generation,ticket})=>{
        assert(list && ticket && generation===epoch[0]);
        const g=mocks["./guard"];
        Buffer.from(hash([g.owned(require("node:path").dirname(cache)),g.owned(cache)]),"hex")
          .copy(Buffer.from(epoch.buffer,12));
        Atomics.store(epoch,2,1);
        Atomics.add(ticket.choices,0,1);
        queueMicrotask(()=>this.message({id,result:{generation}}));
      };
      Atomics.waitAsync(retire,0,0).value.then(()=>{
        assert.equal(Atomics.load(retire,0),1);
        Atomics.store(retire,1,1);
        Atomics.notify(retire,1);
        for(const exit of this.exits)exit(0);
      });
    }
    once(name,fn) { assert.equal(name,"exit");this.exits.push(fn); }
    on(name,fn) { this[name]=fn; }
  }
  // 登记桩只管互斥和本轮原子替换。不能授予迁址许可或沿用原分区。
  let held;
  const stamp = () => files.has(reg) ? String(files.get(reg).ino) : null;
  const registration = {
    bindingScope(path) { assert.equal(path, reg); return { path }; },
    async beforeBinding(path) { assert.equal(path, reg); assert(!held); return () => assert(!held); },
    publicationOrder(p) {
      assert.equal(p, profile);
      assert(!held);
      const leave = () => { assert.equal(held, leave); held = null; };
      return held = leave;
    },
    registrationStamp(p) { assert.equal(p, profile); return stamp(); },
    registrationTransition(p, leave, before, record, kind, approval) {
      this.requireOrder(p);
      assert(p === profile && held === leave);
      const old = stamp(), digest = hash(record);
      const previous = old && JSON.parse(files.get(reg).s);
      assert.equal(before, previous && hash(previous.data));
      assert(!current || current === old);
      assert.equal(record.checksum, hash(record.data));
      if (kind === "relocate") {
        const row = record.data.roots[db.id], prior = previous.data.roots[db.id];
        assert(approval.confirmed && row.instance !== prior.instance && row.priorRoots.at(-1)===prior.root);
        assert.equal(row.priorInstances.at(-1),prior.instance ?? null);
        const src = origin.paths({root:prior.root,db,instance:prior.instance}), dst = paths(row.root);
        assert.equal(dst.id, origin.paths({root:row.root,db,instance:row.instance}).id);
        assert.equal(prior.checksum, hash(db));
        assert.equal(row.checksum, prior.checksum);
        assert(!origin.live && !origin.closing && !origin.worker && files.has(src.dir));
        assert(["paused",undefined].includes(files.get(src.stop)?.s));
        if (!row.instance || row.instance === prior.instance || roots.has(prior.root) ||
            prior.identity !== row.identity || [...files.keys()].some(p => p.startsWith(src.dir + "/")) ||
            files.has(dst.stop) || files.has(dst.dir)) throw Error("旧分区未排空或迁址实例不符");
        pending = { digest, old, partition:dst.id };
        fs.writeFileSync(dst.stop, "paused", { flag: "wx", flush: true });
        mocks["./guard"].flush(profile);
      }
      if(kind !== "relocate") pending={digest,old};
      return next => {
        assert(pending.digest===digest && pending.old===old);
        assert(held === leave && stamp() === next && old !== next);
        assert.equal(hash(JSON.parse(files.get(reg).s)), digest);
        current = next; pending = null;
      };
    },
    bindingFailed(path) { assert.equal(path, reg); },
    requireOrder(p) {
      assert.equal(p, profile);
      if(pending || (current && current !== stamp())) throw Error("登记代际未确认");
    },
  };
  const mocks = {
    "node:fs": fs,
    "node:worker_threads": { Worker },
    "./guard": {
      ...registration, orderTurn: require("../guard").orderTurn, orderBusy: () => false, watchOrderFailure: (fail, scope, healthy) => healthy(),
      local: { use() { /* 只有登记记录，没有明确的主动重建授权。 */ } },
      clean() {},
      owned: (p) => files.get(p).ino,
      publishRequest(dir, tmp, kind = "clear") {
        const to = join(dir, kind + ".pending");
        assert(!files.has(to));
        fs.renameSync(tmp, to);
      },
      flush(dir) {
        hooks.flushing?.(dir);
        fault("flush");
        if (dir === profile)
          for (const [key, entry] of files) flushed.set(key, entry.ino);
        hooks.flushed?.(dir);
      },
    },
    "./private.cjs": {
      directory(path) {
        const stat = fs.lstatSync(path);
        assert(stat.isDirectory() && stat.uid === 501 && stat.mode === 0o700);
        return String(stat.ino);
      },
      file(path) {
        const stat = fs.lstatSync(path);
        assert(stat.isFile() && stat.uid === 501 && stat.mode === 0o600 && stat.nlink === 1);
        return { data: fs.readFileSync(path) };
      },
    },
    "./chunks": { hash },
    "./read-session": { metadata, observe: (fn) => fn() },
    "node:fs/promises": {
      access: async () => {
        fault("parent-denied");
        if (++checks === 1) hooks.beforeOffer?.();
      },
    },
    "./library": {
      Library,
      allFiles: () => [],
      ensure: (ok, why) => {
        if (!ok) throw Error(why);
      },
      read: async (p, n, proof) => {
        const value=p==="/other" ? {...db,id:"two"} : db;
        if (proof) proof.hash = hash(value);
        return value;
      },
      fixedBytes: async (p) =>
        Buffer.from(p === reg ? files.get(p).s : JSON.stringify(p.startsWith("/other/")?{...db,id:"two"}:db)),
      exists: async (p) => {
        if (p === "/A") fault("denied");
        return roots.has(p) || files.has(p);
      },
      identity: async (p) =>
        p === reg ? String(files.get(p).ino) : "manifest",
    },
  };
  // 使用真实 atomic 排序；只把已刷盘的临时件和 rename 接到私有内存。
  const io = mocks["node:fs/promises"];
  let staged = 0,
    recording = false;
  io.writeFile = async (p, s, options) => {
    assert(p.startsWith(reg + ".") && options.flush && options.flag === "wx");
    write(p, s);
    if (recording) {
      staged++;
      hooks.staged?.();
    }
  };
  io.rename = async (tmp, p) => {
    assert.equal(p, reg);
    if (recording) {
      const key = paths(active).stop,
        entry = files.get(key);
      committed.push({
        state: entry?.s,
        durable: !!entry && flushed.get(key) === entry.ino,
      });
    }
    hooks.rename?.("before");
    fault("before-registry");
    if (recording) writes++;
    fs.renameSync(tmp, p);
    hooks.rename?.("after");
    fault("after-registry");
  };
  // 登记由 wx 句柄写入。改名不产生新实体，路径换件也不能让旧句柄改认。
  function stat(entry) {
    const id = BigInt(entry.ino);
    return { isFile: () => entry.s !== null, uid: 501n, gid: 20n, mode: 384n, nlink: 1n,
      size: BigInt(Buffer.byteLength(entry.s)), dev: 3n, ino: id, birthtimeNs: id,
      mtimeNs: id, ctimeNs: id };
  }
  io.open = async (p, flags, mode) => {
    if (p === profile) return { sync: async () => {}, close: async () => {} };
    assert(p.startsWith(reg + ".") && flags === "wx" && mode === 0o600 && !files.has(p));
    write(p, "");
    const entry = files.get(p);
    let closed = false;
    return {
      async stat() { assert(!closed); return stat(entry); },
      async writeFile(data) { assert(!closed); entry.s = data.toString(); },
      async sync() { assert(!closed); if (recording) { staged++; hooks.staged?.(); } },
      async close() { assert(!closed); closed = true; },
    };
  };
  mocks["./read-session"].withFile = async (p, use) => {
    const entry = files.get(p);
    return use({ stat: async () => stat(entry) }, cb => cb(Buffer.from(entry.s)), step => step());
  };
  io.unlink = async (p) => files.delete(p);
  mocks["node:util"] = {
    promisify: () => () => assert.fail("不允许执行外部程序"),
  };
  mocks["node:child_process"] = {};
  mocks["./library"].atomic = load("library", mocks).atomic;
  const { ContentIndex } = (mocks["./content"] = load("content", mocks));
  let confirmation;
  const { bind, registered } = load("protection", {...mocks, "node:crypto": {
    ...require("node:crypto"),
    randomUUID() {
      if (!confirmation) { confirmation=uuid(); return confirmation; }
      confirmation=null;
      paths(active);
      return proposed.get(active);
    }
  }});
  const index = () => new ContentIndex(profile);
  // 目标冲突必须放在候选实例而非同名旧分区。每次确认与实例分别取独立 UUID。
  const uuid = require("node:crypto").randomUUID;
  const paths = root => {
    const row = files.has(reg) && JSON.parse(files.get(reg).s).data.roots[db.id];
    let instance = row?.instance;
    if (row && row.root !== root) {
      if (!proposed.has(root)) proposed.set(root, uuid());
      instance = proposed.get(root);
    }
    return origin.paths({ root, db, instance });
  };
  const origin = index();
  // 旧夹具只创建一件自有缓存。逐项核对创建时实体，未知项、残留、换件都不能算作清完。
  let owned, request, gate, inventory, receipt;
  const sessions=new Map(), rights=new Map(), leases=new Map();
  function activate(idx,lib) {
    assert(!idx.live && !idx.closing && lib===idx.lib);
    const session = key => {
      if (key!==lib || idx.lib!==key || idx.publicationSession!==session || pending || stamp()!==current) return false;
      const {data,checksum}=JSON.parse(files.get(reg).s), row = data.roots[key.db.id];
      return hash(data)===checksum && data.id===key.db.id && row?.root===key.root &&
        roots.has(key.root) && row.secret===key.secret && row.checksum===hash(key.db) && row.instance===key.instance;
    };
    idx.publicationSession=session;
    sessions.set(session,idx);
  }
  const guard=mocks["./guard"];
  function eligible(scope) {
    const i=sessions.get(scope.session), l=i?.lib;
    if(!l || !scope.session(l) || scope.digest!==hash(l.db) || !i.priorIntact(l)) return;
    const p=i.paths(l);
    if (scope.partition!==p.id || scope.library!==l.db.id || scope.root!==l.root ||
        scope.profile!==profile || i.stopState(l)!=="paused" || files.get(p.stop)?.ino!==flushed.get(p.stop)) return;
    return {i,l,p};
  }
  guard.local.route = scope => {
    if(eligible(scope)) return rights.has(scope.partition) ? "managed" : "cleared";
  };
  guard.local.use = (scope,run) => {
    if(guard.local.route(scope)==="managed") return run("managed");
  };
  guard.spawnIndex=data=>{
    const lease=leases.get(data.partition);
    assert(lease && lease.lease===data.lease && lease.actor===data.actor && data.registered);
    return new Worker(data);
  };
  guard.watchIndex=(p,w)=>{
    assert(p===profile && [...leases.values()].some(l=>l.worker===w));
    return new Int32Array(new SharedArrayBuffer(12));
  };
  guard.indexBinding=(p,lib,digest,gate)=>{
    const partition=origin.paths(lib).id;
    assert(p===profile && digest===hash(lib.db) && leases.get(partition)?.gate===gate);
    return {digest,gate,partition,registry:stamp()};
  };
  guard.manifest=(root,digest)=>roots.has(root) && [...sessions.values()].some(i=>i.lib.root===root && hash(i.lib.db)===digest);
  guard.indexCurrent=(p,r,t)=>p===profile && !pending && stamp()===t.registry && !t.gate[0] &&
    leases.get(t.partition)?.gate===t.gate && guard.manifest(r,t.digest);
  async function approve(i,lib) {
    const scope=i.localScope(lib);
    assert.equal(i.rebuildRoute(lib),"cleared");
    const decision=require("./decision.cjs")(scope,()=>{
      const {p}=eligible(scope);
      assert(!i.live && !i.closing && !rights.has(p.id) && (!files.has(p.dir)||!fs.readdirSync(p.dir).length));
      return {...scope,lib,currentId:lib.db.id,entity:JSON.parse(files.get(reg).s).data.roots[lib.db.id].identity,
        lineage:p.id,rev:lib.db.rev,manifest:scope.digest,session:lib.secret,registration:stamp(),
        cache:p.dir,access:lib.db.id,observed:files.get(p.stop).ino,localReaders:[profile],
        stop:{value:"paused",entity:String(files.get(p.stop).ino)},
        blocks:Object.fromEntries(["question","clear","cancel","quarantine","handoff","conflict","oldRoots"].map(k=>[k,null]))};
    });
    rights.set(scope.partition,decision);
    assert(await i.sync(lib));
    assert(i.maintained && i.canPublish() && !i.blocked(lib));
  }
  async function clear(i,lib){
    const p=i.paths(lib);
    assert(i.publicationSession(lib));
    if (i.stopState(lib)) assert(rights.delete(p.id));
    else assert(!rights.has(p.id));
    owned=files.get(p.cache);
    request=i.prepareClear(lib);
    gate=inventory=receipt=undefined;
    await i.stop(lib,true,request);
    assert(i.takeClearOrigin(lib,request) && !files.has(p.cache));
  }
  function cleanup(idx, lib, op, x = {}) {
    const p = idx.paths(lib);
    assert(idx.lib === lib);
    if(op==="start"){
      assert(idx.publicationSession(lib) && rights.has(p.id) && !leases.has(p.id));
      leases.set(p.id,x.live);
      return;
    }
    if(op==="create"){
      assert(leases.get(p.id)===x.live && !files.has(p.cache));
      if(!files.has(p.dir))write(p.dir,null);
      assert(!fs.readdirSync(p.dir).length);
      write(p.cache,"owned");
      return guard.owned(p.cache);
    }
    if(op==="retire"){
      assert(x.live.exited && x.live===leases.get(p.id));
      leases.delete(p.id);
      return;
    }
    if(op!=="next" || !leases.has(p.id))assert(request?.created && idx.publicationSession(lib));
    if (op === "next") return { phase: "open", stage: "block" };
    assert.equal(x.cleaning, request);
    assert(!idx.live && !idx.worker && !idx.closing);
    if (op === "capture" && state==="clearing") throw Error("cut:capture");
    if (op === "drain") {
      const previous=files.get(p.stop);
      if(previous)assert(previous.s==="paused" && flushed.get(p.stop)===previous.ino);
      fs.writeFileSync(p.stop, "clearing", { flag: previous?"w":"wx", flush: true });
      mocks["./guard"].flush(profile);
      return gate = { origin: request.identity, fence: request.folder };
    }
    const pending = () => [...files.keys()].filter(k => k.startsWith(p.dir + "/"));
    if(op==="capture" && gate && !pending().length && !owned)
      return inventory={items:[],inventoryDigest:hash([])};
    if (op === "capture" && gate && pending().length === 1 && files.get(p.cache) === owned)
      return inventory = { items: [{ kind: "cache" }], inventoryDigest: hash(owned) };
    if (op === "remove" && inventory && files.get(p.cache) === owned && hash(owned) === inventory.inventoryDigest) {
      fs.unlinkSync(p.cache);
      return { remaining: pending().length };
    }
    if (op === "complete" && inventory && !pending().length && files.get(p.stop)?.s === "clearing") {
      fs.writeFileSync(p.stop, "paused", { flag: "w", flush: true });
      mocks["./guard"].flush(profile);
      return receipt = { ...gate, inventoryDigest: inventory.inventoryDigest, marker: files.get(p.stop).ino };
    }
    if (op === "verify" && receipt && x.args[0] === receipt && !pending().length)
      return receipt.marker === flushed.get(p.stop);
    throw Error("本次清理无完整证据");
  }
  if (disk) {
    for (const [k, v] of structuredClone(disk.files)) files.set(k, v);
    for(const [k,v] of disk.flushed)flushed.set(k,v);
    recording = true;
  }
  const original = disk ? null : new Library(active, db);
  if (!disk) {
    // 旧桩缺少配置目录本体，不能据子目录反推父目录身份。
    write(profile, null);
    await bind(profile, original);
    recording = true;

    write(paths(active).dir, null);
    origin.lib = original;
    origin.installPublisher(() => {}, cleanup);
    origin.publicationSession = owner => owner === original && owner.root === active;
    if (state != null) {
      write(paths(active).cache, "old");
      owned = files.get(paths(active).cache);
      request = origin.prepareClear(original);
      origin.checkQuestion(original,request);
    }
    if (state==="pending" || state==="volatile") {
      const close = origin.close;
      origin.close = async () => { throw Error("cut:close"); };
      await assert.rejects(origin.stop(original,true,request),/cut:close/);
      origin.close = close;
      assert(origin.needsHandoff(original));
      if(state==="volatile") {
        fail="deny-all";
        assert.throws(()=>origin.handoff(original,request),/EIO/);
        fail=null;
        assert(!files.has(paths(active).request));
      } else {
        origin.handoff(original,request);
        assert(files.has(paths(active).request));
      }
    }
    if (state==="paused") {
      await origin.stop(original,true,request);
      assert(origin.takeClearOrigin(original,request));
    }
    if (state==="clearing")
      await assert.rejects(origin.stop(original,true,request),/cut:capture/);
    assert.equal(files.get(paths(active).stop)?.s,
      ["clearing","paused"].includes(state) ? state : undefined);
    assert.equal(files.has(paths(active).cache),state!=null && state!=="paused");
  }
  const sourceRequest=request;
  const move = (target) => {
    roots.delete(active);
    roots.add(target);
    active = target;
  };
  if (!disk) move("/B");
  return {
    approve,clear,
    async healthy(){
      // 独立业务 ID 先走实际登记，再用本库核清件和本次动作取得自己的许可。
      const lib = new Library("/other",{...db,id:"two"});
      roots.add(lib.root);
      const held = target.ino;
      target.ino=23;
      try { await bind(profile,lib); } finally { target.ino=held; }
      const p=origin.paths(lib);
      write(p.dir,null);
      await origin.resume(lib);
      activate(origin,lib);
      await clear(origin,lib);
      await approve(origin,lib);
      return lib;
    },
    snapshot, handoff:()=>origin.handoff(original,sourceRequest),
    stagedOnly() {
      const names=this.temporary();
      assert.equal(names.length,1);
      const row=files.get(names[0]);
      assert.match(names[0],/location-v2\.json\.[0-9a-f-]{36}\.tmp$/);
      const {data,checksum}=JSON.parse(row.s);
      assert.equal(checksum,hash(data));
      assert.notEqual(row.ino,files.get(reg).ino);
      assert.equal(data.roots[data.id].root,active);
    },
    files,
    committed,
    hooks,
    target,
    conflict,
    writes: () => writes,
    direct: () => bind(profile, new Library(active, db)),
    temporary: () => [...files.keys()].filter((p) => p.startsWith(reg + ".")),
    staged: () => staged,
    roots,
    paths,
    move,
    original,
    origin,
    index,
    db,
    starts: () => starts,
    fail: (k) => (fail = k),
    raw: () => files.get(reg).s,
    read: (p) => files.get(p)?.s,
    relocate: (confirm = async () => true) =>
      registered(profile, active, confirm),
    async boot(instance) {
      // 重新装载模块，避免“冷启”沿用前次撤权内存而掩盖登记交接遗漏。
      registration.requireOrder(profile);
      const lib = await registered(profile),
        i = instance ?? new (load("content", mocks).ContentIndex)(profile);
      if (!lib.bound) await bind(profile, lib);
      if(!i.publishing)i.installPublisher(()=>{},cleanup);
      await i.resume(lib);
      activate(i,lib);
      await i.sync(lib);
      return { lib, i };
    },
  };
}
for (const state of ["paused", "clearing", null])
  test("迁址继承当前状态 " + state, async () => {
    const t = await setup(state),
      b = t.paths("/B");
    if (state==="clearing") {
      const before=t.snapshot();
      await assert.rejects(t.relocate(),/迁址前序/);
      assert.deepEqual(t.snapshot().files,before.files);
      assert.equal(t.writes(),0);
      assert(t.files.has(t.paths("/A").cache) && !t.files.has(b.stop));
      return;
    }
    const moved = await t.relocate();
    assert.notEqual(moved.secret, t.original.secret);
    const entry = t.read(b.stop);
    const observations = [];
    for (let n = 0; n < 3; n++) {
      const { lib, i } = await t.boot();
      observations.push([lib.root, t.read(b.stop), !!i.worker]);
      await i.close();
    }
    console.log({
      state,
      entry,
      observations,
      starts: t.starts(),
      committed: t.committed,
    });
    assert(t.committed[0].durable);
    assert.equal(t.starts(),0);
    assert.equal(entry,"paused");
    assert.deepEqual(observations, Array.from({length:3},()=>["/B","paused",false]));
    assert(!t.files.has(t.paths("/A").cache));
    assert(!t.files.has(b.cache));
    assert(!t.files.has(b.dir));
    const { lib, i } = await t.boot();
    assert.equal(i.sync(lib, "rebuild"),false);
    assert(!i.worker);
    await t.approve(i,lib);
    assert(i.worker);
    await i.close();
    await t.clear(i,lib);
    t.move("/C");
    await t.relocate();
    const c = await t.boot();
    assert(!c.i.worker && c.i.blocked(c.lib));
    await t.approve(c.i,c.lib);
    assert(c.i.worker);
    await c.i.close();
  });
for (const fault of [
  "cancel",
  "present",
  "offline",
  "denied",
  "parent-denied",
  "reappeared",
  "changed-registration",
  "before-marker",
  "after-marker",
  "flush",
  "before-registry",
  "after-registry",
])
  test("迁址故障 " + fault, async () => {
    const t = await setup("paused"),
      before = t.raw(),
      b = t.paths("/B");
    if (fault === "present") t.roots.add("/A");
    t.fail(fault);
    let didAsk = false;
    await assert.rejects(
      t.relocate(async () => {
        didAsk = true;
        if (fault === "reappeared") t.roots.add("/A");
        if (fault === "changed-registration") t.files.get(reg).ino++;
        return fault !== "cancel";
      }),
    );
    assert.equal(
      didAsk,
      !["present", "offline", "denied", "parent-denied"].includes(fault),
    );
    console.log({
      fault,
      didAsk,
      unchanged: t.raw() === before,
      marker: t.read(b.stop),
    });
    if (fault.endsWith("-registry") && fault !== "changed-registration")
      assert(t.committed[0].durable);
    if (fault === "after-registry") {
      assert.notEqual(t.raw(), before);
      assert.equal(t.read(b.stop), "paused");
    } else {
      assert.equal(t.raw(), before);
      if (["after-marker", "flush", "before-registry"].includes(fault))
        assert.equal(t.read(b.stop), "paused");
      else assert(!t.files.has(b.stop));
      t.fail(null);
      t.roots.delete("/A");
      if(t.snapshot().pending || fault==="changed-registration"){
        await assert.rejects(t.relocate(),/登记/);
        await assert.rejects(t.boot(),/登记/);
        assert.equal(t.starts(),0);
        return;
      }
      let asked = 0;
      await t.relocate(async () => {
        asked++;
        return true;
      });
      assert.equal(asked, 1);
    }
    if(fault==="after-registry") {
      await assert.rejects(t.boot(),/登记/);
      assert.equal(t.starts(),0);
      return;
    }
    const { i } = await t.boot();
    assert(!i.worker);
    assert.equal(t.read(b.stop), "paused");
  });

for (const fault of [
  "source-change",
  "target-cache",
  "malformed",
  "target-sidecar",
  "other-binding",
])
  test("迁址不接管不可信状态 " + fault, async () => {
    const t = await setup("paused"),
      b = t.paths("/B");
    if (fault === "target-cache") t.files.set(b.dir, { s: null, ino: 90 });
    if (fault === "malformed") t.files.set(b.stop, { s: "", ino: 92 });
    if (fault === "target-sidecar")
      t.files.set(b.legacy + "-wal", { s: "unknown", ino: 93 });
    if (fault === "other-binding") {
      const data = JSON.parse(t.raw()).data;
      data.roots.two = { root: "/B", identity: "3:9:42" };
      t.files.get(reg).s = JSON.stringify({ data, checksum: hash(data) });
    }
    const before = t.raw();
    await assert.rejects(
      t.relocate(async () => {
        if (fault === "source-change") t.files.delete(t.paths("/A").stop);
        return true;
      }),
    );
    assert.equal(t.raw(), before);
    assert.equal(t.starts(), 0);
    if (fault === "target-sidecar")
      assert.equal(t.read(b.legacy + "-wal"), "unknown");
  });
test("rowid 有空洞时不同词不得交换全文行或倒排命中", () => {
  const verify = require("./cache-rows");
  const words = new Map([
    ["a", "Dawn817"],
    ["c", "Dusk459"],
  ]);
  const chunks = [
    { rowid: 1, key: "a", body: "Dawn817" },
    { rowid: 7, key: "c", body: "Dusk459" },
  ];
  const fts = [
    { rowid: 1, body: "dawn817" },
    { rowid: 7, body: "dusk459" },
  ];
  const match = (q) => [q === "Dawn817" ? 1 : 7];
  verify(words, chunks, fts, match);
  assert.throws(() =>
    verify(
      words,
      chunks,
      [
        { ...fts[0], body: fts[1].body },
        { ...fts[1], body: fts[0].body },
      ],
      match,
    ),
  );
  assert.throws(() => verify(words, chunks, fts, (q) => [8 - match(q)[0]]));
});

// QA 反例只取消。另走允许确认的分支，独立判断是否真的写入、返回和绑定了错误对象。
for (const mode of [
  "copy-cancel",
  "copy-accept",
  "volume",
  "birth",
  "unknown",
  "bound",
  "bound-identity",
  "pre-target",
  "pre-other",
  "confirm-target",
  "confirm-other",
  "staged-target",
  "staged-other",
  "staged-stop",
  "staged-old",
  "staged-same-bytes",
]) {
  test("定位预检 " + mode, async () => {
    const t = await setup("paused");
    const swap = () => {
      t.target.ino++;
    };
    if (mode.startsWith("copy")) swap();
    if (mode === "volume") t.target.dev++;
    if (mode === "birth") t.target.birthtimeNs++;
    if (mode === "unknown") t.target.ino = 0;
    if (mode === "bound") t.conflict();
    if (mode === "bound-identity") t.conflict("/other", "3:9:42");
    if (mode === "pre-target") t.hooks.beforeOffer = swap;
    if (mode === "pre-other") t.hooks.beforeOffer = () => t.conflict();
    if (mode === "staged-target") t.hooks.staged = swap;
    if (mode === "staged-other") t.hooks.staged = () => t.conflict();
    if (mode === "staged-stop")
      t.hooks.staged = () => t.files.delete(t.paths("/A").stop);
    if (mode === "staged-same-bytes")
      t.hooks.staged = () => t.files.get(reg).ino++;
    if (mode === "staged-old") t.hooks.staged = () => t.roots.add("/A");
    let calls = 0,
      returned = false,
      reason;
    try {
      returned = !!(await t.relocate(async () => {
        calls++;
        if (mode === "confirm-target") swap();
        if (mode === "confirm-other") t.conflict();
        return mode !== "copy-cancel";
      }));
    } catch (e) {
      reason = e.message;
    }
    const { roots } = JSON.parse(t.raw()).data;
    const observation = {
      mode,
      calls,
      staged: t.staged(),
      writes: t.writes(),
      returned,
      root: roots.one.root,
      other: !!roots.two,
      marker: t.read(t.paths("/B").stop),
      reason,
    };
    console.log(JSON.stringify(observation));
    if(mode.startsWith("staged-")) t.stagedOnly();
    else assert.deepEqual(t.temporary(), []);
    assert.equal(calls, /^(confirm|staged)-/.test(mode) ? 1 : 0);
    assert(reason && !returned);
    assert.equal(t.writes(), 0);
    assert.equal(roots.one.root, "/A");
    if (mode.endsWith("-other") || mode.startsWith("bound")) assert(roots.two);
    if (mode.startsWith("staged-")) assert.equal(t.staged(), 1);
    if(mode.startsWith("staged-")) {
      assert(t.snapshot().pending);
      assert.equal(t.read(t.paths("/B").stop),"paused");
      assert.equal(t.starts(),0);
    } else assert(!t.files.has(t.paths("/B").stop));
  });
}

for (const mode of [
  "path",
  "identity",
  "confirm-other",
  "staged-other",
  "staged-target",
  "cancel",
  "valid",
]) {
  test("首次确认 " + mode, async () => {
    const t = await setup(null);
    // 已绑定 A 被移走，新库占用旧路径；或原目录被换成了另一份清单。
    t.db.id = "new";
    if (mode !== "identity") t.target.ino = 19;
    if (mode === "path") t.move("/A");
    if (mode === "staged-other") t.hooks.staged = () => t.conflict();
    if (mode === "staged-target") t.hooks.staged = () => t.target.ino++;
    let calls = 0,
      returned = false,
      reason;
    try {
      returned = !!(await t.relocate(async () => {
        calls++;
        if (mode === "confirm-other") t.conflict();
        return mode !== "cancel";
      }));
    } catch (e) {
      reason = e.message;
    }
    const { roots } = JSON.parse(t.raw()).data;
    console.log(
      JSON.stringify({
        first: mode,
        calls,
        staged: t.staged(),
        writes: t.writes(),
        returned,
        newRoot: roots.new?.root,
        other: !!roots.two,
        reason,
      }),
    );
    assert.equal(calls, ["path", "identity"].includes(mode) ? 0 : 1);
    if(mode.startsWith("staged-")) t.stagedOnly();
    else assert.deepEqual(t.temporary(), []);
    assert.equal(returned, mode === "valid");
    assert.equal(!!roots.new, mode === "valid");
    assert.equal(t.writes(), mode === "valid" ? 1 : 0);
    if (mode !== "valid") assert(reason);
    if (mode.endsWith("other")) assert(roots.two);
    if (mode.startsWith("staged-")) assert.equal(t.staged(), 1);
  });
}

test("同进程两个首次登记不能同时提交", async () => {
  const t = await setup(null);
  t.db.id = "new";
  t.target.ino = 19;
  const result = await Promise.allSettled([t.direct(), t.direct()]);
  console.log(
    JSON.stringify({
      concurrent: result.map((x) => x.status),
      writes: t.writes(),
    }),
  );
  assert.equal(t.writes(), 1);
  assert.deepEqual(result.map((x) => x.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.deepEqual(t.temporary(), []);
});
test("直接初绑保留临时刷盘期间出现的其他登记", async () => {
  const t = await setup(null);
  t.db.id = "new";
  t.target.ino = 19;
  t.hooks.staged = () => t.conflict();
  await assert.rejects(t.direct(), /登记/);
  assert.equal(t.staged(), 1);
  assert.equal(t.writes(), 0);
  const { roots } = JSON.parse(t.raw()).data;
  assert(roots.two && !roots.new);
  t.stagedOnly();
});

test("原根只留清理请求时，取消保持原绑定，迁址继承禁读直到明确重建", async () => {
  const t = await setup("pending"),
    old = t.raw();
  await assert.rejects(
    t.relocate(async () => false),
    /取消/,
  );
  assert.equal(t.raw(), old);
  assert(!t.files.has(t.paths("/B").stop));
  await assert.rejects(t.relocate(),/迁址前序/);
  assert.equal(t.raw(),old);
  assert(t.files.has(t.paths("/A").request) && t.files.has(t.paths("/A").cache));
  assert(!t.files.has(t.paths("/B").stop));
  await verifyRestarts(t.snapshot(),"/B");
  await verifiedMove();
});

// 未决现场不能靠重启自动删旧件。用独立核清前序验证成功分支和跨代不继承。
async function verifiedMove() {
  const t=await setup("paused");
  await t.relocate();
  assert(t.committed.at(-1).durable);
  for(let n=0;n<3;n++) {
    const {i,lib}=await t.boot();
    assert(!i.worker && i.blocked(lib) && !t.files.has(t.paths("/A").cache));
    assert.equal(t.read(t.paths("/B").stop),"paused");
    await denied(i,lib);
    if(n===2){
      await t.approve(i,lib);
      assert(i.worker);
      await i.close();
      await t.clear(i,lib);
      t.move("/D");
      await t.relocate();
      const cold=await setup(null,t.snapshot());
      const next=await cold.boot();
      assert(!next.i.worker && next.i.blocked(next.lib));
      await cold.approve(next.i,next.lib);
      assert(next.i.worker);
      await next.i.close();
    }
    await i.close();
  }
}

// 主进程仍在，但登记预检另建索引对象。既要挡住无痕迁址，又不能把禁读扩大到其他分区。
for (const cut of [
  "none",
  "before-registry",
  "after-registry",
  "before-marker",
]) {
  test("双拒后同进程重定位 " + cut, async () => {
    const t = await setup("volatile"),
      a = t.paths("/A"),
      b = t.paths("/B");
    const other=await t.healthy();
    assert(!t.origin.blocked(other));
    assert(t.origin.worker);
    await t.origin.close();
    const old = t.raw();
    await assert.rejects(
      t.relocate(async () => false),
      /取消/,
    );
    assert.equal(t.raw(), old);
    assert(!t.files.has(b.stop) && t.files.has(a.cache));
    await assert.rejects(t.relocate(),/迁址前序/);
    assert(t.files.has(a.cache) && !t.files.has(b.stop));
    assert.equal(t.raw(),old);
    await denied(t.origin,t.original);
    // 原分区未核清时甚至不应到达以下写点。另起已排空现场，证明每个故障点确实触发。
    if(cut!=="none"){
      const legal=await setup("paused"), before=legal.raw();
      legal.fail(cut);
      await assert.rejects(legal.relocate(),new RegExp("cut:"+cut));
      if(cut!=="after-registry")assert.equal(legal.raw(),before);
      if(cut!=="before-marker")assert(legal.committed.at(-1).durable);
      if(cut==="after-registry")assert.notEqual(legal.raw(),before);
      await verifyRestarts(legal.snapshot(),"/B");
    }
    await verifiedMove();
  });
}
test("同进程重建对象仍认识原分区禁读，写入恢复后可重试", async () => {
  const t = await setup("volatile"),
    j = t.index();
  assert(j.blocked(t.original));
  assert(j.blocked({root:"/A",db:{...t.db,id:"two"}}));
  j.sync(t.original);
  assert(!j.worker);
  await assert.rejects(j.resume(t.original),/清理未核实/);
  j.sync(t.original);
  assert(!j.worker);
  const other=await t.healthy();
  assert(!t.origin.blocked(other) && t.origin.worker);
  await t.origin.close();
  t.handoff();
  assert.equal(t.read(t.paths("/A").request),"clearing:"+t.paths("/A").id);
  assert(t.files.has(t.paths("/A").cache));
  await assert.rejects(t.relocate(),/迁址前序/);
});

// 在注入栈内先复制盘面。异常触发的 finally 只会改变原模型，不能替重启模型清掉登记临时件。
async function interrupted(cut) {
  const t = await setup("paused"),
    a = t.paths("/A"),
    b = t.paths("/B");
  let image;
  const freeze = () => {
    image = t.snapshot();
    throw Error("cut:" + cut);
  };
  t.hooks.rename = (step) => {
    if (step === cut) freeze();
  };
  t.hooks.write = (p) => {
    if (cut === "source" && p === b.stop) freeze();
  };
  await assert.rejects(t.relocate(), new RegExp("cut:" + cut));
  assert(!image.files.has(a.cache) && image.pending && image.files.get(a.stop).s==="paused");
  assert.equal(
    image.files.get(b.stop)?.s,
    cut === "source" ? undefined : "paused",
  );
  assert.equal(
    JSON.parse(image.files.get(reg).s).data.roots.one.root,
    cut === "after" ? "/B" : "/A",
  );
  assert.equal(
    [...image.files.keys()].filter((p) => p.startsWith(reg + ".")).length,
    cut === "before" ? 1 : 0,
  );
  if(cut==="before")t.stagedOnly();
  else assert.equal(t.temporary().length,0);
  return image;
}
// 用真实预览入口验证已有本地授权仍不能绕过禁读，避免只检查索引线程。
async function denied(i,lib){
  assert(i.blocked(lib) && !i.worker);
  assert.equal((await i.query("old")).hits.length,0);
  assert(!(await i.excerpt("k",20,new AbortController().signal)).text);
  assert(!(await i.validate("k")));
  const old=lib.db.items;
  try{
    lib.db.items=[{id:1,files:[{key:"k",name:"file.txt"}]}];
    const c=require("./channel.cjs")({i,lib,guard:{bytes:()=>assert.fail("不得直接读")}},undefined,false);
    const r=await c.call("preview",{key:"k",token:"t",rev:lib.db.rev});
    assert.match(r.error,/停用/);
    assert.equal(r.data,undefined);
  } finally {lib.db.items=old;}
}
async function verifyRestarts(image, root) {
  for(let n=0;n<3;n++){
    const t=await setup(null,image);
    t.move(root);
    const old=JSON.parse(t.raw()).data.roots.one;
    const leftovers=t.temporary();
    if(old.root!==root) await assert.rejects(t.relocate());
    if(image.pending) await assert.rejects(t.boot(),/登记/);
    else {
      t.move(old.root);
      await assert.rejects(t.boot(),/清理未核实/);
    }
    assert.deepEqual(t.snapshot().files,image.files);
    assert.deepEqual(t.temporary(),leftovers);
    const lib={root,db:t.db,secret:old.secret,instance:old.instance};
    await denied(t.origin,lib);
    assert.equal(t.starts(),0,root+" 不得自动建库");
  }
}
const images = new Map();
for (const cut of ["before", "source", "after"]) {
  for (const root of cut === "after" ? ["/B", "/C"] : ["/B", "/C", "/A"]) {
    test("登记交接中断后独立重载 " + cut + " " + root, async () => {
      if (!images.has(cut)) images.set(cut, await interrupted(cut));
      await verifyRestarts(images.get(cut), root);
      await verifiedMove();
    });
  }
}
for (const cut of [
  "write",
  "dir",
  "profile",
  "cancel",
  "collision",
  "target-A",
  "registry-A",
  "target-B",
  "registry-B",
]) {
  test("双拒后交接拒绝 " + cut, async () => {
    const ready=cut==="collision" || cut.endsWith("-B");
    const t=await setup(ready?"paused":"volatile"), a=t.paths("/A"), b=t.paths("/B"), before=t.raw();
    if (cut === "collision") t.files.set(b.stop, { s: "paused", ino: 999 });
    t.hooks.write = (p) => {
      if (cut === "write" && p.startsWith(a.dir + "/")) throw Error("ENOSPC");
    };
    t.hooks.flushing = (d) => {
      if (
        (cut === "dir" && d === a.dir) ||
        (cut === "profile" && d === profile && !t.files.has(b.stop))
      )
        throw Error("EIO");
    };
    t.hooks.flushed = (d) => {
      if (d !== profile) return;
      const marker = t.files.has(b.stop) ? "B" : "A";
      if (cut === "target-" + marker) t.target.ino++;
      if (cut === "registry-" + marker) t.conflict();
    };
    if(["write","dir","profile"].includes(cut))
      assert.throws(t.handoff,cut==="write"?/ENOSPC/:/EIO/);
    if(cut.endsWith("-A")) t.handoff();
    await assert.rejects(t.relocate(async () => cut !== "cancel"));
    assert.equal(t.writes(), 0);
    if (cut.startsWith("registry")) assert(JSON.parse(t.raw()).data.roots.two);
    else assert.equal(t.raw(), before);
    assert.equal(t.files.has(a.cache),!ready);
    assert(!t.roots.has("/A"));
    if(cut.startsWith("target-")) assert.equal(t.target.ino,10);
    assert.equal(
      t.read(b.stop),
      cut === "collision"
        ? "paused"
        : cut.endsWith("-B")
          ? "paused"
          : undefined,
    );
    if (["cancel", "collision", "write"].includes(cut))
      assert(!t.files.has(a.request));
    if (["write", "dir", "profile", "cancel"].includes(cut)) {
      for (const key of Object.keys(t.hooks)) delete t.hooks[key];
      t.handoff();
      await assert.rejects(t.relocate(),/迁址前序/);
      await verifyRestarts(t.snapshot(),"/B");
      await verifiedMove();
    }
  });
}

test("只有孤立 B 标记不能代替当前登记的授权", async () => {
  const t = await setup(null),
    b = t.paths("/B");
  t.files.set(b.stop, { ino: 80, s: "clearing" });
  const disk = t.snapshot();
  for (let n = 0; n < 3; n++) {
    const fresh = await setup(null, disk);
    await assert.rejects(fresh.relocate(), /冲突/);
    assert.deepEqual(fresh.snapshot().files, disk.files);
    assert.equal(fresh.starts(), 0);
  }
});
test("原请求已改名但目录刷盘失败，重载后必须重新刷盘才交接", async () => {
  const t = await setup("volatile"),
    a = t.paths("/A"),
    b = t.paths("/B");
  const deny = (d) => {
    if (d === a.dir) throw Error("EIO");
  };
  t.hooks.flushing = deny;
  assert.throws(t.handoff,/EIO/);
  await assert.rejects(t.relocate(),/迁址前序/);
  const disk = t.snapshot();
  assert.equal(t.read(a.request), "clearing:" + a.id);
  for (let n = 0; n < 3; n++) {
    const fresh = await setup(null, disk);
    fresh.hooks.flushing = deny;
    await assert.rejects(fresh.relocate(), /迁址前序/);
    assert.equal(fresh.read(a.request),"clearing:"+a.id);
    assert(!fresh.files.has(b.stop));
    assert.equal(fresh.raw(), t.raw());
    assert.equal(fresh.starts(), 0);
  }
  await verifyRestarts(disk, "/B");
});

test("只留询问保护时拒绝迁址，原位置取消后可重开", async () => {
  const t = await setup(null);
  t.move("/A");
  t.files.set(profile, { s: null, ino: 900 });
  const token = t.origin.prepareClear(t.original);
  t.move("/B");
  const fresh = await setup(null, t.snapshot());
  await assert.rejects(
    fresh.relocate(async () => assert.fail()),
    /待确认/,
  );
  assert.equal(t.raw(), fresh.raw());
  assert(!fresh.files.has(t.paths("/B").stop));
  fresh.move("/A");
  const { i, lib } = await fresh.boot();
  assert(!i.worker);
  const renewed=i.cancelToken(lib);
  assert.equal(renewed.identity,token.identity);
  i.cancelClear(lib,renewed);
  assert(!i.stopState(lib));
  await i.sync(lib);
  assert(!i.worker);
  await fresh.clear(i,lib);
  await fresh.approve(i,lib);
  assert(i.worker);
  await i.close();
});
test("询问保护后明确确认且三写拒绝，迁址先交接已确认意图", async () => {
  const t = await setup(null);
  t.move("/A");
  t.files.set(profile, { s: null, ino: 900 });
  t.files.set(t.paths("/A").cache,{s:"old",ino:902});
  const token = t.origin.prepareClear(t.original);
  t.fail("deny-all");
  const close=t.origin.close;
  t.origin.close=async()=>{throw Error("cut:close")};
  await assert.rejects(t.origin.stop(t.original,true,token),/cut:close/);
  t.origin.close=close;
  assert.throws(()=>t.origin.handoff(t.original,token),/EIO/);
  t.fail(null);
  t.move("/B");
  t.origin.handoff(t.original,token);
  await assert.rejects(t.relocate(),/迁址前序/);
  assert(t.files.has(t.paths("/A").request) && t.files.has(t.paths("/A").cache));
  assert(!t.files.has(t.paths("/B").stop));
  await verifyRestarts(t.snapshot(), "/B");
});
