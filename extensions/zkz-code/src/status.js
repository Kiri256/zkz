'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { showInfoAuto, withProgress, log } = require('./util');
const loadShared = require('./load_shared');
const { resolvePair } = loadShared('pair');
const { resolveKeilLayout } = require('./compile_commands');
const { requestCompileCommands } = require('./refresh_controller');
const { switchFlavor, normalizeFlavor } = require('./flavor_switch');
const { buildCodeContext } = require('./code_context');
const { readHeadName, isCompileCommandsBranchStale, isCompileCommandsLayoutStale } = require('./cc_stamp');
const { startHeadWatch } = require('./head_watch');
const {
  findYtVersion,
  isYtVersionPath,
  resolveMacroRoot,
  loadMacroTable,
  invalidateMacroTable,
  revealMacroInYtVersion,
  isTrackedMacro,
  formatMacroLines,
  listedMacroNames,
  formatMacroBadge
} = require('./macros');
const { diffMacroValues, clearClangdIndex, restartClangdSoft, clangdIndexDir } = require('./macro_impact');
const ifdefFold = require('./ifdef_fold');
const statusBar = require('./status_bar');

const PREFIX = 'zkz-code';

/** @type {Record<string, string>} 上次看到的宏表。保存和刷徽章会推进。 */
let gLastMacros = {};
/** 连续保存合并成一次 clangd 重启。 */
let gClangdRestartTimer = null;
let gIndexPromptOpen = false;
let gPendingWipe = null;
const CLANGD_RESTART_DEBOUNCE_MS = 1000;
let gRefreshTimer = null;
let gRefreshInFlight = false;
let gRefreshQueued = false;
let gYtWatchSuppressUntil = 0;
let gYtWatchSuppressPath = '';
let gHeadSync = false;
let bar = null;
let gLastHeadHandled = '';
let gLastHeadAt = 0;
let gCcPromptedBranch = '';
let gFlavorWatch = null;
let gFlavorRoot = '';
let gLayoutKey = '';
let gFlavorDebounce = null;

function command(name) {
  return PREFIX + '.' + name;
}

function suppressYtVersionWatch(filePath, ms) {
  gYtWatchSuppressUntil = Date.now() + (ms || 1500);
  gYtWatchSuppressPath = filePath
    ? path.normalize(String(filePath)).toLowerCase()
    : '';
}

function isYtVersionWatchSuppressed(filePath) {
  if (Date.now() > gYtWatchSuppressUntil) return false;
  if (!filePath) return true;
  if (!gYtWatchSuppressPath) return true;
  const p = path.normalize(String(filePath)).toLowerCase();
  return p === gYtWatchSuppressPath || /[\\/]yt_version\.h$/i.test(p);
}

function projectRoot(filePath) {
  try { return resolvePair(filePath || '').root; } catch (_) { return ''; }
}

function findWorkspaceYtVersion() {
  return findYtVersion(projectRoot());
}

function isWorkspaceYtVersion(fsPath) {
  const want = findWorkspaceYtVersion();
  if (!want || !fsPath) return false;
  return path.resolve(want).toLowerCase() === path.resolve(fsPath).toLowerCase();
}

function shouldTrackCc(root) {
  if (!root) return false;
  if (fs.existsSync(path.join(root, 'compile_commands.json'))) return true;
  try {
    const layout = resolveKeilLayout(root);
    return !!(layout && layout.projectFile && fs.existsSync(layout.projectFile));
  } catch (_) {
    return false;
  }
}

// 状态栏上编译数据库落后的原因。返回提示文字。扩展宿主调用。
function ccStaleTip(root) {
  const cc = path.join(root, 'compile_commands.json');
  if (!fs.existsSync(cc)) return '还没有 compile_commands';
  const branch = isCompileCommandsBranchStale(root);
  const layout = isCompileCommandsLayoutStale(root);
  if (branch && layout) return 'compile_commands 未跟上当前分支和机型';
  if (layout) return 'compile_commands 未跟上当前机型';
  if (branch) return 'compile_commands 未跟上当前分支';
  return 'compile_commands 可用';
}

