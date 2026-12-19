'use strict';
/**
 * Fold inactive #if/#elif/#else branches using yt_version.h + .clangd -D/-U.
 * Fold only (not hide). Source .c/.cpp only; headers are skipped.
 * Conditions that mention macros absent from the scanned table are left open.
 * 自动重折只动这次从活变死、或从死变活的行。点「刷新折叠」才把死分支重新折上。
 *
 * Important: editor.fold WITHOUT levels/direction uses setCollapseStateUp and may
 * fold the parent #if (whole-file wrapper). Always pass levels:1 + direction:down.
 */
const vscode = require('vscode');
const path = require('path');
const {
  loadMacroTable,
  invalidateMacroTable,
  resolveMacroRoot
} = require('./macros');
const loadShared = require('./load_shared');
const { collectPpBranches } = require('./preprocessor');

const LANGS = ['c', 'cpp', 'cuda-cpp'];
const SRC_EXT_RE = /\.(c|cpp|cc|cxx)$/i;
const HEADER_EXT_RE = /\.(h|hpp|hh|hxx)$/i;

/** @type {WeakMap<object, { inactive: number[], stamp: string }>} */
const gFoldState = new WeakMap();
/** @type {Map<string, { inactive: number[], stamp: string }>} */
const gByUri = new Map();
/** @type {object[]} */
const gFoldEditors = [];
let gApplyTimer = null;
let gPendingRetry = 0;
let gApplySequence = 0;
/** 启动时宏表可能还没就绪，失败后最多重试这么多次。 */
const MAX_PENDING_RETRY = 4;
/** 等宏表就绪后再折一次。 */
const FOLD_PENDING_RETRY_MS = 800;
const FOLD_INIT_DELAY_MS = 600;
/** @type {vscode.EventEmitter<void>|null} */
let gFoldingChangeEmitter = null;
let gFoldCount = 0;
let gFoldListener = null;
let gCommandPrefix = 'zkz-code';
let gSettingsWatch = null;

function command(name) {
  return gCommandPrefix + '.' + name;
}

function repoRoot() {
  try { return loadShared('pair').resolvePair().root; } catch (_) { return ''; }
}

function cfgEnabled() {
  try {
    const root = repoRoot();
    if (!root) return false;
    return loadShared('zkz_settings').get(root, 'code', 'ifdefFold.enabled', false) === true;
  } catch (_) {
    return false;
  }
}

function cfgMinLines() {
  try {
    const root = repoRoot();
    if (!root) return 2;
    const n = Number(loadShared('zkz_settings').get(root, 'code', 'ifdefFold.minLines', 2));
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2;
  } catch (_) {
    return 2;
  }
}

function isCppLikeDoc(doc) {
  if (!doc || doc.uri.scheme !== 'file') return false;
  const fp = doc.uri.fsPath || '';
  if (HEADER_EXT_RE.test(fp)) return false;
  if (SRC_EXT_RE.test(fp)) return true;
  if (/\.[^.]*h[^.]*$/i.test(fp) && !SRC_EXT_RE.test(fp)) return false;
  return LANGS.includes(doc.languageId);
}

function loadMacroEnv(workspaceRoot) {
  const table = loadMacroTable({ workspaceRoot });
  return { macros: table.macros, ready: table.ready, key: table.key };
}

let gRootCache = { at: 0, root: '' };
const gBranchCache = new Map();

function resolveWorkspaceRoot() {
  const now = Date.now();
  if (gRootCache.at && (now - gRootCache.at) < 2000) return gRootCache.root;
  const root = resolveMacroRoot() || '';
  gRootCache = { at: now, root: root };
  return root;
}

function cachedBranches(doc, macros, macroKey) {
  const key = doc.uri.toString() + '|' + doc.version + '|' + (macroKey || '');
  const hit = gBranchCache.get(key);
  if (hit) return hit;
  const branches = collectPpBranches(doc.getText(), macros);
  gBranchCache.set(key, branches);
  if (gBranchCache.size > 32) {
    const first = gBranchCache.keys().next().value;
    gBranchCache.delete(first);
  }
  return branches;
}

