'use strict';

const fs = require('fs');
const path = require('path');
const { isWorktreeClean, currentHead, readHeadName, gitOutAsync, gitDirOf, indexBlobFingerprint } = require('./git_exec');
const { encodingMismatchFrom, parseDiffPaths, pathBatches } = require('./git_status');
const { isLibRel } = require('./paths');
const gitWorkspace = require('./load_shared')('git_workspace');
const { buildTable, loadTable, loadMeta, countByKind, noteTableRef, noteTableHead } = require('./enc_table');
const { installGitConfig, uninstallGitConfig, isInstalled } = require('./git_config');
const { installHooks, uninstallHooks } = require('./hooks');
const { atomicWriteJson, nativeStatusPath, ensureZkz, formatLocalNow } = require('./paths');
const { loadRoundtripFailures, loadCp936Drops, loadFilterFail, loadCommitRejects, FILTER_FAIL_LIMIT } = require('./observe');
const { reconcileCommitReject } = require('./precommit');
const { loadLibWarnings, libWarningsNotified } = require('./lib_encoding');
const {
  diskNeedsSmudge,
  smudgeWorktree,
  resmudgeStale,
  restoreOriginalStale,
  worktreeBytes
} = require('./materialize');

function tableDrift(repoRoot) {
  const meta = loadMeta(repoRoot);
  if (!meta) return false;
  if (!meta.ref) {
    noteTableRef(repoRoot, meta);
    return false;
  }
  const name = readHeadName(repoRoot);
  return !!(name && meta.ref !== name);
}

function charPos(message) {
  const m = /at (\d+)/.exec(String(message || ''));
  return m ? Number(m[1]) : undefined;
}

// 平时只表示过滤器开或关。编码对不上时改成文件数。返回状态栏文字。扩展宿主调用。
function barLabel(st) {
  if (!st || !st.installed) return 'native 关';
  const n = st.encodingMismatch && st.encodingMismatch.length;
  if (n === 1) return '1 个文件编码对不上';
  if (n > 1) return n + ' 个文件编码对不上';
  return 'native 开';
}

// 和状态栏悬停同一份文件名，启用和刷新写到输出。
function statusLines(st) {
  const lines = ['编码表 ' + ((st && st.tableCount) || 0) + ' 项'];
  const mismatch = (st && st.encodingMismatch) || [];
  if (mismatch.length) lines.push('编码对不上: ' + mismatch.slice(0, 8).join('、'));
  if (st && st.roundtripFails && st.roundtripFails.length) lines.push('编不回: ' + st.roundtripFails.slice(0, 8).join('、'));
  if (st && st.cp936Drops && st.cp936Drops.length) lines.push('丢掉字符: ' + st.cp936Drops.slice(0, 8).join('、'));
  ((st && st.commitRejects) || []).slice(0, 6).forEach((it) => {
    if (it && it.message) lines.push(it.message);
  });
  if (st && st.unstable && st.unstable.length) lines.push('未对齐: ' + st.unstable.slice(0, 8).join('、'));
  const libs = (st && st.libWarnings) || [];
  if (libs.length) lines.push('库编码: ' + libs.slice(0, 8).map((it) => it.rel).join('、'));
  if (st && (st.filterFails || 0) >= FILTER_FAIL_LIMIT) lines.push('过滤器连续失败，Git 可能不可用');
  if (st && st.tableDrift) lines.push('编码表对应的分支已变，将自动刷新');
  return lines;
}

// 菜单第一项用的动作：能编回的重新暂存，写不回的打开文件。
function encodingActions(st) {
  const rejects = (st && st.commitRejects) || [];
  const restage = [];
  const opens = [];
  const notes = [];
  const seen = new Set();
  rejects.forEach((item) => {
    if (!item) return;
    if (item.action === 'restage' && item.rel) {
      restage.push(item);
      seen.add(item.rel);
      return;
    }
    if (item.action === 'open' && item.rel) {
      opens.push(item);
      seen.add(item.rel);
      return;
    }
    if (item.message) notes.push(item);
  });
  const fails = (st && st.roundtripItems) || [];
  fails.forEach((item) => {
    const rel = item && item.rel;
    if (!rel || seen.has(rel)) return;
    seen.add(rel);
    opens.push({
      rel: rel,
      action: 'open',
      message: item.message || (rel + ' 编不回 GBK'),
      position: charPos(item.message)
    });
  });
  const drops = (st && st.cp936DropItems) || [];
  drops.forEach((item) => {
    const rel = item && item.rel;
    if (!rel || seen.has(rel)) return;
    seen.add(rel);
    const pos = Array.isArray(item.positions) && item.positions.length ? item.positions[0] : charPos(item.message);
    opens.push({
      rel: rel,
      action: 'open',
      message: item.message || (rel + ' 丢掉了字符'),
      position: pos
    });
  });
  const unstable = ((st && st.unstable) || []).filter((rel) => rel && !seen.has(rel));
  return { restage: restage, opens: opens, notes: notes, unstable: unstable };
}

