'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  git, gitDirOf, currentHead, currentBranch, readHeadName,
  indexOidMap, isWorktreeClean
} = require('./git_exec');
const { isInstalled, isLocalInstalled } = require('./git_config');
const { loadTable, loadMeta, countByKind } = require('./enc_table');
const {
  detectKind, isStrictUtf8, hasUtf8Bom, parseMapped, encodeCp936,
  decodeCp936, firstUnencodable, roundtripOk, applyClean, applySmudge,
  wtToText, hasCrlf, encodeMapped
} = require('./encoding');
const {
  slashRel, isSourceExt, isLibRel, nativeStatusPath,
  sourceGlobs
} = require('./paths');
const { loadConfigPaths, matchesPrefix } = require('./config_paths');
const {
  loadRoundtripFailures, loadCp936Drops, loadFilterFail, loadCommitRejects,
  loadHandshakeReject
} = require('./observe');
const { loadLibWarnings } = require('./lib_encoding');
const { pendingLocalState } = require('./local_filter');
const { keilTreeStatus } = require('./keil_tree');
const { filterOperationBusy, encodingMismatchAsync } = require('./bootstrap');
const loadShared = require('./load_shared');
const { readOperation } = loadShared('project_operation');

/** 递归排序对象键，生成稳定状态摘要。 */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
  return out;
}