function clearFoldCache() {
  gBranchCache.clear();
  gRootCache = { at: 0, root: '' };
}

/**
 * @returns {{ startLine: number, endLine: number, active: boolean, unknown: boolean, kind: string }[]}
 */
function passesFoldSize(b, minLines) {
  return b.endLine > b.startLine && (b.endLine - b.startLine + 1) >= minLines;
}

/** 已知未激活、且够长的分支。大段死代码也折。 */
function isFoldableInactive(b, minLines) {
  if (!passesFoldSize(b, minLines)) return false;
  if (b.active || b.unknown) return false;
  return true;
}

/** 当前文件里要折的死分支起始行。 */
function selectFoldTargets(branches) {
  const minLines = cfgMinLines();
  const inactive = [];
  for (const b of branches) {
    if (isFoldableInactive(b, minLines)) inactive.push(b.startLine);
  }
  return { inactive };
}

// 文档修改之后，折叠锚点跟着平移。这一行被删掉时返回 -1。扩展宿主调用。
function mapFoldAnchor(line, change) {
  const range = change && change.range;
  if (!range || !range.start || !range.end) return line;
  const start = range.start;
  const end = range.end;
  const inserted = String(change.text || '').split(/\r?\n/).length - 1;
  const delta = inserted - (end.line - start.line);
  if (start.line > line || (start.line === line && start.character > 0)) return line;
  if (end.line < line || (end.line === line && end.character === 0)) return line + delta;
  return -1;
}

// 按一次文档修改平移已折的起始行。返回还在的行号。扩展宿主调用。
function shiftFoldLines(lines, changes) {
  const ordered = (changes || []).slice().sort((a, b) => {
    const as = a && a.range && a.range.start ? a.range.start.line : 0;
    const bs = b && b.range && b.range.start ? b.range.start.line : 0;
    return bs - as;
  });
  const out = [];
  const list = lines || [];
  for (let i = 0; i < list.length; i++) {
    let line = list[i];
    let drop = false;
    for (let c = 0; c < ordered.length; c++) {
      const next = mapFoldAnchor(line, ordered[c]);
      if (next < 0) {
        drop = true;
        break;
      }
      line = next;
    }
    if (!drop) out.push(line);
  }
  return out;
}

function shiftFoldRecord(state, changes) {
  if (!state) return;
  state.inactive = shiftFoldLines(state.inactive, changes);
  state.stamp = state.inactive.join(',');
}

function trackFoldEditor(editor) {
  if (editor && gFoldEditors.indexOf(editor) < 0) gFoldEditors.push(editor);
}

function dropFoldEditor(editor) {
  gFoldState.delete(editor);
  const at = gFoldEditors.indexOf(editor);
  if (at >= 0) gFoldEditors.splice(at, 1);
}

// 同一文件的文档一改，已记住的折叠行号一起平移。扩展宿主调用。
function shiftFoldState(doc, changes) {
  if (!doc || !changes || !changes.length) return;
  const seen = [];
  const saved = gByUri.get(doc.uri.toString());
  if (saved) seen.push(saved);
  for (let i = 0; i < gFoldEditors.length; i++) {
    const editor = gFoldEditors[i];
    if (!editor.document || editor.document.uri.toString() !== doc.uri.toString()) continue;
    const state = gFoldState.get(editor);
    if (state && seen.indexOf(state) < 0) seen.push(state);
  }
  for (let i = 0; i < seen.length; i++) shiftFoldRecord(seen[i], changes);
}

// 分屏里的另一份编辑器已经折过。这份还没有，不能沿用那一份的行号戳。扩展宿主调用。
function siblingFolded(editor) {
  const list = (vscode.window && vscode.window.visibleTextEditors) || [];
  const uri = editor.document.uri.toString();
  for (let i = 0; i < list.length; i++) {
    const other = list[i];
    if (!other || other === editor || !other.document) continue;
    if (other.document.uri.toString() !== uri) continue;
    if (gFoldState.has(other)) return true;
  }
  return false;
}

