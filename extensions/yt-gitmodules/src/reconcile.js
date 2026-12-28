'use strict';

const fs = require('fs');
const path = require('path');
const { runGit, tryGit } = require('./git');
const { resolveGitDirs } = require('./git_refresh_bridge');
const { loadComponents, matchesBranch } = require('./config');
const loadShared = require('./load_shared');
const projectOperation = loadShared('project_operation');

const STATE_REL = path.join('.yt', 'run', 'gitmodules-sync-state.json');
const TRASH_REL = path.join('.yt', 'run', 'gitmodules-trash');
const ZERO_RE = /^0+$/;
const OID_RE = /^[0-9a-f]{40,64}$/i;

/** 把 Git 树中的相对路径规范化为 POSIX 路径，危险路径返回空串。扩展宿主和测试线程调用。 */
function normalizeRelative(value) {
  let rel = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel) return '';
  rel = path.posix.normalize(rel);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)
    || /^[A-Za-z]:/.test(rel) || rel === '.git' || rel.startsWith('.git/')
    || rel === '.yt' || rel.startsWith('.yt/')) return '';
  return rel;
}

/** 把相对路径解析到产品仓内，路径越界返回空串。扩展宿主和测试线程调用。 */
function safeAbsolute(root, rel) {
  const base = path.resolve(String(root || ''));
  const normalized = normalizeRelative(rel);
  if (!normalized) return '';
  const absolute = path.resolve(base, ...normalized.split('/'));
  const relative = path.relative(base, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return '';
  return absolute;
}

/** 解析 git ls-tree -z 输出中的 160000 Gitlink，返回路径到提交号映射。扩展宿主和测试线程调用。 */
function parseLsTreeGitlinks(text) {
  const out = new Map();
  for (const record of String(text || '').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const fields = record.slice(0, tab).trim().split(/\s+/);
    if (fields.length < 3 || fields[0] !== '160000' || !OID_RE.test(fields[2])) continue;
    const rel = normalizeRelative(record.slice(tab + 1));
    if (rel) out.set(rel, fields[2].toLowerCase());
  }
  return out;
}

/** 读取指定提交树中的 Gitlink，读取失败返回 null。扩展宿主和测试线程调用。 */
async function readTreeGitlinks(root, commit) {
  const result = await tryGit(root, ['ls-tree', '-r', '-z', commit], { timeout: 15000 });
  if (!result.ok) return null;
  return parseLsTreeGitlinks(result.stdout);
}

/** 读取产品仓当前 HEAD 提交号，没有 HEAD 时返回空串。扩展宿主和测试线程调用。 */
async function currentHead(root) {
  const result = await tryGit(root, ['rev-parse', '--verify', 'HEAD'], { timeout: 10000 });
  return result.ok ? result.stdout.trim().toLowerCase() : '';
}

/** 判断提交对象是否存在于本地仓库，返回布尔值。扩展宿主和测试线程调用。 */
async function commitExists(root, commit) {
  if (!commit || ZERO_RE.test(commit)) return false;
  const result = await tryGit(root, ['cat-file', '-e', commit + '^{commit}'], { timeout: 10000 });
  return result.ok;
}

/** 读取子模块当前 HEAD 提交号，无法读取返回空串。扩展宿主和测试线程调用。 */
async function submoduleHead(root) {
  const result = await tryGit(root, ['rev-parse', '--verify', 'HEAD'], { timeout: 10000 });
  return result.ok ? result.stdout.trim().toLowerCase() : '';
}

/** 检查工作区是否严格干净，包含未跟踪和 ignored 文件；返回是否干净及原因。扩展宿主和测试线程调用。 */
async function worktreeClean(root) {
  const result = await tryGit(root, [
    '-c', 'core.fscache=false', 'status', '--porcelain=v1', '-z',
    '--untracked-files=all', '--ignored=matching', '--no-renames'
  ], { timeout: 15000, env: { GIT_OPTIONAL_LOCKS: '0' } });
  if (!result.ok) return { clean: false, reason: 'status-failed', message: result.stderr || result.stdout || '' };
  if (result.stdout.trim()) return { clean: false, reason: 'dirty' };
  return { clean: true, reason: '' };
}

/** 读取子模块当前本地分支名，detached HEAD 返回空串。扩展宿主和测试线程调用。 */
async function submoduleBranch(root) {
  const result = await tryGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 10000 });
  return result.ok ? result.stdout.trim() : '';
}

