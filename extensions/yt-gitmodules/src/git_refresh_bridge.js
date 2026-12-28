'use strict';

const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const gitWorkspace = loadShared('git_workspace');

const DEBOUNCE_MS = 350;
const META_FILE = /^(?:HEAD|packed-refs|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|REBASE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_HEAD|commondir|config)$/i;

/** 生成用于比较仓库路径的稳定键，兼容 Windows 大小写、分隔符和符号链接。扩展宿主线程调用。 */
function comparablePath(value) {
  let resolved = path.resolve(String(value || ''));
  try { resolved = fs.realpathSync.native(resolved); } catch (_) { /* 路径尚未创建时保留解析值 */ }
  return gitWorkspace.comparable(resolved);
}

/** 判断两个路径是否指向同一仓库位置，返回布尔值。扩展宿主线程调用。 */
function samePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

/** 从 URI 或字符串提取文件路径，返回绝对路径文本。扩展宿主线程调用。 */
function uriPath(value) {
  if (value && typeof value === 'object' && value.fsPath) return String(value.fsPath);
  return String(value || '');
}

/** 在 Windows 扩展宿主注入 core.fscache=false，避免内置 Git 读到子模块陈旧缓存；无返回值。扩展宿主线程调用。 */
function ensureGitFsCacheDisabled(env) {
  if (process.platform !== 'win32') return;
  const target = env || process.env;
  const count = Math.max(0, Number(target.GIT_CONFIG_COUNT) || 0);
  for (let i = 0; i < count; i++) {
    if (String(target['GIT_CONFIG_KEY_' + i] || '').trim().toLowerCase() === 'core.fscache') return;
  }
  target.GIT_CONFIG_COUNT = String(count + 1);
  target['GIT_CONFIG_KEY_' + count] = 'core.fscache';
  target['GIT_CONFIG_VALUE_' + count] = 'false';
}

/** 解析仓库的 .git 文件或目录，返回实际 gitdir、commonDir 和 config 路径；无法解析时返回 null。扩展宿主线程调用。 */
function resolveGitDirs(repoRoot) {
  const root = path.resolve(String(repoRoot || ''));
  let gitDir = '';
  try {
    const dotGit = path.join(root, '.git');
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) gitDir = dotGit;
    else if (stat.isFile()) {
      const match = /^gitdir:\s*(.+)$/mi.exec(fs.readFileSync(dotGit, 'utf8'));
      if (match) gitDir = path.resolve(root, match[1].trim());
    }
  } catch (_) { return null; }
  if (!gitDir) return null;
  try { if (!fs.statSync(gitDir).isDirectory()) return null; }
  catch (_) { return null; }
  let commonDir = gitDir;
  try {
    const commonFile = path.join(gitDir, 'commondir');
    if (fs.existsSync(commonFile)) {
      const relative = fs.readFileSync(commonFile, 'utf8').trim();
      if (relative) commonDir = path.resolve(gitDir, relative);
    }
  } catch (_) { /* 普通仓库和独立子模块没有 commondir */ }
  return { gitDir: gitDir, commonDir: commonDir, configFile: path.join(commonDir, 'config') };
}

