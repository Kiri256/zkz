'use strict';

const fs = require('fs');
const path = require('path');

/** 返回工程 .zkz/run 下的状态文件路径。扩展宿主和测试线程调用。 */
function stateFile(root, name) {
  return path.join(path.resolve(String(root || '')), '.zkz', 'run', String(name));
}

/** 原子写入 JSON 文件，返回是否写入成功。扩展宿主和测试线程调用。 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(temp, file);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) { /* ignore */ }
    throw e;
  }
  return true;
}

/** 从工程 .zkz/run 读取键值 Map，文件缺失或不合法时返回空 Map。扩展宿主和测试线程调用。 */
function loadRootMap(root, name) {
  const file = stateFile(root, name);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) return new Map();
    const map = new Map();
    for (const pair of raw.entries) {
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string') map.set(pair[0], pair[1]);
    }
    return map;
  } catch (_) {
    return new Map();
  }
}

/** 把键值 Map 原子写入工程 .zkz/run，返回是否成功。扩展宿主和测试线程调用。 */
function saveRootMap(root, name, map) {
  const entries = Array.from((map || new Map()).entries()).filter((pair) => typeof pair[0] === 'string');
  return writeJsonAtomic(stateFile(root, name), { version: 1, entries: entries });
}

module.exports = { stateFile, writeJsonAtomic, loadRootMap, saveRootMap };