/** 计算 SHA-256。 */
function digest(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

/** 规范化文件参数并确认文件位于仓库内，返回绝对路径和相对路径。 */
function resolveFile(repoRoot, file) {
  if (!file || typeof file !== 'string') throw new Error('缺少 file 参数');
  const root = path.resolve(repoRoot);
  const abs = path.isAbsolute(file) ? path.resolve(file) : path.resolve(root, file);
  const rel = slashRel(path.relative(root, abs));
  if (!rel || rel === '.' || rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) {
    throw new Error('文件不在当前仓库中: ' + file);
  }
  return { abs: abs, rel: rel };
}

/** 判断路径是否被 Git 索引跟踪。 */
function isTracked(repoRoot, rel) {
  const map = indexOidMap(repoRoot);
  if (map) return map.has(rel);
  const r = git(repoRoot, ['ls-files', '--error-unmatch', '--', rel], { allowFail: true });
  return !!(r && r.status === 0);
}

/** 判断工作区文件是否被设置 skip-worktree。 */
function hasSkipWorktree(repoRoot, rel) {
  const r = git(repoRoot, ['ls-files', '-v', '--', rel], { allowFail: true });
  if (!r || r.status !== 0) return false;
  const line = String(r.stdout || '').split(/\r?\n/)[0] || '';
  return line.charAt(0) === 'S' || line.charAt(0) === 's';
}

/** 找出 Git 正在使用的锁文件。 */
function gitLocks(repoRoot) {
  const dir = gitDirOf(repoRoot);
  if (!dir) return [];
  const names = ['index.lock', 'HEAD.lock', 'packed-refs.lock', 'shallow.lock'];
  return names.filter((name) => {
    try { return fs.existsSync(path.join(dir, name)); } catch (_) { return false; }
  });
}

/** 从 native-status.json 读取未对齐路径。 */
function loadUnstable(repoRoot) {
  try {
    const value = JSON.parse(fs.readFileSync(nativeStatusPath(repoRoot), 'utf8'));
    return Array.isArray(value.unstable) ? value.unstable.map(String) : [];
  } catch (_) { return []; }
}

/** 判定编码表相对当前分支是否漂移，不写侧边文件。 */
function tableDriftReadOnly(repoRoot) {
  const meta = loadMeta(repoRoot);
  if (!meta || !meta.ref) return false;
  const ref = readHeadName(repoRoot);
  return !!(ref && meta.ref !== ref);
}

/** 生成给 Agent 的结构化 native 状态和稳定 revision。 */
async function nativeStatus(repoRoot) {
  const root = path.resolve(repoRoot);
  const installed = isInstalled(root);
  const localOn = isLocalInstalled(root);
  const table = loadTable(root);
  const meta = loadMeta(root) || null;
  let mismatch = [];
  if (installed) {
    try { mismatch = (await encodingMismatchAsync(root)) || []; } catch (_) { mismatch = []; }
  }
  let clean = null;
  try { clean = isWorktreeClean(root); } catch (_) { clean = null; }
  const roundtrip = loadRoundtripFailures(root);
  const drops = loadCp936Drops(root);
  const filterFail = loadFilterFail(root);
  const rejects = loadCommitRejects(root);
  const handshakeRaw = loadHandshakeReject(root);
  const handshake = handshakeRaw ? {
    at: handshakeRaw.at || '', pid: handshakeRaw.pid || null,
    raw: String(handshakeRaw.raw || '').slice(0, 500),
    headers: handshakeRaw.headers || {}
  } : null;
  const pending = pendingLocalState(root);
  const keil = keilTreeStatus(root);
  const operations = readOperation(root);
  const operationBusy = !!(operations.busy && operations.owner && (() => {
    try { process.kill(Number(operations.owner.pid), 0); return true; }
    catch (e) { return !!(e && e.code === 'EPERM'); }
  })());
  const localPaths = loadConfigPaths(root).paths.slice();
  const state = {
    schema: 1,
    readOnly: true,
    root: root,
    branch: currentBranch(root) || '',
    head: currentHead(root) || '',
    filter: {
      installed: installed,
      glob: sourceGlobs(root)
    },
    localConfig: {
      installed: localOn,
      paths: localPaths
    },
    table: {
      count: Object.keys(table).length,
      counts: countByKind(table),
      head: meta && meta.head || '',
      ref: meta && meta.ref || '',
      drift: tableDriftReadOnly(root)
    },
    worktree: {
      clean: clean,
      gitLocks: gitLocks(root),
      operationBusy: operationBusy,
      operation: operationBusy ? {
        purpose: operations.owner.purpose || '', pid: operations.owner.pid || null,
        startedAt: operations.owner.startedAt || ''
      } : null,
      filterOperationBusy: filterOperationBusy(root)
    },
    encodingMismatch: mismatch,
    unstable: loadUnstable(root),
    roundtripFailures: roundtrip,
    droppedCharacters: drops,
    commitRejects: rejects,
    filterFailures: {
      count: filterFail.count || 0, last: filterFail.last || '', at: filterFail.at || ''
    },
    handshakeReject: handshake,
    libraryWarnings: loadLibWarnings(root),
    localRecovery: pending,
    keilSync: keil
  };
  const revisionInput = {
    root: state.root, branch: state.branch, head: state.head, filter: state.filter,
    localConfig: state.localConfig, table: state.table, encodingMismatch: state.encodingMismatch,
    unstable: state.unstable, roundtripFailures: state.roundtripFailures,
    droppedCharacters: state.droppedCharacters, commitRejects: state.commitRejects,
    filterFailures: state.filterFailures, handshakeReject: state.handshakeReject,
    libraryWarnings: state.libraryWarnings,
    localRecovery: {
      pending: state.localRecovery.pending,
      snapshots: state.localRecovery.snapshots.map((item) => ({
        file: item.file, moved: item.moved, copied: item.copied, pendingCount: item.pendingCount
      })),
      keepFiles: state.localRecovery.keepFiles,
      orphanFiles: state.localRecovery.orphanFiles
    },
    keilSync: state.keilSync
  };
  state.revision = digest(JSON.stringify(stable(revisionInput)));
  return state;
}

/** 计算 CR 被去掉时的换行差异和 BOM 变化。 */
function lineAndBom(buffer, blob, kind) {
  return {
    worktreeCrlf: hasCrlf(buffer),
    blobCrlf: hasCrlf(blob),
    worktreeBom: hasUtf8Bom(buffer),
    blobBom: hasUtf8Bom(blob),
    addsBom: !hasUtf8Bom(buffer) && hasUtf8Bom(blob),
    normalizesNewlines: hasCrlf(buffer) && !hasCrlf(blob),
    targetKind: kind
  };
}

/** 模拟一个受管文件从工作区 UTF-8 写回原编码再 smudge 的完整过程。 */
function simulateManaged(buffer, mapped) {
  const workspaceKind = detectKind(buffer);
  const strictUtf8 = isStrictUtf8(buffer);
  let targetKind = mapped ? mapped.kind : parseMapped(encodeMapped(workspaceKind, hasCrlf(buffer))).kind;
  const crlf = !!(mapped && mapped.crlf);
  let requiresTableUpdate = false;
  if (targetKind === 'Ascii' && workspaceKind !== 'Ascii') {
    requiresTableUpdate = true;
    const text = strictUtf8 ? wtToText(buffer).replace(/\uFFFD/g, '') : decodeCp936(buffer);
    targetKind = strictUtf8 && roundtripOk(text) ? 'Gbk' : 'Utf8';
  }
  if (!strictUtf8) {
    return {
      workspaceKind: workspaceKind, workspaceUtf8: false, targetKind: targetKind, targetMapped: encodeMapped(targetKind, crlf),
      blob: Buffer.from(buffer), expectedWorktree: Buffer.from(buffer), lossless: false,
      unencodable: '', drops: [], requiresTableUpdate: requiresTableUpdate,
      lineAndBom: lineAndBom(buffer, buffer, targetKind), alreadyEncodedBytes: true
    };
  }
  const original = wtToText(buffer);
  const drops = [];
  for (let i = 0; i < original.length; i++) if (original.charCodeAt(i) === 0xFFFD) drops.push(i);
  let blob;
  let expected;
  let lossless = true;
  let unencodable = '';
  if (targetKind === 'Gbk') {
    let text = original.replace(/\uFFFD/g, '');
    if (!crlf) text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    blob = encodeCp936(text);
    const decoded = decodeCp936(blob);
    lossless = decoded === text;
    if (!lossless) unencodable = firstUnencodable(text);
    expected = Buffer.from(lossless ? decoded : text, 'utf8');
    if (drops.length) lossless = false;
  } else {
    blob = applyClean(targetKind, buffer, { crlf: crlf });
    expected = applySmudge(targetKind, blob);
    if (targetKind === 'Ascii' && workspaceKind !== 'Ascii') lossless = false;
  }
  return {
    workspaceKind: workspaceKind, workspaceUtf8: true, targetKind: targetKind,
    targetMapped: encodeMapped(targetKind, crlf), blob: blob, expectedWorktree: expected,
    lossless: lossless, unencodable: unencodable, drops: drops,
    requiresTableUpdate: requiresTableUpdate,
    lineAndBom: lineAndBom(buffer, blob, targetKind), alreadyEncodedBytes: false
  };
}

/** 查询单个文件对 Agent 编辑和提交是否安全，不写文件。 */
function fileStatus(repoRoot, file) {
  const root = path.resolve(repoRoot);
  const target = resolveFile(root, file);
  const rel = target.rel;
  const abs = target.abs;
  const installed = isInstalled(root);
  const source = isSourceExt(rel, root);
  const library = isLibRel(root, rel);
  const managed = installed && source && !library;
  const table = loadTable(root);
  const mappedRaw = table[rel] || '';
  const mapped = mappedRaw ? parseMapped(mappedRaw) : null;
  const tracked = isTracked(root, rel);
  const localProtected = matchesPrefix(rel, loadConfigPaths(root).overlay);
  const skipped = hasSkipWorktree(root, rel);
  let buffer;
  let exists = true;
  try { buffer = fs.readFileSync(abs); }
  catch (_) { exists = false; buffer = Buffer.alloc(0); }
  const workspaceKind = exists ? detectKind(buffer) : '';
  const strictUtf8 = exists ? isStrictUtf8(buffer) : false;
  const replacementPositions = [];
  const text = exists ? (strictUtf8 ? wtToText(buffer) : decodeCp936(buffer)) : '';
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xFFFD) replacementPositions.push(i);
  const sim = exists ? simulateManaged(buffer, mapped) : null;
  const issues = [];
  const addIssue = (code, severity, message) => issues.push({ code: code, severity: severity, message: message });
  if (!exists) addIssue('file-missing', 'error', '文件不存在');
  if (source && !installed) addIssue('filter-disabled', 'warning', 'native 过滤器未启用，源码编码不受保护');
  if (source && !library && !installed && !strictUtf8) {
    addIssue('not-utf8', 'warning', '过滤器关闭时当前源码不是 UTF-8；不能按 UTF-8 直接改写，需保留原编码或显式转换');
  }
  if (library) addIssue('library-excluded', 'error', '库目录不经过 UTF-8 过滤器，不能直接按普通真源编辑');
  if (localProtected || skipped) addIssue('local-only', 'warning', '该文件受本地配置保护，修改默认不会进入普通提交');
  if (managed) {
    if (!mapped && tracked) addIssue('missing-encoding-entry', 'warning', '编码表没有这个已跟踪文件的编码记录');
    if (!strictUtf8) addIssue('workspace-not-utf8', 'error', '受管工作区文件不是严格 UTF-8');
    if (sim && !sim.lossless) {
      addIssue(sim.unencodable ? 'unencodable' : 'roundtrip-loss', 'error',
        sim.unencodable ? ('原编码无法表示 ' + sim.unencodable) : '写回原编码会丢失字符或改变内容');
    }
    if (sim && sim.drops.length) addIssue('replacement-will-drop', 'error', '写回 GBK 时会丢弃 U+FFFD');
    if (sim && sim.requiresTableUpdate) addIssue('requires-table-update', 'warning', '当前 ASCII 文件写入非 ASCII 后需要重新 add 并登记新编码');
  }
  if (workspaceKind === 'Utf8' && library) addIssue('library-utf8-drift', 'warning', '库文件出现 UTF-8 文本，可能和 HEAD 原编码不一致');
  if (replacementPositions.length && strictUtf8) {
    addIssue('replacement-char', managed && sim && sim.targetKind === 'Gbk' ? 'error' : 'warning', '文件中存在 U+FFFD');
  }
  const commitMode = localProtected || skipped ? 'local-only' : (tracked ? 'normal' : 'untracked');
  const blocking = issues.filter((item) => item.severity === 'error');
  const baseLossless = managed ? !!(sim && sim.lossless)
    : (source && !library && !installed ? strictUtf8 : true);
  return {
    rel: rel,
    path: abs,
    exists: exists,
    tracked: tracked,
    source: source,
    library: library,
    localProtected: localProtected,
    skipWorktree: skipped,
    filter: { installed: installed, managed: managed, glob: sourceGlobs(root) },
    encoding: {
      mapped: mappedRaw || null,
      storedKind: mapped ? mapped.kind : null,
      storedCrlf: mapped ? mapped.crlf : false,
      workspaceKind: workspaceKind,
      workspaceUtf8: strictUtf8,
      targetKind: sim ? sim.targetKind : null,
      targetMapped: sim ? sim.targetMapped : null
    },
    content: {
      size: exists ? buffer.length : 0,
      utf8: strictUtf8,
      replacementPositions: replacementPositions.slice(0, 32),
      replacementCount: replacementPositions.length
    },
    simulation: sim && exists ? {
      lossless: sim.lossless,
      unencodable: sim.unencodable || null,
      droppedCharacters: sim.drops.slice(0, 32),
      droppedCount: sim.drops.length,
      requiresTableUpdate: sim.requiresTableUpdate,
      lineAndBom: sim.lineAndBom,
      blobDigest: digest(sim.blob),
      expectedWorktreeDigest: digest(sim.expectedWorktree),
      alreadyEncodedBytes: sim.alreadyEncodedBytes
    } : null,
    edit: {
      // safe 表示可按 UTF-8 编辑；过滤器关闭时非 UTF-8 源码仍须保留原编码，但不升级为阻断错误。
      safe: exists && !library && (!source || strictUtf8),
      commitMode: commitMode,
      commitVisible: commitMode !== 'local-only',
      lossless: exists && baseLossless,
      willCommitCurrentBytes: exists && commitMode !== 'local-only' && baseLossless && (!sim || !sim.requiresTableUpdate),
      blocking: blocking.length > 0,
      issues: issues
    }
  };
}