function commitRejectsOf(repoRoot) {
  try { return reconcileCommitReject(repoRoot); } catch (_) { return loadCommitRejects(repoRoot); }
}

const mismatchCache = { root: '', at: 0, rels: [], running: false };
const MISMATCH_MS = 15000;

function cachedEncodingMismatch(repoRoot) {
  if (!repoRoot || mismatchCache.root !== repoRoot) return [];
  return mismatchCache.rels.slice();
}

// 只对点名的路径取补丁。整库 diff 会把 textconv 再跑一遍。失败返回 null。扩展宿主调用。
function diffChangedPaths(repoRoot, cached, paths) {
  const batches = pathBatches(paths);
  let chain = Promise.resolve('');
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    chain = chain.then((acc) => {
      if (acc == null) return null;
      const args = ['diff'];
      if (cached) args.push('--cached');
      args.push('--no-color', '--no-ext-diff', '--');
      return gitOutAsync(repoRoot, args.concat(batch)).then((text) => {
        if (text == null) return null;
        return acc + text;
      });
    });
  }
  return chain;
}

// 后台比较 status 和点名文件的补丁。没有已改源文件时不再跑 diff。返回编码对不上的路径。扩展宿主调用。
function encodingMismatchAsync(repoRoot) {
  const skip = (rel) => isLibRel(repoRoot, rel);
  return gitOutAsync(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=no']).then((status) => {
    if (status == null) return [];
    const paths = encodingMismatchFrom(status, [], [], skip, repoRoot);
    if (!paths.length) return [];
    return diffChangedPaths(repoRoot, false, paths).then((unstaged) => {
      if (unstaged == null) return [];
      return diffChangedPaths(repoRoot, true, paths).then((staged) => {
        if (staged == null) return [];
        return encodingMismatchFrom(status, parseDiffPaths(unstaged), parseDiffPaths(staged), skip, repoRoot);
      });
    });
  }).catch(() => []);
}

// 缓存过期时在后台重查。查完调用 onDone。同一时刻只跑一次。扩展宿主调用。
function scheduleEncodingMismatch(repoRoot, onDone) {
  if (!repoRoot || mismatchCache.running) return;
  if (mismatchCache.root === repoRoot && Date.now() - mismatchCache.at < MISMATCH_MS) return;
  mismatchCache.running = true;
  const root = repoRoot;
  encodingMismatchAsync(root).then((rels) => {
    mismatchCache.root = root;
    mismatchCache.at = Date.now();
    mismatchCache.rels = rels || [];
    mismatchCache.running = false;
    if (typeof onDone === 'function') onDone();
  }).catch(() => {
    mismatchCache.root = root;
    mismatchCache.at = Date.now();
    mismatchCache.rels = [];
    mismatchCache.running = false;
    if (typeof onDone === 'function') onDone();
  });
}

function statusSnapshot(repoRoot) {
  const installed = isInstalled(repoRoot);
  const encodingMismatch = installed ? cachedEncodingMismatch(repoRoot) : [];
  const files = loadTable(repoRoot);
  const n = Object.keys(files).length;
  let unstable = [];
  try {
    const p = nativeStatusPath(repoRoot);
    if (fs.existsSync(p)) {
      const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(obj.unstable)) unstable = obj.unstable;
    }
  } catch (_) { /* ignore */ }
  const roundtripFails = loadRoundtripFailures(repoRoot);
  const cp936Drops = loadCp936Drops(repoRoot);
  const ff = loadFilterFail(repoRoot);
  return {
    installed: installed,
    encodingMismatch: encodingMismatch,
    tableCount: n,
    counts: countByKind(files),
    unstable: unstable,
    roundtripFails: roundtripFails.map((x) => x.rel),
    roundtripItems: roundtripFails,
    cp936Drops: cp936Drops.map((x) => x.rel),
    cp936DropItems: cp936Drops,
    commitRejects: commitRejectsOf(repoRoot),
    tableDrift: tableDrift(repoRoot),
    filterFails: ff.count,
    filterFailLast: ff.last,
    filterFailNotified: ff.notified,
    libWarnings: loadLibWarnings(repoRoot),
    libWarningsNotified: libWarningsNotified(repoRoot)
  };
}

