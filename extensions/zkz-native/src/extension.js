'use strict';

const vscode = require('vscode');
const path = require('path');
const loadShared = require('./load_shared');
const { isInstalled, verifyGitConfig, isLocalInstalled, applyLocalSwitch } = require('./git_config');
const { verifyHooks } = require('./hooks');
const { refresh, silentRefresh, tableDrift, applyFilterSwitch } = require('./bootstrap');
const commands = require('./commands');
const statusBar = require('./status_bar');
const { withLock } = require('./lock');
const { startHeadWatch } = require('./head_watch');
const { applySkipWorktree, stopLocalWatch } = require('./local_filter');
const { currentBranch } = require('./git_exec');
const { acquireProjectOperation } = loadShared('project_operation');

function tryRepo(filePath) {
  try { return commands.resolveRepo(filePath); } catch (_) { return ''; }
}

function headLabel(repo, to) {
  let branch = '';
  try { branch = currentBranch(repo); } catch (_) { branch = ''; }
  if (branch && branch !== 'HEAD') return branch;
  return String(to || '').slice(0, 8) || '分离头';
}

function warnActivate(step, e) {
  const msg = 'zkz-native ' + step + ' 失败: ' + String(e && e.message ? e.message : e);
  void loadShared('notice').showFailure(msg);
  try {
    if (!warnActivate._ch) warnActivate._ch = vscode.window.createOutputChannel('zkz Native');
    warnActivate._ch.appendLine(msg);
  } catch (_2) { /* ignore */ }
}