/**
 * 自动重折只动变化的行。force 时把当前死分支全部重新折上。
 * 不再死的行展开。已经折过、用户又打开的行留着。
 * @param {number[]|null|undefined} prevInactive
 * @param {number[]} inactive
 * @param {boolean} force
 * @returns {{ reopen: number[], toFold: number[] }}
 */
function foldDelta(prevInactive, inactive, force) {
  const now = new Set(inactive || []);
  const reopen = [];
  const prev = prevInactive || null;
  if (prev) {
    for (let i = 0; i < prev.length; i++) {
      if (!now.has(prev[i])) reopen.push(prev[i]);
    }
  }
  if (force || !prev) return { reopen: reopen, toFold: (inactive || []).slice() };
  const was = new Set(prev);
  const toFold = [];
  const list = inactive || [];
  for (let i = 0; i < list.length; i++) {
    if (!was.has(list[i])) toFold.push(list[i]);
  }
  return { reopen: reopen, toFold: toFold };
}

function branchesToFoldingRanges(branches) {
  const minLines = cfgMinLines();
  /** @type {vscode.FoldingRange[]} */
  const ranges = [];
  for (const b of branches) {
    if (!isFoldableInactive(b, minLines)) continue;
    ranges.push(new vscode.FoldingRange(b.startLine, b.endLine, vscode.FoldingRangeKind.Region));
  }
  return ranges;
}

function provideFoldingRanges(document) {
  if (!cfgEnabled() || !isCppLikeDoc(document)) return null;
  const root = resolveWorkspaceRoot();
  if (!root) return null;
  try {
    const env = loadMacroEnv(root);
    if (!env.ready) return null;
    const branches = cachedBranches(document, env.macros, env.key);
    const ranges = branchesToFoldingRanges(branches);
    return ranges.length ? ranges : null;
  } catch (_) {
    return null;
  }
}

function fireFoldingChanged() {
  try {
    if (gFoldingChangeEmitter) gFoldingChangeEmitter.fire();
  } catch (_) { /* ignore */ }
}

async function foldLines(lines) {
  if (!lines || !lines.length) return;
  // levels+direction required to avoid setCollapseStateUp folding parent #if
  await vscode.commands.executeCommand('editor.fold', {
    levels: 1,
    direction: 'down',
    selectionLines: lines
  });
}

async function unfoldLines(lines) {
  if (!lines || !lines.length) return;
  await vscode.commands.executeCommand('editor.unfold', {
    levels: 1,
    direction: 'down',
    selectionLines: lines
  });
}

/** 关掉折叠时要展开的行。优先用这次会话折过的行，否则按当前死分支算。 */
function linesToReopen(editor) {
  const key = editor.document.uri.toString();
  const mine = gFoldState.get(editor);
  const prev = mine || gByUri.get(key);
  dropFoldEditor(editor);
  if (prev) {
    const lines = (prev.inactive || []).slice();
    prev.inactive = [];
    prev.stamp = '';
    if (gByUri.get(key) === prev) gByUri.delete(key);
    if (lines.length) return lines;
  }
  try {
    const root = resolveWorkspaceRoot();
    const env = root && loadMacroEnv(root);
    if (!env || !env.ready) return [];
    const branches = cachedBranches(editor.document, env.macros, env.key);
    return selectFoldTargets(branches).inactive;
  } catch (_) {
    return [];
  }
}

