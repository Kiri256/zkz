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
const gitWorkspace = loadShared('git_workspace');
const workspaceModel = loadShared('workspace_model');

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
  const msg = 'yt-native ' + step + ' 失败: ' + String(e && e.message ? e.message : e);
  void loadShared('notice').showFailure(msg);
  try {
    if (!warnActivate._ch) warnActivate._ch = vscode.window.createOutputChannel('yt Native');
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
      try { lease = await acquireProjectOperation(repo, { purpose: 'yt-native:head-change' }); }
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
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.join(repo, '.yt'), 'settings.jsonc'));
      const kick = () => {
        void (async () => {
          const lease = await acquireProjectOperation(repo, { purpose: 'yt-native:settings-sync' });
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
        const lease = await acquireProjectOperation(repo, { purpose: 'yt-native:settings-sync' });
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
    const repositories = repo ? gitWorkspace.workspaceRepositories(repo) : [];
    if (installed || localOn) {
      startWatch(repo);
      if (verify && (installed || localOn)) {
        for (const root of repositories) {
          if (!isInstalled(root) && !isLocalInstalled(root)) continue;
          try { verifyHooks(root, extensionRoot); } catch (e) { warnActivate('verifyHooks', e); }
        }
      }
      if (installed && verify) {
        let drift = false;
        for (const root of repositories) {
          if (!isInstalled(root)) continue;
          try { verifyGitConfig(root, extensionRoot); } catch (e) { warnActivate('verifyGitConfig', e); }
          try { if (tableDrift(root)) drift = true; } catch (e) { warnActivate('encodingTable', e); }
        }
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
    void vscode.commands.executeCommand('setContext', 'ytNative.enabled', installed);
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
    name: 'yt-native',
    tools: [
      {
        name: 'yt_native_status',
        description: '只读返回 native 状态摘要：过滤器、编码表、问题计数、子模块和编烧树状态，并带 revision；detail=full 返回完整问题清单。',
        inputSchema: {
          type: 'object',
          properties: { detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary' } }
        }
      },
      {
        name: 'yt_preflight',
        description: '统一只读任务入口。按 stage 返回修改前安全结论与影响候选、修改后刷新和构建建议、交付前子模块与产物一致性、出错时的组件归属证据；每条建议带工具、参数、证据和工作区修订。',
        inputSchema: {
          type: 'object',
          properties: {
            stage: { type: 'string', enum: ['before-edit', 'after-edit', 'pre-delivery', 'diagnose'], description: '任务阶段，默认 before-edit' },
            file: { type: 'string', description: '本次准备修改的仓库内文件' },
            component: { type: 'string', description: '问题所属子模块完整路径' },
            error: { type: 'string', description: 'diagnose 阶段的错误文本' },
            detail: { type: 'string', enum: ['summary', 'full'], description: 'summary 保留结论，full 增加四类子修订' }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_native_check_files',
        description: '只读检查文件的编码安全。传 file 时返回原单文件状态和提交判断；传 files 时模拟一组文件的 clean/smudge 往返并返回批量汇总。默认 summary 最多展开 20 个需关注文件和 40 条告警，detail=full 返回完整模拟数据。不暂存。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: '单文件绝对路径或仓库内相对路径；与 files 二选一' },
            files: { type: 'array', minItems: 1, items: { type: 'string' } },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary' }
          },
          anyOf: [{ required: ['file'] }, { required: ['files'] }]
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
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
async function preflightTool(args) {
  const input = args && typeof args === 'object' ? args : {};
  const audit = require('./agent_audit');
  const root = auditRepo(input);
  const stages = ['before-edit', 'after-edit', 'pre-delivery', 'diagnose'];
  const stage = String(input.stage || 'before-edit');
  if (stages.indexOf(stage) < 0) {
    throw Object.assign(new Error('stage 只能是 before-edit、after-edit、pre-delivery 或 diagnose'), { code: 'YT_INVALID_ARGUMENT' });
  }
  const normalized = Object.assign({}, input, { stage: stage });
  return workspaceModel.cachedWorkspaceResult(root, 'yt_preflight', normalized, async (snapshot) => {
    const changed = audit.changedFiles(root);
    const requested = input.file
      ? path.resolve(root, String(input.file)).replace(/\\/g, '/') : '';
    const sourceFiles = (changed.sourceFiles || []).slice(0, 50);
    const checkFiles = sourceFiles.slice();
    if (requested && /\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx)$/i.test(requested)) {
      const rel = path.relative(root, requested).replace(/\\/g, '/');
      if (checkFiles.indexOf(rel) < 0) checkFiles.push(rel);
    }
    const nativeCheck = checkFiles.length
      ? audit.checkFiles(root, checkFiles, { detail: 'summary' })
      : { ok: true, summary: { files: 0, blocking: 0, warnings: 0, lossless: 0, safeToEdit: 0,
        localOnly: 0, needsRestage: 0 }, blockingFiles: [], warnings: [], files: [], omittedFiles: 0 };
    let code = null;
    try { code = commandObject(await vscode.commands.executeCommand('yt-code.agentContext', { detail: 'summary' })); }
    catch (e) { code = { available: false, error: String(e && e.message ? e.message : e) }; }
    let keil = null;
    try { keil = commandObject(await vscode.commands.executeCommand('yt-keil.agentStatus', { includeFlash: false, detail: 'summary' })); }
    catch (e) { keil = { available: false, error: String(e && e.message ? e.message : e) }; }
    let model = { components: [], products: [] };
    try { model = gitWorkspace.componentModel(root); } catch (_) { /* 清单错误保留在交付问题中 */ }
    const affectedProducts = [];
    for (const product of model.products || []) {
      const productComponents = product.components || [];
      const changedInProduct = (changed.files || []).some((file) => productComponents.some((part) => file === part || file.indexOf(part + '/') === 0));
      if (changedInProduct || snapshot.git.branch && snapshot.git.branch === product.branch) affectedProducts.push(product.name);
    }
    let affectedUnits = [];
    const impactFile = requested ? path.relative(root, requested).replace(/\\/g, '/') : sourceFiles[0];
    if (impactFile) {
      try {
        const impact = commandObject(await vscode.commands.executeCommand('yt-code.agentImpact', {
          action: 'file', file: impactFile, checkDiagnostics: false, detail: 'summary', maxTranslationUnits: 64
        }));
        if (impact) {
          affectedUnits = impact.coverage && impact.coverage.discovery && impact.coverage.discovery.translationUnits
            || impact.units && impact.units.map((item) => item.file) || [];
        }
      } catch (_) { /* 影响检查不可用时保留文件证据 */ }
    }
    let delivery = null;
    if (stage === 'pre-delivery') {
      const issues = [];
      for (const item of snapshot.submodules.submodules || []) {
        if (!item.initialized) issues.push({ severity: 'error', path: item.path, code: 'missing-submodule' });
        else if (item.gitlink && item.head && item.gitlink !== item.head) issues.push({ severity: 'error', path: item.path, code: 'pin-mismatch' });
        if (item.dirty) issues.push({ severity: 'warning', path: item.path, code: 'dirty' });
      }
      for (const product of model.products || []) {
        for (const part of product.components || []) {
          const item = (snapshot.submodules.submodules || []).find((entry) => entry.path === part);
          if (!item || !item.initialized) issues.push({ severity: 'error', path: part, product: product.name, code: 'missing-product-component' });
        }
      }
      delivery = {
        ok: issues.length === 0,
        branch: snapshot.git.branch,
        head: snapshot.git.head,
        products: affectedProducts,
        submodules: (snapshot.submodules.submodules || []).map((item) => ({
          path: item.path, gitlink: item.gitlink, head: item.head, branch: item.branch,
          declaredBranch: item.declaredBranch, remote: item.remote || '', initialized: item.initialized, dirty: item.dirty
        })),
        issues: issues
      };
    }
    const component = input.component || (changed.files || []).map((file) => (snapshot.submodules.submodules || [])
      .find((item) => file === item.path || file.indexOf(item.path + '/') === 0)).find(Boolean)?.path || null;
    const result = audit.preflightView(root, changed, nativeCheck, code, keil, {
      stage: stage, file: requested ? path.relative(root, requested) : '', component: component,
      error: input.error || '', delivery: delivery, affectedProducts: affectedProducts, affectedUnits: affectedUnits,
      workspaceRevision: snapshot.workspaceRevision
    });
    result.generatedAt = new Date().toISOString();
    return result;
  }, { full: String(input.detail || '').toLowerCase() === 'full' });
}

function nativeStatusView(state, args) {
  if (String(args && args.detail || '').toLowerCase() === 'full') return state;
  const count = (value) => Array.isArray(value) ? value.length : 0;
  const keilSync = Object.assign({}, state.keilSync, {
    changedCount: count(state.keilSync && state.keilSync.changedFiles)
  });
  delete keilSync.changedFiles;
  return {
    schema: state.schema, readOnly: true, root: state.root, branch: state.branch, head: state.head,
    revision: state.revision, filter: state.filter, localConfig: state.localConfig,
    table: state.table, worktree: state.worktree,
    issues: {
      encodingMismatch: count(state.encodingMismatch), unstable: count(state.unstable),
      roundtripFailures: count(state.roundtripFailures), droppedCharacters: count(state.droppedCharacters),
      commitRejects: count(state.commitRejects), filterFailures: state.filterFailures,
      handshakeReject: state.handshakeReject ? {
        at: state.handshakeReject.at, pid: state.handshakeReject.pid
      } : null,
      libraryWarnings: count(state.libraryWarnings),
      localRecovery: {
        pending: !!(state.localRecovery && state.localRecovery.pending),
        snapshots: count(state.localRecovery && state.localRecovery.snapshots),
        keepFiles: count(state.localRecovery && state.localRecovery.keepFiles),
        orphanFiles: count(state.localRecovery && state.localRecovery.orphanFiles)
      }
    },
    submodules: {
      present: !!(state.submodules && state.submodules.present),
      count: count(state.submodules && state.submodules.items),
      items: (state.submodules && state.submodules.items || []).map((item) => ({
        path: item.path, gitlink: item.gitlink, head: item.head, initialized: item.initialized,
        dirty: item.dirty, state: item.state, native: item.native
      }))
    },
    keilSync: keilSync
  };
}

/** 压缩单文件审计结果，保留编辑决策和问题；完整模拟数据仅在 detail=full 时返回。 */
function fileStatusView(status, args) {
  if (String(args && args.detail || '').toLowerCase() === 'full') return status;
  return {
    rel: status.rel, path: status.path, repository: status.repository,
    exists: status.exists, tracked: status.tracked, source: status.source, library: status.library,
    localProtected: status.localProtected, skipWorktree: status.skipWorktree,
    filter: status.filter, encoding: status.encoding, edit: status.edit
  };
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name, args) {
  const repo = auditRepo(args);
  const audit = require('./agent_audit');
  const skipped = audit.toolSkip(repo);
  if (skipped) return JSON.stringify(skipped);
  if (name === 'yt_native_status') {
    const detail = String(args && args.detail || 'summary').toLowerCase();
    const value = await workspaceModel.cachedWorkspaceResult(repo, 'yt_native_status', args, async (snapshot) => {
      return nativeStatusView(await audit.nativeStatus(repo, snapshot), args);
    }, { full: detail === 'full' });
    return JSON.stringify(value);
  }
  if (name === 'yt_preflight') return JSON.stringify(await preflightTool(args));
  if (name === 'yt_native_check_files') {
    const hasFile = !!(args && args.file != null);
    const hasFiles = !!(args && args.files != null);
    if (hasFile && hasFiles) throw new Error('file 和 files 只能提供一种');
    if (hasFile) return JSON.stringify(fileStatusView(audit.fileStatus(repo, args.file), args));
    if (!hasFiles) throw new Error('yt_native_check_files 需要 file 或 files');
    if (!Array.isArray(args.files)) throw new Error('files 必须是字符串数组');
    return JSON.stringify(audit.checkFiles(repo, args.files, { detail: args.detail || 'summary' }));
  }
  throw new Error('未知工具 ' + name);
}

function deactivate() {
  void vscode.commands.executeCommand('setContext', 'ytNative.enabled', false);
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

module.exports = { activate, deactivate, preflightTool, invokeAgentTool };