/**
 * 模拟检查一组文件，返回总体是否无阻塞和每文件结果；summary 模式只保留需关注文件。
 * 扩展宿主和测试线程调用。
 */
function checkFiles(repoRoot, files, opts) {
  if (!Array.isArray(files) || !files.length) throw new Error('files 必须是非空数组');
  const detail = opts && opts.detail != null ? String(opts.detail).trim().toLowerCase() : 'full';
  if (detail !== 'full' && detail !== 'summary') throw new Error('detail 只能是 full 或 summary');
  const root = path.resolve(repoRoot);
  const items = files.map((file) => fileStatus(root, String(file)));
  // 审计阻断只来自 error；filter 关闭时的非 UTF-8 文件仍不可直接按 UTF-8 编辑，但不是文件错误。
  const blockingFiles = items.filter((item) => item.edit.blocking).map((item) => item.rel);
  const needsRestageFiles = items.filter((item) => item.simulation && item.simulation.requiresTableUpdate).map((item) => item.rel);
  const warnings = [];
  for (const item of items) {
    for (const issue of item.edit.issues) if (issue.severity === 'warning') warnings.push({ file: item.rel, code: issue.code, message: issue.message });
  }
  const result = {
    schema: 1, readOnly: true, root: root,
    ok: blockingFiles.length === 0,
    summary: {
      files: items.length,
      blocking: blockingFiles.length,
      warnings: warnings.length,
      lossless: items.filter((item) => item.edit.lossless).length,
      safeToEdit: items.filter((item) => item.edit.safe).length,
      localOnly: items.filter((item) => item.edit.commitMode === 'local-only').length,
      needsRestage: needsRestageFiles.length
    },
    blockingFiles: blockingFiles,
    needsRestageFiles: needsRestageFiles,
    warnings: warnings,
    files: items,
    revision: digest(JSON.stringify(stable(items.map((item) => ({
      rel: item.rel, mapped: item.encoding.mapped, workspaceKind: item.encoding.workspaceKind,
      simulation: item.simulation, issues: item.edit.issues
    })))))
  };
  if (detail === 'summary') {
    const attention = items.filter((item) => item.edit.blocking || !item.edit.safe || !item.edit.lossless
      || item.edit.issues.length > 0 || (item.simulation && item.simulation.requiresTableUpdate));
    result.detail = 'summary';
    result.files = attention;
    result.omittedFiles = items.length - attention.length;
  }
  return result;
}