/** 读取本地分支最新 SHA，无法读取时返回空集合。扩展宿主和测试线程调用。 */
async function readBranchTips(root) {
  const result = await tryGit(root, [
    'for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads'
  ], { timeout: 10000, env: { GIT_OPTIONAL_LOCKS: '0' } });
  const local = new Map();
  if (!result.ok) return { ok: false, local: local, message: String(result.stderr || result.stdout || '') };
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const fields = line.split('\0');
    const ref = fields[0] || '';
    const oid = String(fields[1] || '').toLowerCase();
    if (!ref || !OID_RE.test(oid)) continue;
    if (ref.startsWith('refs/heads/')) local.set(ref.slice('refs/heads/'.length), oid);
  }
  return { ok: true, local: local };
}

/** 从候选分支中选择精确匹配项，优先组件声明分支，再优先当前分支，返回唯一项或歧义。扩展宿主和测试线程调用。 */
function chooseBranchCandidate(candidates, component, currentBranch) {
  if (!candidates.length) return { kind: 'none' };
  const exactName = component && component.branchPrefix ? component.branchPrefix : '';
  const exact = exactName ? candidates.find(function (item) { return item.name === exactName; }) : null;
  if (exact) return { kind: 'one', branch: exact };
  const current = currentBranch ? candidates.find(function (item) { return item.name === currentBranch; }) : null;
  if (current) return { kind: 'one', branch: current };
  if (candidates.length === 1) return { kind: 'one', branch: candidates[0] };
  return { kind: 'ambiguous', candidates: candidates.map(function (item) { return item.name; }).sort() };
}

/** 读取 origin 全部远程分支的真实最新 SHA，无法读取时返回失败原因。扩展宿主和测试线程调用。 */
async function readRemoteBranchTips(root, options) {
  const opts = options || {};
  const args = [];
  if (opts.allowFileProtocol) args.push('-c', 'protocol.file.allow=always');
  args.push('ls-remote', '--heads', 'origin');
  const timeout = Number.isFinite(opts.remoteVerifyTimeoutMs) && opts.remoteVerifyTimeoutMs > 0 ? opts.remoteVerifyTimeoutMs : 15000;
  const result = await tryGit(root, args, { timeout: timeout, env: { GIT_TERMINAL_PROMPT: '0' } });
  const branches = new Map();
  if (!result.ok) {
    return { ok: false, branches: branches, message: String(result.stderr || result.stdout || '').trim() };
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/i.exec(line.trim());
    if (match) branches.set(match[2], match[1].toLowerCase());
  }
  return { ok: true, branches: branches };
}

/** 严格查找最新提交等于 Gitlink SHA 的本地分支，再核对 origin 真实分支。扩展宿主和测试线程调用。 */
async function findStrictBranch(root, component, targetSha, currentBranch, options) {
  if (!component) return { ok: false, reason: 'no-component-rule' };
  const tips = await readBranchTips(root);
  if (!tips.ok) return { ok: false, reason: 'branch-list-failed', message: tips.message };
  const local = [];
  for (const [name, oid] of tips.local) {
    if (oid === targetSha && matchesBranch(name, component)) local.push({ name: name, oid: oid });
  }
  const localPick = chooseBranchCandidate(local, component, currentBranch);
  if (localPick.kind === 'ambiguous') return { ok: false, reason: 'ambiguous-branch', candidates: localPick.candidates };
  if (localPick.kind === 'one') return { ok: true, kind: 'local', branch: localPick.branch.name };
  const remoteTips = await readRemoteBranchTips(root, options);
  if (!remoteTips.ok) return { ok: false, reason: 'remote-verify-failed', message: remoteTips.message };
  const remote = [];
  const allRemote = [];
  const blocked = [];
  for (const [name, oid] of remoteTips.branches) {
    if (!matchesBranch(name, component)) continue;
    const item = { name: name, oid: oid };
    allRemote.push(item);
    if (tips.local.has(name)) {
      if (oid === targetSha) blocked.push(Object.assign({ localOid: tips.local.get(name) }, item));
      continue;
    }
    remote.push(item);
  }
  const exact = remote.filter(function (item) { return item.oid === targetSha; });
  const exactPick = chooseBranchCandidate(exact, component, '');
  if (exactPick.kind === 'ambiguous') return { ok: false, reason: 'ambiguous-branch', candidates: exactPick.candidates };
  if (exactPick.kind === 'one') return { ok: true, kind: 'remote', branch: exactPick.branch.name };
  const blockedPick = chooseBranchCandidate(blocked, component, '');
  if (blockedPick.kind === 'ambiguous') return { ok: false, reason: 'ambiguous-branch', candidates: blockedPick.candidates };
  if (blockedPick.kind === 'one') {
    return {
      ok: false, reason: 'local-branch-name-conflict', branch: blockedPick.branch.name,
      localOid: blockedPick.branch.localOid, remoteOid: blockedPick.branch.oid
    };
  }
  const mismatchPick = chooseBranchCandidate(allRemote, component, '');
  if (mismatchPick.kind === 'ambiguous') {
    return { ok: false, reason: 'ambiguous-branch', candidates: mismatchPick.candidates };
  }
  if (mismatchPick.kind === 'one') {
    return {
      ok: false, reason: 'remote-branch-mismatch', branch: mismatchPick.branch.name,
      remoteOid: mismatchPick.branch.oid
    };
  }
  return { ok: false, reason: 'no-matching-branch' };
}

