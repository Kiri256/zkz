'use strict';

const fs = require('fs');
const path = require('path');
const { runGit, tryGit, findGitRoot, inside, samePath } = require('./git');
const { loadComponents, matchesPrefix } = require('./config');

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

/** 读取子模块工作区修改、未跟踪文件及文件列表。 */
async function readChanges(submoduleRoot) {
  const [stagedResult, worktreeResult, untrackedResult] = await Promise.all([
    runGit(submoduleRoot, ['diff', '--cached', '--name-only', '-z', 'HEAD', '--']),
    runGit(submoduleRoot, ['diff', '--name-only', '-z', '--']),
    runGit(submoduleRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
  ]);
  const staged = new Set(stagedResult.stdout.split('\0').filter(Boolean));
  const worktree = new Set(worktreeResult.stdout.split('\0').filter(Boolean));
  const untracked = untrackedResult.stdout.split('\0').filter(Boolean);
  const names = new Set([...staged, ...worktree]);
  const files = [];
  for (const name of names) {
    files.push({ path: name, index: staged.has(name) ? 'M' : ' ', worktree: worktree.has(name) ? 'M' : ' ', untracked: false });
  }
  for (const name of untracked) files.push({ path: name, index: '?', worktree: '?', untracked: true });
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { total: files.length, tracked: names.size, untracked: untracked.length, files };
}

/** 读取当前分支、提交、标签、上游和领先落后关系，返回结构化 Git 状态。 */
async function readRepositoryState(submoduleRoot, component) {
  const [head, subject, branchResult, tagsResult, branchesResult, remoteBranchesResult] = await Promise.all([
    tryGit(submoduleRoot, ['rev-parse', '--verify', 'HEAD']),
    tryGit(submoduleRoot, ['log', '-1', '--format=%s']),
    tryGit(submoduleRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    tryGit(submoduleRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/tags']),
    tryGit(submoduleRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    tryGit(submoduleRoot, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'])
  ]);
  const commit = head.ok ? head.stdout.trim() : null;
  const branch = branchResult.ok ? branchResult.stdout.trim() : null;
  const allTags = tagsResult.ok ? tagsResult.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
  const allBranches = branchesResult.ok ? branchesResult.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
  const remoteBranches = remoteBranchesResult.ok ? remoteBranchesResult.stdout.trim().split(/\r?\n/).filter(Boolean).map((name) => name.replace(/^origin\//, '')) : [];
  let atHead = [];
  if (commit) {
    const result = await tryGit(submoduleRoot, ['tag', '--points-at', 'HEAD']);
    atHead = result.ok ? result.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
  }
  let upstream = null;
  let ahead = null;
  let behind = null;
  let unpushed = null;
  if (branch) {
    const upstreamResult = await tryGit(submoduleRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (upstreamResult.ok) {
      upstream = upstreamResult.stdout.trim();
      const countResult = await tryGit(submoduleRoot, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
      if (countResult.ok) {
        const parts = countResult.stdout.trim().split(/\s+/).map(Number);
        ahead = Number.isFinite(parts[0]) ? parts[0] : null;
        behind = Number.isFinite(parts[1]) ? parts[1] : null;
      }
    }
  }
  if (commit) {
    const unpushedResult = await tryGit(submoduleRoot, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
    if (unpushedResult.ok) {
      const count = Number(unpushedResult.stdout.trim());
      unpushed = Number.isFinite(count) ? count : null;
    }
  }
  return {
    commit,
    shortCommit: commit ? commit.slice(0, 8) : '',
    subject: subject.ok ? subject.stdout.trim() : '',
    branch: branch ? { name: branch, matchesPrefix: matchesPrefix(branch, component.branchPrefix) } : null,
    allBranches,
    remoteBranches,
    tags: {
      atHead,
      matchingAtHead: atHead.filter((name) => matchesPrefix(name, component.tagPrefix)),
      mismatchedAtHead: atHead.filter((name) => !matchesPrefix(name, component.tagPrefix)),
      matchingLocal: allTags.filter((name) => matchesPrefix(name, component.tagPrefix)),
      allLocal: allTags
    },
    upstream,
    ahead,
    behind,
    unpushed,
    changes: await readChanges(submoduleRoot)
  };
}

/** 读取单个工艺组件的 gitlink、子模块和工作区状态，失败时保留可诊断信息。 */
async function readComponentStatus(productRoot, component) {
  const absolutePath = inside(productRoot, component.path);
  const gitlink = await readGitlinks(productRoot, component.path);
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
    absolutePath,
    branchPrefix: component.branchPrefix,
    tagPrefix: component.tagPrefix,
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

/** 读取产品仓及全部工艺组件状态，只访问本地 Git 引用且不获取远程。 */
async function buildStatus(repoRoot) {
  const productRoot = await findGitRoot(repoRoot);
  if (!productRoot) throw new Error('不是 Git 产品仓: ' + repoRoot);
  const loaded = loadComponents(productRoot);
  const components = [];
  for (const component of loaded.components) {
    components.push(await readComponentStatus(productRoot, component));
  }
  return {
    generatedAt: new Date().toISOString(),
    productRoot,
    mappingSource: loaded.source,
    mappingFile: loaded.file,
    components
  };
}

module.exports = { buildStatus, readComponentStatus, readChanges, parseTreeGitlink, parseIndexGitlink };
