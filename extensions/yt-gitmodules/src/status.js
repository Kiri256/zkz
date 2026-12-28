'use strict';

const fs = require('fs');
const path = require('path');
const { findGitRoot, inside } = require('./git');
const { resolveComponents } = require('./config');
const { readChanges, readRepositoryState } = require('./component_git');
const loadShared = require('./load_shared');
const { record: recordPerf, startTimer, elapsedMs } = loadShared('perf');
const gitWorkspace = loadShared('git_workspace');

/** 按固定并发上限执行异步任务并按输入顺序返回结果；扩展宿主线程异步调用。 */
async function mapLimited(items, limit, worker) {
  const source = Array.isArray(items) ? items : [];
  const out = new Array(source.length);
  let next = 0;
  async function run() {
    for (; ;) {
      const index = next++;
      if (index >= source.length) return;
      out[index] = await worker(source[index], index);
    }
  }
  const count = Math.max(1, Math.min(source.length, Number(limit) || 1));
  await Promise.all(Array.from({ length: count }, () => run()));
  return out;
}

/** 判断目录是否是已初始化的独立 Git 仓库根，返回布尔值。状态层调用。 */
function isInitializedSubmodule(absolutePath) {
  try {
    if (!fs.statSync(absolutePath).isDirectory()) return false;
    const dotGit = path.join(absolutePath, '.git');
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return true;
    if (!stat.isFile()) return false;
    const match = /^gitdir:\s*(.+)$/mi.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!match) return false;
    return fs.statSync(path.resolve(absolutePath, match[1].trim())).isDirectory();
  } catch (_) { return false; }
}

/** 读取单个子模块组件的 gitlink、子模块和工作区状态，失败时保留可诊断信息。 */
async function readComponentStatus(productRoot, component, sharedItem) {
  const absolutePath = inside(productRoot, component.path);
  const shared = sharedItem || {
    committedGitlink: '', stagedGitlink: '', head: '', initialized: false
  };
  const gitlink = {
    committed: shared.committedGitlink || null,
    staged: shared.stagedGitlink || null
  };
  const expectedPin = gitlink.staged || gitlink.committed || null;
  let exists = false;
  try { exists = fs.statSync(absolutePath).isDirectory(); } catch (_) { exists = false; }
  const initialized = exists && isInitializedSubmodule(absolutePath);
  const repository = initialized ? await readRepositoryState(absolutePath, component) : null;
  const actual = repository ? repository.commit : (initialized ? shared.head || null : null);
  return {
    name: component.name,
    path: component.path,
    required: component.required !== false,
    absolutePath,
    branchPrefix: component.branchPrefix,
    tagPrefix: component.tagPrefix,
    branchPattern: component.branchPattern || '',
    tagPattern: component.tagPattern || '',
    gitlink,
    expectedPin,
    directoryExists: exists,
    initialized,
    repository,
    relation: {
      actual,
      committedMatches: !!(actual && gitlink.committed && actual === gitlink.committed),
      stagedMatches: !!(actual && gitlink.staged && actual === gitlink.staged),
      expectedMatches: !!(actual && expectedPin && actual === expectedPin),
      pendingPin: !!(gitlink.staged && gitlink.staged !== gitlink.committed),
      stagedDiffersFromCommitted: !!(gitlink.staged && gitlink.committed && gitlink.staged !== gitlink.committed)
    }
  };
}

/** 读取产品仓及全部子模块状态，只访问本地 Git 引用且不获取远程。 */
async function buildStatus(repoRoot, sharedWorkspace) {
  const started = startTimer();
  const requested = String(repoRoot || '').trim();
  if (!requested) throw new Error('不是 Git 产品仓: ' + repoRoot);
  let productRoot = path.resolve(requested);
  if (fs.existsSync(path.join(productRoot, '.git'))) {
    try { productRoot = fs.realpathSync.native(productRoot); } catch (_) { /* 保留解析路径 */ }
  } else {
    productRoot = await findGitRoot(productRoot);
  }
  if (!productRoot) throw new Error('不是 Git 产品仓: ' + repoRoot);
  const loaded = resolveComponents(productRoot);
  const gitlinkStart = startTimer();
  const sharedByPath = new Map();
  if (sharedWorkspace && sharedWorkspace.submodules && Array.isArray(sharedWorkspace.submodules.submodules)) {
    for (const item of sharedWorkspace.submodules.submodules) sharedByPath.set(item.path, item);
  }
  const missingFacts = loaded.components.filter((item) => !sharedByPath.has(item.path));
  if (missingFacts.length) {
    const links = await gitWorkspace.gitlinkFactsAsync(productRoot, missingFacts.map((item) => item.path));
    for (const component of missingFacts) {
      sharedByPath.set(component.path, Object.assign({ initialized: false }, links.get(component.path) || {}));
    }
  }
  const snapshotMs = elapsedMs(gitlinkStart);
  let componentsMs = 0;
  const components = await mapLimited(loaded.components, 5, async (component) => {
    const mark = startTimer();
    const value = await readComponentStatus(productRoot, component, sharedByPath.get(component.path));
    componentsMs += elapsedMs(mark);
    return value;
  });
  const result = {
    generatedAt: new Date().toISOString(),
    productRoot,
    remoteChecked: false,
    mappingSource: loaded.source,
    mappingFile: loaded.file,
    mappingFiles: loaded.files || [],
    discoveredCount: loaded.discoveredCount || 0,
    overrides: loaded.overrides || [],
    added: loaded.added || [],
    products: loaded.products || [],
    components
  };
  recordPerf(productRoot, 'yt-gitmodules.buildStatus', {
    ms: elapsedMs(started), components: components.length, concurrency: 5,
    snapshotMs: snapshotMs, componentsMs: componentsMs
  });
  return result;
}

module.exports = { buildStatus, readComponentStatus, readChanges };