/** 返回编烧树同步差异，不执行同步。 */
function syncStatus(repoRoot) {
  const root = path.resolve(repoRoot);
  const sync = keilTreeStatus(root);
  return Object.assign({ schema: 1, readOnly: true, root: root, revision: digest(JSON.stringify(stable(sync))) }, sync);
}

/** 返回待恢复本地配置快照的只读状态。 */
function recoveryStatus(repoRoot) {
  const root = path.resolve(repoRoot);
  const pending = pendingLocalState(root);
  return Object.assign({ schema: 1, readOnly: true, root: root, revision: digest(JSON.stringify(stable(pending))) }, pending);
}

/** 读取 Git 工作树和索引里的改动文件，返回状态、路径和源码文件列表。扩展宿主和测试线程调用。 */
function changedFiles(repoRoot) {
  const root = path.resolve(repoRoot);
  const result = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { allowFail: true });
  if (!result || result.status !== 0) {
    return { available: false, files: [], sourceFiles: [], error: String(result && result.stderr || 'git status 失败').trim() };
  }
  const parts = String(result.stdout || '').split('\0');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  const files = [];
  const sourceFiles = [];
  for (let i = 0; i < parts.length; i++) {
    const record = parts[i];
    if (!record || record.length < 4) continue;
    const status = record.slice(0, 2);
    const rel = slashRel(record.slice(3));
    if (/[RC]/.test(status) && i + 1 < parts.length) i += 1;
    if (!rel) continue;
    files.push({ status: status, path: rel });
    if (isSourceExt(rel, root)) sourceFiles.push(rel);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  sourceFiles.sort((a, b) => a.localeCompare(b));
  return { available: true, files: files, sourceFiles: sourceFiles, error: null };
}

