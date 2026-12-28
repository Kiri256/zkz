'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { findGitRoot } = require('./git');
const { CONFIG_FILE, GITMODULES_FILE, matchesBranch, looksLikeToolboxRoot } = require('./config');
const { buildStatus } = require('./status');
const { prepareDevelopment, startDevelopment, prepareResume, resumeDevelopment, preparePin, pinVersion } = require('./actions');
const { checkFromStatus } = require('./reports');
const { formatEnvironment } = require('./format');
const { StatusTreeProvider } = require('./view');
const loadShared = require('./load_shared');
const { MCP_TOOLS, invokeMcpTool } = require('./mcp');
const { startGitRefreshBridge, ensureGitFsCacheDisabled } = require('./git_refresh_bridge');
const { startHeadWatch } = require('./head_watch');
const { reconcileSubmodules } = require('./reconcile');

const MCP_NAME = 'yt-gitmodules';

/** 把用户选择、树节点或组件名统一成组件名称；扩展宿主线程调用。 */
function componentNameFrom(arg) {
  if (typeof arg === 'string') return arg;
  if (arg && typeof arg.componentName === 'string') return arg.componentName;
  return '';
}

/** 判断工作区根目录是否具有产品仓特征，用于多根工作区自动识别。 */
function looksLikeProduct(root) {
  if (fs.existsSync(path.join(root, CONFIG_FILE))) return true;
  return fs.existsSync(path.join(root, GITMODULES_FILE));
}

/** 从配置或工作区中确定唯一产品仓，多候选时允许用户明确选择；扩展宿主线程调用。 */
async function resolveProductRoot(interactive) {
  const configured = String(
    vscode.workspace.getConfiguration('ytGitmodules').get('productRepository') || ''
  ).trim();
  if (configured) {
    const folders = vscode.workspace.workspaceFolders || [];
    const candidate = path.isAbsolute(configured)
      ? configured
      : (folders.length ? path.resolve(folders[0].uri.fsPath, configured) : path.resolve(configured));
    const root = await findGitRoot(candidate);
    if (!root) throw new Error('ytGitmodules.productRepository 不是 Git 产品仓: ' + candidate);
    return root;
  }
  const folders = vscode.workspace.workspaceFolders || [];
  const roots = [];
  for (const folder of folders) {
    const root = await findGitRoot(folder.uri.fsPath);
    if (root && !roots.some((item) => item.toLowerCase() === root.toLowerCase())) roots.push(root);
  }
  const productRoots = roots.filter((root) => !looksLikeToolboxRoot(root));
  const preferred = productRoots.filter(looksLikeProduct);
  if (preferred.length === 1) return preferred[0];
  if (productRoots.length === 1) return productRoots[0];
  if (!interactive) throw new Error('无法唯一识别产品仓，请打开产品仓或设置 ytGitmodules.productRepository');
  if (productRoots.length) {
    const picked = await vscode.window.showQuickPick(productRoots.map((root) => ({ label: path.basename(root), description: root, root })), {
      placeHolder: '选择产品仓（gitlink 所在仓库）'
    });
    if (!picked) return '';
    return picked.root;
  }
  const selected = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: '选择产品仓' });
  if (!selected || !selected.length) return '';
  const root = await findGitRoot(selected[0].fsPath);
  if (!root) throw new Error('所选目录不是 Git 产品仓: ' + selected[0].fsPath);
  return root;
}

/** 返回与产品仓匹配的现有状态快照，没有时返回 null。扩展宿主线程调用。 */
function currentStatus(provider, repoRoot) {
  return provider && provider.status && provider.status.productRoot
    && provider.status.productRoot.toLowerCase() === String(repoRoot || '').toLowerCase()
    ? provider.status : null;
}

/** 弹出组件选择器，优先复用现有状态快照并返回用户确认的组件名称；扩展宿主线程调用。 */
async function pickComponent(repoRoot, placeHolder, provider) {
  const status = currentStatus(provider, repoRoot) || await buildStatus(repoRoot);
  const picked = await vscode.window.showQuickPick(status.components.map((item) => ({
    label: item.name,
    description: item.path,
    detail: item.initialized ? '已初始化' : '缺少或尚未初始化',
    componentName: item.name
  })), { placeHolder: placeHolder || '选择子模块' });
  return picked ? picked.componentName : '';
}