/** 等待编辑器稳定后应用折叠，旧任务、文档变更或宏变化时放弃本次结果。 */
async function applyFoldsToEditor(editor, reason) {
  if (!cfgEnabled()) {
    if (editor && editor === vscode.window.activeTextEditor) {
      if (isCppLikeDoc(editor.document)) {
        const lines = linesToReopen(editor);
        if (lines.length) {
          try { await unfoldLines(lines); } catch (_) { /* ignore */ }
        }
      }
      updateStatusBar(0);
    }
    return true;
  }
  if (!editor || !isCppLikeDoc(editor.document)) {
    if (editor && editor === vscode.window.activeTextEditor) updateStatusBar(0);
    return false;
  }
  // editor.fold 只作用于当前编辑器。对其他可见编辑器下折会把别人的行号折进当前文件。
  if (editor !== vscode.window.activeTextEditor) return true;
  const sequence = ++gApplySequence;
  const root = resolveWorkspaceRoot();
  if (!root) return false;
  const env = loadMacroEnv(root);
  if (!env.ready) return false;

  const doc = editor.document;
  const docVersion = doc.version;
  const branches = cachedBranches(doc, env.macros, env.key);
  const { inactive } = selectFoldTargets(branches);

  const key = doc.uri.toString();
  let prev = gFoldState.get(editor);
  if (!prev) {
    const saved = gByUri.get(key);
    if (saved && !siblingFolded(editor)) {
      prev = saved;
      gFoldState.set(editor, saved);
      trackFoldEditor(editor);
    }
  }
  const stamp = inactive.join(',');
  // 这个编辑器的行号没变就不再下折。另一份编辑器不沿用这一份的戳。
  if (prev && prev.stamp === stamp && reason !== 'force') {
    updateStatusBar(inactive.length);
    return true;
  }

  fireFoldingChanged();
  await new Promise((r) => setTimeout(r, reason === 'init' || reason === 'open' ? 120 : 40));
  if (sequence !== gApplySequence) return true;
  if (vscode.window.activeTextEditor !== editor) return true;
  if (doc.version !== docVersion) {
    scheduleApplyVisible('edit');
    return true;
  }
  const latest = loadMacroEnv(root);
  if (!latest.ready || latest.key !== env.key) {
    scheduleApplyVisible('macros');
    return true;
  }

  const delta = foldDelta(prev && prev.inactive, inactive, reason === 'force');
  if (delta.reopen.length) {
    try { await unfoldLines(delta.reopen); } catch (_) { /* ignore */ }
  }
  if (delta.toFold.length) {
    try { await foldLines(delta.toFold); } catch (_) { /* ignore */ }
  }
  const state = { inactive: inactive.slice(), stamp: stamp };
  gFoldState.set(editor, state);
  gByUri.set(key, state);
  trackFoldEditor(editor);
  updateStatusBar(inactive.length);
  return true;
}

function updateStatusBar(count) {
  gFoldCount = typeof count === 'number' ? count : 0;
  if (gFoldListener) gFoldListener();
}

function foldBadge() {
  if (!cfgEnabled()) return { text: '$(fold) off', tip: '未激活 #if 折叠已关闭' };
  return { text: '$(fold) ' + gFoldCount, tip: '未激活 #if 已折 ' + gFoldCount };
}

function onFoldStatus(fn) {
  gFoldListener = fn;
}

/** 防抖安排当前编辑器重折，并让此前尚未完成的异步折叠失效。 */
function scheduleApplyVisible(reason) {
  if (gApplyTimer) clearTimeout(gApplyTimer);
  gApplySequence += 1;
  const delay = reason === 'force' ? 50 : (reason === 'init' ? 400 : 250);
  gApplyTimer = setTimeout(() => {
    gApplyTimer = null;
    void (async () => {
      const ed = vscode.window.activeTextEditor;
      let anyPending = false;
      if (ed) {
        try {
          const ok = await applyFoldsToEditor(ed, reason);
          if (!ok && isCppLikeDoc(ed.document)) anyPending = true;
        } catch (_) { /* ignore */ }
      }
      // 启动时宏表可能还没就绪；只按失败次数重试，不再无条件晚折两遍
      if (anyPending && (reason === 'init' || reason === 'retry' || reason === 'open' || reason === 'macros')
        && gPendingRetry < MAX_PENDING_RETRY) {
        gPendingRetry += 1;
        setTimeout(() => scheduleApplyVisible('retry'), FOLD_PENDING_RETRY_MS);
      } else if (!anyPending) {
        gPendingRetry = 0;
      }
    })();
  }, delay);
}

function invalidateEnvCache() {
  invalidateMacroTable();
  clearFoldCache();
  fireFoldingChanged();
}

/**
 * @param {vscode.ExtensionContext} context
 * @param {{ commandPrefix?: string }} [options]
 */
