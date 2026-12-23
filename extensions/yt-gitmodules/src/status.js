'use strict';

const fs = require('fs');
const path = require('path');
const { findGitRoot, inside, samePath } = require('./git');
const { resolveComponents } = require('./config');
const { readChanges, readRepositoryState } = require('./component_git');
const loadShared = require('./load_shared');
const { record: recordPerf, startTimer, elapsedMs } = loadShared('perf');
const gitWorkspace = loadShared('git_workspace');
const workspaceModel = loadShared('workspace_model');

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
  const foundRoot = exists ? await findGitRoot(absolutePath) : '';
  const initialized = !!(foundRoot && samePath(foundRoot, absolutePath));
  const repository = initialized ? await readRepositoryState(foundRoot, component) : null;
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
  const productRoot = await findGitRoot(repoRoot);
  if (!productRoot) throw new Error('不是 Git 产品仓: ' + repoRoot);
  const loaded = resolveComponents(productRoot);
  const gitlinkStart = startTimer();
  const workspace = sharedWorkspace || await workspaceModel.getWorkspaceSnapshot(productRoot);
  const snapshot = workspace.submodules;
  const sharedByPath = new Map(snapshot.submodules.map((item) => [item.path, item]));
  const missingFacts = loaded.components.filter((item) => !sharedByPath.has(item.path));
  if (missingFacts.length) {
    const links = gitWorkspace.gitlinkFacts(productRoot, missingFacts.map((item) => item.path));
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