/** 在通知进度中执行耗时 Git 操作，并把错误留给调用者展示；扩展宿主线程调用。 */
function withProgress(title, task) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, task);
}

/** 显示不需要用户操作的信息提示并在数秒后自动关闭。扩展宿主线程调用。 */
function showAutoNotice(message) {
  void loadShared('notice').showNotice(message, undefined, vscode);
}

let statusRefreshQueue = Promise.resolve();

/** 串行执行状态刷新，避免界面、MCP 和自动刷新并发争用 Git；扩展宿主线程异步调用。 */
function refreshStatus(provider, interactive, checkModeName) {
  const task = () => runStatusRefresh(provider, interactive, checkModeName);
  const run = statusRefreshQueue.then(task, task);
  statusRefreshQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** 执行一次状态重建并更新原生 TreeView，返回状态与检查报告或 null；扩展宿主线程异步调用。 */
async function runStatusRefresh(provider, interactive, checkModeName) {
  try {
    const repoRoot = await resolveProductRoot(!!interactive);
    if (!repoRoot) return null;
    const status = await buildStatus(repoRoot);
    const report = await checkFromStatus(repoRoot, status, { mode: checkModeName || 'delivery' });
    provider.setSnapshot(status, report, '');
    return { status, report };
  } catch (error) {
    provider.setSnapshot(null, null, error && error.message ? error.message : String(error));
    if (interactive) throw error;
    return null;
  }
}

/** 从状态快照读取组件绝对路径，避免在命令里重复解析配置。 */
async function componentContext(repoRoot, componentName, provider) {
  const status = currentStatus(provider, repoRoot) || await buildStatus(repoRoot);
  const component = status.components.find((item) => item.name === componentName);
  if (!component) throw new Error('未知子模块: ' + componentName);
  return { status, component };
}

/** 开始开发交互流程：选择子模块、获取远程、选择基础和输入新分支；扩展宿主线程调用。 */
async function startDevelopmentFlow(provider) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return null;
  const componentName = await pickComponent(repoRoot, '选择要开始开发的子模块', provider);
  if (!componentName) return null;
  const prepared = await withProgress('获取 ' + componentName + ' 的远程分支和标签', () => prepareDevelopment(repoRoot, componentName));
  if (!prepared.bases.length) throw new Error('没有找到符合组件规则的远程分支或标签');
  const base = await vscode.window.showQuickPick(prepared.bases.map((item) => ({
    label: item.label,
    description: item.type === 'branch' ? '分支' : '标签',
    detail: item.ref,
    base: item
  })), { placeHolder: '选择开发基础分支或标签；插件不会自动跟随它' });
  if (!base) return null;
  const branchRule = prepared.component.branchPattern
    ? '并符合模式 ' + prepared.component.branchPattern
    : prepared.component.branchPrefix ? '并以 ' + prepared.component.branchPrefix + ' 开头' : '';
  const branchName = await vscode.window.showInputBox({
    title: '新功能分支',
    prompt: '输入新的本地开发分支名' + branchRule,
    placeHolder: (prepared.component.branchPrefix || prepared.component.name) + '-feature',
    ignoreFocusOut: true,
    validateInput: (value) => {
      const text = String(value || '').trim();
      if (!text) return '请输入分支名';
      if (!matchesBranch(text, prepared.component)) return '分支不符合组件规则' + (branchRule ? '：' + branchRule : '');
      return '';
    }
  });
  if (!branchName) return null;
  const result = await withProgress('建立开发分支', () => startDevelopment({
    repoRoot, componentName, prepared, baseRef: base.base.ref, branchName: branchName.trim()
  }));
  await refreshStatus(provider, false);
  showAutoNotice('已建立分支 ' + result.branch + '，基于 ' + result.base.name + '；尚未推送或提交。');
  return result;
}