function activate(context, options) {
  options = options || {};
  gCommandPrefix = String(options.commandPrefix || 'zkz-code');
  gFoldingChangeEmitter = new vscode.EventEmitter();
  context.subscriptions.push(gFoldingChangeEmitter);

  updateStatusBar(0);

  const provider = {
    onDidChange: gFoldingChangeEmitter.event,
    provideFoldingRanges(document) {
      return provideFoldingRanges(document);
    }
  };
  context.subscriptions.push(vscode.languages.registerFoldingRangeProvider(
    [
      { language: 'c', pattern: '**/*.{c,C}' },
      { language: 'cpp', pattern: '**/*.{cpp,cc,cxx,CPP,CC,CXX}' },
      { language: 'cuda-cpp', pattern: '**/*.{c,cpp,cc,cxx}' }
    ],
    provider
  ));

  const wrap = (fn) => async (...args) => {
    try { await fn(...args); }
    catch (e) {
      void loadShared('notice').showFailure(String(e && e.message ? e.message : e));
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(command('refreshIfdefFolds'), wrap(async () => {
      invalidateEnvCache();
      scheduleApplyVisible('force');
    })),
    vscode.commands.registerCommand(command('toggleIfdefFolds'), wrap(toggleIfdefFold))
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      if (!ed) return;
      void applyFoldsToEditor(ed, 'active');
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!isCppLikeDoc(doc)) return;
      scheduleApplyVisible('open');
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!e || !e.document || e.document.uri.scheme !== 'file') return;
      shiftFoldState(e.document, e.contentChanges);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!doc || !doc.uri) return;
      const uri = doc.uri.toString();
      gByUri.delete(uri);
      for (let i = gFoldEditors.length - 1; i >= 0; i--) {
        const editor = gFoldEditors[i];
        if (editor.document && editor.document.uri.toString() === uri) dropFoldEditor(editor);
      }
    }),
    {
      dispose: () => {
        if (gApplyTimer) clearTimeout(gApplyTimer);
        gApplyTimer = null;
        gApplySequence += 1;
        gPendingRetry = 0;
        gByUri.clear();
        gFoldEditors.length = 0;
        gFoldListener = null;
      }
    }
  );

  watchSettingsFile(context);
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => watchSettingsFile(context)));

  // 会话恢复的已打开编辑器：宏表稍后才齐，失败走 anyPending 重试
  setTimeout(() => scheduleApplyVisible('init'), FOLD_INIT_DELAY_MS);
}

function watchSettingsFile(context) {
  if (gSettingsWatch) {
    gSettingsWatch.dispose();
    gSettingsWatch = null;
  }
  const root = repoRoot();
  if (!root) return;
  try { loadShared('zkz_settings').ensure(root); } catch (_) { /* ignore */ }
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(path.join(root, '.zkz'), 'settings.jsonc')
  );
  const onChange = () => {
    clearFoldCache();
    fireFoldingChanged();
    updateStatusBar(0);
    scheduleApplyVisible('settings');
  };
  gSettingsWatch = vscode.Disposable.from(
    watcher,
    watcher.onDidChange(onChange),
    watcher.onDidCreate(onChange),
    watcher.onDidDelete(onChange)
  );
  context.subscriptions.push(gSettingsWatch);
}

function foldToggleLabel() {
  return cfgEnabled() ? '关闭折叠' : '打开折叠';
}

/** 写入 code.ifdefFold.enabled。设置文件变化后由监视器重折或展开。 */
async function toggleIfdefFold() {
  const root = repoRoot();
  if (!root) throw new Error('Open a workspace first');
  loadShared('zkz_settings').set(root, 'code', 'ifdefFold.enabled', !cfgEnabled());
}

function onMacrosChanged() {
  // 宏表已由 status 更新。只折新死的行，只展开不再死的行。
  clearFoldCache();
  fireFoldingChanged();
  scheduleApplyVisible('macros');
}

module.exports = {
  activate,
  onMacrosChanged,
  collectPpBranches,
  loadMacroEnv,
  applyFoldsToEditor,
  selectFoldTargets,
  foldDelta,
  shiftFoldLines,
  foldBadge,
  foldToggleLabel,
  onFoldStatus
};
