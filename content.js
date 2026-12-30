const { join } = require("node:path"),
  fs = require("node:fs");
const guard = require("./guard");
const { hash, environmentFor, officeVersion } = require("./chunks");
// 弱引用不随 IPC、日志或模型载荷序列化，旧应答也不能替换另一请求的凭据。
const receipts = new WeakMap();
// 仅标识待末检的空答复，不能把提示交给正文、预览或授权通道作为选择凭据。
const moved = Symbol(), updates = new WeakMap();
function observedBuild(result, proof) {
  try {
    return result.working === true && Object.keys(result).length === 5 &&
      Array.isArray(result.hits) && Array.isArray(result.errors) &&
      Number.isSafeInteger(result.done) && result.done >= 0 &&
      Number.isSafeInteger(result.total) && result.total >= result.done &&
      !!proof?.advance && proof.advance.check ===
        hash([result, { ...proof, progress: undefined, advance: undefined }]);
  } catch { return false; }
}
const offline = { done: 0, total: 0, errors: [], hits: [], failed: true };
// 登记预检和当前窗口使用不同实例。只共享已确认且未完成的撤权，键同时绑定配置、规范根和库 ID。
const revoked = new Set();
// 只留本次完整清理的来源，旧的 paused 字节不能冒充刚才那次落点。冷开不会重造回执。
const clearOrigins = new WeakMap();
let manage;
const temporaryPath = (dir,ref) => {
  const path=join(dir,ref.name), P=require("./private.cjs"), initial=P.stamp(P.check(P.stat(path),false));
  const verify=()=>{
    if (guard.owned(path)!==ref.id || P.stamp(P.check(P.stat(path),false))!==initial)
      throw Error("临时文件身份已变化");
  };
  verify();
  return {path,verify,initial};
};
// 问题件只封新任务，退件必须经原引用真实销账，不能用已停建代替退件成功。
function release(index,owner,live,ref) {
  if (manage(index,owner,"retireTemporary",{live,released:ref,args:[ref]})!==true) throw Error("临时件未退还");
}
async function excerptTask(index,owner,live,name,bytes,fn) {
  // 原调用方可能仍在同步使用持有，离栈后才另取目录顺序。
  await guard.orderTurn();
  if (index.live!==live || index.blocked(owner)) throw Error("摘录已撤销");
  const ref=manage(index,owner,"temporary",{live,args:["excerpt",require("node:path").extname(name).slice(1),Buffer.from(bytes)]});
  const {path,verify}=temporaryPath(live.dir,ref);
  try { const value=await fn(path,verify,live.excerpts.signal); verify(); return value; }
  finally {
    await guard.orderTurn(live.until,true);
    release(index,owner,live,ref);
  }
}
async function parsePort(index,owner,live,message) {
  const {port,retireParse,extension,bytes,generation}=message;
  try {
    await guard.orderTurn(live.until,!!retireParse);
    if (!(port instanceof require("node:worker_threads").MessagePort) || index.live!==live) throw Error();
    if (retireParse) {
      const ref=live.parsing.get(retireParse);
      if (!ref) throw Error("临时票失效");
      release(index,owner,live,ref);
      live.parsing.delete(retireParse);
      if (!live.parsing.size) live.returned?.resolve();
      port.postMessage(true);
    } else {
      if (index.closing || index.stopping || index.worker!==live.worker || index.blocked(owner) || generation!==Atomics.load(live.epoch,0) ||
          !(bytes instanceof Uint8Array) || bytes.length>64000000) { port.postMessage(null); return; }
      const ref=manage(index,owner,"temporary",{live,args:["parse",extension,Buffer.from(bytes)]});
      live.parsing.set(ref.instance,ref);
      const {initial}=temporaryPath(live.dir,ref);
      port.postMessage({ref,initial});
    }
  } catch (error) {
    try { port?.postMessage(null); } catch {}
    if (retireParse) live.returned?.reject(error);
    isolate();
  } finally { port?.close(); }
}
// 仅在保护件退役无法回核时隔离原分区。不能把进程内的复核需求当成新的取消令牌或清理授权。
const uncertain = new Map();
// 同一主进程只有窗口实例可以投递。迁址预检另建的实例不能接管活线程或清除故障。
const lifecycle = require("./index-lifecycle");
let publisher, linked = false;
const notice = "索引提交或退出未确认，已隔离。请保留现场核对，勿重复提交";
// 排空和重新开门只需知道是否已有故障。切库中会话可能暂不可用，不能拿会话结果代替。
function publisherHealthy() {
  const live = publisher?.live;
  const quarantined = lifecycle.isIsolated(publisher);
  if (quarantined || !live) return !quarantined;
  const state = Atomics.load(live.retire, 1);
  return (state === 0 || (live.requested === true && state === 1)) &&
    Atomics.load(live.epoch, 1) >= 0 && Atomics.load(live.epoch, 2) >= 0 &&
    !(live.dispute && Atomics.load(live.dispute, 0));
}
function isolate() {
  lifecycle.isolate(publisher);
}
const suffixes = ["", "-journal", "-wal", "-shm"];
function present(path) {
  return !!fs.lstatSync(path, { throwIfNoEntry: false });
}
function check(path, dir = false) {
  const s = fs.lstatSync(path);
  if (
    !(dir ? s.isDirectory() : s.isFile() && s.nlink === 1) ||
    s.uid !== process.getuid() ||
    s.mode & 0o077
  )
    throw Error("缓存权限或归属异常，请核对 " + path);
  return s;
}
class ContentIndex {
  constructor(profile) {
    this.profile = profile;
    this.seq = 0;
    this.failures = new Map();
    this.unavailable = new Set();
    this.awaitingRetry = new Set();
    this.isolated = new Set();
    this.generation = 0;
    this.temporaryJobs = new Set();
    // 本进程换线程后仍要丢弃提交中发现失效的那一件；不能把它当作新轮的健康项。
    this.disputes = new Map();
    this.pending = new Map();
  }
  installPublisher(disabled, management) {
    if (publisher) throw Error("不能替换索引发布实例");
    publisher = this;
    manage = management;
    this.disabled = disabled;
    // 内部重新登记也可能失败。缺少在放开登记门前同步撤票的接口时禁止启动。
    try {
      linked = typeof guard.orderBusy === "function" && typeof guard.bindingScope === "function" &&
        typeof guard.bindingFailed === "function" &&
        guard.watchOrderFailure?.(isolate, (path) => this.bindingScope(path), publisherHealthy) === true;
    } catch {
      linked = false;
    }
  }
  bindingScope(path) {
    if (path !== join(this.profile, "location-v2.json")) return () => "other";
    // 切库时旧许可暂时返回假。按每次激活独有的函数身份认领，不能按库名或调用结果认领。
    const session = this.publicationSession;
    return () => {
      if (this !== publisher || lifecycle.isIsolated(publisher)) return;
      if (this.publicationSession !== session && typeof this.publicationSession === "function")
        return "successor";
      // 同一配置下改登另一库也会改当前指向。先撤会话，避免换线程或刷新借旧状态重投。
      this.publicationSession = null;
      this.suspend();
      return "paused";
    };
  }
  get publishing() {
    if (publisher && !publisherHealthy()) isolate();
    return publisher === this && linked && !lifecycle.isIsolated(publisher);
  }
  paths(lib) {
    const id = require("./records.cjs").part(lib.root,lib.db.id,lib.instance),
      dir = join(this.profile, "index-" + id);
    return {
      id,
      dir,
      stop: join(this.profile, "paused-" + id),
      request: join(dir, "clear.pending"),
      question: join(dir, "guard.pending"),
      cancelling: join(dir, "cancel.pending"),
      cache: join(dir, "content.sqlite"),
      legacy: join(this.profile, "content-v1-" + id + ".sqlite"),
    };
  }
  // 正式标记可能根本没创建。只认本分区的固定请求，不从随机临时件或旧库同名文件推定授权。
  clearRequest(lib) {
    const { dir, request, id } = this.paths(lib);
    if (!present(dir)) return false;
    check(dir, true);
    if (!present(request)) return false;
    this.verifyRequest(request, id);
    return true;
  }
  verifyRequest(path, id, kind = "clear") {
    const expected = (kind === "guard" ? "question:" : "clearing:") + id;
    try {
      const s = check(path);
      if (
        (s.mode & 0o7777) === 0o600 &&
        s.size === expected.length &&
        fs.readFileSync(path, "utf8") === expected
      )
        return;
    } catch (error) {
      throw Error(
        "清理请求归属不明，请保留并人工核对 " + path + " · " + error.message,
      );
    }
    throw Error("清理请求归属不明，请保留并人工核对 " + path);
  }
  // 同一分区的两种凭据只共用独占发布机制，询问中的状态从不授予删除权。
  publish(lib, kind) {
    const { dir, id, question, request } = this.paths(lib);
    const tmp = join(
      dir,
      kind + "-" + require("node:crypto").randomUUID() + ".tmp",
    );
    const asking = kind === "guard";
    try {
      fs.writeFileSync(tmp, (asking ? "question:" : "clearing:") + id, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      this.verifyRequest(tmp, id, kind);
      guard.publishRequest(dir, tmp, kind);
      guard.flush(dir);
      this.verifyRequest(asking ? question : request, id, kind);
    } catch (error) {
      throw Error(error.message + " · 请人工核对临时件 " + tmp);
    }
  }
  rememberClear(lib) {
    const { dir } = this.paths(lib);
    if (!present(dir)) {
      fs.mkdirSync(dir, { mode: 0o700 });
      guard.flush(this.profile);
    }
    if (!this.clearRequest(lib)) this.publish(lib, "clear");
  }
  privateParent() {
    const parent = fs.lstatSync(this.profile);
    if (
      !parent.isDirectory() ||
      parent.uid !== process.getuid() ||
      parent.mode & 0o022 ||
      fs.realpathSync(this.profile) !== this.profile
    )
      throw Error("请核对缓存父目录 " + this.profile);
  }
  privateFolder(dir) {
    this.privateParent();
    if ((check(dir, true).mode & 0o7777) !== 0o700)
      throw Error("请核对私有缓存目录 " + dir);
    return guard.owned(dir, true);
  }
  questionFile(lib) {
    const { question, cancelling } = this.paths(lib);
    if (!present(cancelling)) return question;
    if (present(question))
      throw Error(
        "待确认凭据冲突，请人工核对 " + question + " · " + cancelling,
      );
    return cancelling;
  }
  questionId(lib) {
    const { dir, id } = this.paths(lib);
    const question = this.questionFile(lib);
    if (!present(question)) return null;
    const folder = this.privateFolder(dir),
      file = guard.owned(question);
    this.verifyRequest(question, id, "guard");
    if (folder !== this.privateFolder(dir) || file !== guard.owned(question))
      throw Error("待确认凭据变化，请人工核对 " + question);
    return folder + "/" + file;
  }
  prepareClear(lib) {
    this.requireCache(lib);
    const { dir, stop } = this.paths(lib);
    this.privateParent();
    if (uncertain.has(stop)) this.reviewCancellation(lib);
    const previous = this.diskStop(lib);
    if (previous === "clearing") {
      if (present(dir)) guard.flush(dir);
      guard.flush(this.profile);
      return null;
    }
    if (!present(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const folder = this.privateFolder(dir);
    const existing = this.questionId(lib);
    if (!existing) this.publish(lib, "guard");
    else {
      const fd = fs.openSync(
        this.questionFile(lib),
        fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
      );
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    guard.flush(dir);
    guard.flush(this.profile);
    const identity = this.questionId(lib);
    if (
      !identity ||
      folder !== this.privateFolder(dir) ||
      (existing && identity !== existing)
    )
      throw Error("待确认凭据变化");
    return {
      identity,
      created: !existing,
      folder,
      stopped: present(stop),
    };
  }
  cancelToken(lib) {
    const { dir, stop } = this.paths(lib);
    if (uncertain.has(stop)) throw Error("请重开原库复核保护件");
    if (this.stopState(lib) !== "question")
      throw Error("没有可取消的待确认请求");
    const identity = this.questionId(lib);
    if (!identity) throw Error("未找到待确认保护件，请重开原库复核");
    return {
      identity,
      stopped: present(stop),
      folder: this.privateFolder(dir),
    };
  }
  checkQuestion(lib, token) {
    if (!token) {
      if (this.diskStop(lib) !== "clearing")
        throw Error("清理凭据变化，请核对后重试");
      return;
    }
    const { dir, stop } = this.paths(lib);
    try {
      if (
        token.identity &&
        this.questionId(lib) === token.identity &&
        this.privateFolder(dir) === token.folder &&
        (!token.stopped || present(stop))
      )
        return;
    } catch (e) {
      uncertain.set(stop, token);
      throw e;
    }
    uncertain.set(stop, token);
    throw Error("待确认凭据变化，请人工核对 " + dir);
  }
  removeQuestion(lib, identity) {
    const { dir } = this.paths(lib);
    guard.flush(dir);
    if (!identity || this.questionId(lib) !== identity)
      throw Error("待确认凭据变化，请人工核对 " + dir);
    fs.unlinkSync(this.questionFile(lib));
    guard.flush(dir);
    if (this.questionId(lib)) throw Error("待确认凭据已变化");
  }
  reviewCancellation(lib) {
    const { dir, stop } = this.paths(lib);
    const proof = uncertain.get(stop);
    if (!proof) return;
    const state = this.diskStop(lib);
    const file = this.questionId(lib);
    if (
      this.privateFolder(dir) !== proof.folder ||
      (file && file !== proof.identity) ||
      (!proof.committed && !file && state !== "clearing") ||
      (proof.stopped && !present(stop) && state !== "clearing")
    )
      throw Error("分区、停建或保护件身份变化，请人工核对 " + dir);
    uncertain.delete(stop);
    return file;
  }
  cancelClear(lib, token) {
    const { dir, question, cancelling, stop } = this.paths(lib);
    if (uncertain.has(stop)) throw Error("请重开原库复核保护件");
    this.checkQuestion(lib, token);
    if (this.stopState(lib) !== "question")
      throw Error("没有可取消的待确认请求");
    const proof = { ...token, stopped: token.stopped || present(stop) };
    // 遗留 cancel.pending 本身不表示取消。仍要本次明确选择、刷盘并回核同一对象。
    try {
      if (present(question)) guard.publishRequest(dir, question, "cancel");
      guard.flush(dir);
    } catch (error) {
      // 保留改名或刷盘首错，同时检查保护是否仍在，不能把未提交的换件当作已经取消。
      try {
        this.checkQuestion(lib, proof);
      } catch (check) {
        throw Error(error.message + " · " + check.message);
      }
      throw error;
    }
    this.checkQuestion(lib, proof);
    if (
      this.questionFile(lib) !== cancelling ||
      this.stopState(lib) !== "question"
    )
      throw Error("取消尚未提交，请重试");
    // 至此取消已持久提交。退役失败时按实物复核，不能重发一份用户并未发起的询问。
    uncertain.set(stop, { ...proof, committed: true });
    let warning;
    try {
      fs.unlinkSync(cancelling);
      guard.flush(dir);
    } catch (e) {
      warning = e.message;
      try {
        if (this.privateFolder(dir) === proof.folder) guard.flush(dir);
      } catch {}
    }
    let remaining;
    try {
      remaining = this.reviewCancellation(lib);
    } catch (e) {
      throw Error(
        "取消已提交，保护件退役无法复核，保持禁读。请核对后重开原库 " +
          dir +
          " · " +
          e.message,
      );
    }
    if (remaining)
      throw Error(
        "取消已提交，保护件仍残留，保持禁读。请在设置重试取消 " +
          this.questionFile(lib),
      );
    if (warning)
      return (
        "保护件退役或目录刷盘异常，已复核当前无保护件。请在重启后核对停建状态，若保护件重现请先取消待确认清理。" +
        warning
      );
  }
  needsHandoff(lib) {
    return revoked.has(this.paths(lib).stop);
  }
  // 退出只补交已确认的请求，不能在退出路径替用户删除任何一代缓存。
  handoff(lib, token) {
    if (!this.needsHandoff(lib)) return;
    const { dir } = this.paths(lib);
    if (this.diskStop(lib) !== "clearing") {
      this.checkQuestion(lib, token);
      this.rememberClear(lib);
    }
    if (present(dir)) guard.flush(dir);
    guard.flush(this.profile);
    if (this.diskStop(lib) !== "clearing") throw Error("清理请求未能持久化");
  }
  stopState(lib) {
    const stored = this.diskStop(lib);
    const { stop } = this.paths(lib);
    if (revoked.has(stop) || stored === "clearing") return "clearing";
    return uncertain.has(stop) ? "question" : stored;
  }
  diskStop(lib) {
    const { stop } = this.paths(lib);
    const pending = this.clearRequest(lib);
    const asking = this.questionId(lib);
    if (!present(stop))
      return pending ? "clearing" : asking ? "question" : null;
    const s = check(stop);
    if (s.size > 8) throw Error("停建标记异常 " + stop);
    const value = fs.readFileSync(stop, "utf8");
    if (!["paused", "clearing", "found-v1"].includes(value))
      throw Error("停建标记异常 " + stop);
    return pending || value === "clearing"
      ? "clearing"
      : asking
        ? "question"
        : value;
  }
  checkTransfer(previous, next, from) {
    // 只有刚核准的当前根代表用户意图；历史根在退役清理后也有 paused。
    const { dir, legacy } = this.paths(next);
    if (from === "question") throw Error("请先在原位置处理待确认清理");
    const target = this.stopState(next);
    if (this.stopState(previous) !== from)
      throw Error("确认期间停建状态变化，请重新定位");
    if (
      present(dir) ||
      suffixes.some((s) => present(legacy + s)) ||
      (target && target !== from)
    )
      throw Error("新分区已有缓存或停建状态冲突，请核对后重新定位");
    return target;
  }
  async inheritStop(previous, next, from, recheck) {
    let target = this.checkTransfer(previous, next, from);
    if (!from) return;
    const { stop } = this.paths(next);
    const source = this.paths(previous);
    // 登记被替换前，重开只能找到原分区。先把内存撤权变成该分区可核对的请求，不能只留新根标记。
    const pending = this.clearRequest(previous);
    if (
      pending ||
      (revoked.has(source.stop) && this.diskStop(previous) !== "clearing")
    ) {
      try {
        // 上次可能已独占改名却没刷完目录，即使重载后也要补齐两级目录的持久化。
        if (pending) guard.flush(source.dir);
        else this.rememberClear(previous);
        guard.flush(this.profile);
      } catch (error) {
        throw Error(
          "原分区清理请求未能持久化，请恢复写入后重试重新定位 " +
            source.request +
            " · " +
            error.message,
        );
      }
      await recheck();
      target = this.checkTransfer(previous, next, from);
    }
    if (this.diskStop(previous) !== from)
      throw Error("原分区停建凭据已变化，请重新核对");
    // 登记不能先于禁读意图生效。前次中断可能只留下同值标记，必须重新刷盘。
    if (!target)
      fs.writeFileSync(stop, from, { flag: "wx", mode: 0o600, flush: true });
    else {
      const fd = fs.openSync(
        stop,
        fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0),
      );
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    guard.flush(this.profile);
    // 两次刷盘都可能较慢，登记和卷目录身份须在最后一次写入后再次核对。
    await recheck();
    if (
      this.checkTransfer(previous, next, from) !== from ||
      this.diskStop(next) !== from ||
      this.diskStop(previous) !== from
    )
      throw Error("迁址期间停建状态变化");
  }
  suspend() {
    this.invalidate();
    this.rev = null;
  }
  // 只在撤代之后等。等待超时只说明状态未知，不能当作已提交或已退线程。
  async drain(epoch = this.epoch, timeout = 15000, deadline) {
    if (!epoch || epoch.length < 2) return this.closing;
    const until=deadline??(process.hrtime.bigint()+BigInt(timeout)*1000000n);
    while (Atomics.load(epoch,1)===1) {
      const left=until-process.hrtime.bigint();
      if (left<=0n) break;
      const wait=Atomics.waitAsync(epoch,1,1,Math.ceil(Number(left)/1000000));
      if (wait.async) await wait.value;
    }
    if (Atomics.load(epoch,1)!==0 || process.hrtime.bigint()>=until) {
      // 超时只能否决本次排空，不能据此代退、清槽或改由新实例写入。
      if (this === publisher) isolate();
      throw Error(notice);
    }
  }
  async temporary(lib, name, bytes, fn) {
    if (
      this.closing || this.stopping || this.blocked(lib) ||
      this.lib !== lib ||
      !this.worker ||
      this.rev !== lib.db.rev
    )
      throw Error("索引会话已失效");
    const worker = this.worker;
    const task = excerptTask(this,lib,this.live,name,bytes,fn);
    this.temporaryJobs.add(task);
    let result;
    try {
      result = await task;
    } catch (error) {
      // 这里还分不清解析错误与临时件关错，移出集合前必须留下不可逆的结果。
      if (this === publisher) isolate();
      throw error;
    } finally {
      this.temporaryJobs.delete(task);
    }
    if (this.blocked(lib) || this.worker !== worker || this.rev !== lib.db.rev)
      throw Error("资料库已变化");
    return result;
  }
  // 第三槽由线程在打开后发布；其后 32 字节只读。锁定本实例的失效分区，
  // 不能因下一次路径检查通过、切回或用户重试就把未知实体当作已授权缓存。
  liveCache(stop, live = this.live) {
    if (this.isolated.has(stop)) return false;
    if (!live || live.stop !== stop) return true;
    const { epoch, dir, cache } = live;
    const state = Atomics.load(epoch, 2);
    if (state === 0) return true;
    try {
      if (
        state === 1 &&
        hash([guard.owned(dir, true), guard.owned(cache)]) ===
          Buffer.from(epoch.buffer, 12).toString("hex") &&
        Atomics.load(epoch, 2) === 1
      )
        return true;
    } catch {
      // 身份核验失败只允许禁读，不能据此清除或重建同名文件。
    }
    this.isolated.add(stop);
    this.unavailable.add(stop);
    Atomics.store(epoch, 2, -1);
    if (this.epoch === epoch) this.close();
    return false;
  }
  requireCache(lib, live = this.live) {
    // 不能把未知提交当作删除争议现场的授权，已确认的补交仍走原 handoff。
    if (lifecycle.isIsolated(publisher) || (linked && !this.publishing)) throw Error(notice);
    if (!this.liveCache(this.paths(lib).stop, live))
      throw Error("在用索引身份无法核实，已隔离，请保留现场核对");
  }
  // 与排空一样只异步等待。每轮独占唤醒槽，完成或撤销时立即退订，不占用提交锁。
  deadline(expire, timeout = 15000, until) {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    // 同步存储核验会长时间占用当前轮。仅凭提前到达的超时通知，不能判定本轮已耗尽。
    const clock = process.hrtime.bigint, end = until ?? clock() + BigInt(timeout) * 1000000n;
    const arm = () => {
      if (Atomics.load(signal, 0)) return;
      const left = end - clock();
      if (left <= 0n) return expire();
      const wait = Atomics.waitAsync(signal, 0, 0, Math.ceil(Number(left) / 1000000));
      wait.value.then(reason => {
        if (reason !== "timed-out" || Atomics.load(signal, 0)) return;
        if (clock() >= end) expire();
        else setImmediate(arm);
      });
    };
    arm();
    return () => {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    };
  }
  // 只共享本轮的维护结果。关闭期间尚无具体线程，后继轮不能接手旧请求。
  beginStart(stop, until=process.hrtime.bigint()+15000000000n) {
    const { promise, resolve } = Promise.withResolvers();
    const round = { promise, resolve, stop, until, scope: this.queryScope() };
    this.starting = round;
    // 维护与查询共用有界时限。提前唤醒仍须核对单调时钟，超时只撤代。
    round.cancel=()=>{};
    round.cancel = this.deadline(() => this.failStart(round),15000,until);
    return round;
  }
  finishStart(round, ready) {
    if (!round || this.starting !== round) return;
    if (ready && process.hrtime.bigint()>=round.until) return this.failStart(round);
    round.cancel();
    this.starting = null;
    round.resolve(ready);
  }
  failStart(round) {
    if (this.starting !== round) return;
    this.finishStart(round, false);
    this.unavailable.add(round.stop);
    // 等待者须有界返回，真实退线程仍由 closing 串行交接。
    this.close().catch(() => {});
  }
  ready(round, explicit = false) {
    return (
      this.sameQuery(round.scope) &&
      !!this.worker &&
      this.rev === round.scope.rev &&
      !this.blocked(this.lib, explicit, explicit && round.reset)
    );
  }
  localScope(lib) {
    return { profile: this.profile, library: lib.db.id, root: lib.root,
      partition: this.paths(lib).id, digest: hash(lib.db), session: this.publicationSession };
  }
  localMode(lib) {
    return guard.local.use(this.localScope(lib), mode => mode);
  }
  coldReady(lib) {
    const { id, stop } = this.paths(lib);
    const dispute = this.disputes.get(id);
    // 原 close 已在激活时等退。此处只复核交接结果，不能持目录顺序等待上一线程。
    if (this.lib !== lib || this.worker || this.live || this.closing || this.starting ||
        this.temporaryJobs.size || this.stopping || this.failures.has(stop) || this.isolated.has(stop) ||
        this.awaitingRetry.has(stop) || (dispute && Atomics.load(dispute, 0)) || this.blocked(lib)) return false;
    return true;
  }
  // 只查当下登记，不发起同步或重建。停建和未建都要有各自的正证，
  // 不能把任意一次 blocked、缺件或主机异常解释成可操作原件。
  originalStatus(lib) {
    const { id, stop, dir, legacy, cancelling } = this.paths(lib);
    const dispute = this.disputes.get(id);
    if (this.lib !== lib) return { reason: "view-changed" };
    if (!this.publishing || !this.publicationSession?.(lib) ||
        this.closeFailure || this.failures.has(stop) || this.unavailable.has(stop) ||
        this.awaitingRetry.has(stop) || this.isolated.has(stop) || (dispute && Atomics.load(dispute, 0)) ||
        !this.liveCache(stop) || !this.priorIntact(lib) ||
        present(cancelling) || suffixes.some(s => present(legacy + s)) ||
        (this.epoch?.length > 1 && Atomics.load(this.epoch, 1) < 0))
      return { reason: "index-quarantined" };
    if (lib.db.stage || lib.db.garbage) return { reason: "manifest-changed" };
    if (this.stopping) return { reason: "index-pending-clear" };
    if (this.closing || this.starting || this.resetting || this.temporaryJobs.size)
      return { reason: "index-syncing" };
    let state;
    try { state = this.stopState(lib); }
    catch { return { reason: "index-quarantined" }; }
    if (state === "clearing" || state === "question") return { reason: "index-pending-clear" };
    if (state && state !== "paused" && state !== "found-v1") return { reason: "index-quarantined" };
    const busyError = e => guard.orderBusy?.(e) || guard.localYield?.(e);
    if (!state) {
      let founding;
      try { founding = this.foundingRoute(lib) === "found"; }
      catch (e) { return { reason: busyError(e) ? "lock-busy" : "index-quarantined" }; }
      if (founding) {
        try {
          if (this.rev == null && !this.publication && check(dir, true) && !fs.readdirSync(dir).length)
            return { route: "untracked" };
        } catch {}
        return { reason: "index-quarantined" };
      }
      if (typeof guard.local.uninitialized === "function") {
        let missing = false;
        try { missing = guard.local.uninitialized(this.localScope(lib)); }
        catch (e) { return { reason: busyError(e) ? "lock-busy" : "index-quarantined" }; }
        if (missing) return { reason: "library-not-initialized" };
      }
    }
    let route;
    try { route = this.rebuildRoute(lib); }
    catch (e) { return { reason: busyError(e) ? "lock-busy" : "index-quarantined" }; }
    if (route === "cleared") {
      try {
        if (state === "paused" && this.rev == null && !this.publication &&
            check(dir, true) && !fs.readdirSync(dir).length)
          return { route: "cleared" };
      } catch {}
      return { reason: "index-quarantined" };
    }
    if (route !== "managed" && route !== "ordinary")
      return { reason: "index-quarantined" };
    let local;
    try { local = this.localMode(lib); }
    catch (e) { return { reason: busyError(e) ? "lock-busy" : "index-quarantined" }; }
    if (local !== route) return { reason: "index-quarantined" };
    if (this.rev !== null && this.rev !== lib.db.rev) return { reason: "index-syncing" };
    if (this.blocked(lib)) return { reason: "index-quarantined" };
    if (this.rev === null && route === "managed" && !this.live && !this.worker && !this.publication)
      return { route: "unsynced" };
    if (this.rev === null) return { reason: "index-syncing" };
    if (this.canPublish()) return { route: "preview" };
    return { reason: "index-quarantined" };
  }
  originalRoute(lib) {
    try { return this.originalStatus(lib).route; }
    catch { return; }
  }
  foundingRoute(lib) {
    const {stop}=this.paths(lib);
    if (this.lib===lib && !this.worker && !this.live && !this.temporaryJobs.size && !this.stopping &&
        !this.starting && !this.closing && !this.closeFailure && !this.resetting && this.liveCache(stop) &&
        !this.unavailable.has(stop) && !this.failures.has(stop) && !this.awaitingRetry.has(stop) &&
        !this.stopState(lib) && this.publicationSession?.(lib) && guard.local.untracked(this.localScope(lib)))
      return "found";
  }
  rebuildRoute(lib) {
    const state = this.stopState(lib), { stop } = this.paths(lib);
    if (this.lib !== lib || this.stopping || this.failures.has(stop) ||
        this.starting || this.closing || this.resetting || !this.liveCache(stop) ||
        !this.publicationSession?.(lib) || (state && state !== "paused" && state !== "found-v1")) return;
    const route = guard.local.route(this.localScope(lib));
    if (route === "ordinary") return !state ? route : undefined;
    if (!(state === "paused" || state === "found-v1" && route === "managed") || this.awaitingRetry.has(stop) || this.unavailable.has(stop) ||
        (route === "cleared" && (this.worker || this.live || this.temporaryJobs.size))) return;
    return route;
  }
  // 活动键不能因正文暂不可取而遗漏，否则线程会误删保留项。
  indexFiles(lib) {
    const scope = this.localScope(lib);
    return guard.local.use(scope, mode => lib.db.items.filter(r => !r.deleted).flatMap(r => {
      const common = { library: lib.db.id, docId: r.id };
      const rows = r.files.map(({ key, name, size, hash }) => ({ ...common, key, name, size, hash }));
      if (r.text?.trim()) {
        const key = "note-" + r.id;
        const note = { ...common, key, note: true, hash: hash(r.text) };
        // 本轮尚未在原连接查询选择。受管笔记只投递键和摘要，不能靠猜测空缺提前投正文。
        if (mode === "ordinary")
          guard.local.item(scope, { key }, "build", () => { note.text = r.text; });
        rows.push(note);
      }
      return rows;
    }));
  }
  deliver(packet, message) {
    const scope = this.localScope(this.lib);
    const worker=this.worker, ticket=this.publication;
    let outgoing;
    const result=guard.local.use(scope, mode => {
      if (!this.canPublish() || (message.reset && mode !== "ordinary"))
        throw Error("索引投递资格已变化");
      let binding;
      if (mode === "managed") {
        // 不触发重试包的 getter。受管请求只接受查询或校验，不开放摘录和解析回退。
        if (message.files) {
          if (message.files.some(f => f.text !== undefined)) throw Error("清单含未核准的正文");
        } else {
          if (message.key !== undefined || (typeof message.q === "string") ===
              (typeof message.validate === "string")) throw Error("单件请求不明确");
          binding = Object.freeze({ ticket:this.publication, live:this.live, session:this.publicationSession,
            revision:guard.local.revision(scope), key:message.validate,
            request:hash([packet.id,packet.nonce,message.q,message.validate]) });
        }
      } else {
        for (const f of message.files || []) if (f.note && typeof f.text === "string" &&
            !guard.local.item(scope, { key:f.key }, "build", () => {})) throw Error("正文已不允许投递");
      }
      // 结构化克隆必须仍在原持有内完成。等同步末检和离锁返回，再让线程竞争同一目录。
      outgoing=structuredClone(packet);
      return binding;
    });
    if (this.worker!==worker || this.publication!==ticket || !this.canPublish())
      throw Error("清单投递已撤销");
    if (typeof outgoing.until!=="bigint" || process.hrtime.bigint()>=outgoing.until) throw Error("投递已过期");
    worker.postMessage(outgoing);
    return result;
  }
  prepareRebuild(lib, current) {
    const { stop } = this.paths(lib), session = this.publicationSession;
    // 重置只留给普通活跃库。接管既有停建记录时绝不能进入这条清空后重算的路径。
    if (this.lib !== lib || this.starting || this.closing || this.resetting ||
        !current() || !session?.(lib) || this.stopState(lib) ||
        this.stopping || this.failures.has(stop) || !this.liveCache(stop) ||
        (this.live && this.live.stop !== stop)) return;
    const origin = this.retryOrigin(lib), digest = hash(lib.db),
      waiting = this.awaitingRetry.has(stop),
      recover = this.unavailable.has(stop);
    if (recover && this.worker) return;
    this.suspend();
    const scope = this.queryScope();
    const reset = {
      stop, recover, worker: this.worker, live: this.live,
      generation: this.epoch && Atomics.load(this.epoch, 0),
      retire: () => {
        // 新建连接在取票前也可能失败，不能把没有投过清单的空连接留给下次接管。
        if (!scope.worker && reset.worker && this.worker === reset.worker &&
            this.live === reset.live && !this.starting &&
            (this.resetting === reset || (!reset.ticket && !this.syncedDb)))
          this.close().catch(() => {});
        else if (this.resetting === reset) this.suspend();
      },
      valid: (advance) => {
        const now = this.retryOrigin(lib);
        return current() && this.publicationSession === session && session(lib) &&
          !this.closing && this.lib === lib && lib.db === scope.db &&
          lib.db.rev === scope.rev && this.paths(lib).stop === stop &&
          now.secret === origin.secret && now.root === origin.root &&
          now.registry === origin.registry && this.unavailable.has(stop) === recover &&
          this.awaitingRetry.has(stop) === waiting &&
          !this.blocked(lib, true, reset) && this.generation === scope.generation + advance &&
          this.live === reset.live && this.worker === reset.worker &&
          (!reset.worker || (this.epoch === reset.live.epoch &&
            Atomics.load(this.epoch, 0) === ((reset.generation + advance) | 0) &&
            Atomics.load(this.epoch, 1) === 0)) &&
          (!advance || (this.resetting === reset &&
            this.publication === reset.ticket && reset.ticket.digest === digest &&
            reset.start && reset.ticket.start === reset.start &&
            this.canPublish()));
      },
    };
    return reset;
  }
  sync(lib, action, settle = false, continuing = null, recovery, reset, deadline) {
    const now=process.hrtime.bigint(),until=continuing?.until??deadline??(now+15000000000n);
    if (typeof until!=="bigint" || now>=until || until>now+15000000000n) return false;
    if (!lib || !this.publishing || !this.publicationSession?.(lib) ||
        this.resetting || (this.live && !this.worker && !this.closing)) return;
    // 普通清单也取得代号和维护回执，未核收前不能把相同版本当成已完成。
    if (!action || action === "refresh") settle = true;
    if (action && action !== "refresh")
      return this.#syncRound(lib, action, settle, continuing, recovery, reset,undefined,until);

    // 保存后旧票本来就可能失效。取新票前只核当前会话、分区和保护，
    // 不能借旧票放行，也不能把取票或构造期间换入的连接认作本轮所有。
    const session = this.publicationSession, db = lib.db, rev = db.rev,
      { stop } = this.paths(lib);
    if (session && !session(lib)) return;
    const plan = {
      worker: this.worker, live: this.live, epoch: this.epoch,
      serial: this.epoch && Atomics.load(this.epoch, 0),
      generation: this.generation, round: this.starting, ticket: this.publication,
      valid: (sending = false) =>
        this.publicationSession === session && (!session || session(lib)) &&
        this.lib === lib && lib.db === db && db.rev === rev && this.paths(lib).stop === stop &&
        (!sending || (hash(db) === this.digest &&
          (!session || guard.manifest(lib.root, this.digest)))) &&
        !this.awaitingRetry.has(stop) && !this.resetting &&
        !this.blocked(lib, !plan.publishing && !sending) &&
        !this.closing && this.worker === plan.worker && this.live === plan.live &&
        this.epoch === plan.epoch && (!plan.epoch || Atomics.load(plan.epoch, 0) === plan.serial) &&
        this.generation === plan.generation && this.starting === plan.round &&
        this.publication === plan.ticket,
    };
    if (continuing && (continuing !== plan.round || !this.sameQuery(continuing.scope) ||
        continuing.session !== session)) return;
    try {
      return this.#syncRound(lib, action, settle, continuing, recovery, reset, plan,until);
    } catch (error) {
      // 主侧对同步异常会关连接。旧调用失去归属后不得再关掉后继。
      if (!plan.sent || this.generation !== plan.generation || this.worker !== plan.worker ||
          this.starting !== plan.round) return false;
      throw error;
    } finally {
      // 未交接就失效时，不留一份可走同版快径的空清单。后继已发布则完全由它收尾。
      if (!plan.sent && this.worker === plan.worker && this.live === plan.live &&
          (!this.starting || this.starting === plan.round)) {
        if (plan.created && !plan.live.delivery && (!this.syncedDb ||
            (plan.publishing && this.generation === plan.generation)))
          this.close().catch(() => {});
        else if (plan.publishing && this.generation === plan.generation)
          this.suspend();
      }
    }
  }
  #syncRound(lib, action, settle, continuing, recovery, reset, plan,until) {
    if (action === "rebuild" && (!settle || !reset || continuing || !reset.valid(0)))
      return false;
    const { id, dir, cache, stop, request, question, cancelling } =
      this.paths(lib);
    if (!this.liveCache(stop)) {
      if (action) this.requireCache(lib);
      return;
    }
    // 写入标记本身也可能失败；仅看磁盘会让 IPC 的 finally 重启旧任务。
    if (this.stopping || this.failures.has(stop)) {
      if (action === "rebuild") throw Error("清理尚未完成，请重新清理残留");
      return;
    }
    if (this.unavailable.has(stop) && plan) return;
    // 只准重新核权的显式重试沿用在用连接。普通同步、刷新和关闭续调不能解禁。
    if (
      this.awaitingRetry.has(stop) &&
      action !== "rebuild" &&
      (action !== "retry" || !recovery || !settle || !this.worker || this.blocked(lib, true))
    )
      return;
    const stopped =
      uncertain.has(stop) ||
      revoked.has(stop) ||
      !this.localMode(lib) ||
      present(request) ||
      present(question) ||
      present(cancelling);
    if (reset && (stopped || this.closing || (this.worker && this.lib !== lib))) return false;
    // 关闭期间出现的新停建不能被旧重建命令解除。
    if (continuing && continuing.stopped !== stopped) return;
    if (
      !continuing &&
      this.starting &&
      !action &&
      !stopped &&
      this.lib === lib &&
      this.sameQuery(this.starting.scope)
    )
      return this.starting.promise;
    if (
      this.lib !== lib ||
      !this.worker ||
      stopped ||
      (this.live && this.live.stop !== stop)
    ) {
      if ((this.worker || this.closing) && !stopped) {
        const closed = this.close();
        this.lib = lib;
        const round = this.beginStart(stop,until);
        round.stopped = stopped;
        if (plan) round.session = this.publicationSession;
        closed
          .then(() => {
            if (this.starting !== round) return;
            if (
              !this.sameQuery(round.scope) ||
              this.closing ||
              !this.sync(lib, action, settle, round)
            )
              this.finishStart(round, false);
          })
          .catch(() => this.failStart(round));
        return round.promise;
      }
      if (stopped && !continuing) this.finishStart(this.starting, false);
      if (this.worker) this.close();
      this.lib = lib;
      if (stopped) return;
      if (plan && !plan.valid()) return;
      if (this.live || this.closing || this.temporaryJobs.size || this.localMode(lib)!=="managed")
        throw Error("索引交接待核对");
      // 普通同步也不能替失败的重建移走准备期间新出现的保护件。
      if (plan && !plan.valid()) return;
      // 已接管仍保留原 P。冷开创建线程前须再次核同一接管，不能仅因物理件仍在而停掉补缺。
      if (!plan) {
        const state = this.stopState(lib);
        if (action === "retry" ? this.blocked(lib) :
            (state && !(["paused","found-v1"].includes(state) && this.localMode(lib) === "managed"))) return;
      }
      if (reset && !reset.valid(0)) return false;
      if (!this.publishing || !this.publicationSession?.(lib) ||
          this.worker || this.live || this.closing) return false;
      // 退出请求、关库结果与真实 exit 分开，不能占用登记门或复用缓存身份槽。
      const epoch = new Int32Array(new SharedArrayBuffer(12 + 32)),
        retire = new Int32Array(new SharedArrayBuffer(8)),
        cancelParse = new Int32Array(new SharedArrayBuffer(4)),
        done = Promise.withResolvers();
      const {randomUUID}=require("node:crypto");
      const live = { stop, dir, cache, epoch, retire, done, owner:lib, parsing:new Map(), cancelParse, excerpts:new AbortController(),
        lease:randomUUID(),actor:randomUUID() };
      manage(this,lib,"start",{live});
      // 构造期间若发生撤代或关闭，仍由这一次关闭负责等待实际创建的线程。
      this.live = live;
      let worker, unstarted=false;
      try {
        const head=manage(this,lib,"next");
        if (head.phase==="complete") manage(this,lib,"birth",{live});
        else if (head.phase!=="open") throw Error("清册尚未就绪");
        live.cacheId=manage(this,lib,"create",{live,args:["cache"]});
        guard.local.use(this.localScope(lib), () => {
          if (this.live !== live || this.closing || !this.publicationSession?.(lib))
            throw Error("构造期间已撤代");
          // 只能由受核入口创建并立即订阅退出，不能把握手当作授权。
          worker = live.worker = guard.spawnIndex({
            root: lib.root, cache, partition: id, registered: true, epoch, retire, cancelParse, instance:lib.instance,
            lease:live.lease, actor:live.actor, cacheId:live.cacheId,
          });
          if (!worker) { unstarted=true; return; }
          // 末检或离锁也可能失败。先装本人退出监听，已创建的线程必须走原协作收尾。
          worker.once("exit",code=>{live.exitCode=code;});
          live.failed = lifecycle.watchExit(publisher, live);
        });
        if (unstarted) {
          manage(this,lib,"retire",{live,unstarted:true});
          this.live=null;
          return false;
        }
      } catch (error) {
        if (worker) this.close().catch(isolate);
        else { this.live = null; isolate(); }
        throw error;
      }
      const failed = live.failed;
      if (this.closing) return false;
      this.worker = worker;
      this.epoch = epoch;
      try {
        lifecycle.watchResult(live, failed);
        if (plan) Object.assign(plan, { worker, live, epoch, serial: 0, created: true });
        if (reset) Object.assign(reset, { worker, live, generation: 0 });
        if (!this.publishing || !this.publicationSession?.(lib) || this.closing ||
            this.lib !== lib || (plan && !plan.valid()) || (reset && !reset.valid(0))) {
          this.close();
          return false;
        }
        live.gate = guard.watchIndex(this.profile, worker);
      } catch (error) {
        this.close();
        throw error;
      }
      worker.on("message", (reply) => {
        if (reply?.inventory===true) return parsePort(this,lib,live,reply);
        if (reply?.unavailable === true && worker === this.worker && this.live === live &&
            reply.generation === Atomics.load(live.epoch,0)) {
          this.unavailable.add(stop);
          this.suspend();
          return;
        }
        if (worker !== this.worker || this.live !== live || !this.publishing ||
            !this.liveCache(stop)) return;
        if (!this.pending.has(reply?.id)) return;
        if (!reply.result || typeof reply.result !== "object") return failed();
        const { id, result, proof } = reply;
        this.pending.get(id)?.(result, proof);
        this.pending.delete(id);
      });
      if (!plan && !reset) this.unavailable.delete(stop);
    }
    if (plan && !plan.valid()) return;
    if (this.rev === lib.db.rev && this.syncedDb === lib.db && !action) {
      if (this.blocked(lib)) return;
      if (!settle) return;
      if (this.maintained) return Promise.resolve(true);
      // 首发未要求回执时，只补一个同线程 FIFO 状态屏障，不重复发布或重置清单。
      const round = this.beginStart(stop,until);
      plan.round = round;
      return this.settle({ q: "" }, round, plan);
    }
    if (recovery && !recovery.valid(0)) return;
    const digest = hash(lib.db);
    let ticket;
    if (this.publicationSession) {
      if (!this.publicationSession(lib)) return;
      ticket = guard.local.use(this.localScope(lib), () =>
        guard.indexBinding(this.profile, lib, digest, this.live.gate));
      if (!this.disputes.has(id))
        this.disputes.set(id, new Uint8Array(new SharedArrayBuffer(33)));
      ticket.dispute = this.live.dispute = this.disputes.get(id);
      // 每张新票独占一格。线程在任何可能写之前推进，旧查询在投递之后也会立即失效。
      ticket.choices = new Int32Array(new SharedArrayBuffer(4));
      // 维护回复不等于可以提取。显式命令须经主侧最终核验才放行，不能只等一个时间窗。
      if (settle)
        ticket.start = new Int32Array(new SharedArrayBuffer(4));
    }
    if (plan && (!plan.valid() || (ticket && !guard.indexCurrent(this.profile, lib.root, ticket))))
      return false;
    if (reset && (!ticket || !reset.valid(0) || this.starting)) return false;
    this.invalidate(continuing);
    this.publication = ticket;
    if (plan) {
      plan.generation++;
      plan.serial = (plan.serial + 1) | 0;
      plan.round = continuing || this.starting;
      plan.ticket = ticket;
      plan.publishing = true;
    }
    if (reset) {
      this.resetting = reset;
      reset.ticket = ticket;
      reset.start = ticket.start;
    }
    this.syncedDb = lib.db;
    this.rev = lib.db.rev;
    this.digest = digest;
    const message = {
      until,ticket,
      digest: this.digest,
      generation: Atomics.load(this.epoch, 0),
      files: this.indexFiles(lib),
      retry: action === "retry",
      reset: action === "rebuild",
    };
    if (!this.publishing || !ticket || !this.canPublish() ||
        (plan ? !plan.valid(!settle) : this.publication !== ticket)) return;
    // 生成清单期间也可能撤代，不能用旧命令接管后继的等待或投递。
    if (recovery && !recovery.valid(1)) return;
    if (reset && !reset.valid(1)) return false;
    const round = continuing || this.beginStart(stop,until);
    round.scope = this.queryScope();
    round.recovery = recovery;
    round.reset = reset;
    round.ticket = ticket;
    if (plan) plan.round = round;
    return this.settle(message, round, plan);
  }
  settle(message, round, plan) {
    // 回执只覆盖本轮清单维护，不等待后台提取完成。
    this.request(message, plan)
      .then(async (reply) => {
        await guard.orderTurn(round.until);
        if (this.starting !== round) return;
        if (process.hrtime.bigint()>=round.until) return this.failStart(round);
        // 仅本轮明确在登记检查处被挡，且主侧也确认登记过期，才保留连接等待新命令。
        // 维护异常、错误代和失答仍按原路径隔离。
        if (message.retry && message.ticket && reply.registrationChanged &&
            reply.generation === message.generation && !this.canPublish())
          return this.finishStart(round, false);
        if ((plan && !plan.valid()) || !this.ready(round, message.retry || message.reset))
          return this.finishStart(round, false);
        if (
          reply.failed ||
          (message.files
            ? reply.generation !== message.generation
            : !this.review(reply, []))
        ) {
          // 离线占位、错代或单纯失答都不能说明本次维护明确失败。
          if (message.files && reply !== offline && reply.failed === true && !reply.registrationChanged &&
              reply.generation === message.generation) round.rejected = true;
          return this.failStart(round);
        }
        // 线程成功维护仅回代号。显式重建还要确认本轮确已交出且缓存实体已公布。
        if (message.reset && (!round.sent || Object.keys(reply).length !== 1 ||
            Atomics.load(this.epoch, 2) !== 1)) return this.failStart(round);
        if (process.hrtime.bigint()>=round.until) return this.failStart(round);
        if (message.files && !message.retry && !message.reset && !round.explicit && !this.allowPublication(round))
          return this.failStart(round);
        if (!message.reset) this.maintained = true;
        this.finishStart(round, true);
      })
      .catch(() => this.failStart(round));
    return round.promise;
  }
  cleanupUnconfirmed(round, lib) {
    const live = this.live, scope = round?.scope;
    // 隔离或明确失败会先撤一代。换连接、后继轮、未投递及普通停建均不能归到原回收动作。
    return !!live && !!scope && !!round.delivery && live.delivery === round.delivery &&
      live.worker === scope.worker && live.stop === round.stop && !this.starting &&
      this.lib === lib && scope.lib === lib && scope.db === lib.db && scope.rev === lib.db.rev &&
      this.generation === scope.generation + 1 && (round.rejected === true || lifecycle.isIsolated(this));
  }
  canPublish() {
    const t = this.publication;
    if (!this.publishing || !this.publicationSession) return false;
    return !!t && this.publicationSession(this.lib) && this.live?.gate === t.gate &&
      this.rev === this.lib.db.rev && this.syncedDb === this.lib.db &&
      this.digest === t.digest && this.paths(this.lib).id === t.partition &&
      guard.indexCurrent(this.profile, this.lib.root, t);
  }
  allowPublication(round) {
    try {
      return guard.local.use(this.localScope(this.lib), mode => {
        if (mode === "managed" && round.reset) return false;
        return this.#openRound(round);
      });
    } catch { return false; }
  }
  #openRound(round) {
    if (process.hrtime.bigint()>=round.until || round.ticket !== this.publication || !this.canPublish()) return false;
    if (round.ticket && (hash(this.lib.db) !== round.ticket.digest ||
        !guard.manifest(this.lib.root, round.ticket.digest))) return false;
    if (round.reset && (!round.reset.valid(1) || Atomics.load(this.epoch, 2) !== 1))
      return false;
    if (!this.publishing || this.publication !== round.ticket) return false;
    const start = round.ticket?.start;
    if (start) {
      if (process.hrtime.bigint()>=round.until || Atomics.compareExchange(start, 0, 0, 1) !== 0) return false;
      Atomics.notify(start, 0);
    }
    return true;
  }
  invalidate(continuing = null) {
    this.resetting = null;
    const start = this.publication?.start;
    if (start) {
      Atomics.store(start, 0, -1);
      Atomics.notify(start, 0);
    }
    // 分区禁读可以跨代保留，旧搜索按钮却不能借一次新的撤代继续使用。
    this.interruptedRetry = null;
    if (this.starting !== continuing) this.finishStart(this.starting, false);
    this.syncedDb = null;
    this.maintained = false;
    this.generation++;
    if (this.epoch) {
      const generation = Atomics.add(this.epoch, 0, 1)+1;
      if (this.live?.epoch === this.epoch) {
        Atomics.store(this.live.cancelParse,0,generation);
        Atomics.notify(this.live.cancelParse,0);
      }
    }
    for (const resolve of this.pending.values()) resolve(offline);
    this.pending.clear();
  }
  blocked(lib, explicit = false, reset) {
    if (
      this.closing || this.closeFailure || !lib || !this.publishing || !this.publicationSession?.(lib) ||
      !this.liveCache(this.paths(lib).stop) ||
      this.stopping ||
      (this.epoch?.length > 1 && Atomics.load(this.epoch, 1) < 0)
    )
      return true;
    const { stop, request, question, cancelling } = this.paths(lib);
    try {
      return (
        uncertain.has(stop) ||
        revoked.has(stop) ||
        this.failures.has(stop) ||
        (this.unavailable.has(stop) && !(explicit && reset?.recover && reset.stop === stop)) ||
        (!explicit && !!this.resetting) ||
        (!explicit && this.awaitingRetry.has(stop)) ||
        (!explicit && this.publication && !this.canPublish()) ||
        present(request) ||
        present(question) ||
        present(cancelling) ||
        !this.localMode(lib)
      );
    } catch {
      // 无法核对保护件时也不能把旧的视图、摘录或任务当作已获授权。
      return true;
    }
  }
  // 只有主进程完成库登记和根身份核对后才能调用；查询本身绝不触发删除。
  priorIntact(lib) {
    const roots=lib.priorRoots||[],instances=lib.priorInstances||[];
    if (roots.length!==instances.length || (roots.length && !lib.instance)) return false;
    // 注册链在宿主同持有复核旧目录和旧标记。此处另查原路径未复现、无遗留缓存。
    return roots.every((root,i)=>{
      const old=this.paths({root,db:lib.db,instance:instances[i]});
      const P=require("./private.cjs");
      return !present(root) && present(old.dir) && P.directory(old.dir) && !fs.readdirSync(old.dir).length &&
        !suffixes.some(s=>present(old.legacy+s)) && (!present(old.stop)||P.file(old.stop).data==="paused");
    });
  }
  async resume(lib) {
    const { stop } = this.paths(lib);
    this.lib = lib;
    // 重选原库经过登记与身份核验，可重试上一次未能完成的退役复核，不据此授权清理。
    if (uncertain.has(stop)) this.reviewCancellation(lib);
    try {
      const state = this.stopState(lib);
      if (state === "question") return;
      if (state === "clearing") throw Error("上次清理未核实，请保留现场");
      // 旧分区不得复用新实例的清理授权。只逐根查沿革，任何残留都留给原实例复核。
      if (lib.priorRoots?.length) {
        if (lib.priorInstances?.length!==lib.priorRoots.length) throw Error("旧实例沿革不完整");
        if (!this.priorIntact(lib)) throw Error("历史分区未清，禁止跨代删除");
      }
    } catch (e) {
      this.failures.set(stop, e.message);
      throw e;
    }
  }
  takeClearOrigin(lib, token) {
    const entry = clearOrigins.get(token);
    clearOrigins.delete(token);
    if (entry && entry.index === this && entry.lib === lib && entry.db === lib.db &&
        entry.question === token.identity && entry.folder === token.folder &&
        entry.folder === this.privateFolder(this.paths(lib).dir)) return entry.marker;
  }
  async stop(lib, clear, token) {
    this.requireCache(lib);
    if (
      (present(this.paths(lib).question) ||
        present(this.paths(lib).cancelling) ||
        uncertain.has(this.paths(lib).stop)) &&
      this.stopState(lib) === "question"
    ) {
      if (!token) throw Error("待确认，不能自动清理");
      this.checkQuestion(lib, token);
    }
    if (this.stopping) throw Error("正在清理，请稍后重试");
    this.stopping = true;
    // 在任何可失败的磁盘操作之前撤销消息代次，先禁读，等线程及摘录退出后才删除。
    this.suspend();
    const { stop } = this.paths(lib);
    revoked.add(stop);
    try {
      const landed = await this.cleanPartition(lib, true, token,clear?"clearIndex":"pauseIndex");
      if (landed && token?.created && landed.question === token.identity)
        clearOrigins.set(token, { ...landed, index: this, lib, db: lib.db, folder: token.folder });
      this.failures.delete(stop);
      this.unavailable.delete(stop);
    } catch (e) {
      const reason =
        "缓存清理未完成，请核对残留后重试 " + stop + " · " + e.message;
      this.failures.set(stop, reason);
      throw Error(reason);
    } finally {
      this.stopping = false;
    }
  }
  async cleanPartition(lib, closeCurrent, witness,command) {
    if (!closeCurrent || !witness?.created || lib!==this.lib || !this.priorIntact(lib))
      throw Error("无本代清理授权");
    await this.close();
    this.requireCache(lib);
    const {stop,dir}=this.paths(lib);
    this.checkQuestion(lib,witness);
    const head=manage(this,lib,"next");
    if (this.clearRequest(lib) || !head.phase || !["block","finish"].includes(head.stage))
      throw Error("旧请求或清册未核实");
    // 同库原否决已经持久化，撤去经核的问题件后才可做双向清册核验。
    this.removeQuestion(lib,witness.identity);
    const step=(op,...args)=>manage(this,lib,op,{cleaning:witness,command,args});
    if (head.receipt) step("resumeFromPaused",head.receipt);
    const gate=step("drain"), inventory=step("capture");
    let left=inventory.items.filter(x=>x.kind!=="marker").length;
    while (left) if (step("remove").remaining!==--left) throw Error("清册删除不连续");
    const r=step("complete");
    if (r.origin!==gate.origin || r.fence!==gate.fence || r.inventoryDigest!==inventory.inventoryDigest ||
        step("verify",r)!==true || this.diskStop(lib)!=="paused" || this.privateFolder(dir)!==witness.folder)
      throw Error("清理完成未核实");
    revoked.delete(stop);
    uncertain.delete(stop);
    return {marker:r.marker,question:witness.identity};
  }
  // 同会话也可能重建或换根，异步前保留值，避免从已变化的库对象补取旧身份。
  queryScope() {
    const lib = this.lib;
    return {
      lib,
      db: lib?.db,
      partition: lib && this.paths(lib).id,
      rev: lib?.db.rev,
      worker: this.worker,
      generation: this.generation,
    };
  }
  sameQuery(scope) {
    return (
      !!this.lib &&
      this.lib === scope.lib &&
      this.lib.db === scope.db &&
      this.paths(this.lib).id === scope.partition &&
      this.lib.db.rev === scope.rev &&
      this.worker === scope.worker &&
      this.generation === scope.generation
    );
  }
  // 登记的异步核验与实际使用之间可能换实体。这里仅收紧未发提示，不据此开放读取。
  retryOrigin(lib) {
    const file = join(this.profile, "location-v2.json");
    const s = fs.lstatSync(file, { bigint: true });
    return {
      root: guard.owned(lib.root, true),
      secret: lib.secret,
      registry: [guard.owned(file), s.size, s.mtimeNs, s.ctimeNs].join(":"),
    };
  }
  sameRetryOrigin(r) {
    try {
      const { scope, live, origin, digest } = r;
      if (
        this.lib !== scope.lib || this.lib.db !== scope.db ||
        this.lib.db.rev !== scope.rev || this.paths(this.lib).id !== scope.partition ||
        this.worker !== scope.worker || !this.worker || this.live !== live ||
        this.epoch !== live.epoch || Atomics.load(this.epoch, 2) !== 1 ||
        this.paths(this.lib).stop !== live.stop || this.blocked(this.lib, true) ||
        !this.awaitingRetry.has(live.stop) || hash(this.lib.db) !== digest
      ) return false;
      const now = this.retryOrigin(this.lib);
      return !!now.secret && now.secret === origin.secret &&
        now.root === origin.root && now.registry === origin.registry &&
        guard.manifest(this.lib.root, digest);
    } catch {
      return false;
    }
  }
  async query(q, deadline) {
    if (this.starting) {
      const round = this.starting;
      if (!(await round.promise) || !this.ready(round))
        return this.queryStatus(round.scope);
    }
    const scope = this.queryScope();
    const result = await this.request({ q: String(q).trim().slice(0, 256) },undefined,undefined,deadline);
    await guard.orderTurn(deadline);
    const status = this.queryStatus(scope, result);
    if (status.reason !== undefined) return this.queryStatus();
    if (status.failed) return status;
    receipts.set(status, receipts.get(result));
    const checked = this.consumeQuery(status);
    if (!checked.failed && !updates.has(checked)) this.maintained = true;
    return checked;
  }
  // 只认本连接 pending 交回并保存在私有弱表的对象。代号只用于撤销已核实的逐件结果。
  currentChoice(scope, receipt) {
    const b = receipt?.binding, t = this.publication, live = this.live, p = receipt?.proof;
    if (!b || !t || !live || b.ticket !== t || b.live !== live || live.worker !== this.worker ||
        b.session !== this.publicationSession || scope.session !== b.session ||
        !this.sameQuery(receipt.scope) || !this.canPublish() || !p || p.id !== receipt.id ||
        !Number.isSafeInteger(receipt.id) || !receipt.nonce || p.nonce !== receipt.nonce ||
        p.request !== b.request || p.partition !== t.partition || p.generation !== receipt.generation ||
        p.generation !== Atomics.load(this.epoch,0) || receipt.digest !== t.digest ||
        this.epoch !== live.epoch || Atomics.load(this.epoch,2) !== 1 ||
        Atomics.load(live.retire,0) || Atomics.load(live.retire,1) || Atomics.load(t.dispute,0) ||
        !Number.isSafeInteger(p.serial) || p.serial <= 0 || p.serial !== Atomics.load(t.choices,0) ||
        Atomics.load(this.epoch,1) !== 0 || p.revision !== b.revision ||
        b.revision !== guard.local.revision(scope) || !this.liveCache(live.stop) ||
        p.image !== guard.cacheStamp(live.cache)) return false;
    return Atomics.load(this.epoch,1) === 0 && p.serial === Atomics.load(t.choices,0);
  }
  localChoice(scope, ref, target) {
    const receipt = receipts.get(ref.result);
    if (!this.currentChoice(scope, receipt)) throw Error("当前选择已变化");
    const { binding, proof } = receipt;
    const matches = proof.sources.filter(s => s.key === ref.key);
    const s = matches[0], row = s?.selected;
    if (matches.length !== 1 || target.key !== ref.key || s.docId !== target.doc ||
        s.hash !== target.digest || (s.note ? null : s.identity) !== target.identity ||
        (binding.key !== undefined ? binding.key !== ref.key || ref.result.valid !== true :
          !receipt.keys?.has(ref.key)) || s.environment !== environmentFor(s) ||
        !row || row.error !== "" || typeof s.stamp !== "string" || !s.stamp ||
        row.stamp !== s.stamp || typeof row.attempt !== "string" ||
        !/^[a-f0-9]{64}$/.test(row.attempt) || s.pending !== null)
      throw Error("没有本件的完整选择");
    return Object.freeze({ query:target, stamp:s.stamp, pending:null,
      selected:Object.freeze({ error:"", stamp:s.stamp, attempt:row.attempt }) });
  }
  preview(scope, file, result) {
    return guard.local.use(scope, mode => {
      const managed = mode === "managed", key = file.key;
      if (managed !== (result !== undefined) || (managed && !this.accepts(result,key))) return;
      let data;
      if (!guard.local.item(scope, { key, result }, "retain", () => {
        data = guard.bytes(this.lib.root, file);
      })) return;
      if (managed && !this.accepts(result,key)) return;
      return data;
    });
  }
  // 原持有归还后，线程可能已整读拒绝某一件，或结束了整轮进度。只撤销，不补授。
  currentReply(receipt, denied) {
    const t = this.publication, live = this.live, p = receipt.proof;
    const intact = flag => flag instanceof Int32Array && flag.buffer instanceof SharedArrayBuffer &&
      flag.byteOffset === 0 && flag.byteLength === 4 && flag.buffer.byteLength === 4 &&
      Atomics.load(flag, 0) === 0;
    if (!Array.isArray(p?.sources)) return false;
    for (const s of p.sources)
      if (!s.note && !intact(s.read)) denied.add(s.key);
    return !!t && t === receipt.ticket && !!live && live === receipt.connection &&
      this.worker === live.worker && this.epoch === live.epoch && this.sameQuery(receipt.scope) &&
      receipt.generation === Atomics.load(this.epoch, 0) && !Atomics.load(live.retire, 0) &&
      !Atomics.load(live.retire, 1) && !Atomics.load(t.gate, 0) && !Atomics.load(t.dispute, 0) &&
      (!t.start || Atomics.load(t.start, 0) === 1) && Atomics.load(this.epoch, 2) === 1 &&
      Number.isSafeInteger(p.serial) && p.serial > 0 && intact(p.progress) &&
      Atomics.load(this.epoch, 1) === 0 && p.serial === Atomics.load(t.choices, 0);
  }
  // 单独核对写入成功的正证。即使通过也只允许丢弃整份原答复，不恢复其中任何键。
  buildAdvanced(scope, receipt, keys, managed) {
    const { proof:p, binding:b, ticket:t, connection:live, until } = receipt;
    const signal = p.advance.signal, serial = p.serial + 1;
    if (!receipt.observed || !Number.isSafeInteger(receipt.id) || !receipt.nonce ||
        !Number.isSafeInteger(p.serial) || p.serial <= 0 || !Array.isArray(p.sources) ||
        p.sources.length !== keys.size || !(signal instanceof Int32Array) ||
        !(signal.buffer instanceof SharedArrayBuffer) || signal.byteOffset !== 0 ||
        signal.length !== 9 || signal.buffer.byteLength !== 36 || Atomics.load(signal, 0) !== serial ||
        this.live !== live || this.worker !== live.worker || this.epoch !== live.epoch ||
        this.publication !== t || receipt.session !== scope.session || !this.canPublish() ||
        t.digest !== receipt.digest || this.starting || this.stopping || this.closing ||
        Atomics.load(live.retire, 0) || Atomics.load(live.retire, 1) || Atomics.load(t.dispute, 0) ||
        (t.start && Atomics.load(t.start, 0) !== 1) || Atomics.load(this.epoch, 2) !== 1 ||
        Atomics.load(this.epoch, 1) !== 0 || !this.liveCache(live.stop)) return false;
    if (managed ? b.ticket !== t || b.live !== live || b.session !== scope.session ||
        b.key !== undefined || p.request !== b.request || p.revision !== b.revision ||
        b.revision !== guard.local.revision(scope) :
        !(p.progress instanceof Int32Array) || !(p.progress.buffer instanceof SharedArrayBuffer) ||
        p.progress.byteLength !== 4 || p.progress.buffer.byteLength !== 4 || Atomics.load(p.progress, 0) !== 1 ||
        p.sources.some(s => !s.note && Atomics.load(s.read, 0) !== 0)) return false;
    // 附加的末戳核对只能否决提示，不把读错带进原持有的退出协议。
    let image;
    try { image = guard.cacheStamp(live.cache); } catch { return false; }
    return Buffer.from(signal.buffer, 4).toString("hex") === image &&
      guard.review(this.lib, receipt, keys)?.size === 0 &&
      process.hrtime.bigint() < until && this.sameQuery(receipt.scope) &&
      !Atomics.load(t.gate, 0) && !Atomics.load(this.epoch, 1) && Atomics.load(t.choices, 0) === serial;
  }
  review(result, keys, hint = false) {
    const receipt = receipts.get(result) ?? (hint && updates.get(result));
    if (
      !receipt ||
      !this.sameQuery(receipt.scope) ||
      this.blocked(this.lib) ||
      this.rev !== this.lib.db.rev ||
      this.digest !== receipt.digest ||
      receipt.generation !== Atomics.load(this.epoch, 0)
    )
      return null;
    try {
      const scope = this.localScope(this.lib);
      const verdict = guard.local.use(scope, mode => {
        const managed = mode === "managed";
        if (managed !== !!receipt.binding) return null;
        if (hint && receipt.observed && receipt.proof.serial !== Atomics.load(receipt.ticket.choices, 0))
          return this.buildAdvanced(scope, receipt, keys, managed) ? moved : null;
        if (updates.has(result) || (managed && !this.currentChoice(scope,receipt))) return null;
        const denied = guard.review(this.lib, receipt, keys);
        if (!denied || !this.liveCache(this.paths(this.lib).stop)) return null;
        if (managed && receipt.binding.key === undefined) {
          // 同一件里只要混进旧 Office 命中就整件撤下，不能让新选择替旧块背书。
          const versions = new Map(receipt.proof.sources.map(s => [s.key, environmentFor(s)]));
          for (const h of result.hits) {
            const version = versions.get(h.key);
            if (officeVersion(version) && h.environment !== version) denied.add(h.key);
          }
        }
        for (const key of keys)
          if (!denied.has(key) && !guard.local.item(scope, { key, result }, "retain", () => {}))
            denied.add(key);
        return managed && !this.currentChoice(scope,receipt) ? null : denied;
      });
      // 未带载荷的启动屏障仍只确认维护。实际查询即便没有命中也会先登记空键集。
      if (verdict === moved) return moved;
      if (verdict && !receipt.binding && (receipt.keys || keys.length) &&
          !this.currentReply(receipt, verdict)) return null;
      return verdict;
    } catch { return null; }
  }
  consumeQuery(data) {
    if (data.failed) return data;
    const keys = new Set();
    for (const h of data.hits) keys.add(h.key);
    for (const e of data.errors || [])
      if (e.partial !== undefined) keys.add(e.key);
    const receipt = receipts.get(data) ?? updates.get(data);
    if (!receipt) return this.queryStatus();
    if (receipt.keys && [...keys].some(k => !receipt.keys.has(k))) return this.queryStatus();
    receipt.keys ??= keys;
    const denied = this.review(data, receipt.keys, !data.awaiting && !data.paused && !data.residual);
    if (denied === moved) {
      const { ticket, proof, until } = receipt;
      if (data.paused || data.awaiting || data.residual || this.blocked(this.lib) ||
          !this.sameQuery(receipt.scope) || this.publication !== ticket ||
          Atomics.load(ticket.dispute, 0) || Atomics.load(receipt.connection.retire, 0) ||
          Atomics.load(receipt.connection.retire, 1) || Atomics.load(this.epoch, 2) !== 1 ||
          Atomics.load(this.epoch, 1) || Atomics.load(ticket.choices, 0) !== proof.serial + 1 ||
          process.hrtime.bigint() >= until) return this.queryStatus();
      // 只延续原来明确在建的轮询，不带回旧进度、路径、片段或成功标志。
      const empty = { reason: "index-updating", working: true, requestGeneration: proof.serial,
        currentGeneration: proof.serial + 1, hits: [], errors: [] };
      updates.set(empty, receipt);
      return empty;
    }
    if (!denied) return this.queryStatus();
    if (denied.size) {
      receipt.observed = false;
      data.hits = data.hits.filter((h) => !denied.has(h.key));
      data.errors = data.errors.filter((e) => !denied.has(e.key));
      for (const key of denied)
        data.errors.push({ key, error: "附件已变化，请重建" });
    }
    return data;
  }
  accepts(result, key) {
    return this.review(result, [key])?.size === 0;
  }
  queryStatus(scope, result = offline) {
    if (
      !this.lib ||
      (scope &&
        (this.lib !== scope.lib || this.paths(this.lib).id !== scope.partition))
    )
      return offline;
    const { cache, stop, question, cancelling } = this.paths(this.lib);
    let size = 0;
    for (const s of suffixes)
      try {
        size += check(cache + s).size;
      } catch (e) {
        if (e.code !== "ENOENT" && receipts.has(result)) receipts.get(result).observed = false;
      }
    let awaiting = false,
      reason;
    try {
      awaiting =
        !uncertain.has(stop) &&
        (present(question) || present(cancelling)) &&
        this.stopState(this.lib) === "question";
    } catch (e) {
      reason = e.message;
    }
    // 清理标记可在请求发出后出现。禁读时只返回当前安全状态，不能合并旧载荷。
    const paused = this.blocked(this.lib);
    const readable =
      !paused && scope && this.sameQuery(scope) && this.rev === scope.rev;
    return {
      awaiting,
      ...(readable ? result : offline),
      cache,
      size,
      paused,
      residual:
        (uncertain.has(stop)
          ? "保护件身份无法复核，已禁读，请核对后重开原库。"
          : reason) ||
        (this.isolated.has(stop)
          ? "在用索引身份无法核实，已隔离，请保留现场核对"
          : null) ||
        this.failures.get(stop) ||
        (lifecycle.isIsolated(publisher) ? notice : !linked ? "索引停发接口未接入" : null) ||
        (awaiting
          ? "清理待确认，已禁读停建。请先在设置取消待确认清理，再重新发起清理并确认。"
          : null) ||
        (this.unavailable.has(stop)
          ? "索引或空间回收失败，请核对空间后重建或清理 " + cache
          : undefined),
    };
  }
  async validate(key) {
    const result = await this.request({ validate: key });
    return !!result.valid && this.accepts(result, key);
  }
  async excerpt(key, budget, signal) {
    // 间隔内可能在原线程重新发布，后继代不能接手旧摘录。
    const worker = this.worker, generation = this.generation;
    while (worker && worker === this.worker && generation === this.generation) {
      signal.throwIfAborted();
      const result = await this.request({ key, budget }, undefined, signal);
      signal.throwIfAborted();
      if (generation !== this.generation || worker !== this.worker)
        return offline;
      if (!result.pending) return this.accepts(result, key) ? result : offline;
      await require("node:timers/promises").setTimeout(120, null, { signal });
    }
    return offline;
  }
  request(message, plan, signal, deadline) {
    // 编号分配期间也可能撤代。此后不能从 starting 重新取得别轮的投递资格。
    const retry = message.retry && this.starting,
      rebuild = message.reset && this.starting;
    // 重建不能借用普通请求或其他轮次的等待来绕过显式命令的资格检查。
    if (message.reset && (!rebuild?.reset || rebuild.reset !== this.resetting ||
        message.ticket !== rebuild.ticket || !message.files)) return Promise.resolve(offline);
    if (
      !this.worker ||
      this.live?.stop !== this.paths(this.lib).stop ||
      this.syncedDb !== this.lib.db ||
      this.rev !== this.lib.db.rev ||
      this.blocked(this.lib, message.retry || message.reset, rebuild?.reset)
    )
      return Promise.resolve(offline);
    const connection = this.live, round = this.starting;
    const until=round?.until??deadline??(process.hrtime.bigint()+15000000000n);
    const id = ++this.seq,
      nonce = require("node:crypto").randomUUID();
    // 取号期间可能已经换轮，旧请求不能往新连接的 pending 登记。
    if (!this.publishing || connection !== this.live || this.epoch !== connection.epoch ||
        (plan && !plan.valid())) {
      if (plan) this.finishStart(plan.round, false);
      return Promise.resolve(offline);
    }
    return new Promise((resolve) => {
      const scope = this.queryScope(),
        digest = this.digest,
        generation = Atomics.load(this.epoch, 0),
        ticket = this.publication, session = this.publicationSession;
      // 维护回执不能替代业务回包。按发出时的状态区分首查屏障与就绪后的单条请求。
      const startup = !this.maintained;
      const cancel =
        (message.q !== undefined || message.validate !== undefined) && !this.starting
          ? this.deadline(() => {
              const finish = this.pending.get(id);
              if (!finish) return;
              if (startup && message.q !== undefined) {
                this.unavailable.add(this.live.stop);
                this.close().catch(() => {});
              } else {
                // 仅退订本条，迟到消息无法签发凭据，也不打断同线程的其他查询。
                this.pending.delete(id);
                finish(offline);
              }
            },15000,until)
          : null;
      // 等首答时还没有轮询计时器。只退订本次摘录，迟答不能签凭，也不能中断别的查询。
      const abort = () => {
        const finish = this.pending.get(id);
        if (this.pending.delete(id)) finish(offline);
      };
      let binding;
      this.pending.set(id, (result, proof) => {
        signal?.removeEventListener("abort", abort);
        cancel?.();
        if (process.hrtime.bigint()>=until) return resolve(offline);
        if (message.reset && (!result || typeof result !== "object")) return resolve(offline);
        if (result !== offline)
          receipts.set(result, {
            id,
            nonce,
            proof,
            binding,
            ticket,
            connection,
            scope,
            digest,
            generation,
            partition: scope.partition, until, session,
            observed: typeof message.q === "string" && observedBuild(result, proof),
          });
        resolve(result);
      });
      const live = this.live,
        delivery = live.delivery,
        packet = { id, nonce, ...message,until };
      let exposed = true,
        withdrawn = false;
      // 已核实体的连接才可保留。结构化克隆必取 files，任何读取都按可能已发处理。
      // 异常时若尚未取值，撤回清单，防止保留的消息对象稍后才被转发。
      if (retry && this.epoch.length > 2 && Atomics.load(this.epoch, 2) === 1) {
        exposed = false;
        Object.defineProperty(packet, "files", {
          enumerable: true,
          configurable: false,
          get() {
            if (withdrawn) throw Error("本轮重试清单已撤回");
            exposed = true;
            return message.files;
          },
        });
      }
      try {
        // 编号和消息准备完成后再检查，未通过时没有交出清单，保持原分区禁读。
        if (!this.publishing || live !== connection || live !== this.live ||
            scope.worker !== this.worker || !this.sameQuery(scope) ||
            (message.files && (!round || round !== this.starting ||
              round.ticket !== message.ticket || this.publication !== message.ticket ||
              message.generation !== generation || !this.canPublish())) ||
            (plan && !plan.valid(true)) ||
            (rebuild && (this.starting !== rebuild || hash(this.lib.db) !== digest ||
              !guard.manifest(this.lib.root, digest) || !rebuild.reset.valid(1))) ||
            (retry?.recovery && (this.starting !== retry || !retry.recovery.valid(1))) ||
            (retry && !this.canPublish())) {
          this.pending.delete(id);
          this.finishStart(plan?.round || rebuild || retry, false);
          return resolve(offline);
        }
        if (plan) plan.sent = true;
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        binding = this.deliver(packet, message);
        if (rebuild) rebuild.sent = true;
        if (message.files && live.delivery === delivery) {
          live.delivery = Symbol();
          // 仅关联本轮已交出的普通清单，不能借前一次投递或重建凭据解释空返回。
          if (!retry && !rebuild) round.delivery = live.delivery;
          if (retry?.recovery) {
            retry.recovery.delivery = live.delivery;
            retry.recovery.sent = true;
          }
        }
      } catch {
        signal?.removeEventListener("abort", abort);
        withdrawn = !exposed;
        cancel?.();
        this.pending.delete(id);
        // 在发送栈内登记。若等异步回执复核，暂时禁用或换版可先结束本轮并漏掉禁读。
        // 撤代可以连续发生。只有原连接上另一次清单发送正常返回才表示后继已接管。
        // 连接丢失时只能隔离原分区，不得把未发重试资格交给新线程。
        if (retry && live.delivery === delivery) {
          const same =
            this.live === live && this.worker === scope.worker &&
            this.epoch === live.epoch && live.stop === retry.stop;
          if (same && withdrawn) {
            this.awaitingRetry.add(retry.stop);
            if (this.starting === retry) {
              const current = this.sameQuery(scope) &&
                Atomics.load(this.epoch, 0) === generation;
              this.suspend();
              // 未取值、已撤回且未换代才给本条命令留下原因。它不替代分区禁读。
              if (current) this.interruptedRetry = {
                scope: this.queryScope(), live, delivery, digest,
                epoch: Atomics.load(this.epoch, 0),
              };
            }
          } else if (same && this.starting === retry) this.failStart(retry);
          else this.unavailable.add(retry.stop);
        }
        resolve(offline);
      }
    });
  }
  close() {
    if (this.closing) return this.closing;
    if (this.closeFailure) return this.closeFailure;
    const live=this.live, until=process.hrtime.bigint()+15000000000n;
    const closed=Promise.withResolvers(), pending=closed.promise;
    this.closing=pending;
    // 任何阶段失败都只能隔离并保留本人现场，不能从“等完了”反推真实退场。
    const fail = error => {
      if (this.closing!==pending) return;
      this.closeFailure=pending;
      this.closing=null;
      closed.reject(error);
      if (this===publisher) isolate();
    };
    pending.catch(()=>{});
    let cancel;
    const checkTime=()=>{
      if (this.closing!==pending || process.hrtime.bigint()>=until) throw Error("索引退场超时，已保留现场");
    };
    const end = async () => {
      if (live) {
        live.until=until;
        live.excerpts.abort();
        // 已封主侧入口。先唤醒异步解析，再在原同步持有退毕后撤代，避免打断离锁核验。
        Atomics.store(live.cancelParse,0,Atomics.load(live.epoch,0)+1);
        Atomics.notify(live.cancelParse,0);
        await guard.orderTurn(until,true);
        checkTime();
      }
      this.invalidate();
      this.publication=null;
      this.epoch=null;
      this.worker=null;
      this.rev=null;
      if (live) this.liveCache(live.stop,live);
      const jobs=await Promise.race([Promise.allSettled(this.temporaryJobs),pending]);
      checkTime();
      if (jobs.some(job=>job.status==="rejected") || this.temporaryJobs.size)
        throw Error("摘录收尾未确认");
      if (live) {
        if (live.parsing.size) {
          live.returned=Promise.withResolvers();
          await Promise.race([live.returned.promise,live.done.promise,pending]);
          checkTime();
          if (live.parsing.size) throw Error("临时票未销账");
        }
        await this.drain(live.epoch,15000,until);
        checkTime();
        if (live.exited || Atomics.load(live.retire,1)!==0) throw Error("索引写者异常退出");
        live.requested=true;
        Atomics.store(live.retire,0,1);
        Atomics.notify(live.retire,0);
        await Promise.race([live.done.promise,pending]);
        checkTime();
        if (!live.exited || live.exitCode!==0 || Atomics.load(live.retire,1)!==1 ||
            Atomics.load(live.epoch,1)!==0 || this.live!==live || live.parsing.size ||
            (live.dispute && Atomics.load(live.dispute,0))) throw Error("索引写者退场未确认");
        this.liveCache(live.stop,live);
        manage(this,live.owner,"retire",{live});
        checkTime();
        this.live=null;
      }
      this.closing=null;
      closed.resolve();
    };
    cancel=this.deadline(()=>fail(Error("索引退场超时，已保留现场")),15000,until);
    pending.then(cancel,cancel);
    end().catch(fail);
    return pending;
  }
}
module.exports = { ContentIndex };