/** 把 Git 改动记录分成源文件、头文件、yt_version 和其他文件。扩展宿主和测试线程调用。 */
function classifyChangedFiles(files) {
  const out = { sources: [], headers: [], ytVersion: [], other: [] };
  for (const item of files || []) {
    const rel = slashRel(item && item.path || '');
    if (!rel) continue;
    const entry = { path: rel, status: item.status || '' };
    if (/(^|\/)yt_version\.h$/i.test(rel)) out.ytVersion.push(entry);
    else if (/\.(c|cc|cpp|cxx)$/i.test(rel)) out.sources.push(entry);
    else if (/\.(h|hh|hpp|hxx)$/i.test(rel)) out.headers.push(entry);
    else out.other.push(entry);
  }
  return out;
}

/** 比较 yt_version.h 与 Git HEAD 的宏定义，返回新旧值发生变化的宏。扩展宿主和测试线程调用。 */
function changedMacroDefines(repoRoot, relPath) {
  const root = path.resolve(repoRoot);
  const rel = slashRel(relPath || 'core/core_common/yt_version.h');
  const result = git(root, ['diff', 'HEAD', '--unified=0', '--', rel], { allowFail: true });
  if (!result || result.status !== 0) return [];
  const oldValues = new Map();
  const newValues = new Map();
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    if (/^(---|\+\+\+)/.test(line)) continue;
    const add = line.startsWith('+');
    const remove = line.startsWith('-');
    if (!add && !remove) continue;
    const body = line.slice(1);
    const match = body.match(/^\s*#\s*define\s+([A-Za-z_]\w*)(?:\s+(.*))?$/);
    if (!match) continue;
    const value = String(match[2] || '').replace(/\/\/.*$/, '').trim();
    (add ? newValues : oldValues).set(match[1], value);
  }
  const names = new Set(Array.from(oldValues.keys()).concat(Array.from(newValues.keys())));
  const out = [];
  for (const name of Array.from(names).sort()) {
    const oldValue = oldValues.has(name) ? oldValues.get(name) : null;
    const newValue = newValues.has(name) ? newValues.get(name) : null;
    if (oldValue !== newValue) out.push({ macro: name, oldValue: oldValue, newValue: newValue });
  }
  return out;
}

