'use strict';

const fs = require('fs');
const path = require('path');
const { resolveGitDirs } = require('./git_refresh_bridge');

const DEBOUNCE_MS = 500;
const POLL_MS = 30000;
const OID_RE = /^[0-9a-f]{40,64}$/i;

/** 读取 ref 文件或 packed-refs 中的提交号，找不到时返回空串。扩展宿主和测试线程调用。 */
function readRefOid(repoRoot, ref) {
  const dirs = resolveGitDirs(repoRoot);
  if (!dirs || !ref) return '';
  for (const base of [dirs.gitDir, dirs.commonDir]) {
    try {
      const value = fs.readFileSync(path.join(base, ref), 'utf8').trim();
      if (OID_RE.test(value)) return value.toLowerCase();
    } catch (_) { /* 尝试下一个位置 */ }
  }
  for (const base of [dirs.commonDir, dirs.gitDir]) {
    try {
      const lines = fs.readFileSync(path.join(base, 'packed-refs'), 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.charAt(0) === '#' || line.charAt(0) === '^') continue;
        if (!line.endsWith(' ' + ref)) continue;
        const oid = line.slice(0, line.indexOf(' ')).trim();
        if (OID_RE.test(oid)) return oid.toLowerCase();
      }
    } catch (_) { /* 没有 packed-refs */ }
  }
  return '';
}

/** 读取产品仓当前分支名和 HEAD 提交号，返回稳定状态对象；无法读取时返回 null。扩展宿主和测试线程调用。 */
function readHeadState(repoRoot) {
  const dirs = resolveGitDirs(repoRoot);
  if (!dirs) return null;
  let text = '';
  try { text = fs.readFileSync(path.join(dirs.gitDir, 'HEAD'), 'utf8').trim(); }
  catch (_) { return null; }
  if (OID_RE.test(text)) {
    return { name: '(detached)', ref: '', oid: text.toLowerCase(), gitDir: dirs.gitDir, commonDir: dirs.commonDir };
  }
  const match = /^ref:\s*(.+)$/i.exec(text);
  if (!match) return null;
  const ref = match[1].trim();
  const oid = readRefOid(repoRoot, ref);
  return {
    name: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref,
    ref: ref,
    oid: oid,
    gitDir: dirs.gitDir,
    commonDir: dirs.commonDir
  };
}

/** 监听产品仓 HEAD、当前分支 ref 和 packed-refs，变化后防抖回调；返回可释放控制对象。扩展宿主线程调用。 */
function startHeadWatch(vscode, repoRoot, onChange, options) {
  const opts = options || {};
  const root = path.resolve(String(repoRoot || ''));
  const debounceMs = Number.isFinite(opts.debounceMs) ? Math.max(0, opts.debounceMs) : DEBOUNCE_MS;
  const pollMs = Number.isFinite(opts.pollMs) ? Math.max(0, opts.pollMs) : POLL_MS;
  const callback = typeof onChange === 'function' ? onChange : function () { };
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  let disposed = false;
  let debounceTimer = null;
  let pollTimer = null;
  const disposables = [];
  const initial = readHeadState(root);
  let lastName = initial ? initial.name : '';
  let lastOid = initial ? initial.oid : '';

  /** 处理一次防抖变化，检测到分支或提交号变化时调用回调。扩展宿主线程调用。 */
  function check(reason) {
    if (disposed) return null;
    const current = readHeadState(root);
    if (!current) return null;
    const branchChanged = current.name !== lastName;
    const oidChanged = current.oid !== lastOid;
    if (!branchChanged && !oidChanged) return null;
    const change = { from: lastOid, to: current.oid, branchChanged: branchChanged, reason: reason || 'watch' };
    lastName = current.name;
    lastOid = current.oid;
    try {
      Promise.resolve(callback(change)).catch(function (error) {
        if (onError) { try { onError(error); } catch (_) { /* 忽略 */ } }
      });
    } catch (error) {
      if (onError) { try { onError(error); } catch (_) { /* 忽略 */ } }
    }
    return change;
  }

  /** 安排一次防抖检查，避免连续 ref 事件重复对账。扩展宿主线程调用。 */
  function fire(reason) {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      check(reason || 'watch');
    }, debounceMs);
  }

  const dirs = resolveGitDirs(root);
  if (dirs) {
    if (vscode && vscode.workspace && typeof vscode.workspace.createFileSystemWatcher === 'function') {
      const addVscodeWatch = function (base, pattern) {
        try {
          const target = typeof vscode.RelativePattern === 'function'
            ? new vscode.RelativePattern(base, pattern) : path.join(base, pattern).replace(/\\/g, '/');
          const watcher = vscode.workspace.createFileSystemWatcher(target);
          disposables.push(watcher);
          for (const name of ['onDidChange', 'onDidCreate', 'onDidDelete']) {
            if (typeof watcher[name] === 'function') disposables.push(watcher[name](function () { fire('watch'); }));
          }
        } catch (_) { /* 某个 watcher 不可用不影响其他兜底 */ }
      };
      addVscodeWatch(dirs.gitDir, 'HEAD');
      addVscodeWatch(dirs.commonDir, 'packed-refs');
      addVscodeWatch(dirs.commonDir, 'refs/heads/**');
    }
    const addFsWatch = function (target, recursive, filter) {
      try {
        const watcher = fs.watch(target, { recursive: !!recursive }, function (_event, filename) {
          if (!filter || filter(filename)) fire('watch');
        });
        if (watcher && typeof watcher.on === 'function') watcher.on('error', function () { });
        if (watcher && typeof watcher.unref === 'function') watcher.unref();
        disposables.push(watcher);
      } catch (_) {
        if (recursive) {
          try {
            const watcher = fs.watch(target, function () { fire('watch'); });
            if (watcher && typeof watcher.on === 'function') watcher.on('error', function () { });
            if (watcher && typeof watcher.unref === 'function') watcher.unref();
            disposables.push(watcher);
          } catch (_2) { /* 目录不存在或平台不支持 */ }
        }
      }
    };
    addFsWatch(dirs.gitDir, false, function (name) { return !name || String(name) === 'HEAD'; });
    addFsWatch(dirs.commonDir, false, function (name) { return !name || String(name) === 'packed-refs'; });
    addFsWatch(path.join(dirs.commonDir, 'refs', 'heads'), true, null);
  }
  if (vscode && vscode.window && typeof vscode.window.onDidChangeWindowState === 'function') {
    try { disposables.push(vscode.window.onDidChangeWindowState(function (state) { if (state && state.focused) fire('focus'); })); }
    catch (_) { /* 忽略 */ }
  }
  if (pollMs > 0) {
    pollTimer = setInterval(function () { fire('poll'); }, pollMs);
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  return {
    /** 立即检查一次 HEAD 状态，返回变化对象或 null。测试和诊断调用。 */
    check: function () { return check('check'); },
    /** 返回当前观察到的分支名和提交号。测试和诊断调用。 */
    state: function () { return { name: lastName, oid: lastOid }; },
    /** 释放全部文件监视器和定时器。扩展宿主线程调用。 */
    dispose: function () {
      if (disposed) return;
      disposed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (pollTimer) clearInterval(pollTimer);
      for (const item of disposables) {
        try { if (item && typeof item.dispose === 'function') item.dispose(); else if (item && typeof item.close === 'function') item.close(); }
        catch (_) { /* 已释放 */ }
      }
    }
  };
}

module.exports = { startHeadWatch, readHeadState, readRefOid, DEBOUNCE_MS, POLL_MS };