function activate(context) {
  const extensionRoot = context.extensionPath;
  const bar = statusBar.create(context, { defer: !!tryRepo() });
  let headSub = null;
  let watchedRepo = '';

  const stopHeadWatch = () => {
    if (!headSub) return;
    try { headSub.dispose(); } catch (_) { /* ignore */ }
    headSub = null;
  };

  const startWatch = (repo) => {
    if (!repo || (!isInstalled(repo) && !isLocalInstalled(repo))) return;
    if (headSub && watchedRepo === repo) return;
    stopHeadWatch();
    watchedRepo = repo;
    headSub = startHeadWatch(null, repo, async ({ from, to, branchChanged }) => {
      let lease;
      try { lease = await acquireProjectOperation(repo, { purpose: 'zkz-native:head-change' }); }
      catch (e) { warnActivate('切换操作', e); return; }
      try {
        if (branchChanged && isInstalled(repo)) {
          const where = headLabel(repo, to);
          try {
            const r = await vscode.window.withProgress({
              location: vscode.ProgressLocation.Notification,
              title: '已切换到 ' + where + '，正在刷新编码表',
              cancellable: false
            }, () => withLock(repo, () => silentRefresh(repo, { from: from, to: to })));
            if (r && r.errors && r.errors.length) warnActivate('刷新编码表', r.errors.join('; '));
          } catch (e) {
            warnActivate('刷新编码表', e);
          }
        }
        if (isLocalInstalled(repo)) {
          try { applySkipWorktree(repo); }
          catch (e) { warnActivate('本地配置', e); }
        }
      } finally {
        lease.release();
      }
      try { bar.refresh(); } catch (_) { /* ignore */ }
    });
  };

  let settingsWatch = [];
  const watchLocal = (repo) => {
    if (!repo) return;
    try { stopLocalWatch(repo); } catch (_) { /* 旧监视停不掉不影响开关 */ }
  };
  const watchSettings = (repo) => {
    settingsWatch.forEach((d) => { try { d.dispose(); } catch (_) { /* ignore */ } });
    settingsWatch = [];
    if (!repo) return;
    try {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.join(repo, '.zkz'), 'settings.jsonc'));
      const kick = () => {
        void (async () => {
          const lease = await acquireProjectOperation(repo, { purpose: 'zkz-native:settings-sync' });
          try {
            await withLock(repo, async () => {
              try { await applyFilterSwitch(repo, extensionRoot); }
              catch (e) { warnActivate('过滤器', e); }
              try { applyLocalSwitch(repo, extensionRoot); }
              catch (e) { warnActivate('本地配置', e); }
              try { bar.refresh(); } catch (_) { /* ignore */ }
            });
          } finally { lease.release(); }
        })().catch((e) => warnActivate('同步设置', e));
      };
      settingsWatch.push(w, w.onDidChange(kick), w.onDidCreate(kick));
    } catch (_) { /* ignore */ }
  };

  const syncWatch = async (verify, filePath) => {
    const repo = tryRepo(filePath);
    if (repo) {
      try {
        const lease = await acquireProjectOperation(repo, { purpose: 'zkz-native:settings-sync' });
        try {
          await withLock(repo, async () => {
            try { await applyFilterSwitch(repo, extensionRoot); } catch (e) { warnActivate('过滤器', e); }
            try { applyLocalSwitch(repo, extensionRoot); } catch (e) { warnActivate('本地配置', e); }
          });
        } finally { lease.release(); }
      } catch (e) { warnActivate('过滤器', e); }
    }
    watchSettings(repo);
    watchLocal(repo);
    const installed = !!(repo && isInstalled(repo));
    const localOn = !!(repo && isLocalInstalled(repo));
    if (installed || localOn) {
      startWatch(repo);
      if (verify && (installed || localOn)) {
        try { verifyHooks(repo, extensionRoot); } catch (e) { warnActivate('verifyHooks', e); }
      }
      if (installed && verify) {
        try { verifyGitConfig(repo, extensionRoot); } catch (e) { warnActivate('verifyGitConfig', e); }
        let drift = false;
        try { drift = tableDrift(repo); } catch (e) { warnActivate('encodingTable', e); }
        if (drift) {
          void withLock(repo, () => refresh(repo, extensionRoot))
            .then(() => bar.refresh())
            .catch((e) => warnActivate('refreshTable', e));
        }
      }
    } else {
      stopHeadWatch();
      watchedRepo = '';
    }
    try { bar.refresh(); } catch (_) { /* ignore */ }
    void vscode.commands.executeCommand('setContext', 'zkzNative.enabled', installed);
    void syncGitShim(extensionRoot);
  };

  commands.register(context, extensionRoot, {
    onStatus: () => bar.refresh(),
    onFlash: (text) => bar.flash(text),
    onActive: (on) => {
      const repo = tryRepo();
      if (on || (repo && isLocalInstalled(repo))) startWatch(repo);
      else {
        stopHeadWatch();
        watchedRepo = '';
      }
      try { bar.refresh(); } catch (_) { /* ignore */ }
    },
    onLocal: () => {
      const repo = tryRepo();
      watchLocal(repo);
      if (repo && (isInstalled(repo) || isLocalInstalled(repo))) startWatch(repo);
      else {
        stopHeadWatch();
        watchedRepo = '';
      }
      void syncGitShim(extensionRoot);
    }
  });

  context.subscriptions.push(
    { dispose: stopHeadWatch },
    { dispose: () => { settingsWatch.forEach((d) => { try { d.dispose(); } catch (_) { /* ignore */ } }); } },
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      syncWatch(true).catch((e) => warnActivate('同步设置', e));
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      const uri = ed && ed.document && ed.document.uri;
      if (!uri || uri.scheme !== 'file') return;
      if (tryRepo(uri.fsPath) === watchedRepo) return;
      syncWatch(true, uri.fsPath).catch((e) => warnActivate('同步设置', e));
    })
  );

  setImmediate(() => {
    syncWatch(true).catch((e) => {
      warnActivate('init', e);
      try { bar.refresh(); } catch (_) { /* ignore */ }
    });
  });
  loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: 'zkz-native',
    tools: [
      {
        name: 'zkz_native_status',
        description: '只读返回结构化 native 状态：编码表、编码不一致、往返失败、丢字符、提交/握手拒绝、库告警、本地恢复、Git/工程锁和编烧树差异，并带 revision。',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'zkz_preflight',
        description: '一次只读汇总 Git 改动文件、native 编辑安全、代码上下文和 Keil 构建状态，并给出下一步动作。',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_native_file_status',
        description: '只读判断一个文件能否安全编辑和正常提交：过滤器覆盖、原编码、库/本地配置保护、UTF-8、往返模拟、不可表示字符和提交可见性。',
        inputSchema: { type: 'object', properties: { file: { type: 'string', description: '仓库内绝对路径或相对路径' } }, required: ['file'] }
      },
      {
        name: 'zkz_native_check_files',
        description: '只读模拟一组文件的 clean/smudge 往返，报告无法编码字符、U+FFFD 丢失、BOM/换行变化、表更新和本地配置提交影响。detail=summary 时只列出需关注的文件并在 omittedFiles 返回省略数量。不暂存。',
        inputSchema: {
          type: 'object',
          properties: {
            files: { type: 'array', minItems: 1, items: { type: 'string' } },
            detail: { type: 'string', enum: ['full', 'summary'], description: '默认 full；summary 只返回异常或有提示的文件' }
          },
          required: ['files']
        }
      },
      {
        name: 'zkz_native_sync_status',
        description: '只读比较真源、编码表、HEAD 和 .zkz/keil-native，返回缺失、过期文件、编码变化和库链接差异。不执行同步。',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'zkz_refresh_encoding_table',
        description: '在共享工程锁内按当前提交重算编码表，Git 正在操作时拒绝。返回 JSON。过滤器未启用时会失败；不编译。',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'zkz_sync_keil_tree',
        description: '在共享工程锁内把真源同步到 .zkz/keil-native，返回写入、跳过、删除、链接、库告警和缓存命中 JSON。不编译，不烧录。',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'zkz_native_recovery_status',
        description: '只读返回 .zkz/local 和 shim 快照中尚未恢复的文件、孤儿副本及是否可恢复。',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'zkz_native_recover_local',
        description: '在共享工程锁内尝试恢复未完成的本地配置快照。无法放回的文件继续保留并返回剩余状态。',
        inputSchema: { type: 'object', properties: {} }
      }
    ],
    invoke: invokeAgentTool
  });
}