/** 合并 Git、native 安全、code 上下文和 Keil 状态，生成一次改动前预检结果。扩展宿主和测试线程调用。 */
function preflightView(repoRoot, changed, nativeCheck, code, keil) {
  const root = path.resolve(repoRoot);
  const gitInfo = changed || { available: false, files: [], sourceFiles: [], error: '未取得 Git 状态' };
  const codeInfo = code && typeof code === 'object' ? code : null;
  const keilInfo = keil && typeof keil === 'object' ? keil : null;
  const nextActions = [];
  if (!gitInfo.available) nextActions.push({ tool: 'git', action: '检查 Git 工作区状态' });
  if (!codeInfo || codeInfo.available === false) nextActions.push({ tool: 'zkz_code_context', action: '确认代码扩展和工程配置可用' });
  else if (codeInfo.compileCommands && codeInfo.compileCommands.current === false) {
    nextActions.push({ tool: 'zkz_refresh_compile_commands', action: '刷新落后的编译数据库' });
  }
  if (nativeCheck && ((nativeCheck.blockingFiles && nativeCheck.blockingFiles.length)
    || (nativeCheck.summary && nativeCheck.summary.blocking > 0))) {
    nextActions.push({ tool: 'zkz_native_check_files', action: '处理编码或库目录阻断' });
  }
  if (keilInfo && keilInfo.needsBuild === true) nextActions.push({ tool: 'zkz_build', action: '构建当前源码' });
  if (gitInfo.files && gitInfo.files.length) {
    nextActions.push({ tool: 'zkz_check_impact', action: '按改动文件检查受影响翻译单元' });
  }
  const result = {
    schema: 1,
    readOnly: true,
    root: root,
    generatedAt: new Date().toISOString(),
    git: {
      available: !!gitInfo.available,
      clean: !!(gitInfo.available && gitInfo.files && gitInfo.files.length === 0),
      changedCount: gitInfo.files ? gitInfo.files.length : 0,
      sourceCount: gitInfo.sourceFiles ? gitInfo.sourceFiles.length : 0,
      files: (gitInfo.files || []).slice(0, 100),
      truncated: !!(gitInfo.files && gitInfo.files.length > 100),
      error: gitInfo.error || null
    },
    native: nativeCheck ? {
      ok: !!nativeCheck.ok,
      summary: nativeCheck.summary || null,
      blockingFiles: nativeCheck.blockingFiles || [],
      warnings: nativeCheck.warnings || [],
      omittedFiles: nativeCheck.omittedFiles == null ? 0 : nativeCheck.omittedFiles
    } : null,
    code: codeInfo ? {
      available: codeInfo.available !== false,
      revision: codeInfo.revision || '',
      configuration: codeInfo.configuration || null,
      compileCommands: codeInfo.compileCommands ? {
        current: !!codeInfo.compileCommands.current,
        reasons: codeInfo.compileCommands.reasons || [],
        entries: codeInfo.compileCommands.entries == null ? null : codeInfo.compileCommands.entries
      } : null,
      macros: codeInfo.macros && codeInfo.macros.values ? codeInfo.macros.values : null,
      error: codeInfo.error || null
    } : { available: false, error: 'code 扩展未响应' },
    keil: keilInfo ? {
      available: keilInfo.available !== false,
      flavor: keilInfo.flavor || '',
      target: keilInfo.target || '',
      busy: !!keilInfo.busy,
      needsBuild: keilInfo.needsBuild == null ? null : !!keilInfo.needsBuild,
      lastBuild: keilInfo.lastBuild ? {
        status: keilInfo.lastBuild.status || '',
        verified: !!keilInfo.lastBuild.verified,
        summary: keilInfo.lastBuild.summary || null
      } : null,
      nativeIssue: keilInfo.native && keilInfo.native.issue || null,
      error: keilInfo.error || null
    } : { available: false, error: 'keil 扩展未响应' },
    nextActions: nextActions
  };
  result.revision = digest(stable({
    root: result.root, git: result.git.files, code: result.code.revision,
    codeCurrent: result.code.compileCommands && result.code.compileCommands.current,
    native: result.native && result.native.summary, keil: result.keil
  }));
  return result;
}

