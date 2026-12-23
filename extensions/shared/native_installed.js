'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync, execFile } = require('child_process');

function gitConfigGet(repoRoot, key) {
  const r = spawnSync('git', ['config', '--local', '--get', key], {
    cwd: repoRoot,
    windowsHide: true,
    encoding: 'utf8'
  });
  if (!r || r.status !== 0) return '';
  return String(r.stdout || '').trim();
}

/** 异步执行本仓库 Git 命令，供状态查询并发检查多个仓库。 */
function gitAsync(repoRoot, args) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: repoRoot, windowsHide: true, encoding: 'utf8'
    }, (error, stdout) => {
      resolve(error ? null : String(stdout || '').trim());
    });
  });
}

function isNativeInstalled(repoRoot) {
  if (!repoRoot) return false;
  try {
    if (!gitConfigGet(repoRoot, 'filter.ytnative.process')) return false;
    const r = spawnSync('git', ['rev-parse', '--git-path', 'info/attributes'], {
      cwd: repoRoot, windowsHide: true, encoding: 'utf8'
    });
    if (!r || r.status !== 0) return false;
    const attr = path.resolve(repoRoot, String(r.stdout || '').trim());
    if (!fs.existsSync(attr)) return false;
    return fs.readFileSync(attr, 'utf8').indexOf('filter=ytnative') >= 0;
  } catch (_) {
    return false;
  }
}

/** 异步判断仓库是否安装 native 过滤器；返回布尔值，供多个仓库并发查询。 */
async function isNativeInstalledAsync(repoRoot) {
  if (!repoRoot) return false;
  try {
    if (!(await gitAsync(repoRoot, ['config', '--local', '--get', 'filter.ytnative.process']))) return false;
    const rel = await gitAsync(repoRoot, ['rev-parse', '--git-path', 'info/attributes']);
    if (!rel) return false;
    const attr = path.resolve(repoRoot, rel);
    if (!fs.existsSync(attr)) return false;
    return fs.readFileSync(attr, 'utf8').indexOf('filter=ytnative') >= 0;
  } catch (_) {
    return false;
  }
}

module.exports = { isNativeInstalled, isNativeInstalledAsync };
