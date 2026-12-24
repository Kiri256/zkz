'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function compileCommandsStampPath(root) {
  return path.join(root, '.yt', 'run', 'compile-commands-stamp.json');
}

function readCompileCommandsStamp(root) {
  try {
    return JSON.parse(fs.readFileSync(compileCommandsStampPath(root), 'utf8'));
  } catch (_) {
    return null;
  }
}

/** 原子写入编译数据库对应的机型、工程和内容摘要。 */
function writeCompileCommandsStamp(root, layout) {
  if (!root) return;
  const info = layout || {};
  const file = compileCommandsStampPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  const text = JSON.stringify({
    version: 2,
    flavor: info.flavor || '',
    target: info.target || '',
    project: info.projectFile || '',
    projectDigest: info.projectDigest || '',
    outputDigest: info.outputDigest || ''
  }, null, 2) + '\n';
  try {
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch (_) { /* ignore */ }
    throw err;
  }
}

function currentKeilLayout(root) {
  const loadShared = require('./load_shared');
  const { resolveKeilLayout, layoutOptionsFromGet } = loadShared('keil_layout');
  const { get } = loadShared('yt_settings');
  return resolveKeilLayout(root, layoutOptionsFromGet(function (key, fallback) {
    if (key === 'flavor') return get(root, '', 'flavor', fallback);
    return get(root, 'keil', key, fallback);
  }));
}

// 编译数据库是否还停在另一个机型或目标。标记里没有机型时不算，避免旧标记一启动就重写。扩展宿主调用。
function isCompileCommandsLayoutStale(root) {
  if (!root) return false;
  const cc = path.join(root, 'compile_commands.json');
  if (!fs.existsSync(cc)) return false;
  const stamp = readCompileCommandsStamp(root);
  if (!stamp || !stamp.flavor) return false;
  let layout;
  try { layout = currentKeilLayout(root); } catch (_) { return false; }
  if (!layout) return false;
  return stamp.flavor !== layout.flavor || (stamp.target || '') !== (layout.defaultTarget || '');
}

module.exports = {
  compileCommandsStampPath,
  readCompileCommandsStamp,
  writeCompileCommandsStamp,
  isCompileCommandsLayoutStale
};