/** 核对 origin 上指定分支的最新提交，返回提交号或错误原因。扩展宿主和测试线程调用。 */
async function remoteBranchTip(root, branch, options) {
  const tips = await readRemoteBranchTips(root, options);
  if (!tips.ok) return { ok: false, reason: 'remote-verify-failed', message: tips.message };
  if (tips.branches.has(branch)) return { ok: true, oid: tips.branches.get(branch) };
  return { ok: false, reason: 'remote-branch-missing' };
}

/** 校验 origin 最新提交后创建并切换同名本地跟踪分支，返回分支结果。扩展宿主和测试线程调用。 */
async function createTrackingBranch(root, branch, targetSha, options) {
  const opts = options || {};
  const remote = await remoteBranchTip(root, branch, opts);
  if (!remote.ok) return remote;
  if (remote.oid !== targetSha) return { ok: false, reason: 'remote-branch-mismatch', remoteOid: remote.oid };
  if (opts.fetch === false) {
    const existing = await tryGit(root, ['rev-parse', '--verify', 'refs/remotes/origin/' + branch], { timeout: 10000 });
    if (!existing.ok || existing.stdout.trim().toLowerCase() !== targetSha) {
      return { ok: false, reason: 'remote-fetch-required' };
    }
  } else {
    const args = [];
    if (opts.allowFileProtocol) args.push('-c', 'protocol.file.allow=always');
    args.push('fetch', '--no-tags', 'origin', '+refs/heads/' + branch + ':refs/remotes/origin/' + branch);
    const timeout = Number.isFinite(opts.fetchTimeoutMs) && opts.fetchTimeoutMs > 0 ? opts.fetchTimeoutMs : 45000;
    const fetched = await tryGit(root, args, { timeout: timeout, env: { GIT_TERMINAL_PROMPT: '0' } });
    if (!fetched.ok) return { ok: false, reason: 'remote-fetch-failed', message: String(fetched.stderr || fetched.stdout || '').trim() };
  }
  const ref = await tryGit(root, ['rev-parse', '--verify', 'refs/remotes/origin/' + branch], { timeout: 10000 });
  if (!ref.ok || ref.stdout.trim().toLowerCase() !== targetSha) return { ok: false, reason: 'remote-fetch-mismatch' };
  const switched = await tryGit(root, ['switch', '--track', '-c', branch, 'refs/remotes/origin/' + branch], { timeout: 15000 });
  if (!switched.ok) return { ok: false, reason: 'branch-switch-failed', message: String(switched.stderr || switched.stdout || '').trim() };
  const after = await submoduleHead(root);
  if (after !== targetSha) {
    await tryGit(root, ['switch', '--detach', targetSha], { timeout: 15000 });
    return { ok: false, reason: 'branch-tip-changed', branch: branch, head: after };
  }
  return { ok: true, branch: branch, action: 'created-tracking' };
}