/** 选择本地或远端分支恢复开发，本地不存在时从远端自动创建本地跟踪分支；扩展宿主线程调用。 */
async function resumeBranchFlow(provider, arg) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return null;
  const componentName = componentNameFrom(arg) || await pickComponent(repoRoot, '选择要恢复开发分支的子模块', provider);
  if (!componentName) return null;
  const { component } = await componentContext(repoRoot, componentName, provider);
  if (!component.initialized) throw new Error('子模块缺少或尚未初始化: ' + component.path);
  const localBranches = component.repository.allBranches.filter((name) => matchesBranch(name, component));
  let prepared = null;
  let choices = localBranches.map((name) => ({
    label: name,
    description: component.repository.branch && component.repository.branch.name === name ? '当前分支' : '本地分支',
    branch: name,
    remote: false
  }));
  if (!choices.length) {
    prepared = await withProgress('获取 ' + componentName + ' 的远端开发分支', () => prepareResume(repoRoot, componentName));
    choices = prepared.localBranches.map((name) => ({
      label: name,
      description: component.repository.branch && component.repository.branch.name === name ? '当前分支' : '本地分支',
      branch: name,
      remote: false
    }));
    for (const name of prepared.remoteBranches) {
      choices.push({
        label: 'origin/' + name,
        description: '远端分支，选择后自动创建本地跟踪分支',
        branch: name,
        remote: true
      });
    }
    if (!choices.length) throw new Error('没有找到符合组件规则的本地或远端开发分支');
  }
  const hasRemoteChoices = choices.some((item) => item.remote);
  const picked = await vscode.window.showQuickPick(choices, {
    placeHolder: hasRemoteChoices ? '选择本地或远端开发分支（远端会自动创建本地分支）' : '选择要恢复的本地开发分支'
  });
  if (!picked) return null;
  const result = await resumeDevelopment({
    repoRoot, componentName, branchName: picked.branch,
    prepared: prepared || undefined
  });
  await refreshStatus(provider, false);
  const message = result.createdFromRemote
    ? '已从 ' + result.remoteRef + ' 创建并切换到本地分支 ' + result.branch + '。'
    : (result.changed ? '已恢复到分支 ' + result.branch + '。' : '当前已经位于分支 ' + result.branch + '。');
  showAutoNotice(message);
  return result;
}

/** 固定版本交互流程：获取远程、选择远端标签或输入提交并暂存 gitlink；扩展宿主线程调用。 */
async function pinVersionFlow(provider) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return null;
  const componentName = await pickComponent(repoRoot, '选择要固定版本的子模块', provider);
  if (!componentName) return null;
  const prepared = await withProgress('获取 ' + componentName + ' 的远程标签和提交引用', () => preparePin(repoRoot, componentName));
  const items = [
    { label: '输入远程提交号…', description: '固定一个已存在于 origin 的提交', detail: '不会选择最新版本', custom: true },
    ...prepared.tags.map((item) => ({ label: item.name, description: '远端标签', detail: item.ref, target: { type: 'tag', value: item.name } }))
  ];
  const picked = await vscode.window.showQuickPick(items, { placeHolder: '明确选择要固定的远端标签或提交' });
  if (!picked) return null;
  let target = picked.target;
  if (picked.custom) {
    const value = await vscode.window.showInputBox({
      title: '固定远程提交',
      prompt: '输入已推送到 origin 的完整或短提交号',
      ignoreFocusOut: true,
      validateInput: (input) => /^[0-9a-fA-F]{7,40}$/.test(String(input || '').trim()) ? '' : '请输入 7 到 40 位提交号'
    });
    if (!value) return null;
    target = { type: 'commit', value: value.trim() };
  }
  const result = await withProgress('更新子模块并暂存产品仓 gitlink', () => pinVersion({
    repoRoot, componentName, prepared, target
  }));
  await refreshStatus(provider, false);
  showAutoNotice('已固定 ' + result.component + ' 到 ' + result.commit.slice(0, 8) + '，并暂存产品仓 gitlink；尚未提交或推送。');
  return result;
}

