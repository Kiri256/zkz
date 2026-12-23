'use strict';

const path = require('path');
const workspaceModel = require('./workspace_model');

const WATCH_PATTERNS = [
  '**/*.{c,h}',
  '**/*.{uvproj,uvprojx,axf,hex,map,sct,scf,icf,ld}',
  '.gitmodules',
  '.yt-gitmodules.json',
  '.yt/settings.jsonc',
  '.yt/run/encoding-table.json',
  '.yt/run/encoding-blob.json',
  '.yt/run/compile-commands-cache.json',
  '.yt/run/keil-build-state.json',
  '.yt/run/keil-dependency-report.json'
];

/** 把文件变化转成共享快照失效；返回释放函数，扩展宿主线程调用。 */
function startWorkspaceEvents(vscode, root) {
  if (!vscode || !vscode.workspace || typeof vscode.workspace.createFileSystemWatcher !== 'function') {
    return function dispose() { };
  }
  const absolute = path.resolve(String(root || ''));
  if (!absolute) return function dispose() { };
  const subscriptions = [];
  const invalidate = (uri) => {
    const file = uri && uri.fsPath ? String(uri.fsPath) : '';
    if (file && /(?:^|[\\/])mcp-metrics\.json$/.test(file)) return;
    workspaceModel.invalidateWorkspace(absolute, file ? 'file:' + file : 'file');
  };
  for (const pattern of WATCH_PATTERNS) {
    try {
      const target = new vscode.RelativePattern(absolute, pattern);
      const watcher = vscode.workspace.createFileSystemWatcher(target);
      subscriptions.push(watcher, watcher.onDidChange(invalidate), watcher.onDidCreate(invalidate), watcher.onDidDelete(invalidate));
    } catch (_) { /* 没有该文件监视能力时不阻断扩展 */ }
  }
  return function dispose() {
    for (const item of subscriptions) {
      try { item.dispose(); } catch (_) { /* 已释放 */ }
    }
  };
}

module.exports = { startWorkspaceEvents, WATCH_PATTERNS };