function refreshCcBadge() {
  if (!bar || !bar.alive()) return;
  const root = projectRoot();
  if (!shouldTrackCc(root)) {
    bar.setCc(false, false, '');
    return;
  }
  const branch = isCompileCommandsBranchStale(root);
  const layout = isCompileCommandsLayoutStale(root);
  bar.setCc(true, branch || layout, ccStaleTip(root));
}

/** 让用户选择 F429 或 H750，返回选中的内部机型名或空串。 */
async function pickFlavor(root) {
  let current = 'f429';
  try { current = resolveKeilLayout(root).flavor || 'f429'; } catch (_) { /* 保持默认显示 */ }
  const items = [
    { label: 'F429', description: current === 'f429' ? '当前机型' : '', flavor: 'f429' },
    { label: 'H750', description: current === 'h750' ? '当前机型' : '', flavor: 'h750' }
  ];
  const pick = await vscode.window.showQuickPick(items, {
    title: 'zkz-code 切换机型',
    placeHolder: '选择目标机型'
  });
  return pick ? pick.flavor : '';
}

/** 切换机型并等项目数据库就绪，返回给命令调用方的结构化结果。 */
async function switchFlavorCommand(arg) {
  const root = projectRoot();
  if (!root) throw new Error('Open a workspace first');
  const raw = typeof arg === 'string' ? arg : (arg && arg.flavor);
  const want = raw ? normalizeFlavor(raw) : await pickFlavor(root);
  if (!want) return null;
  const result = await withProgress('Switch flavor', () => switchFlavor(root, want, { log: log }));
  gLayoutKey = result.configuration.flavor + '\0' + result.configuration.target;
  refreshStatus();
  refreshCcBadge();
  void showInfoAuto(result.changed
    ? '已切换到 ' + result.label + '，compile_commands 已更新'
    : '当前已是 ' + result.label + '，compile_commands 可用');
  return result;
}

function maybePromptCcFail(branch, err) {
  if (branch && gCcPromptedBranch === branch) return;
  if (branch) gCcPromptedBranch = branch;
  const msg = String(err && err.message ? err.message : err);
  void vscode.window.showWarningMessage(
    'compile_commands 自动刷新失败: ' + msg,
    '重试'
  ).then((choice) => {
    if (choice === '重试') void refreshCompileCommands();
  });
}

async function autoRefreshCc(root, branch, opts) {
  if (!shouldTrackCc(root)) return;
  const missing = !fs.existsSync(path.join(root, 'compile_commands.json'));
  const onBranch = !!(opts && opts.branch);
  const onLayout = !!(opts && opts.layout);
  if (!missing && !onBranch && !onLayout) {
    refreshCcBadge();
    return;
  }
  refreshCcBadge();
  try {
    const run = () => requestCompileCommands(root, { log: log });
    if (opts && opts.notify) {
      const title = onBranch
        ? 'zkz-code：检测到分支切换，正在刷新 compile_commands'
        : 'zkz-code：机型已切换，正在刷新 compile_commands';
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: title,
        cancellable: false
      }, run);
    } else {
      await run();
    }
    gCcPromptedBranch = '';
  } catch (e) {
    log('compile_commands auto refresh failed: ' + String(e && e.message ? e.message : e));
    maybePromptCcFail(branch, e);
  } finally {
    refreshCcBadge();
  }
}

async function onHeadChanged(payload) {
  const root = (payload && payload.root) || projectRoot();
  const to = (payload && payload.to) ? String(payload.to) : readHeadName(root);
  if (!to) return;
  const now = Date.now();
  if (to === gLastHeadHandled && (now - gLastHeadAt) < 2000) return;
  gLastHeadHandled = to;
  gLastHeadAt = now;

  gHeadSync = true;
  suppressYtVersionWatch('', 5000);
  try {
    await syncYtMacros({ reason: 'checkout', prompt: true });
  } finally {
    gHeadSync = false;
    suppressYtVersionWatch('', 2000);
    refreshStatus();
  }
  void autoRefreshCc(root, to, { notify: true, branch: true });
}

