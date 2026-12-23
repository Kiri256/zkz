'use strict';

/**
 * 串行执行请求。同一键还在等待时只保留最后一次请求，等待中的调用共用最终结果。
 * 正在执行的请求不取消；它结束后再执行期间收到的最新请求。
 */
/** 创建按任务键合并等待项的串行队列，返回 request 和 size 接口。 */
function createRequestQueue(worker) {
  if (typeof worker !== 'function') throw new Error('worker must be a function');
  const pending = [];
  const byKey = new Map();
  let active = false;

  /** 把同一个等待项的所有调用一起完成或拒绝。 */
  function finish(item, error, result) {
    for (let i = 0; i < item.waiters.length; i++) {
      if (error) item.waiters[i].reject(error);
      else item.waiters[i].resolve(result);
    }
  }

  /** 执行队首任务，完成后继续下一项。 */
  function drain() {
    if (active || !pending.length) return;
    const item = pending.shift();
    byKey.delete(item.key);
    active = true;
    Promise.resolve().then(() => worker(item.task)).then((result) => {
      finish(item, null, result);
    }, (error) => {
      finish(item, error, null);
    }).then(() => {
      active = false;
      drain();
    });
  }

  return {
    request(key, task) {
      const name = String(key == null ? '' : key);
      return new Promise((resolve, reject) => {
        let item = byKey.get(name);
        if (!item) {
          item = { key: name, task: task, waiters: [] };
          byKey.set(name, item);
          pending.push(item);
        } else {
          item.task = task;
        }
        item.waiters.push({ resolve: resolve, reject: reject });
        drain();
      });
    },
    size() {
      return pending.length + (active ? 1 : 0);
    }
  };
}

module.exports = { createRequestQueue };
