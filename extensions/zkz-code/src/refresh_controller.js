'use strict';

const path = require('path');
const { refreshCompileCommands } = require('./compile_commands');
const { createRequestQueue } = require('./request_queue');

const gLast = new Map();

function rootKey(root) {
  const resolved = path.resolve(String(root || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const gQueue = createRequestQueue((task) => refreshCompileCommands(task.root, {
  force: true,
  log: task.log
}));

/** 所有编译数据库刷新走同一条串行队列；同一工程等待中的请求只保留最新一次。 */
function requestCompileCommands(root, opts) {
  if (!root) return Promise.reject(new Error('找不到工程根目录'));
  const key = rootKey(root);
  const started = Date.now();
  return gQueue.request(key, {
    root: path.resolve(root),
    log: opts && opts.log
  }).then((result) => {
    gLast.set(key, {
      ok: true,
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      result: result
    });
    return result;
  }, (error) => {
    gLast.set(key, {
      ok: false,
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      error: String(error && error.message ? error.message : error)
    });
    throw error;
  });
}

function lastCompileRefresh(root) {
  const value = gLast.get(rootKey(root));
  return value ? JSON.parse(JSON.stringify(value)) : null;
}

module.exports = { requestCompileCommands, lastCompileRefresh, rootKey };