/** 查找并切换到严格匹配的开发分支，返回切换结果；不匹配时返回原因。扩展宿主和测试线程调用。 */
async function switchToStrictBranch(root, component, targetSha, currentBranch, options) {
  const found = await findStrictBranch(root, component, targetSha, currentBranch, options);
  if (!found.ok) return found;
  if (found.kind === 'remote') return createTrackingBranch(root, found.branch, targetSha, options);
  if (found.branch === currentBranch) {
    return { ok: true, branch: found.branch, action: 'already-on-branch' };
  }
  const switched = await tryGit(root, ['switch', found.branch], { timeout: 15000 });
  if (!switched.ok) return { ok: false, reason: 'branch-switch-failed', message: String(switched.stderr || switched.stdout || '').trim() };
  const after = await submoduleHead(root);
  if (after !== targetSha) {
    await tryGit(root, ['switch', '--detach', targetSha], { timeout: 15000 });
    return { ok: false, reason: 'branch-tip-changed', branch: found.branch, head: after };
  }
  return { ok: true, branch: found.branch, action: 'switched-local' };
}

/** 读取同步状态文件，文件不存在或损坏时返回 null。扩展宿主和测试线程调用。 */
function readState(root) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(path.resolve(root), STATE_REL), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const gitlinks = {};
    if (value.gitlinks && typeof value.gitlinks === 'object' && !Array.isArray(value.gitlinks)) {
      for (const key of Object.keys(value.gitlinks)) {
        const rel = normalizeRelative(key);
        if (rel && OID_RE.test(String(value.gitlinks[key] || ''))) gitlinks[rel] = String(value.gitlinks[key]).toLowerCase();
      }
    }
    const pendingRemoved = [];
    for (const item of Array.isArray(value.pendingRemoved) ? value.pendingRemoved : []) {
      if (!item || typeof item !== 'object') continue;
      const rel = normalizeRelative(item.path);
      if (rel && OID_RE.test(String(item.sha || ''))) pendingRemoved.push({ path: rel, sha: String(item.sha).toLowerCase() });
    }
    return { productHead: String(value.productHead || '').toLowerCase(), gitlinks: gitlinks, pendingRemoved: pendingRemoved };
  } catch (_) { return null; }
}

/** 原子写入同步状态文件。扩展宿主和测试线程调用。 */
function writeState(root, state) {
  const file = path.join(path.resolve(root), STATE_REL);
  const temp = file + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    try { fs.renameSync(temp, file); }
    catch (_) {
      try { fs.copyFileSync(temp, file); }
      finally { try { fs.unlinkSync(temp); } catch (_2) { /* 临时文件已删除 */ } }
    }
  } catch (_) { /* 状态文件失败不阻断同步 */ }
}

/** 判断路径是否是产品仓内真实目录，拒绝符号链接和越界路径。扩展宿主和测试线程调用。 */
function safeDirectory(root, absolute) {
  if (!absolute) return false;
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const base = fs.realpathSync.native(path.resolve(root));
    const target = fs.realpathSync.native(absolute);
    const relative = path.relative(base, target);
    return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch (_) { return false; }
}

/** 调用 git submodule update 恢复指定路径，返回成功或错误文本。扩展宿主和测试线程调用。 */
async function updateSubmodule(root, rel, options) {
  const opts = options || {};
  const args = [];
  if (opts.allowFileProtocol) args.push('-c', 'protocol.file.allow=always');
  args.push('submodule', 'update', '--init');
  if (opts.fetch === false) args.push('--no-fetch');
  args.push('--', rel);
  const timeout = Number.isFinite(opts.fetchTimeoutMs) && opts.fetchTimeoutMs > 0
    ? opts.fetchTimeoutMs : (opts.fetch === false ? 15000 : 45000);
  const result = await tryGit(root, args, { timeout: timeout, env: { GIT_TERMINAL_PROMPT: '0' } });
  if (result.ok) return { ok: true, stdout: result.stdout, stderr: result.stderr };
  return { ok: false, message: String(result.stderr || result.stdout || 'git submodule update 失败').trim() };
}