const filterOp = { busy: false, root: '', at: 0 };

function beginFilterOp(repoRoot) {
  filterOp.busy = true;
  filterOp.root = repoRoot || '';
  filterOp.at = Date.now();
}

function endFilterOp(repoRoot) {
  filterOp.busy = false;
  filterOp.root = repoRoot || '';
  filterOp.at = Date.now();
}

/** 当前进程是否正在执行启用或关闭过滤器。 */
function filterOperationBusy(repoRoot) {
  return !!(filterOp.busy && (!repoRoot || filterOp.root === repoRoot));
}

// 按 native.enabled 装上或卸掉过滤器。已启用时只按 native.glob 核对属性。返回启用结果。扩展宿主调用。
async function applyFilterSwitch(repoRoot, extensionRoot) {
  if (!repoRoot) return;
  if (filterOp.busy && filterOp.root === repoRoot) return;
  const { filterSwitchWanted, isInstalled, verifyGitConfig } = require('./git_config');
  const want = filterSwitchWanted(repoRoot);
  const on = isInstalled(repoRoot);
  const quiet = filterOp.root === repoRoot && Date.now() - filterOp.at < 800;
  if (quiet && want !== on) return;
  let result;
  if (want && !on) result = await enable(repoRoot, extensionRoot);
  else if (!want && on) result = disable(repoRoot);
  else if (want) verifyGitConfig(repoRoot, extensionRoot);
  const repositories = gitWorkspace.workspaceRepositories(repoRoot);
  for (let i = 1; i < repositories.length; i++) {
    const child = repositories[i];
    if (want && !isInstalled(child)) await enable(child, extensionRoot);
    else if (!want && isInstalled(child)) disable(child);
    else if (want) verifyGitConfig(child, extensionRoot);
  }
  return result;
}

async function enable(repoRoot, extensionRoot, opts) {
  const force = !!(opts && opts.force);
  const repositories = gitWorkspace.workspaceRepositories(repoRoot);
  if (!force) {
    for (const root of repositories) {
      if (isWorktreeClean(root)) continue;
      const err = new Error('工作区不干净，请先提交或暂存后再启用 zkz-native: ' + root);
      err.code = 'ZKZ_DIRTY';
      throw err;
    }
  }
  const results = [];
  for (const root of repositories) {
    const built = await buildTable(root);
    installGitConfig(root, extensionRoot);
    installHooks(root, extensionRoot);
    const sm = smudgeWorktree(root);
    const unstable = sm.unstable || [];
    try {
      ensureZkz(root);
      atomicWriteJson(nativeStatusPath(root), {
        unstable: unstable,
        at: formatLocalNow()
      });
    } catch (_) { /* ignore */ }
    results.push({
      root: root,
      installed: true,
      tableCount: Object.keys(built.files).length,
      counts: built.counts,
      unstable: unstable
    });
  }
  return Object.assign({}, results[0], { repositories: results });
}

function disable(repoRoot) {
  const results = [];
  for (const root of gitWorkspace.workspaceRepositories(repoRoot)) {
    uninstallGitConfig(root);
    if (!require('./git_config').isLocalInstalled(root)) uninstallHooks(root);
    const r = restoreOriginalStale(root);
    results.push({ root: root, installed: false, restored: r.checked, leftover: r.leftover });
  }
  return Object.assign({}, results[0], { repositories: results });
}

// 编烧同步前让编码表对上当前提交。同分支只改提交号，换分支才重算。重算过返回 true。扩展宿主调用。
async function settleEncodingTableOne(repoRoot) {
  const meta = loadMeta(repoRoot);
  const head = currentHead(repoRoot);
  const got = String(meta && meta.head || '').trim().toLowerCase();
  const want = String(head || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(got) || !/^[0-9a-f]{40}$/.test(want) || got === want) return false;
  const ref = readHeadName(repoRoot);
  if (meta.ref && ref && meta.ref === ref && ref.indexOf('refs/heads/') === 0) {
    noteTableHead(repoRoot, want);
    return false;
  }
  await silentRefresh(repoRoot, { from: meta.head, to: head });
  return true;
}