function adoptSeenMacros(macros) {
  gLastMacros = macros || {};
}

function alignYtMacroBaseline(macros) {
  if (gHeadSync) return false;
  if (!macros || typeof macros !== 'object') return false;
  const changed = Object.keys(gLastMacros).length
    ? diffMacroValues(gLastMacros, macros)
    : Object.keys(macros);
  if (!Object.keys(gLastMacros).length || changed.length) {
    adoptSeenMacros(macros);
    return true;
  }
  return false;
}

async function refreshCompileCommands() {
  const root = projectRoot();
  if (!root) throw new Error('Open a workspace first');
  try {
    await withProgress('Refresh compile_commands', () =>
      requestCompileCommands(root, { log: log })
    );
    gCcPromptedBranch = '';
  } catch (e) {
    refreshCcBadge();
    throw e;
  }
  refreshCcBadge();
  void showInfoAuto('compile_commands refreshed (restart clangd if needed)');
}

async function syncYtMacros(opts) {
  const reason = (opts && opts.reason) || 'status';
  const prompt = !!(opts && opts.prompt);
  let macros;
  const filePath = (opts && opts.filePath) || findWorkspaceYtVersion() || undefined;
  const macroRoot = resolveMacroRoot(filePath);
  try {
    const table = loadMacroTable({
      workspaceRoot: macroRoot,
      text: (opts && opts.text != null) ? String(opts.text) : undefined,
      filePath: filePath
    });
    if (!table.filePath && !Object.keys(table.macros).length) {
      return { changed: [], updated: false };
    }
    macros = table.macros;
  } catch (_) {
    return { changed: [], updated: false };
  }

  const changedAll = Object.keys(gLastMacros).length ? diffMacroValues(gLastMacros, macros) : [];
  // 折叠用全量。索引只在 yt_version.h 的宏变了之后询问，同意才整份清空。
  const changed = changedAll.filter((k) => isTrackedMacro(k));
  if (gHeadSync && reason !== 'checkout' && reason !== 'save' && reason !== 'disk') {
    return { changed: changed, updated: false };
  }
  adoptSeenMacros(macros);

  if (changedAll.length) {
    try { ifdefFold.onMacrosChanged(); } catch (_) { /* ignore */ }
  }

  if (prompt && changedAll.length) scheduleIndexWipePrompt(changedAll, reason);
  return { changed: changed, updated: true };
}

// yt_version.h 的宏变了之后，用右下角提示询问是否清空索引。连续保存合并成一次。扩展宿主调用。
function scheduleIndexWipePrompt(changed, reason) {
  gPendingWipe = { changed: (changed || []).slice(), reason: reason || '' };
  if (gClangdRestartTimer) clearTimeout(gClangdRestartTimer);
  gClangdRestartTimer = setTimeout(() => {
    gClangdRestartTimer = null;
    void askIndexWipe();
  }, CLANGD_RESTART_DEBOUNCE_MS);
}

async function askIndexWipe() {
  if (gIndexPromptOpen) {
    if (gPendingWipe) scheduleIndexWipePrompt(gPendingWipe.changed, gPendingWipe.reason);
    return;
  }
  const pending = gPendingWipe;
  gPendingWipe = null;
  const root = projectRoot();
  if (!root || !clangdIndexHasShards(root)) return;
  const names = pending && pending.changed ? pending.changed : [];
  const preview = names.slice(0, 8).join(', ') + (names.length > 8 ? '...' : '');
  let reasonHint = '宏';
  if (pending && pending.reason === 'checkout') reasonHint = '分支切换后';
  else if (pending && pending.reason === 'disk') reasonHint = '磁盘文件变更后';
  gIndexPromptOpen = true;
  try {
    const choice = await vscode.window.showInformationMessage(
      reasonHint + '已变化 ' + names.length + ' 项' + (preview ? ': ' + preview : '') + '。可清空 clangd 索引，按当前宏重新后台编译。',
      '清空索引',
      '稍后'
    );
    if (choice !== '清空索引') return;
    const r = await clearClangdIndex(root);
    void showInfoAuto(formatClearResult(r));
  } finally {
    gIndexPromptOpen = false;
  }
}