/** 安全清理被新树移除的旧 Gitlink 工作目录，保留 .git/modules 缓存并返回处理结果。扩展宿主和测试线程调用。 */
async function removeRemovedSubmodule(root, rel, oldSha, options) {
  const absolute = safeAbsolute(root, rel);
  if (!absolute) return { path: rel, status: 'preserved', reason: 'unsafe-path' };
  let stat;
  try { stat = fs.lstatSync(absolute); }
  catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { path: rel, status: 'removed', reason: 'already-missing' };
    return { path: rel, status: 'error', reason: 'stat-failed', message: String(error && error.message || error) };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || !safeDirectory(root, absolute)) {
    return { path: rel, status: 'preserved', reason: 'unsafe-path' };
  }
  try {
    if (!fs.lstatSync(path.join(absolute, '.git')).isFile()) {
      return { path: rel, status: 'preserved', reason: 'inline-git' };
    }
  } catch (_) { /* 交给 resolveGitDirs 判断 */ }
  const dirs = resolveGitDirs(absolute);
  if (!dirs) {
    try {
      const entries = fs.readdirSync(absolute);
      if (!entries.length) {
        fs.rmdirSync(absolute);
        return { path: rel, status: 'removed', reason: 'empty-directory' };
      }
    } catch (error) {
      return { path: rel, status: 'error', reason: 'remove-empty-failed', message: String(error && error.message || error) };
    }
    return { path: rel, status: 'preserved', reason: 'missing-git' };
  }
  const gitInside = path.relative(absolute, dirs.gitDir);
  if (gitInside && !gitInside.startsWith('..') && !path.isAbsolute(gitInside)) {
    return { path: rel, status: 'preserved', reason: 'inline-git' };
  }
  const head = await submoduleHead(absolute);
  if (!head || head !== oldSha) return { path: rel, status: 'preserved', reason: 'head-mismatch' };
  const clean = await worktreeClean(absolute);
  if (!clean.clean) return { path: rel, status: 'preserved', reason: clean.reason, message: clean.message || '' };
  if (options && options.dryRun) return { path: rel, status: 'would-remove', reason: 'dry-run' };
  const trashRoot = path.join(path.resolve(root), TRASH_REL);
  const name = rel.replace(/[^A-Za-z0-9._-]+/g, '_') + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  const trash = path.join(trashRoot, name);
  try {
    fs.mkdirSync(trashRoot, { recursive: true });
    await fs.promises.rename(absolute, trash);
  } catch (error) {
    return { path: rel, status: 'error', reason: 'rename-failed', message: String(error && error.message || error) };
  }
  try { await fs.promises.rm(trash, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch (_) { return { path: rel, status: 'removed', reason: 'trash-left' }; }
  return { path: rel, status: 'removed', reason: 'clean' };
}

/** 把严格分支失败明细整理为对账字段，供警告和状态结果使用。扩展宿主和测试线程调用。 */
function branchFailureFields(result) {
  const source = result || {};
  const out = { branchAction: 'preserved' };
  if (source.reason) out.branchReason = source.reason;
  if (source.branch) out.candidateBranch = source.branch;
  if (Array.isArray(source.candidates)) out.candidateBranches = source.candidates.slice();
  if (source.localOid) out.localBranchOid = source.localOid;
  if (source.remoteOid) out.candidateRemoteOid = source.remoteOid;
  if (source.head) out.branchHead = source.head;
  if (source.message) out.branchMessage = source.message;
  return out;
}

/** 恢复或更新一个当前 Gitlink 对应的子模块，仅在分支最新提交等于 Gitlink 时自动切换。扩展宿主和测试线程调用。 */
async function ensureCurrentSubmodule(root, rel, targetSha, options) {
  const opts = options || {};
  const component = opts.component || null;
  const absolute = safeAbsolute(root, rel);
  if (!absolute) return { path: rel, status: 'preserved', reason: 'unsafe-path' };
  let stat = null;
  try { stat = fs.lstatSync(absolute); }
  catch (error) {
    if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
      return { path: rel, status: 'error', reason: 'stat-failed', message: String(error && error.message || error) };
    }
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory() || !safeDirectory(root, absolute)) {
      return { path: rel, status: 'preserved', reason: 'unsafe-path' };
    }
    const dirs = resolveGitDirs(absolute);
    if (!dirs) {
      let entries = [];
      try { entries = fs.readdirSync(absolute); }
      catch (error) { return { path: rel, status: 'error', reason: 'read-failed', message: String(error && error.message || error) }; }
      if (entries.length) return { path: rel, status: 'preserved', reason: 'uninitialized-nonempty' };
    } else {
      const before = await submoduleHead(absolute);
      const beforeBranch = await submoduleBranch(absolute);
      const clean = await worktreeClean(absolute);
      if (!clean.clean) {
        return {
          path: rel, status: 'preserved', reason: clean.reason, message: clean.message || '',
          head: before || null, branch: beforeBranch || null
        };
      }
      if (before && before === targetSha) {
        if (opts.dryRun) {
          const found = await findStrictBranch(absolute, component, targetSha, beforeBranch, Object.assign({}, opts, { fetch: false }));
          if (found.ok && found.kind === 'local' && found.branch === beforeBranch) {
            return { path: rel, status: 'ok', head: before, branch: beforeBranch, branchAction: 'already-on-branch' };
          }
          if (found.ok) {
            return {
              path: rel, status: 'would-update', from: before, to: before, branch: found.branch,
              fromBranch: beforeBranch || null,
              branchAction: found.kind === 'remote' ? 'would-create-tracking' : 'would-switch-local'
            };
          }
          return Object.assign({
            path: rel, status: 'preserved', reason: found.reason || 'branch-unavailable',
            head: before, branch: beforeBranch || null
          }, branchFailureFields(found));
        }
        const switched = await switchToStrictBranch(absolute, component, targetSha, beforeBranch, opts);
        if (switched.ok) {
          if (switched.action === 'already-on-branch') {
            return { path: rel, status: 'ok', head: before, branch: switched.branch, branchAction: switched.action };
          }
          return {
            path: rel, status: 'updated', from: before, to: before,
            fromBranch: beforeBranch || null, branch: switched.branch, branchAction: switched.action
          };
        }
        return Object.assign({
          path: rel, status: 'preserved', reason: switched.reason || 'branch-unavailable',
          head: before, branch: beforeBranch || null
        }, branchFailureFields(switched));
      }
      if (opts.dryRun) {
        return {
          path: rel, status: 'would-update', from: before || null, to: targetSha,
          fromBranch: beforeBranch || null
        };
      }
    }
  }
  if (opts.dryRun) return { path: rel, status: 'would-update', from: null, to: targetSha };
  const updated = await updateSubmodule(root, rel, opts);
  if (!updated.ok) return { path: rel, status: 'error', reason: 'update-failed', message: updated.message };
  const head = await submoduleHead(absolute);
  const dirs = resolveGitDirs(absolute);
  if (!dirs || !head) return { path: rel, status: 'error', reason: 'update-incomplete', message: '更新后未找到有效子模块仓库' };
  if (head !== targetSha) return { path: rel, status: 'error', reason: 'head-mismatch', message: '期望 ' + targetSha + '，实际 ' + head };
  const branch = await submoduleBranch(absolute);
  const switched = await switchToStrictBranch(absolute, component, targetSha, branch, opts);
  if (switched.ok) {
    return { path: rel, status: 'updated', to: head, branch: switched.branch, branchAction: switched.action };
  }
  return Object.assign({ path: rel, status: 'updated', to: head }, branchFailureFields(switched));
}