// 同时结算产品仓和已初始化子模块的编码表。任一仓库换到新提交时返回 true。扩展宿主调用。
async function settleEncodingTable(repoRoot) {
  let changed = false;
  for (const root of gitWorkspace.workspaceRepositories(repoRoot)) {
    if (await settleEncodingTableOne(root)) changed = true;
  }
  return changed;
}

// 索引锁还在就说明检出没写完。返回是否还被占用。扩展宿主调用。
function indexLocked(repoRoot) {
  const gitDir = gitDirOf(repoRoot);
  if (!gitDir) return false;
  try { return fs.existsSync(path.join(gitDir, 'index.lock')); }
  catch (_) { return false; }
}

// 等到索引锁消失再改编码表。超时仍返回 false。扩展宿主调用。
function waitIndexUnlocked(repoRoot) {
  const start = Date.now();
  function poll() {
    if (!indexLocked(repoRoot)) return Promise.resolve(true);
    if (Date.now() - start >= 60000) return Promise.resolve(false);
    return new Promise((resolve) => setTimeout(resolve, 100)).then(poll);
  }
  return poll();
}

// 换分支按当前 blob 重算编码，不沿用另一支改过的文件。检出未完成时先等索引锁。返回错误列表。扩展宿主调用。
async function silentRefresh(repoRoot, opts) {
  const errors = [];
  try {
    const from = opts && opts.from;
    const to = opts && opts.to;
    const span = !!(from && to && String(from) !== String(to));
    for (let pass = 0; pass < 3; pass++) {
      await waitIndexUnlocked(repoRoot);
      const before = indexBlobFingerprint(repoRoot);
      await buildTable(repoRoot, (span || pass > 0) ? { force: true } : {});
      const after = indexBlobFingerprint(repoRoot);
      if (before && after && before === after && !indexLocked(repoRoot)) break;
    }
  } catch (e) {
    errors.push('table: ' + String(e && e.message ? e.message : e));
  }
  return { errors: errors };
}

async function refreshOne(repoRoot, extensionRoot, opts) {
  const force = !!(opts && opts.force);
  const meta = loadMeta(repoRoot);
  const head = currentHead(repoRoot);
  if (!force && meta && meta.head && meta.head === head) {
    const files = loadTable(repoRoot);
    return {
      installed: isInstalled(repoRoot),
      tableCount: Object.keys(files).length,
      counts: countByKind(files),
      unstable: [],
      skipped: true
    };
  }
  if (extensionRoot) {
    const { verifyGitConfig } = require('./git_config');
    const { verifyHooks } = require('./hooks');
    verifyGitConfig(repoRoot, extensionRoot);
    verifyHooks(repoRoot, extensionRoot);
  }
  const built = await buildTable(repoRoot, force
    ? { force: true }
    : { from: meta && meta.head, to: head });
  if (force) resmudgeStale(repoRoot);
  return {
    installed: isInstalled(repoRoot),
    tableCount: Object.keys(built.files).length,
    counts: built.counts,
    unstable: []
  };
}

// 刷新产品仓和已初始化子模块的编码表；未安装过滤器的子模块保持不变。扩展宿主调用。
async function refresh(repoRoot, extensionRoot, opts) {
  const repositories = gitWorkspace.workspaceRepositories(repoRoot);
  const results = [];
  for (let i = 0; i < repositories.length; i++) {
    const root = repositories[i];
    if (i > 0 && !isInstalled(root)) continue;
    results.push(await refreshOne(root, extensionRoot, opts));
  }
  return Object.assign({}, results[0], { repositories: results });
}

module.exports = {
  enable,
  disable,
  applyFilterSwitch,
  beginFilterOp,
  endFilterOp,
  filterOperationBusy,
  refresh,
  silentRefresh,
  settleEncodingTable,
  statusSnapshot,
  barLabel,
  statusLines,
  encodingActions,
  scheduleEncodingMismatch,
  encodingMismatchAsync,
  resmudgeStale,
  diskNeedsSmudge,
  restoreOriginalStale,
  worktreeBytes,
  tableDrift
};