/** 执行环境检查并把完整报告写入输出通道；扩展宿主线程调用。 */
async function checkEnvironmentFlow(provider, output) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return null;
  const picked = await vscode.window.showQuickPick([
    { label: '交付检查', description: '固定值不一致按错误处理', mode: 'delivery' },
    { label: '开发检查', description: '开发提交尚未固定时只作提示', mode: 'development' }
  ], { placeHolder: '选择检查模式' });
  if (!picked) return null;
  const result = await refreshStatus(provider, true, picked.mode);
  if (!result) return null;
  const report = result.report;
  output.clear();
  output.appendLine(formatEnvironment(report));
  output.show(true);
  const text = '检查完成：' + report.counts.error + ' 错误，' + report.counts.warning + ' 警告，' + report.counts.info + ' 提示。';
  if (report.counts.error) vscode.window.showErrorMessage(text);
  else if (report.counts.warning) vscode.window.showWarningMessage(text);
  else showAutoNotice(text);
  return report;
}

/** 打开组件的系统文件管理器，不在当前窗口切换根目录；扩展宿主线程调用。 */
async function openDirectory(arg, provider) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return;
  const name = componentNameFrom(arg) || await pickComponent(repoRoot, '选择要打开的子模块目录', provider);
  if (!name) return;
  const { component } = await componentContext(repoRoot, name, provider);
  if (!component.directoryExists) throw new Error('子模块目录不存在: ' + component.path);
  await vscode.env.openExternal(vscode.Uri.file(component.absolutePath));
}

/** 在子模块目录创建并显示终端，不自动执行 Git 命令；扩展宿主线程调用。 */
async function openTerminal(arg, provider) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return;
  const name = componentNameFrom(arg) || await pickComponent(repoRoot, '选择要打开终端的子模块', provider);
  if (!name) return;
  const { component } = await componentContext(repoRoot, name, provider);
  if (!component.initialized) throw new Error('子模块缺少或尚未初始化: ' + component.path);
  const terminal = vscode.window.createTerminal({ name: '子模块 ' + component.name, cwd: component.absolutePath });
  terminal.show();
}

/** 选择子模块内的改动文件并交给 VS Code 原生 Git 差异功能打开；扩展宿主线程调用。 */
async function openChanges(arg, provider) {
  const repoRoot = await resolveProductRoot(true);
  if (!repoRoot) return;
  const name = componentNameFrom(arg) || await pickComponent(repoRoot, '选择要查看差异的子模块', provider);
  if (!name) return;
  const freshStatus = await buildStatus(repoRoot);
  const component = freshStatus.components.find((item) => item.name === name);
  if (!component) throw new Error('未知子模块: ' + name);
  if (!component.initialized) throw new Error('子模块缺少或尚未初始化: ' + component.path);
  const files = component.repository.changes.files;
  if (!files.length) {
    showAutoNotice(component.name + ' 工作区没有未提交修改。');
    return null;
  }
  let picked;
  if (files.length === 1) picked = files[0];
  else {
    picked = await vscode.window.showQuickPick(files.map((file) => ({
      label: file.path,
      description: file.untracked ? '未跟踪' : (file.index + file.worktree).trim(),
      file
    })), { placeHolder: '选择要打开的差异文件' });
    if (!picked) return null;
    picked = picked.file;
  }
  const uri = vscode.Uri.file(path.resolve(component.absolutePath, picked.path));
  if (picked.untracked) {
    await vscode.commands.executeCommand('vscode.open', uri);
    return null;
  }
  const commands = await vscode.commands.getCommands(true);
  if (commands.includes('git.openChange')) {
    await vscode.commands.executeCommand('git.openChange', uri);
    return null;
  }
  try { await vscode.commands.executeCommand('workbench.view.scm'); } catch (_) { /* 原生视图不可用时保留提示 */ }
  vscode.window.showWarningMessage('当前编辑器没有可用的 Git 差异命令，请使用源代码管理视图。');
  return null;
}

/** 把命令异常统一显示为错误通知，并把返回值交给 VS Code；扩展宿主线程调用。 */
function guarded(handler) {
  return async (...args) => {
    try { return await handler(...args); }
    catch (error) {
      const message = error && error.message ? error.message : String(error);
      vscode.window.showErrorMessage('子模块：' + message);
      return null;
    }
  };
}