/** 过滤出最上层移除路径，避免父子路径重复清理。扩展宿主和测试线程调用。 */
function topLevelRemoved(map) {
  const sorted = Array.from(map.entries()).sort(function (a, b) { return a[0].length - b[0].length || a[0].localeCompare(b[0]); });
  const out = [];
  for (const item of sorted) {
    if (out.some(function (parent) { return item[0] === parent[0] || item[0].startsWith(parent[0] + '/'); })) continue;
    out.push(item);
  }
  return out;
}

/** 在工程锁内执行一次当前产品树对账，返回更新、删除、保留和错误明细。扩展宿主和测试线程调用。 */
async function reconcileLocked(root, options) {
  const opts = options || {};
  const state = readState(root) || { productHead: '', gitlinks: {}, pendingRemoved: [] };
  const head = await currentHead(root);
  if (!head) return { schema: 1, root: root, from: '', to: '', updated: [], removed: [], preserved: [], errors: [], changed: false };
  const currentMap = await readTreeGitlinks(root, head);
  if (!currentMap) return { schema: 1, root: root, from: '', to: head, updated: [], removed: [], preserved: [], errors: [{ path: '', reason: 'tree-unreadable', message: '无法读取当前产品树' }], changed: false };
  let from = String(opts.fromCommit || '').trim().toLowerCase();
  if (!from && state.productHead && state.productHead !== head) from = state.productHead;
  let oldMap = null;
  if (from && from !== head && await commitExists(root, from)) oldMap = await readTreeGitlinks(root, from);
  const removedMap = new Map();
  if (oldMap) {
    for (const [rel, sha] of oldMap) if (!currentMap.has(rel)) removedMap.set(rel, sha);
  }
  for (const item of state.pendingRemoved || []) {
    if (item && item.path && !currentMap.has(item.path)) removedMap.set(item.path, item.sha);
  }
  const updated = [];
  const removed = [];
  const preserved = [];
  const errors = [];
  const componentByPath = new Map();
  try {
    for (const component of loadComponents(root).components) componentByPath.set(component.path, component);
  } catch (error) {
    errors.push({ path: '', reason: 'component-model-failed', message: String(error && error.message || error) });
  }
  const pending = new Map();
  for (const [rel, oldSha] of topLevelRemoved(removedMap)) {
    const conflicts = Array.from(currentMap.keys()).some(function (current) {
      return current === rel || current.startsWith(rel + '/') || rel.startsWith(current + '/');
    });
    if (conflicts) {
      preserved.push({ path: rel, role: 'removed', reason: 'current-gitlink-conflict' });
      pending.set(rel, oldSha);
      continue;
    }
    const result = await removeRemovedSubmodule(root, rel, oldSha, opts);
    if (result.status === 'removed' || result.status === 'would-remove') {
      removed.push(result);
      if (result.status === 'would-remove') pending.set(rel, oldSha);
    } else if (result.status === 'preserved') {
      preserved.push(Object.assign({ role: 'removed' }, result));
      pending.set(rel, oldSha);
    } else {
      errors.push(Object.assign({ role: 'removed' }, result));
      const absolute = safeAbsolute(root, rel);
      if (absolute && fs.existsSync(absolute)) pending.set(rel, oldSha);
    }
  }
  for (const [rel, targetSha] of Array.from(currentMap.entries()).sort(function (a, b) { return a[0].localeCompare(b[0]); })) {
    const submoduleOpts = Object.assign({}, opts, { component: componentByPath.get(rel) || null });
    const result = await ensureCurrentSubmodule(root, rel, targetSha, submoduleOpts);
    if (result.status === 'updated' || result.status === 'would-update') {
      updated.push(result);
      if (result.status === 'updated' && result.branchAction === 'preserved') {
        const warning = { path: rel, role: 'current', status: 'preserved', reason: result.branchReason || 'branch-unavailable' };
        for (const key of ['candidateBranch', 'candidateBranches', 'localBranchOid', 'candidateRemoteOid', 'branchMessage']) {
          if (result[key] !== undefined) warning[key] = result[key];
        }
        preserved.push(warning);
      }
    }
    else if (result.status === 'preserved') preserved.push(Object.assign({ role: 'current' }, result));
    else if (result.status === 'error') errors.push(Object.assign({ role: 'current' }, result));
  }
  const nextState = {
    schema: 1,
    productHead: head,
    gitlinks: Object.fromEntries(Array.from(currentMap.entries()).sort(function (a, b) { return a[0].localeCompare(b[0]); })),
    pendingRemoved: Array.from(pending.entries()).sort(function (a, b) { return a[0].localeCompare(b[0]); })
      .map(function (item) { return { path: item[0], sha: item[1] }; })
  };
  if (!opts.dryRun) writeState(root, nextState);
  return {
    schema: 1, root: root, from: from, to: head,
    updated: updated, removed: removed, preserved: preserved, errors: errors,
    changed: updated.length > 0 || removed.some(function (item) { return item.status === 'removed'; })
  };
}

/** 获取工程锁后对账当前产品树与子模块工作目录，返回结构化结果。扩展宿主和命令层调用。 */
async function reconcileSubmodules(options) {
  const opts = options || {};
  const rawRoot = String(opts.repoRoot || opts.root || '').trim();
  if (!rawRoot) throw new Error('缺少产品仓根目录');
  const root = path.resolve(rawRoot);
  const timeoutMs = Number.isFinite(opts.lockTimeoutMs) ? Math.max(0, opts.lockTimeoutMs) : 30000;
  const lease = await projectOperation.acquireProjectOperation(root, {
    purpose: 'yt-gitmodules:reconcile', timeoutMs: timeoutMs
  });
  try { return await reconcileLocked(root, opts); }
  finally { lease.release(); }
}

module.exports = {
  reconcileSubmodules, reconcileLocked,
  parseLsTreeGitlinks, normalizeRelative, safeAbsolute, readState, writeState,
  worktreeClean, updateSubmodule, ensureCurrentSubmodule, removeRemovedSubmodule
};