/** 取诊断消息首行，返回用于聚合比较的文本。扩展宿主和测试线程调用。 */
function diagnosticFirstLine(value) {
  return String(value == null ? '' : value).split(/\r?\n/)[0].trim();
}

/** 把不同扩展返回的诊断合并去重，保留多来源并按文件和行排序。扩展宿主和测试线程调用。 */
function mergeDiagnostics(repoRoot, groups) {
  const root = path.resolve(repoRoot);
  const severityRank = { error: 4, warning: 3, information: 2, hint: 1, unknown: 0 };
  const byKey = new Map();
  const bySource = {};
  let duplicatesRemoved = 0;
  for (const group of groups || []) {
    const source = String(group && group.source || 'unknown');
    bySource[source] = (bySource[source] || 0) + (group && Array.isArray(group.diagnostics) ? group.diagnostics.length : 0);
    for (const raw of group && group.diagnostics || []) {
      if (!raw) continue;
      const abs = path.isAbsolute(String(raw.file || '')) ? path.resolve(String(raw.file)) : path.resolve(root, String(raw.file || ''));
      const rel = slashRel(path.relative(root, abs));
      const severity = ['error', 'warning', 'information', 'hint'].includes(raw.severity) ? raw.severity : 'unknown';
      const message = diagnosticFirstLine(raw.message);
      const item = {
        file: rel || slashRel(raw.file), line: Number(raw.line) || 0, column: Number(raw.column) || 0,
        severity: severity, code: raw.code == null ? null : String(raw.code), message: message,
        sources: [source], phases: raw.phase ? [String(raw.phase)] : []
      };
      const key = [item.file.toLowerCase(), item.line, item.code || '', message.toLowerCase().replace(/\s+/g, ' ')].join('|');
      if (!byKey.has(key)) {
        byKey.set(key, item);
        continue;
      }
      duplicatesRemoved += 1;
      const old = byKey.get(key);
      if ((severityRank[item.severity] || 0) > (severityRank[old.severity] || 0)) {
        old.severity = item.severity;
        old.code = item.code || old.code;
      }
      if (item.column && !old.column) old.column = item.column;
      for (const value of item.sources) if (!old.sources.includes(value)) old.sources.push(value);
      for (const value of item.phases) if (!old.phases.includes(value)) old.phases.push(value);
    }
  }
  const items = Array.from(byKey.values()).sort((a, b) => a.file.localeCompare(b.file)
    || a.line - b.line || (severityRank[b.severity] || 0) - (severityRank[a.severity] || 0));
  const summary = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
  for (const item of items) {
    const key = item.severity === 'error' ? 'errors' : item.severity === 'warning' ? 'warnings'
      : item.severity === 'information' ? 'information' : item.severity === 'hint' ? 'hints' : 'unknown';
    summary[key] += 1;
  }
  return { diagnostics: items, summary: summary, bySource: bySource, duplicatesRemoved: duplicatesRemoved };
}

module.exports = {
  nativeStatus,
  fileStatus,
  checkFiles,
  syncStatus,
  recoveryStatus,
  changedFiles,
  classifyChangedFiles,
  changedMacroDefines,
  preflightView,
  mergeDiagnostics,
  gitLocks,
  simulateManaged,
  resolveFile
};
