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
const agentJobs = loadShared('agent_jobs');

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
        name: 'zkz_change_plan',
        description: '只读分析 Git 改动、头文件影响、yt_version 宏变化、编码阻断和构建需求，返回有序检查与构建动作。',
        inputSchema: { type: 'object', properties: {
          maxHeaders: { type: 'integer', minimum: 1, maximum: 32, description: '最多分析多少个改动头文件，默认 6' },
          maxMacros: { type: 'integer', minimum: 1, maximum: 32, description: '最多分析多少个改动宏，默认 8' },
          maxBranchesPerMacro: { type: 'integer', minimum: 1, maximum: 1000, description: '每个宏最多返回多少变化分支，默认 50' }
        } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_job_status',
        description: '查询当前工程任意扩展的后台任务状态，完成时返回结果。',
        inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_job_cancel',
        description: '请求取消当前工程中的后台任务，返回当前状态。',
        inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
      },
      {
        name: 'zkz_job_list',
        description: '列出当前工程最近的后台任务，包括 code 和 Keil 任务。',
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_diagnostics',
        description: '聚合 clangd 当前检查与 Keil 上次构建诊断，按文件、行号和消息去重并保留多来源。',
        inputSchema: { type: 'object', properties: {
          files: { type: 'array', items: { type: 'string' }, description: '指定文件；省略时使用 Git 改动的源文件和头文件' },
          includeClangd: { type: 'boolean', description: '默认 true' },
          includeBuild: { type: 'boolean', description: '默认 true，读取上次 Keil 构建诊断' },
          maxFiles: { type: 'integer', minimum: 1, maximum: 32, description: '默认 8' }
        } },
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

/** 调用其他扩展的只读公共命令，失败时返回不可用对象。扩展宿主调用。 */
async function callPublic(name, args) {
  try {
    const value = commandObject(await vscode.commands.executeCommand(name, args || {}));
    return value || { available: false, error: name + ' 返回空结果' };
  } catch (e) {
    return { available: false, error: String(e && e.message ? e.message : e) };
  }
}

/** 生成统一改动计划，返回阻断、头文件和宏影响、检查和构建动作。扩展宿主调用。 */
async function changePlanTool(args) {
  const audit = require('./agent_audit');
  const preflight = await preflightTool();
  const root = preflight.root;
  const changed = Array.isArray(preflight.git && preflight.git.files) ? preflight.git.files : [];
  const groups = audit.classifyChangedFiles(changed);
  const maxHeaders = Math.max(1, Math.min(32, Number(args && args.maxHeaders) || 6));
  const maxMacros = Math.max(1, Math.min(32, Number(args && args.maxMacros) || 8));
  const maxBranches = Math.max(1, Math.min(1000, Number(args && args.maxBranchesPerMacro) || 50));
  const headerImpacts = [];
  for (const header of groups.headers.slice(0, maxHeaders)) {
    const result = await callPublic('zkz-code.agentImpact', {
      file: path.join(root, header.path), checkDiagnostics: false, maxTranslationUnits: 256
    });
    if (!result || result.available === false || result.state !== 'discovery-only') {
      headerImpacts.push({ file: header.path, available: false, error: result && result.error || '影响面发现失败' });
      continue;
    }
    const nextUnits = result.followup && result.followup.nextArgs
      ? result.followup.nextArgs.translationUnits || []
      : (result.units || []).map((item) => item.file);
    headerImpacts.push({
      file: header.path,
      available: true,
      complete: !!(result.coverage && result.coverage.complete),
      affectedUnits: result.followup && result.followup.nextArgs
        ? result.followup.nextArgs.translationUnits.length : nextUnits.length,
      modules: Object.keys(result.coverage && result.coverage.selection && result.coverage.selection.discoveredByModule || {}),
      unresolved: (result.coverage && result.coverage.discovery && result.coverage.discovery.unresolved || [])
        .map((item) => item.include),
      nextArgs: result.followup && result.followup.nextArgs
        ? result.followup.nextArgs : { file: header.path, checkDiagnostics: true }
    });
  }
  const macroChanges = [];
  let macroTotal = 0;
  if (groups.ytVersion.length) {
    const definitions = audit.changedMacroDefines(root, 'core/core_common/yt_version.h');
    macroTotal = definitions.length;
    for (const item of definitions.slice(0, maxMacros)) {
      if (item.newValue == null) {
        macroChanges.push(Object.assign({}, item, { available: false, manual: true, error: '宏被删除，需要人工确认替代值' }));
        continue;
      }
      const result = await callPublic('zkz-code.agentMacroImpact', {
        macro: item.macro, value: item.newValue, maxBranches: maxBranches
      });
      if (!result || result.available === false) {
        macroChanges.push(Object.assign({}, item, { available: false, error: result && result.error || '宏影响分析失败' }));
        continue;
      }
      macroChanges.push(Object.assign({}, item, {
        available: true, scannedFiles: result.scannedFiles, changedFiles: result.changedFiles,
        changedBranches: result.changedBranches, truncated: !!result.truncated
      }));
    }
  }
  let symbolImpact = { available: false, summary: { changedFiles: 0, functions: 0, affectedFiles: 0, errors: 0 }, functions: [] };
  if (groups.sources.length) {
    const value = await callPublic('zkz-code.agentSymbolImpact', {
      maxFiles: Math.min(4, groups.sources.length), maxFunctions: 8
    });
    symbolImpact = value && value.available !== false
      ? { available: true, summary: value.summary || {}, functions: value.functions || [],
        affectedFiles: value.affectedFiles || [], truncated: !!value.truncated, errors: value.errors || [] }
      : { available: false, summary: { changedFiles: 0, functions: 0, affectedFiles: 0, errors: 0 }, functions: [],
        error: value && value.error || '符号影响分析失败' };
  }
  const checks = [];
  if (preflight.code && preflight.code.compileCommands && preflight.code.compileCommands.current === false) {
    checks.push({ priority: 0, tool: 'zkz_refresh_compile_commands', args: {}, reason: '编译数据库落后于当前分支或配置' });
  }
  if (preflight.native && (preflight.native.blockingFiles.length || preflight.native.summary && preflight.native.summary.blocking > 0)) {
    checks.push({ priority: 1, tool: 'zkz_native_check_files', args: { files: groups.sources.map((item) => item.path), detail: 'full' },
      reason: '存在编码转换或库目录阻断' });
  }
  for (const source of groups.sources) {
    checks.push({ priority: 2, tool: 'zkz_check_cpp', args: { file: source.path }, reason: '检查已修改源文件的新增诊断' });
  }
  for (const header of headerImpacts) {
    if (!header.available) {
      checks.push({ priority: 2, tool: 'zkz_check_impact', args: { file: header.file, checkDiagnostics: false },
        reason: '影响面发现失败，需要重试: ' + header.error });
      continue;
    }
    checks.push({ priority: 2, tool: 'zkz_check_impact', args: header.nextArgs,
      reason: '检查改动头文件影响的 ' + header.affectedUnits + ' 个翻译单元' });
  }
  if (preflight.keil && preflight.keil.needsBuild === true) {
    checks.push({ priority: 3, tool: 'zkz_build', args: {}, reason: '源码、配置或产物相对上次构建已有变化' });
  }
  checks.sort((a, b) => a.priority - b.priority);
  const totalAffectedUnits = headerImpacts.reduce((total, item) => total + (item.affectedUnits || 0), 0);
  return {
    schema: 1,
    readOnly: true,
    root: root,
    generatedAt: new Date().toISOString(),
    revision: preflight.revision,
    changed: {
      total: changed.length,
      sources: groups.sources,
      headers: groups.headers,
      ytVersion: groups.ytVersion,
      other: groups.other,
      truncated: !!(preflight.git && preflight.git.truncated)
    },
    blocking: preflight.native ? {
      files: preflight.native.blockingFiles || [],
      summary: preflight.native.summary || null
    } : null,
    impact: {
      headers: headerImpacts,
      macroChanges: macroChanges,
      symbols: symbolImpact,
      totalAffectedUnits: totalAffectedUnits
    },
    build: {
      needed: preflight.keil && preflight.keil.needsBuild === true,
      busy: !!(preflight.keil && preflight.keil.busy),
      lastBuild: preflight.keil && preflight.keil.lastBuild || null,
      nativeIssue: preflight.keil && preflight.keil.nativeIssue || null
    },
    checks: checks,
    nextActions: checks.map((item) => ({ tool: item.tool, args: item.args, reason: item.reason })),
    limits: {
      headersScanned: Math.min(groups.headers.length, maxHeaders),
      headersOmitted: Math.max(0, groups.headers.length - maxHeaders),
      macrosScanned: macroChanges.length,
      macrosOmitted: Math.max(0, macroTotal - macroChanges.length)
    }
  };
}

/** 聚合 code 的 clangd 诊断和 Keil 构建诊断，返回去重后的统一列表。扩展宿主调用。 */
async function diagnosticsTool(args) {
  const audit = require('./agent_audit');
  const root = commands.resolveRepo();
  const includeClangd = !(args && args.includeClangd === false);
  const includeBuild = !(args && args.includeBuild === false);
  const maxFiles = Math.max(1, Math.min(32, Number(args && args.maxFiles) || 8));
  let files = [];
  if (args && Array.isArray(args.files)) files = args.files.map((item) => String(item));
  else {
    const changed = audit.changedFiles(root);
    const groups = audit.classifyChangedFiles(changed.files || []);
    files = groups.sources.concat(groups.headers).map((item) => item.path);
  }
  const requested = files.slice(0, maxFiles);
  const requestedSet = new Set(requested.map((item) => {
    const abs = path.isAbsolute(String(item)) ? path.resolve(String(item)) : path.resolve(root, String(item));
    return path.relative(root, abs).replace(/\\/g, '/').toLowerCase();
  }));
  const checked = [];
  const clangdDiagnostics = [];
  if (includeClangd) {
    for (const file of requested) {
      const result = await callPublic('zkz-code.agentCheckCpp', {
        file: file, detail: 'summary', minSeverity: 'all', maxDiagnostics: 200, showAll: true
      });
      const ok = result && result.available !== false && Array.isArray(result.diagnostics);
      if (ok) {
        for (const item of result.diagnostics) clangdDiagnostics.push(item);
      }
      checked.push({ file: file, available: !!ok, verified: !!(result && result.verified),
        state: result && result.state || '', diagnostics: ok ? result.diagnostics.length : 0,
        error: ok ? null : String(result && result.error || 'clangd 检查失败') });
    }
  }
  let build = { available: false, status: 'missing', diagnostics: 0 };
  let buildDiagnostics = [];
  if (includeBuild) {
    const value = await callPublic('zkz-keil.agentDiagnostics', {});
    build = {
      available: !!(value && value.available !== false),
      status: value && value.status || 'missing',
      action: value && value.action || '',
      finishedAt: value && value.finishedAt || null,
      verified: !!(value && value.verified),
      diagnostics: value && Array.isArray(value.diagnostics) ? value.diagnostics.length : 0,
      error: value && value.error || null
    };
    if (build.available) for (const item of value.diagnostics || []) buildDiagnostics.push(item);
  }
  if (requestedSet.size) {
    buildDiagnostics = buildDiagnostics.filter((item) => {
      const abs = path.isAbsolute(String(item.file || '')) ? path.resolve(String(item.file)) : path.resolve(root, String(item.file || ''));
      return requestedSet.has(path.relative(root, abs).replace(/\\/g, '/').toLowerCase());
    });
  }
  const merged = audit.mergeDiagnostics(root, [
    { source: 'clangd', diagnostics: clangdDiagnostics },
    { source: 'keil-build', diagnostics: buildDiagnostics }
  ]);
  return {
    schema: 1, readOnly: true, root: root, generatedAt: new Date().toISOString(),
    requestedFiles: files.length, filesChecked: requested.length,
    filesTruncated: files.length > requested.length,
    checked: checked, build: build, diagnostics: merged.diagnostics,
    summary: merged.summary, bySource: merged.bySource, duplicatesRemoved: merged.duplicatesRemoved
  };
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name, args) {
  const repo = auditRepo(args);
  const audit = require('./agent_audit');
  if (name === 'zkz_native_status') return JSON.stringify(await audit.nativeStatus(repo));
  if (name === 'zkz_preflight') return JSON.stringify(await preflightTool());
  if (name === 'zkz_change_plan') return JSON.stringify(await changePlanTool(args));
  if (name === 'zkz_diagnostics') return JSON.stringify(await diagnosticsTool(args));
  if (name === 'zkz_job_status') {
    const id = args && args.jobId != null ? String(args.jobId) : '';
    if (!id) throw new Error('缺少 jobId');
    return JSON.stringify(agentJobs.jobStatus(repo, id) || { schema: 1, jobId: id, status: 'missing' });
  }
  if (name === 'zkz_job_cancel') {
    const id = args && args.jobId != null ? String(args.jobId) : '';
    if (!id) throw new Error('缺少 jobId');
    return JSON.stringify(agentJobs.cancelJob(repo, id) || { schema: 1, jobId: id, status: 'missing' });
  }
  if (name === 'zkz_job_list') {
    return JSON.stringify({ schema: 1, jobs: agentJobs.listJobs(repo, args && args.limit) });
  }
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

module.exports = { activate, deactivate, preflightTool, changePlanTool, diagnosticsTool };