/** 为已识别的产品仓启动 MCP 服务并写入编辑器与 Codex 配置，返回桥接结果；扩展宿主线程异步调用。 */
async function startGitmodulesMcp(context, provider) {
  const repoRoot = await resolveProductRoot(false);
  if (!repoRoot) return null;
  const invoke = async (name, args) => {
    const currentRoot = await resolveProductRoot(false);
    if (!currentRoot) throw new Error('无法唯一识别产品仓');
    const result = await invokeMcpTool(name, args, currentRoot);
    let skipped = false;
    try { skipped = !!JSON.parse(result).skipped; } catch (_) { /* 非结构化结果按未跳过处理 */ }
    if (!skipped && (name === 'yt_gitmodules_start_development' || name === 'yt_gitmodules_pin_version'
      || name === 'yt_gitmodules_resume_branch')) {
      await refreshStatus(provider, false);
    }
    return result;
  };
  return loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: MCP_NAME,
    roots: [repoRoot],
    tools: MCP_TOOLS,
    invoke
  });
}

/** 激活子模块扩展，注册状态视图、流程命令和刷新事件；扩展宿主线程调用。 */
function activate(context) {
  ensureGitFsCacheDisabled();
  const provider = new StatusTreeProvider();
  const output = vscode.window.createOutputChannel('yt Gitmodules');
  const tree = vscode.window.createTreeView('ytGitmodules.status', { treeDataProvider: provider, showCollapseAll: true });
  context.subscriptions.push(provider, output, tree);
  let gitRefreshBridge = null;
  let gitRefreshGeneration = 0;
  /** 把内置 Git 刷新异常写入输出通道，不打断状态视图刷新。扩展宿主线程调用。 */
  const logRefreshError = (error) => {
    const message = error && error.message ? error.message : String(error);
    output.appendLine('[内置 Git 刷新] ' + message);
  };
  /** 根据当前产品仓创建或替换内置 Git 自动刷新桥，不阻塞扩展激活。扩展宿主线程异步调用。 */
  const syncGitRefreshBridge = async () => {
    const generation = ++gitRefreshGeneration;
    let repoRoot = '';
    try { repoRoot = await resolveProductRoot(false); }
    catch (_) { repoRoot = ''; }
    if (generation !== gitRefreshGeneration) return;
    if (gitRefreshBridge) {
      gitRefreshBridge.dispose();
      gitRefreshBridge = null;
    }
    if (!repoRoot || generation !== gitRefreshGeneration) return;
    try {
      const bridge = startGitRefreshBridge({
        vscode: vscode,
        productRoot: repoRoot,
        onRefresh: () => refreshStatus(provider, false),
        onError: logRefreshError
      });
      gitRefreshBridge = bridge;
      void bridge.ready.then(() => {
        if (gitRefreshBridge !== bridge) return null;
        return bridge.refreshNow(undefined, { skipState: true });
      }).catch(logRefreshError);
    } catch (error) {
      logRefreshError(error);
    }
  };
  /** 扩展停用时释放内置 Git 刷新桥和全部监视器。扩展宿主线程调用。 */
  const disposeGitRefreshBridge = () => {
    gitRefreshGeneration += 1;
    if (gitRefreshBridge) {
      gitRefreshBridge.dispose();
      gitRefreshBridge = null;
    }
  };
  context.subscriptions.push({ dispose: disposeGitRefreshBridge });
  let headWatch = null;
  let headWatchGeneration = 0;
  let reconcileQueue = Promise.resolve();
  /** 串行执行子模块对账，避免连续 HEAD 事件重复清理。扩展宿主线程异步调用。 */
  const runReconcile = (repoRoot, options) => {
    const task = () => reconcileSubmodules(Object.assign({ repoRoot: repoRoot }, options || {}));
    const run = reconcileQueue.then(task, task);
    reconcileQueue = run.then(() => undefined, () => undefined);
    return run;
  };
  /** 执行子模块对账并刷新状态树和内置 Git，返回对账结果；扩展宿主线程异步调用。 */
  const handleReconcile = async (repoRoot, options, manual) => {
    let result = null;
    try { result = await runReconcile(repoRoot, options); }
    catch (error) {
      if (manual) throw error;
      logRefreshError(error);
      return null;
    }
    if (!result) return null;
    const removedCount = result.removed.filter((item) => item.status === 'removed').length;
    const updatedCount = result.updated.filter((item) => item.status === 'updated').length;
    const issues = result.errors.length + result.preserved.length;
    if (issues) {
      output.appendLine('[子模块同步] 清理 ' + removedCount + '，恢复 ' + updatedCount + '，保留/失败 ' + issues);
      for (const item of result.preserved) output.appendLine('  保留 ' + item.path + '：' + item.reason);
      for (const item of result.errors) output.appendLine('  失败 ' + (item.path || '') + '：' + (item.message || item.reason));
      if (manual || (options && options.reason !== 'startup') || result.changed) {
        vscode.window.showWarningMessage('子模块同步有 ' + issues + ' 项需要处理，详情见“yt Gitmodules”输出。');
      }
    } else if (manual || result.changed) {
      showAutoNotice(manual && !result.changed ? '子模块无需同步。' : '子模块同步完成：清理 ' + removedCount + '，恢复 ' + updatedCount + '。');
    }
    if (manual || result.changed || issues) {
      await refreshStatus(provider, false);
      if (gitRefreshBridge) await gitRefreshBridge.refreshNow(undefined, { skipState: true });
    }
    return result;
  };
  /** 根据当前产品仓创建或替换 HEAD 监视器，并在启动时执行一次子模块对账。扩展宿主线程异步调用。 */
  const syncHeadWatch = async () => {
    const generation = ++headWatchGeneration;
    let repoRoot = '';
    try { repoRoot = await resolveProductRoot(false); }
    catch (_) { repoRoot = ''; }
    if (generation !== headWatchGeneration) return;
    if (headWatch) {
      headWatch.dispose();
      headWatch = null;
    }
    if (!repoRoot) return;
    let watch = null;
    watch = startHeadWatch(vscode, repoRoot, (change) => {
      if (headWatch !== watch) return;
      void handleReconcile(repoRoot, {
        fromCommit: change.from,
        toCommit: change.to,
        reason: 'head'
      }, false);
    }, { onError: logRefreshError });
    headWatch = watch;
    void handleReconcile(repoRoot, { reason: 'startup' }, false);
  };
  /** 扩展停用时释放主仓 HEAD 监视器。扩展宿主线程调用。 */
  const disposeHeadWatch = () => {
    headWatchGeneration += 1;
    if (headWatch) {
      headWatch.dispose();
      headWatch = null;
    }
  };
  context.subscriptions.push({ dispose: disposeHeadWatch });
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.refresh', guarded(async () => {
    const result = await refreshStatus(provider, true);
    if (result && gitRefreshBridge) await gitRefreshBridge.refreshNow(undefined, { skipState: true });
    if (result) showAutoNotice('子模块状态已刷新。');
    return result;
  })));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.syncSubmodules', guarded(async () => {
    const repoRoot = await resolveProductRoot(true);
    if (!repoRoot) return null;
    return withProgress('同步/修复子模块', () => handleReconcile(repoRoot, { reason: 'manual' }, true));
  })));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.startDevelopment', guarded(() => startDevelopmentFlow(provider))));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.resumeBranch', guarded((arg) => resumeBranchFlow(provider, arg))));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.pinVersion', guarded(() => pinVersionFlow(provider))));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.checkEnvironment', guarded(() => checkEnvironmentFlow(provider, output))));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.openDirectory', guarded((arg) => openDirectory(arg, provider))));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.openChanges', guarded((arg) => openChanges(arg, provider))));
  context.subscriptions.push(vscode.commands.registerCommand('yt-gitmodules.openTerminal', guarded((arg) => openTerminal(arg, provider))));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
    void refreshStatus(provider, false);
    void syncGitRefreshBridge();
    void syncHeadWatch();
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('ytGitmodules.productRepository')) {
      void refreshStatus(provider, false);
      void syncGitRefreshBridge();
      void syncHeadWatch();
    }
  }));
  void refreshStatus(provider, false);
  void syncGitRefreshBridge();
  void syncHeadWatch();
  void startGitmodulesMcp(context, provider).catch(() => { /* MCP 不可用时仍保留命令、状态视图和独立 CLI */ });
}

module.exports = { activate };