function clangdIndexHasShards(root) {
  try {
    const names = fs.readdirSync(clangdIndexDir(root));
    return names.length > 0;
  } catch (_) {
    return false;
  }
}

async function restartClangd() {
  if (gClangdRestartTimer) {
    clearTimeout(gClangdRestartTimer);
    gClangdRestartTimer = null;
  }
  const ok = await restartClangdSoft();
  if (!ok) throw new Error('未能重启 clangd');
  void showInfoAuto('已请求 clangd 重启');
}

function refreshStatus() {
  if (!bar || !bar.alive()) return;
  refreshCcBadge();
  if (gRefreshTimer) clearTimeout(gRefreshTimer);
  gRefreshTimer = setTimeout(() => {
    gRefreshTimer = null;
    void runRefreshStatusMerged();
  }, 250);
}

async function runRefreshStatusMerged() {
  if (!bar || !bar.alive()) return;
  if (gRefreshInFlight) {
    gRefreshQueued = true;
    return;
  }
  gRefreshInFlight = true;
  try {
    await refreshMacroBadge();
  } finally {
    gRefreshInFlight = false;
    if (gRefreshQueued) {
      gRefreshQueued = false;
      void runRefreshStatusMerged();
    }
  }
}

async function refreshMacroBadge() {
  if (!bar || !bar.alive()) return;
  const ver = findWorkspaceYtVersion();
  if (!ver) {
    try { loadMacroTable({ workspaceRoot: resolveMacroRoot() }); } catch (_) { /* ignore */ }
    bar.setMacro('$(symbol-misc) yt_version?', 'yt_version.h not found');
    return;
  }
  try {
    const macros = loadMacroTable({ workspaceRoot: resolveMacroRoot(ver), filePath: ver }).macros;
    alignYtMacroBaseline(macros);
    const lines = formatMacroLines(macros);
    const preview = lines.slice(0, 10).join('\n');
    const more = lines.length > 10 ? ('\n... 另有 ' + (lines.length - 10) + ' 项') : '';
    bar.setMacro(
      '$(symbol-misc) ' + formatMacroBadge(macros),
      [ver, preview + more].filter(Boolean).join('\n')
    );
  } catch (e) {
    bar.setMacro('$(symbol-misc) yt_version?', String(e && e.message ? e.message : e));
  }
}

function macroMenuItems() {
  const ver = findWorkspaceYtVersion();
  if (!ver) return [];
  let detailed;
  try { detailed = loadMacroTable({ workspaceRoot: resolveMacroRoot(ver), filePath: ver }); } catch (_) { return []; }
  const macros = detailed.macros || {};
  const locs = detailed.locs || {};
  const names = listedMacroNames(macros);
  const items = [];
  if (vscode.QuickPickItemKind) {
    items.push({ label: '宏', kind: vscode.QuickPickItemKind.Separator });
  }
  items.push({ label: '$(file) 打开 yt_version.h', filePath: ver, line: 1 });
  for (let i = 0; i < names.length; i++) {
    const k = names[i];
    const v = macros[k];
    items.push({
      label: (v === '' || v == null) ? ('#define ' + k) : (k + '=' + v),
      filePath: ver,
      name: k,
      line: locs[k] || 0
    });
  }
  return items;
}

async function openMacroPick(pick) {
  if (!pick || !pick.filePath) return;
  if (!pick.line) {
    void loadShared('notice').showFailure('未找到定义行: ' + (pick.name || ''));
    return;
  }
  await revealMacroInYtVersion(pick.filePath, pick.line);
}

