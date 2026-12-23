'use strict';

const fs = require('fs');
const path = require('path');
const { tryGit, findGitRoot, inside, samePath } = require('./git');
const { loadComponents } = require('./config');
const { readChanges, readRepositoryState } = require('./component_git');
const loadShared = require('./load_shared');
const { record: recordPerf, startTimer, elapsedMs } = loadShared('perf');

/** 解析 ls-tree 输出中的 gitlink 提交号，目标不是 gitlink 时返回空值。 */
function parseTreeGitlink(text, expectedPath) {
  for (const record of String(text || '').split('\0')) {
    if (!record) continue;
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/.exec(record);
    if (match && match[1] === '160000' && match[3] === expectedPath) return match[2];
  }
  return '';
}

/** 解析 ls-files --stage 输出中的暂存 gitlink 提交号，不存在时返回空值。 */
function parseIndexGitlink(text, expectedPath) {
  for (const record of String(text || '').split('\0')) {
    if (!record) continue;
    const match = /^(\d+) ([0-9a-f]+) (\d)\t(.+)$/.exec(record);
    if (match && match[1] === '160000' && match[3] === '0' && match[4] === expectedPath) return match[2];
  }
  return '';
}

/** 读取产品仓已提交和已暂存的 gitlink，返回两者提交号。 */
async function readGitlinks(productRoot, componentPath) {
  const [tree, index] = await Promise.all([
    tryGit(productRoot, ['ls-tree', '-z', 'HEAD', '--', componentPath]),
    tryGit(productRoot, ['ls-files', '--stage', '-z', '--', componentPath])
  ]);
  return {
    committed: tree.ok ? parseTreeGitlink(tree.stdout, componentPath) || null : null,
    staged: index.ok ? parseIndexGitlink(index.stdout, componentPath) || null : null
  };
}

/** 批量读取产品仓已提交和已暂存的 gitlink，返回路径到提交号的 Map；扩展宿主线程异步调用。 */
async function readGitlinksBatch(productRoot, componentPaths) {
  const paths = Array.from(new Set((componentPaths || []).map((item) => String(item || '')).filter(Boolean)));
  const out = new Map();
  if (!paths.length) return out;
  const [tree, index] = await Promise.all([
    tryGit(productRoot, ['ls-tree', '-z', 'HEAD', '--'].concat(paths)),
    tryGit(productRoot, ['ls-files', '--stage', '-z', '--'].concat(paths))
  ]);
  for (const item of paths) out.set(item, { committed: null, staged: null });
  for (const record of String(tree.ok ? tree.stdout : '').split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/.exec(record);
    if (match && match[1] === '160000' && out.has(match[3])) out.get(match[3]).committed = match[2];
  }
  for (const record of String(index.ok ? index.stdout : '').split('\0')) {
    const match = /^(\d+) ([0-9a-f]+) (\d)\t(.+)$/.exec(record);
    if (match && match[1] === '160000' && match[3] === '0' && out.has(match[4])) out.get(match[4]).staged = match[2];
  }
  return out;
}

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
async function readComponentStatus(productRoot, component, loadedGitlink) {
  const absolutePath = inside(productRoot, component.path);
  const gitlink = loadedGitlink || await readGitlinks(productRoot, component.path);
  const expectedPin = gitlink.staged || gitlink.committed || null;
  let exists = false;
  try { exists = fs.statSync(absolutePath).isDirectory(); } catch (_) { exists = false; }
  const foundRoot = exists ? await findGitRoot(absolutePath) : '';
  const submoduleRoot = foundRoot && samePath(foundRoot, absolutePath) ? foundRoot : '';
  const initialized = !!submoduleRoot;
  const repository = initialized ? await readRepositoryState(submoduleRoot, component) : null;
  const actual = repository ? repository.commit : null;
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
async function buildStatus(repoRoot) {
  const started = startTimer();
  const productRoot = await findGitRoot(repoRoot);
  if (!productRoot) throw new Error('不是 Git 产品仓: ' + repoRoot);
  const loaded = loadComponents(productRoot);
  const gitlinkStart = startTimer();
  const gitlinks = await readGitlinksBatch(productRoot, loaded.components.map((item) => item.path));
  const gitlinksMs = elapsedMs(gitlinkStart);
  let componentsMs = 0;
  const components = await mapLimited(loaded.components, 3, async (component) => {
    const mark = startTimer();
    const value = await readComponentStatus(productRoot, component, gitlinks.get(component.path));
    componentsMs += elapsedMs(mark);
    return value;
  });
  const result = {
    generatedAt: new Date().toISOString(),
    productRoot,
    remoteChecked: false,
    mappingSource: loaded.source,
    mappingFile: loaded.file,
    components
  };
  recordPerf(productRoot, 'process-submodule.buildStatus', {
    ms: elapsedMs(started), components: components.length, concurrency: 3,
    gitlinksMs: gitlinksMs, componentsMs: componentsMs
  });
  return result;
}

module.exports = { buildStatus, readComponentStatus, readChanges, parseTreeGitlink, parseIndexGitlink };