/** 根据第一个文件参数选择仓库，相对路径按当前工作区解析。 */
function auditRepo(args) {
  let hint = args && (args.file || (Array.isArray(args.files) && args.files[0]));
  if (hint && !path.isAbsolute(String(hint))) hint = path.resolve(commands.resolveRepo(), String(hint));
  return commands.resolveRepo(hint || '');
}

/** 把公共命令返回值统一成对象，返回 null 表示无效。扩展宿主调用。 */
function commandObject(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) { return null; }
}

/** 汇总三扩展状态，返回改动前预检 JSON。扩展宿主调用。 */
async function preflightTool() {
  const audit = require('./agent_audit');
  const root = commands.resolveRepo();
  const changed = audit.changedFiles(root);
  const sourceFiles = (changed.sourceFiles || []).slice(0, 50);
  const nativeCheck = sourceFiles.length
    ? audit.checkFiles(root, sourceFiles, { detail: 'summary' })
    : { ok: true, summary: { files: 0, blocking: 0, warnings: 0, lossless: 0, safeToEdit: 0,
      localOnly: 0, needsRestage: 0 }, blockingFiles: [], warnings: [], files: [], omittedFiles: 0 };
  let code = null;
  try { code = commandObject(await vscode.commands.executeCommand('zkz-code.agentContext', {})); }
  catch (e) { code = { available: false, error: String(e && e.message ? e.message : e) }; }
  let keil = null;
  try { keil = commandObject(await vscode.commands.executeCommand('zkz-keil.agentStatus', { includeFlash: false })); }
  catch (e) { keil = { available: false, error: String(e && e.message ? e.message : e) }; }
  return audit.preflightView(root, changed, nativeCheck, code, keil);
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name, args) {
  const repo = auditRepo(args);
  const audit = require('./agent_audit');
  if (name === 'zkz_native_status') return JSON.stringify(await audit.nativeStatus(repo));
  if (name === 'zkz_preflight') return JSON.stringify(await preflightTool());
  if (name === 'zkz_native_file_status') return JSON.stringify(audit.fileStatus(repo, args && args.file));
  if (name === 'zkz_native_check_files') return JSON.stringify(audit.checkFiles(repo, args && args.files, { detail: args && args.detail }));
  if (name === 'zkz_native_sync_status') return JSON.stringify(audit.syncStatus(repo));
  if (name === 'zkz_refresh_encoding_table') {
    const result = await vscode.commands.executeCommand('zkz-native.refreshTable');
    return JSON.stringify({ schema: 1, refreshed: true, result: result });
  }
  if (name === 'zkz_sync_keil_tree') {
    const result = await vscode.commands.executeCommand('zkz-native.syncKeilTree');
    return JSON.stringify(Object.assign({ schema: 1, synced: true }, result || {}));
  }
  if (name === 'zkz_native_recovery_status') return JSON.stringify(audit.recoveryStatus(repo));
  if (name === 'zkz_native_recover_local') {
    const result = await vscode.commands.executeCommand('zkz-native.recoverLocal');
    return JSON.stringify(Object.assign({ schema: 1, attempted: true }, result || {}));
  }
  throw new Error('未知工具 ' + name);
}

