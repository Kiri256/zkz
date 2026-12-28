'use strict';

const { runGit, tryGit } = require('./git');
const { matchesBranch, matchesTag } = require('./config');
const STATUS_CONFIG = process.platform === 'win32' ? ['-c', 'core.fscache=false'] : [];

/** 解析带分支头的 porcelain v1 状态，返回分支信息与工作区改动。子模块状态读取调用。 */
function parsePorcelainStatus(text) {
  let header = '';
  const staged = new Map();
  const worktree = new Map();
  const untracked = new Set();
  for (const record of String(text || '').split('\0')) {
    if (!record) continue;
    if (record.startsWith('## ')) { header = record.slice(3); continue; }
    if (record.length < 4) continue;
    const index = record[0];
    const work = record[1];
    const name = record.slice(3);
    if (!name) continue;
    if (index === '?' && work === '?') { untracked.add(name); continue; }
    if (index !== ' ') staged.set(name, index);
    if (work !== ' ') worktree.set(name, work);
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
  const names = new Set([...staged.keys(), ...worktree.keys()]);
  const files = [];
  for (const name of names) files.push({
    path: name,
    index: staged.get(name) || ' ',
    worktree: worktree.get(name) || ' ',
    untracked: false
  });
  for (const name of untracked) files.push({ path: name, index: '?', worktree: '?', untracked: true });
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    branch, upstream, ahead, behind,
    changes: { total: files.length, tracked: names.size, untracked: untracked.size, files }
  };
}

/** 用一条 git status 读取子模块改动，返回统计和文件列表。动作与环境检查调用。 */
async function readChanges(submoduleRoot) {
  const result = await runGit(submoduleRoot, STATUS_CONFIG.concat(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']));
  return parsePorcelainStatus(result.stdout).changes;
}

/** 用 4 条 Git 命令读取子模块分支、标签、未推送数和改动。状态层调用。 */
async function readRepositoryState(submoduleRoot, component) {
  const statusResult = await runGit(submoduleRoot, STATUS_CONFIG.concat(['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--no-renames']));
  const parsed = parsePorcelainStatus(statusResult.stdout);
  const headResult = await tryGit(submoduleRoot, ['show', '-s', '--format=%H%x00%s', 'HEAD']);
  const refsResult = await tryGit(submoduleRoot, [
    'for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)%00%(*objectname)%00%(objecttype)',
    'refs/heads', 'refs/remotes/origin', 'refs/tags'
  ]);
  const unpushedResult = await tryGit(submoduleRoot, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
  const headFields = headResult.ok ? headResult.stdout.trim().split('\0') : [];
  const commit = headFields[0] || null;
  const branch = parsed.branch ? {
    name: parsed.branch,
    matchesPrefix: matchesBranch(parsed.branch, component)
  } : null;
  const allBranches = [];
  const remoteBranches = [];
  const allTags = [];
  const atHead = [];
  for (const line of String(refsResult.ok ? refsResult.stdout : '').split(/\r?\n/).filter(Boolean)) {
    const fields = line.split('\0');
    const ref = fields[0] || '';
    const symref = fields[1] || '';
    if (!ref) continue;
    if (ref.startsWith('refs/remotes/origin/')) {
      if (symref) continue;
      const name = ref.slice('refs/remotes/origin/'.length);
      if (name && name !== 'HEAD') remoteBranches.push(name);
    } else if (ref.startsWith('refs/heads/')) {
      if (!symref) allBranches.push(ref.slice('refs/heads/'.length));
    } else if (ref.startsWith('refs/tags/')) {
      const name = ref.slice('refs/tags/'.length);
      if (!name) continue;
      allTags.push(name);
      const tagCommit = fields[4] === 'tag' ? fields[3] : fields[2];
      if (commit && tagCommit === commit) atHead.push(name);
    }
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
    changes: parsed.changes
  };
}

module.exports = { parsePorcelainStatus, readChanges, readRepositoryState };