/** 从本地 .git/config 读取子模块分节名和 path，返回待检查的相对路径数组。扩展宿主线程调用。 */
function submodulePathsFromConfig(configFile) {
  let text = '';
  try { text = fs.readFileSync(configFile, 'utf8'); }
  catch (_) { return []; }
  const rows = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[submodule\s+"((?:[^"\\]|\\.)+)"\]\s*(?:[#;].*)?$/i.exec(line);
    if (section) {
      current = { name: section[1].replace(/\\(["\\])/g, '$1'), path: '' };
      rows.push(current);
      continue;
    }
    if (/^\s*\[/.test(line)) { current = null; continue; }
    if (!current) continue;
    const prop = /^\s*path\s*=\s*(.*?)\s*$/i.exec(line);
    if (!prop) continue;
    let value = prop[1].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    current.path = value.replace(/\\/g, '/');
  }
  return rows.map((item) => item.path || item.name).filter(Boolean);
}

/** 收集产品仓和已初始化子模块的监视目标，不运行完整 Git 状态命令。扩展宿主线程调用。 */
function discoverRepositoryTargets(productRoot, extraRoots) {
  const root = path.resolve(String(productRoot || ''));
  const productDirs = resolveGitDirs(root);
  if (!productDirs) return [];
  const out = [];
  const seen = new Set();
  const add = (repoRoot, role, dirs) => {
    const absolute = path.resolve(String(repoRoot || ''));
    if (!absolute) return;
    const key = comparablePath(absolute);
    if (seen.has(key)) return;
    if (role !== 'product' && !gitWorkspace.containsPath(root, absolute)) return;
    const resolved = dirs || resolveGitDirs(absolute);
    if (!resolved) return;
    seen.add(key);
    out.push({ root: absolute, role: role, gitDir: resolved.gitDir, commonDir: resolved.commonDir });
  };
  add(root, 'product', productDirs);
  const candidates = gitWorkspace.readGitmodules(root).map((item) => item.path);
  try {
    for (const item of gitWorkspace.readProductManifest(root).components) candidates.push(item.path);
  } catch (_) { /* 清单错误留给状态树报告，不阻塞刷新桥 */ }
  for (const item of submodulePathsFromConfig(productDirs.configFile)) candidates.push(item);
  for (const item of Array.isArray(extraRoots) ? extraRoots : []) candidates.push(item);
  for (const candidate of candidates) {
    const text = String(candidate || '').trim();
    if (!text) continue;
    let absolute = '';
    if (path.isAbsolute(text)) absolute = path.resolve(text);
    else {
      try { absolute = path.resolve(root, gitWorkspace.normalizeComponentPath(text)); }
      catch (_) { continue; }
    }
    if (!gitWorkspace.containsPath(root, absolute) || samePath(root, absolute)) continue;
    add(absolute, 'submodule');
  }
  return out;
}

/** 通过 VS Code 内置 Git 扩展取得 API v1，不可用时返回 null。扩展宿主线程异步调用。 */
async function defaultGitApi(vscode) {
  if (!vscode || !vscode.extensions || typeof vscode.extensions.getExtension !== 'function') return null;
  const extension = vscode.extensions.getExtension('vscode.git');
  if (!extension) return null;
  let exported;
  try { exported = extension.exports; }
  catch (_) { exported = undefined; }
  if (!exported || typeof exported.getAPI !== 'function') {
    if (typeof extension.activate === 'function') exported = await extension.activate();
  }
  return exported && typeof exported.getAPI === 'function' ? exported.getAPI(1) : null;
}

/** 创建 VS Code 文件监视器并合并三种事件，返回可释放包装；环境不支持时返回 null。扩展宿主线程调用。 */
function createVscodeWatcher(vscode, base, pattern, listener) {
  if (!vscode || !vscode.workspace || typeof vscode.workspace.createFileSystemWatcher !== 'function') return null;
  let target = pattern;
  if (typeof vscode.RelativePattern === 'function') target = new vscode.RelativePattern(base, pattern);
  else target = path.join(base, pattern).replace(/\\/g, '/');
  const watcher = vscode.workspace.createFileSystemWatcher(target);
  const disposables = [watcher];
  const bind = (method, kind) => {
    if (typeof watcher[method] !== 'function') return;
    disposables.push(watcher[method]((uri) => listener(uri, kind)));
  };
  bind('onDidChange', 'change');
  bind('onDidCreate', 'create');
  bind('onDidDelete', 'delete');
  return {
    /** 释放文件监视器及其事件订阅。扩展宿主线程调用。 */
    dispose() {
      for (const item of disposables) {
        try { item.dispose(); } catch (_) { /* 已释放 */ }
      }
    }
  };
}

/** 生成不执行任何操作的刷新桥，供无产品仓或初始化失败时回退。扩展宿主线程调用。 */
function createNoopBridge() {
  return {
    ready: Promise.resolve(),
    /** 无操作刷新入口，返回已完成的 Promise。扩展宿主线程调用。 */
    refreshNow() { return Promise.resolve(); },
    /** 释放无操作刷新桥。扩展宿主线程调用。 */
    dispose() { }
  };
}

/** 启动内置 Git 自动刷新桥，监听 Git 元数据并刷新受影响仓库，返回控制对象。扩展宿主线程调用。 */
function startGitRefreshBridge(options) {
  const opts = options || {};
  ensureGitFsCacheDisabled();
  const rawRoot = String(opts.productRoot || '').trim();
  if (!rawRoot) return createNoopBridge();
  const vscode = opts.vscode;
  const productRoot = path.resolve(rawRoot);
  const debounceMs = Number.isFinite(opts.debounceMs) ? Math.max(0, opts.debounceMs) : DEBOUNCE_MS;
  const setTimer = opts.setTimeout || setTimeout;
  const clearTimer = opts.clearTimeout || clearTimeout;
  const sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const createWatcher = opts.createWatcher || ((base, pattern, listener) => createVscodeWatcher(vscode, base, pattern, listener));
  const getGitApi = opts.getGitApi || (() => defaultGitApi(vscode));
  const onRefresh = typeof opts.onRefresh === 'function' ? opts.onRefresh : null;
  const onError = typeof opts.onError === 'function' ? opts.onError : null;

  let disposed = false;
  let watchers = [];
  let targets = [];
  let pendingRoots = new Map();
  let pendingRebuild = false;
  let timer = null;
  let running = false;
  const pathKeys = new Map();
  let api = null;
  let apiPromise = null;
  let apiDisposables = [];

  /** 把刷新异常交给扩展日志，不让监视回调抛出未处理异常。扩展宿主线程调用。 */
  function report(error) {
    if (!onError || !error) return;
    try { onError(error); } catch (_) { /* 日志失败不影响刷新 */ }
  }

  /** 读取 git.autorefresh 开关，返回是否允许自动刷新。扩展宿主线程调用。 */
  function autoRefreshEnabled() {
    try {
      if (!vscode || !vscode.workspace || typeof vscode.workspace.getConfiguration !== 'function') return true;
      const configuration = vscode.workspace.getConfiguration('git');
      return !configuration || typeof configuration.get !== 'function' || configuration.get('autorefresh') !== false;
    } catch (_) { return true; }
  }

  /** 缓存路径比较键，避免每次文件事件重复执行同步 realpath；扩展宿主线程调用。 */
  function keyOf(value) {
    const absolute = path.resolve(String(value || ''));
    const hit = pathKeys.get(absolute);
    if (hit) return hit;
    const key = comparablePath(absolute);
    pathKeys.set(absolute, key);
    return key;
  }

  /** 把仓库加入待刷新集合，并按需标记重建监视器；扩展宿主线程调用。 */
  function queueRoot(root, rebuild) {
    if (disposed) return;
    const absolute = path.resolve(String(root || ''));
    if (!absolute) return;
    pendingRoots.set(keyOf(absolute), absolute);
    if (rebuild) pendingRebuild = true;
    schedule();
  }

  /** 安排防抖刷新；正在刷新时不覆盖执行中的任务，结束后会再调度。扩展宿主线程调用。 */
  function schedule() {
    if (disposed || running) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      void flush(false);
    }, debounceMs);
  }

  /** 判断当前是否仍有待处理的刷新事件。扩展宿主线程调用。 */
  function hasPending() {
    return pendingRoots.size > 0 || pendingRebuild;
  }

  /** 释放当前全部文件监视器，重建前避免重复订阅。扩展宿主线程调用。 */
  function disposeWatchers() {
    for (const item of watchers) {
      try { item.dispose(); } catch (_) { /* 已释放 */ }
    }
    watchers = [];
  }

  /** 读取内置 Git 当前打开的仓库根，供监视目标补充。扩展宿主线程调用。 */
  function extraRepositoryRoots() {
    if (!api || !Array.isArray(api.repositories)) return [];
    const out = [];
    for (const repository of api.repositories) {
      const root = repository && repository.rootUri ? uriPath(repository.rootUri) : '';
      if (root) out.push(root);
    }
    return out;
  }

  /** 注册一个文件监视器，异常时不阻断其他监视目标。扩展宿主线程调用。 */
  function addWatcher(target, base, pattern, source) {
    if (disposed) return;
    let watcher = null;
    try {
      watcher = createWatcher(base, pattern, (uri, kind) => handleEvent(target, uri, source, kind));
    } catch (error) {
      report(error);
      return;
    }
    if (watcher) watchers.push(watcher);
  }

  /** 根据产品仓、子模块和内置 Git 打开仓库重建轻量 Git 元数据监视器。扩展宿主线程调用。 */
  function rebuildWatchers() {
    if (disposed) return;
    disposeWatchers();
    try { targets = discoverRepositoryTargets(productRoot, extraRepositoryRoots()); }
    catch (error) { targets = []; report(error); return; }
    const seen = new Set();
    const add = (target, base, pattern, source) => {
      const key = keyOf(base) + '|' + pattern + '|' + source;
      if (seen.has(key)) return;
      seen.add(key);
      addWatcher(target, base, pattern, source);
    };
    for (const target of targets) {
      add(target, target.gitDir, '*', 'gitDir');
      add(target, path.join(target.gitDir, 'refs'), '**', 'refs');
      add(target, path.join(target.commonDir, 'refs'), '**', 'refs');
      add(target, target.root, '.git', 'dotGit');
    }
    const product = targets.find((item) => item.role === 'product') || { root: productRoot, role: 'product' };
    add(product, productRoot, '.gitmodules', 'layout');
    add(product, productRoot, '.yt-gitmodules.json', 'layout');
    if (product.commonDir) add(product, path.join(product.commonDir, 'modules'), '*', 'modules');
  }

  /** 过滤 Git 元数据事件并加入待刷新仓库，忽略 index、锁文件和无关注释文件。扩展宿主线程调用。 */
  function handleEvent(target, uri, source, kind) {
    if (disposed) return;
    const raw = uriPath(uri);
    if (!raw) return;
    const file = path.resolve(raw);
    const name = path.basename(file);
    if (source === 'gitDir') {
      if (/\.lock$/i.test(name) || !META_FILE.test(name)) return;
      const rebuild = target.role === 'product' && /^(?:config|commondir)$/i.test(name);
      queueRoot(productRoot, rebuild);
      if (target.role !== 'product') queueRoot(target.root, /^commondir$/i.test(name));
      return;
    }
    if (source === 'refs') {
      queueRoot(productRoot, false);
      if (target.role !== 'product') queueRoot(target.root, false);
      return;
    }
    if (source === 'layout') {
      queueRoot(productRoot, true);
      return;
    }
    if (source === 'modules') {
      queueRoot(productRoot, true);
      return;
    }
    if (source === 'dotGit') {
      queueRoot(productRoot, true);
      if (target.role !== 'product') queueRoot(target.root, kind === 'delete');
    }
  }

  /** 释放内置 Git API 事件订阅，防止重建或停用时重复回调。扩展宿主线程调用。 */
  function disposeApiDisposables() {
    for (const item of apiDisposables) {
      try { item.dispose(); } catch (_) { /* 已释放 */ }
    }
    apiDisposables = [];
  }

  /** 绑定内置 Git 仓库开关事件，仓库列表变化时更新监视目标。扩展宿主线程调用。 */
  function attachApi(value) {
    if (!value || api === value) return;
    disposeApiDisposables();
    api = value;
    const bind = (name) => {
      if (typeof api[name] !== 'function') return;
      try {
        const subscription = api[name](() => { if (!disposed) rebuildWatchers(); });
        if (subscription) apiDisposables.push(subscription);
      } catch (error) { report(error); }
    };
    bind('onDidOpenRepository');
    bind('onDidCloseRepository');
  }

  /** 延迟取得内置 Git API，成功后绑定仓库事件；不可用时返回 null。扩展宿主线程异步调用。 */
  function loadApi() {
    if (api) return Promise.resolve(api);
    if (apiPromise) return apiPromise;
    apiPromise = Promise.resolve().then(getGitApi).then((value) => {
      if (disposed) return null;
      if (!value) { apiPromise = null; return null; }
      attachApi(value);
      return value;
    }).catch(() => {
      apiPromise = null;
      return null;
    });
    return apiPromise;
  }

  /** 带启动重试地刷新单个内置 Git 仓库，返回完成 Promise。扩展宿主线程异步调用。 */
  async function refreshRepository(repository, root) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (typeof repository.status === 'function') await repository.status();
        else if (typeof repository.refresh === 'function') await repository.refresh();
        else if (vscode && vscode.Uri && vscode.commands && typeof vscode.commands.executeCommand === 'function') {
          await vscode.commands.executeCommand('git.refresh', vscode.Uri.file(root));
        }
        return;
      } catch (error) {
        lastError = error;
        if (!/not initialized/i.test(String(error && error.message || error)) || attempt >= 2) break;
        await sleep(150 * (attempt + 1));
      }
    }
    if (lastError) throw lastError;
  }

  /** 对指定仓库调用内置 Git API 的 status，匹配不到仓库时跳过，保证不弹选择框。扩展宿主线程异步调用。 */
  async function refreshBuiltinGit(activeApi, roots) {
    if (!activeApi || !Array.isArray(activeApi.repositories)) return;
    const repositories = activeApi.repositories;
    await Promise.all(roots.map(async (root) => {
      const rootKey = keyOf(root);
      const repository = repositories.find((item) => item && item.rootUri && keyOf(uriPath(item.rootUri)) === rootKey);
      if (!repository) return;
      try {
        await refreshRepository(repository, root);
      } catch (error) { report(error); }
    }));
  }

  /** 执行一次合并刷新：刷新受影响的内置 Git 仓库和扩展状态树。扩展宿主线程异步调用。 */
  async function flush(force, skipState) {
    if (disposed || running || !hasPending()) return;
    if (!force && !autoRefreshEnabled()) {
      pendingRoots.clear();
      pendingRebuild = false;
      return;
    }
    running = true;
    const requested = Array.from(pendingRoots.values());
    const rebuild = pendingRebuild;
    pendingRoots.clear();
    pendingRebuild = false;
    const roots = new Map();
    roots.set(keyOf(productRoot), productRoot);
    for (const root of requested) roots.set(keyOf(root), root);
    try {
      const activeApi = await loadApi();
      try { await refreshBuiltinGit(activeApi, Array.from(roots.values())); }
      catch (error) { report(error); }
      if (onRefresh && !skipState) {
        try { await onRefresh(); }
        catch (error) { report(error); }
      }
      if (!disposed && rebuild) rebuildWatchers();
    } catch (error) {
      report(error);
    } finally {
      running = false;
      if (!disposed && hasPending()) schedule();
    }
  }

  /** 立即刷新指定仓库或当前全部目标，返回刷新完成 Promise；扩展宿主线程异步调用。 */
  function refreshNow(extraRoots, options) {
    if (disposed) return Promise.resolve();
    const list = Array.isArray(extraRoots) ? extraRoots : (extraRoots ? [extraRoots] : targets.map((item) => item.root));
    if (list.length) {
      for (const root of list) queueRoot(root, false);
    } else {
      queueRoot(productRoot, false);
    }
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    return flush(true, !!(options && options.skipState));
  }

  /** 释放全部监视器、定时器和内置 Git 事件订阅。扩展宿主线程调用。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    disposeWatchers();
    disposeApiDisposables();
    api = null;
    apiPromise = null;
    targets = [];
    pendingRoots.clear();
    pendingRebuild = false;
  }

  rebuildWatchers();
  const ready = loadApi().then(() => {
    if (!disposed && api) rebuildWatchers();
  });
  return { ready: ready, refreshNow: refreshNow, dispose: dispose };
}

module.exports = {
  startGitRefreshBridge,
  discoverRepositoryTargets,
  resolveGitDirs,
  ensureGitFsCacheDisabled
};
