'use strict';

const NOTICE_MS = 4000;
const FAILURE_MS = 8000;

function hostOf(host) {
  if (host) return host;
  try { return require('vscode'); } catch (_) { return null; }
}

// 弹出不需要点选的通知，到时自己关掉。返回结束的 Promise。扩展宿主调用。
function showNotice(message, ms, host) {
  const title = String(message || '');
  if (!title) return Promise.resolve();
  const vscode = hostOf(host);
  const win = vscode && vscode.window;
  const location = vscode && vscode.ProgressLocation && vscode.ProgressLocation.Notification;
  if (!win || typeof win.withProgress !== 'function' || location == null) return Promise.resolve();
  const wait = ms == null ? NOTICE_MS : Number(ms);
  try {
    return Promise.resolve(win.withProgress(
      { location: location, title: title, cancellable: false },
      () => new Promise((resolve) => setTimeout(resolve, wait > 0 ? wait : NOTICE_MS))
    )).catch(() => { /* 通知关不掉也不打断命令 */ });
  } catch (_) {
    return Promise.resolve();
  }
}

// 失败说明同样自动关掉，停留久一点便于看完。返回结束的 Promise。扩展宿主调用。
function showFailure(message, host) {
  return showNotice(message, FAILURE_MS, host);
}

module.exports = { showNotice, showFailure, NOTICE_MS, FAILURE_MS };