async function invalidateMacroImpact() {
  const root = projectRoot();
  if (!root) throw new Error('Open a workspace first');
  const r = await clearClangdIndex(root);
  void showInfoAuto(formatClearResult(r));
}

function formatClearResult(r) {
  const tail = r && r.restarted ? '，已请求 clangd 重启' : '';
  if (r && r.wiped) return '已清空 clangd index 目录（' + r.removed + ' 项）' + tail;
  return 'clangd index 目录未删净（已删 ' + ((r && r.removed) || 0) + ' 项）' + tail;
}

function activate(context) {
  const wrap = (fn) => async (...args) => {
    try { await fn(...args); }
    catch (e) { void loadShared('notice').showFailure(String(e && e.message ? e.message : e)); }
  };

  bar = statusBar.create(context, {
    macroItems: macroMenuItems,
    openMacro: openMacroPick
  });

  context.subscriptions.push(
    vscode.commands.registerCommand(command('invalidateMacroImpactIndex'), wrap(invalidateMacroImpact)),
    vscode.commands.registerCommand(command('restartClangd'), wrap(restartClangd)),
    vscode.commands.registerCommand(command('refreshCompileCommands'), wrap(refreshCompileCommands)),
    vscode.commands.registerCommand(command('switchFlavor'), wrap(switchFlavorCommand))
  );

  let ytDiskDebounce = null;
  const onYtVersionSaved = async (doc) => {
    if (!doc || doc.uri.scheme !== 'file') return;
    if (!isWorkspaceYtVersion(doc.uri.fsPath)) return;
    suppressYtVersionWatch(doc.uri.fsPath, 1500);
    try {
      await syncYtMacros({ reason: 'save', text: doc.getText(), filePath: doc.uri.fsPath, prompt: true });
    } catch (_) { /* ignore */ }
    refreshStatus();
  };
  const ytWatcher = vscode.workspace.createFileSystemWatcher('**/yt_version.h');
  const onYtDiskChanged = (uri) => {
    if (!uri || uri.scheme !== 'file' || !isWorkspaceYtVersion(uri.fsPath)) return;
    if (isYtVersionWatchSuppressed(uri.fsPath)) return;
    if (ytDiskDebounce) clearTimeout(ytDiskDebounce);
    ytDiskDebounce = setTimeout(() => {
      ytDiskDebounce = null;
      if (isYtVersionWatchSuppressed(uri.fsPath)) return;
      void syncYtMacros({ reason: 'disk', prompt: true, filePath: uri.fsPath }).then(() => refreshStatus());
    }, 400);
  };
  const onYtDiskDeleted = (uri) => {
    if (!uri || uri.scheme !== 'file' || !isYtVersionPath(projectRoot(uri.fsPath), uri.fsPath)) return;
    invalidateMacroTable();
    void syncYtMacros({ reason: 'disk', prompt: true }).then(() => refreshStatus());
  };

  // .clangd -D 也是宏表输入；折叠不再自己解析，这里统一失效再刷
  let clangdDebounce = null;
  const onClangdChanged = () => {
    if (clangdDebounce) clearTimeout(clangdDebounce);
    clangdDebounce = setTimeout(() => {
      clangdDebounce = null;
      invalidateMacroTable();
      try { ifdefFold.onMacrosChanged(); } catch (_) { /* ignore */ }
      refreshStatus();
    }, 400);
  };
  const clangdWatcher = vscode.workspace.createFileSystemWatcher('**/.clangd');

  let headSub = null;
  let headRepo = '';
  const stopHead = () => {
    if (!headSub) return;
    try { headSub.dispose(); } catch (_) { /* ignore */ }
    headSub = null;
  };
  const bindHead = (filePath) => {
    const next = projectRoot(filePath);
    if (next === headRepo && headSub) return;
    stopHead();
    headRepo = next || '';
    if (!headRepo) {
      bindFlavorWatch('');
      return;
    }
    const branchStale = isCompileCommandsBranchStale(headRepo);
    const layoutStale = isCompileCommandsLayoutStale(headRepo);
    if (branchStale || layoutStale) {
      const hasFile = fs.existsSync(path.join(headRepo, 'compile_commands.json'));
      void autoRefreshCc(
        headRepo,
        readHeadName(headRepo),
        hasFile ? { branch: branchStale, layout: layoutStale, notify: true } : undefined
      );
    }
    bindFlavorWatch(headRepo);
    headSub = startHeadWatch(null, headRepo, (payload) => onHeadChanged(payload));
  };

  const layoutKey = (root) => {
    try {
      const layout = resolveKeilLayout(root);
      if (!layout) return '';
      return (layout.flavor || '') + '\0' + (layout.defaultTarget || '');
    } catch (_) {
      return '';
    }
  };
  const bindFlavorWatch = (root) => {
    if (root === gFlavorRoot && gFlavorWatch) return;
    if (gFlavorWatch) {
      try { gFlavorWatch.dispose(); } catch (_) { /* ignore */ }
      gFlavorWatch = null;
    }
    gFlavorRoot = root || '';
    gLayoutKey = root ? layoutKey(root) : '';
    if (!root) return;
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(path.join(root, '.zkz'), 'settings.jsonc')
    );
    const onChange = () => {
      if (gFlavorDebounce) clearTimeout(gFlavorDebounce);
      gFlavorDebounce = setTimeout(() => {
        gFlavorDebounce = null;
        const current = projectRoot() || root;
        const key = layoutKey(current);
        if (!key || key === gLayoutKey) return;
        gLayoutKey = key;
        try {
          if (buildCodeContext(current).compileCommands.current) {
            refreshCcBadge();
            return;
          }
        } catch (_) { /* 无法确认时按原路径自动刷新 */ }
        void autoRefreshCc(current, readHeadName(current), { layout: true, notify: true });
      }, 400);
    };
    gFlavorWatch = vscode.Disposable.from(
      watcher,
      watcher.onDidChange(onChange),
      watcher.onDidCreate(onChange)
    );
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      bindHead();
      refreshStatus();
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      const uri = ed && ed.document && ed.document.uri;
      if (!uri || uri.scheme !== 'file') return;
      const next = projectRoot(uri.fsPath);
      if (next === headRepo) return;
      bindHead(uri.fsPath);
      refreshStatus();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      const fp = (doc && doc.uri && doc.uri.fsPath) || '';
      if (/(^|[\\/])\.clangd$/i.test(fp)) {
        onClangdChanged();
        return;
      }
      void onYtVersionSaved(doc);
    }),
    ytWatcher,
    ytWatcher.onDidChange(onYtDiskChanged),
    ytWatcher.onDidCreate(onYtDiskChanged),
    ytWatcher.onDidDelete(onYtDiskDeleted),
    clangdWatcher,
    clangdWatcher.onDidChange(onClangdChanged),
    clangdWatcher.onDidCreate(onClangdChanged),
    clangdWatcher.onDidDelete(onClangdChanged),
    {
      dispose: () => {
        if (ytDiskDebounce) clearTimeout(ytDiskDebounce);
        if (clangdDebounce) clearTimeout(clangdDebounce);
        if (gFlavorDebounce) clearTimeout(gFlavorDebounce);
        if (gFlavorWatch) {
          try { gFlavorWatch.dispose(); } catch (_) { /* ignore */ }
          gFlavorWatch = null;
        }
        if (gRefreshTimer) clearTimeout(gRefreshTimer);
        gHeadSync = false;
        stopHead();
        if (bar) bar.dispose();
        bar = null;
      }
    }
  );

  refreshStatus();
  refreshCcBadge();
  bindHead();
}

function deactivate() {
  if (bar) bar.dispose();
  bar = null;
}

module.exports = {
  activate,
  deactivate,
  refreshCompileCommands
};
