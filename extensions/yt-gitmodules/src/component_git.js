'use strict';

const { runGit, tryGit } = require('./git');
const { matchesBranch, matchesTag } = require('./config');

/** 解析带分支头的 porcelain v1 状态，返回分支信息与工作区改动。子模块状态读取调用。 */
function parsePorcelainStatus(text) {
  let header = '';
  const staged = new Set();
  const worktree = new Set();
  const untracked = [];
  for (const record of String(text || '').split('\0')) {
    if (!record) continue;
    if (record.startsWith('## ')) { header = record.slice(3); continue; }
    if (record.length < 4) continue;
    const index = record[0];
    const work = record[1];
    const name = record.slice(3);
    if (!name) continue;
    if (index === '?' && work === '?') { untracked.push(name); continue; }
    if (index !== ' ') staged.add(name);
    if (work !== ' ') worktree.add(name);
  }
  let branch = null;
  let upstream = null;
  let ahead = null;
  let behind = null;
  if (header && header !== 'HEAD (no branch)' && !header.startsWith('No commits yet on HEAD')) {
    const match = /^([^ ]+?)(?:\.\.\.([^ ]+))?(?: \[(.+)\])?$/.exec(header);
    if (match && !header.startsWith('No commits yet on ')) {
      branch = match[1];
      upstream = match[2] || null;
      if (upstream && match[3] && match[3] !== 'gone') {
        const aheadMatch = /\bahead (\d+)/.exec(match[3]);
        const behindMatch = /\bbehind (\d+)/.exec(match[3]);
        ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
        behind = behindMatch ? Number(behindMatch[1]) : 0;
      }
    }
  }
  const names = new Set([...staged, ...worktree]);
  const files = [];
  for (const name of names) files.push({
    path: name,
    index: staged.has(name) ? 'M' : ' ',
    worktree: worktree.has(name) ? 'M' : ' ',
    untracked: false
  });
  for (const name of new Set(untracked)) files.push({ path: name, index: '?', worktree: '?', untracked: true });
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    branch, upstream, ahead, behind,
    changes: { total: files.length, tracked: names.size, untracked: new Set(untracked).size, files }
  };
}

/** 用一条 git status 读取子模块改动，返回统计和文件列表。动作与环境检查调用。 */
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
  for (const name of names) files.push({
    path: name, index: staged.has(name) ? 'M' : ' ', worktree: worktree.has(name) ? 'M' : ' ', untracked: false
  });
  for (const name of untracked) files.push({ path: name, index: '?', worktree: '?', untracked: true });
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { total: files.length, tracked: names.size, untracked: untracked.length, files };
}

/** 用固定 5 条 Git 命令读取子模块分支、标签、未推送数和改动。状态层调用。 */
async function readRepositoryState(submoduleRoot, component) {
  const [statusResult, headResult, branchesResult, tagsResult, unpushedResult, changes] = await Promise.all([
    runGit(submoduleRoot, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--no-renames']),
    tryGit(submoduleRoot, ['show', '-s', '--format=%H%x00%s', 'HEAD']),
    tryGit(submoduleRoot, ['for-each-ref', '--format=%(refname)%00%(symref)', 'refs/heads', 'refs/remotes/origin']),
    tryGit(submoduleRoot, ['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(*objectname)%00%(objecttype)', 'refs/tags']),
    tryGit(submoduleRoot, ['rev-list', '--count', 'HEAD', '--not', '--remotes']),
    readChanges(submoduleRoot)
  ]);
  const parsed = parsePorcelainStatus(statusResult.stdout);
  const headFields = headResult.ok ? headResult.stdout.trim().split('\0') : [];
  const commit = headFields[0] || null;
  const branch = parsed.branch ? {
    name: parsed.branch,
    matchesPrefix: matchesBranch(parsed.branch, component)
  } : null;
  const allBranches = [];
  const remoteBranches = [];
  for (const line of String(branchesResult.ok ? branchesResult.stdout : '').split(/\r?\n/).filter(Boolean)) {
    const fields = line.split('\0');
    const ref = fields[0] || '';
    if (!ref || fields[1]) continue;
    if (ref.startsWith('refs/remotes/origin/')) {
      const name = ref.slice('refs/remotes/origin/'.length);
      if (name && name !== 'HEAD') remoteBranches.push(name);
    } else if (ref.startsWith('refs/heads/')) {
      allBranches.push(ref.slice('refs/heads/'.length));
    }
  }
  const allTags = [];
  const atHead = [];
  for (const line of String(tagsResult.ok ? tagsResult.stdout : '').split(/\r?\n/).filter(Boolean)) {
    const fields = line.split('\0');
    const name = fields[0];
    if (!name) continue;
    allTags.push(name);
    const tagCommit = fields[3] === 'tag' ? fields[2] : fields[1];
    if (commit && tagCommit === commit) atHead.push(name);
  }
  const unpushedValue = unpushedResult.ok ? Number(unpushedResult.stdout.trim()) : NaN;
  return {
    commit,
    shortCommit: commit ? commit.slice(0, 8) : '',
    subject: headFields[1] || '',
    branch,
    allBranches: Array.from(new Set(allBranches)).sort(),
    remoteBranches: Array.from(new Set(remoteBranches)).sort(),
    tags: {
      atHead,
      matchingAtHead: atHead.filter((name) => matchesTag(name, component)),
      mismatchedAtHead: atHead.filter((name) => !matchesTag(name, component)),
      matchingLocal: allTags.filter((name) => matchesTag(name, component)),
      allLocal: allTags
    },
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    unpushed: Number.isFinite(unpushedValue) ? unpushedValue : null,
    changes
  };
}

module.exports = { parsePorcelainStatus, readChanges, readRepositoryState };
