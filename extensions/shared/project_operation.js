'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const LOCK_DIR_NAME = 'project-operation.lock';
const STORE_KEY = Symbol.for('zkz.projectOperationStore');

/** 返回跨异步调用保留的嵌套操作上下文。 */
function operationStore() {
  if (!global[STORE_KEY]) global[STORE_KEY] = new AsyncLocalStorage();
  return global[STORE_KEY];
}

/** 规范化工程根，Windows 下不区分大小写。 */
function rootKey(root) {
  const value = path.resolve(String(root || ''));
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 操作锁目录。 */
function lockDir(root) {
  return path.join(path.resolve(root), '.zkz', 'run', LOCK_DIR_NAME);
}

/** 判断进程号是否仍存活。 */
function pidAlive(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return false;
  try { process.kill(n, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

/** 读取现有锁的持有者；不存在或损坏返回空对象。 */
function readOperation(root) {
  const file = path.join(lockDir(root), 'owner.json');
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { busy: true, owner: value };
  } catch (_) {
    return { busy: false, owner: null };
  }
}

/** 把 Owner JSON 写进刚创建的锁目录。 */
function writeOwner(dir, owner) {
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(owner, null, 2) + '\n', 'utf8');
}

/** 清理崩溃进程留下的锁；只有目录里的 owner 与读到的内容一致才删除。 */
function clearDeadLock(dir, owner) {
  try {
    const current = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    if (owner && current.token !== owner.token) return;
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) { /* 另一个进程正在处理 */ }
}

/** 等一小段时间。 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 获取工程独占操作权。同一异步调用内的嵌套获取直接复用，其他调用按先来后到轮询等待。
 * 返回带 release 的租约；超时会抛 ZKZ_OPERATION_BUSY。
 */
async function acquireProjectOperation(root, opts) {
  if (!root) throw new Error('缺少工程根目录');
  const resolved = path.resolve(root);
  const key = rootKey(resolved);
  const options = opts || {};
  const store = operationStore();
  const parent = store.getStore();
  if (parent && parent.key === key) {
    parent.depth += 1;
    let released = false;
    return {
      root: resolved,
      purpose: String(options.purpose || parent.purpose),
      nested: true,
      token: parent.token,
      release: function () {
        if (released) return;
        released = true;
        parent.depth -= 1;
      }
    };
  }
  if (options.token) {
    const current = readOperation(resolved);
    if (current.busy && current.owner && current.owner.token === options.token) {
      return {
        root: resolved, purpose: current.owner.purpose || '', nested: true, token: options.token,
        release: function () { /* 外层调用负责释放 */ }
      };
    }
  }
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0);
  const pollMs = Math.max(10, Number(options.pollMs) || 100);
  const started = Date.now();
  const dir = lockDir(resolved);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const token = process.pid + '-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex');
  const owner = {
    token: token,
    pid: process.pid,
    purpose: String(options.purpose || 'operation'),
    startedAt: new Date().toISOString()
  };
  for (; ;) {
    try {
      fs.mkdirSync(dir);
      writeOwner(dir, owner);
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const current = readOperation(resolved);
      if (current.busy && current.owner && !pidAlive(current.owner.pid)) clearDeadLock(dir, current.owner);
      if (timeoutMs && Date.now() - started >= timeoutMs) {
        const busy = current.busy ? current.owner : null;
        const err = new Error('工程正被其他操作占用' + (busy ? ': ' + busy.purpose : ''));
        err.code = 'ZKZ_OPERATION_BUSY';
        err.owner = busy;
        throw err;
      }
      await wait(pollMs);
    }
  }
  const context = { key: key, root: resolved, purpose: owner.purpose, depth: 1, token: token };
  store.enterWith(context);
  let released = false;
  return {
    root: resolved,
    purpose: owner.purpose,
    nested: false,
    token: token,
    release: function () {
      if (released) return;
      released = true;
      context.depth -= 1;
      try {
        const current = readOperation(resolved);
        if (current.busy && current.owner && current.owner.token === token) fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) { /* 锁目录已不存在 */ }
      store.enterWith(parent);
    }
  };
}

module.exports = { acquireProjectOperation, readOperation, lockDir, rootKey };
