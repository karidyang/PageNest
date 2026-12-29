// 只记录已经停发的实例，不保存发布权，也不能靠再次安装解除隔离。
const stopped = new WeakSet();
function isIsolated(publisher) {
  return stopped.has(publisher);
}
function isolate(publisher) {
  if (isIsolated(publisher)) return;
  stopped.add(publisher);
  // 先撤代、退订和关提取门。通知窗口失败不能改变停发结果。
  publisher.close();
  try {
    publisher.disabled();
  } catch {}
}

// 退出验收必须绑定构造时的对象，关闭时窗口上的 worker 引用已经撤掉。
function watchExit(publisher, live) {
  const { worker, epoch, retire, done } = live;
  // 先登记实际创建的线程，构造期间失效也必须等这一个退出，不能遗留旁支。
  const failed = () => { if (!live.exited) isolate(publisher); };
  worker.on("error", failed);
  worker.on("messageerror", failed);
  worker.once("exit", (code) => {
    live.exited = true;
    if (Atomics.compareExchange(epoch, 1, 1, -1) === 1)
      Atomics.notify(epoch, 1);
    if (code !== 0 || !live.requested || Atomics.load(retire, 1) !== 1 ||
        Atomics.load(epoch, 1) !== 0 ||
        (live.dispute && Atomics.load(live.dispute, 0))) isolate(publisher);
    Atomics.notify(retire, 1);
    done.resolve();
  });
  return failed;
}

function watchResult(live, failed) {
  const { retire } = live;
  // 无编号的后台写入也可能失答。独立唤醒只负责收紧，正常收尾仍须等待 exit。
  const changed = Atomics.waitAsync(retire, 1, 0);
  const observe = () => {
    if (!live.requested || Atomics.load(retire, 1) !== 1) failed();
  };
  if (changed.async) changed.value.then(observe, failed);
  else observe();
}

module.exports = Object.freeze({ isIsolated, isolate, watchExit, watchResult });