function deactivate() {
  void vscode.commands.executeCommand('setContext', 'zkzNative.enabled', false);
}

function anyLocalOn() {
  const { findRepoRoot } = require('./paths');
  const folders = vscode.workspace.workspaceFolders || [];
  for (let i = 0; i < folders.length; i++) {
    try {
      const repo = findRepoRoot(folders[i].uri.fsPath);
      if (repo && isLocalInstalled(repo)) return true;
    } catch (_) { /* 这个目录不是仓库 */ }
  }
  return false;
}

function pathList(value) {
  return String(value || '').split(';').map((s) => s.trim()).filter(Boolean);
}

function samePath(a, b) {
  try { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); }
  catch (_) { return false; }
}

// git.path 只能写用户设置。本地配置开着，或用户设置里已经是替身时，改成当前扩展的 exe。
// 关掉本地配置不改回。重新加载也会走退出，分不出卸载，所以退出时不恢复。
async function syncGitShim(extensionRoot) {
  const { ensureGitShim, shimExePath, isShimGitExe, isShimBin } = require('./git_shim');
  const exe = shimExePath(extensionRoot);
  const gitCfg = vscode.workspace.getConfiguration('git');
  const gitInspect = gitCfg.inspect('path');
  const raw = gitInspect && gitInspect.globalValue;
  const cur = Array.isArray(raw) ? (raw[0] || '') : (raw || '');
  const keep = anyLocalOn() || isShimGitExe(cur);
  if (!keep) return;
  try { ensureGitShim(extensionRoot); }
  catch (e) {
    warnActivate('git shim', e);
    return;
  }
  if (!samePath(String(cur), exe)) {
    try { await gitCfg.update('path', exe, vscode.ConfigurationTarget.Global); }
    catch (e) { warnActivate('git.path', e); }
  }
  const term = vscode.workspace.getConfiguration('terminal.integrated');
  const inspected = term.inspect('env.windows');
  const env = Object.assign({}, (inspected && inspected.globalValue) || {});
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const bin = path.dirname(exe);
  const left = pathList(env[key]).filter((p) => !isShimBin(p));
  // 只写替身目录会盖掉终端原有的 PATH。没有别的值时接到 ${env:PATH} 后面。
  const next = (!left.length || (left.length === 1 && left[0] === '${env:PATH}'))
    ? (bin + ';${env:PATH}')
    : (bin + ';' + left.join(';'));
  if (env[key] === next) return;
  env[key] = next;
  try { await term.update('env.windows', env, vscode.ConfigurationTarget.Global); }
  catch (e) { warnActivate('终端 PATH', e); }
}

module.exports = { activate, deactivate, preflightTool };
