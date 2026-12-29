// 一份读取许可只认创建它时的测试文件。不能让借用的路径或失效代发起读取。
function permission(path) {
  const stamp = () => {
    const s = require("node:fs").lstatSync(path, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n) throw Error("测试文件已替换");
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
  };
  const original = stamp(), { signal } = new AbortController();
  return [signal, start => {
    if (signal.aborted || stamp() !== original) return false;
    start();
    return stamp() === original && !signal.aborted;
  }];
}
// 原摘录桩没有给回执。只为它此次真实返回的对象登记，不为替换函数代签。
function receipts(index, files, allowed = () => true) {
  const refs = new WeakMap(), get = index.excerpt;
  const valid = key => allowed() && files.slice(0, 8).some(f => f.key === key);
  index.excerpt = async function (key, ...args) {
    const generation = index.generation, result = await get(key, ...args);
    if (valid(key) && !result.failed) refs.set(result, { key, generation });
    return result;
  };
  index.accepts = (result, key) => valid(key) && refs.get(result)?.key === key &&
    refs.get(result)?.generation === index.generation;
  index.validate ??= async key => valid(key);
  return index;
}
module.exports = { permission, receipts };

// 独立目录中复用原保护、登记、原子替换及磁盘回读。仅为测试持有者提供目录锁与登记前序。
function registeredHost(profile) {
  const assert = require("node:assert/strict"), fs = require("node:fs");
  const { join } = require("node:path");
  const source = require.resolve("../protection");
  const load = require("node:module").createRequire(source);
  const { hash } = require("../chunks");
  const file = join(profile, "location-v2.json");
  const stamp = () => {
    const s = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!s) return null;
    assert(s.isFile() && s.uid === BigInt(process.getuid()) && s.nlink === 1n);
    return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":");
  };
  let held, pending, current = null, stopped = false;
  const guard = {
    bindingScope(path) { assert.equal(path, file); return { path }; },
    requireOrder(p) { assert(!stopped && profile === p && !pending && current === stamp()); },
    bindingFailed(path, saving) { assert.equal(path, file); if (saving) stopped = true; },
    async beforeBinding(path) { assert(!held && path === file); return () => assert(!held); },
    publicationOrder(p) {
      this.requireOrder(p);
      assert(!held);
      const leave = () => { assert.equal(held, leave); held = null; };
      return held = leave;
    },
    registrationStamp(p) { assert(p === profile && held); return stamp(); },
    registrationTransition(p, leave, before, record, kind, approval) {
      this.requireOrder(p);
      assert(held === leave && record.checksum === hash(record.data));
      const prev = current && JSON.parse(fs.readFileSync(file));
      assert.equal(before, prev && hash(prev.data));
      const id = record.data.id, row = record.data.roots[id];
      if (kind === "relocate") {
        const prior = prev.data.roots[id];
        assert(approval.confirmed && prior && prior.identity === row.identity && prior.root !== row.root);
        assert(row.instance && !fs.existsSync(prior.root) && prior.checksum === row.checksum);
        const partition = require("../records.cjs").part(row.root, id, row.instance);
        fs.writeFileSync(join(profile, "paused-" + partition), "paused", { flag: "wx", mode: 0o600, flush: true });
      } else assert(kind === "create" && !prev && !row.instance);
      const digest = hash(record);
      pending = true;
      return next => {
        assert(held === leave && pending && next !== current && next === stamp());
        assert.equal(hash(JSON.parse(fs.readFileSync(file))), digest);
        current = next;
        pending = false;
      };
    },
  };
  const isolated = { exports: {} };
  require("node:vm").compileFunction(fs.readFileSync(source, "utf8"), ["module", "require"],
    { filename: source })(isolated, name => name === "./guard" ? guard : load(name));
  return isolated.exports;
}
module.exports.registeredHost = registeredHost;

module.exports.sessionIndex = require("./session.cjs").sessionIndex;
