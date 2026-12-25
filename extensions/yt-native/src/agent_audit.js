'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  git, gitDirOf, readHeadName, indexOidMap
} = require('./git_exec');
const { isLocalInstalled } = require('./git_config');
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
const workspaceModel = loadShared('workspace_model');
const { readOperation } = loadShared('project_operation');
const gitWorkspace = loadShared('git_workspace');
const nativeInstalled = loadShared('native_installed');
const ytSettings = loadShared('yt_settings');

const SUMMARY_FILE_LIMIT = 20;
const SUMMARY_WARNING_LIMIT = 40;

/** 递归排序对象键，生成稳定状态摘要。 */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
  return out;
}

/** native 开关关闭时返回 MCP 跳过结果，启用时返回 null；扩展宿主工具入口调用。 */
function toolSkip(repoRoot) {
  if (ytSettings.get(repoRoot, 'native', 'enabled', false) === true) return null;
  return {
    schema: 1,
    skipped: true,
    reason: 'native-disabled',
    message: 'yt-native 过滤器未启用，已跳过'
  };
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

/** 一次列出仓库中 skip-worktree 路径，Git 失败返回 null；批量文件审计调用。 */
function allSkipWorktree(repoRoot) {
  const r = git(repoRoot, ['ls-files', '-v', '-z'], { allowFail: true });
  if (!r || r.status !== 0) return null;
  const set = new Set();
  const entries = String(r.stdout || '').split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length <= 2 || (entry.charAt(0) !== 'S' && entry.charAt(0) !== 's')) continue;
    set.add(slashRel(entry.slice(2)));
  }
  return set;
}

/** 汇总批量文件审计共享的仓库事实，返回缓存状态对象；单次 checkFiles 调用。 */
function fileAuditState(repoRoot) {
  return {
    installed: nativeInstalled.isNativeInstalled(repoRoot),
    table: loadTable(repoRoot),
    configPaths: loadConfigPaths(repoRoot).overlay,
    indexOids: indexOidMap(repoRoot),
    skipWorktree: allSkipWorktree(repoRoot)
  };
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

/** 判定编码表相对当前分支是否漂移；可传入已读取的 ref，且不写侧边文件。 */
function tableDriftReadOnly(repoRoot, currentRef) {
  const meta = loadMeta(repoRoot);
  if (!meta || !meta.ref) return false;
  const ref = currentRef === undefined ? readHeadName(repoRoot) : currentRef;
  return !!(ref && meta.ref !== ref);
}

/** 生成给 Agent 的结构化 native 状态和稳定 revision。 */
async function nativeStatus(repoRoot, sharedWorkspace) {
  const root = path.resolve(repoRoot);
  const model = sharedWorkspace || await workspaceModel.getWorkspaceSnapshot(root);
  const installedReady = nativeInstalled.isNativeInstalledAsync(root);
  const installed = await installedReady;
  const workspace = model.submodules;
  const repository = model.git;
  const localOn = isLocalInstalled(root);
  const table = loadTable(root);
  const meta = loadMeta(root) || null;
  const installedReadyList = Promise.all(workspace.submodules.map((item) => item.initialized
    ? nativeInstalled.isNativeInstalledAsync(item.absolutePath)
    : Promise.resolve(false)));
  const mismatchReady = installed
    ? encodingMismatchAsync(root).then((value) => value || [], () => [])
    : Promise.resolve([]);
  let mismatch = [];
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
  const keil = keilTreeStatus(root, workspace);
  const mismatchAndInstalled = await Promise.all([mismatchReady, installedReadyList]);
  mismatch = mismatchAndInstalled[0];
  const submoduleInstalled = mismatchAndInstalled[1];
  const submodules = workspace.submodules.map((item, index) => {
    let native = null;
    if (item.initialized) {
      const files = loadTable(item.absolutePath);
      const ref = item.branch ? 'refs/heads/' + item.branch : (item.head ? 'detached' : '');
      native = {
        filterInstalled: !!submoduleInstalled[index],
        tableCount: Object.keys(files).length,
        tableDrift: tableDriftReadOnly(item.absolutePath, ref),
        worktreeClean: !item.dirty
      };
    }
    return Object.assign({}, item, { native: native });
  });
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
    branch: repository.branch || (repository.head ? 'detached' : ''),
    head: repository.head || '',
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
      clean: !repository.dirty,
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
    keilSync: keil,
    submodules: {
      present: workspace.present,
      count: submodules.length,
      items: submodules
    }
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
    keilSync: state.keilSync,
    submodules: state.submodules.items.map((item) => ({
      path: item.path, gitlink: item.gitlink, head: item.head, initialized: item.initialized,
      dirty: item.dirty, state: item.state, native: item.native
    }))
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

/** 查询单个文件对 Agent 编辑和提交是否安全，不写文件；批量调用可传仓库状态缓存。 */
function fileStatus(repoRoot, file, cache) {
  const productRoot = path.resolve(repoRoot);
  const target = resolveFile(productRoot, file);
  const repository = gitWorkspace.fileRepository(productRoot, target.abs);
  const root = repository.repositoryRoot;
  const rel = repository.repositoryRel;
  const displayRel = target.rel;
  const abs = target.abs;
  const cacheKey = cache && typeof cache.get === 'function' ? root.toLowerCase() : '';
  let state = cacheKey ? cache.get(cacheKey) : null;
  if (cacheKey && !state) {
    state = fileAuditState(root);
    cache.set(cacheKey, state);
  }
  const installed = state ? state.installed : nativeInstalled.isNativeInstalled(root);
  const source = isSourceExt(rel, root);
  const library = isLibRel(root, rel);
  const managed = installed && source && !library;
  const table = state ? state.table : loadTable(root);
  const mappedRaw = table[rel] || '';
  const mapped = mappedRaw ? parseMapped(mappedRaw) : null;
  const tracked = state
    ? (state.indexOids ? state.indexOids.has(rel) : isTracked(root, rel))
    : isTracked(root, rel);
  const localProtected = matchesPrefix(rel, state ? state.configPaths : loadConfigPaths(root).overlay);
  const skipped = state
    ? (state.skipWorktree ? state.skipWorktree.has(rel) : hasSkipWorktree(root, rel))
    : hasSkipWorktree(root, rel);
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
    rel: displayRel,
    repositoryRel: rel,
    path: abs,
    repository: {
      root: root,
      rel: rel,
      productRel: displayRel,
      submodule: repository.isSubmodule
    },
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

/** 生成摘要模式的单文件结果，移除内容摘要和大数组；文件审计调用。 */
function summaryFileStatus(item) {
  return {
    rel: item.rel,
    repositoryRel: item.repositoryRel,
    path: item.path,
    repository: item.repository,
    exists: item.exists,
    tracked: item.tracked,
    source: item.source,
    library: item.library,
    localProtected: item.localProtected,
    skipWorktree: item.skipWorktree,
    filter: item.filter,
    encoding: item.encoding,
    content: {
      size: item.content.size,
      utf8: item.content.utf8,
      replacementCount: item.content.replacementCount
    },
    simulation: item.simulation ? {
      lossless: item.simulation.lossless,
      unencodable: item.simulation.unencodable,
      droppedCount: item.simulation.droppedCount,
      requiresTableUpdate: item.simulation.requiresTableUpdate,
      lineAndBom: item.simulation.lineAndBom,
      alreadyEncodedBytes: item.simulation.alreadyEncodedBytes
    } : null,
    edit: item.edit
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
  const cache = new Map();
  const items = files.map((file) => fileStatus(root, String(file), cache));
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
    const listedFiles = attention.slice(0, SUMMARY_FILE_LIMIT).map(summaryFileStatus);
    const listedWarnings = warnings.slice(0, SUMMARY_WARNING_LIMIT);
    result.detail = 'summary';
    result.files = listedFiles;
    result.attentionFiles = attention.length;
    result.omittedFiles = items.length - attention.length;
    result.omittedAttentionFiles = attention.length - listedFiles.length;
    result.filesTruncated = result.omittedAttentionFiles > 0;
    result.warnings = listedWarnings;
    result.warningsOmitted = warnings.length - listedWarnings.length;
    result.warningsTruncated = result.warningsOmitted > 0;
  }
  return result;
}

/** 读取 Git 工作树和索引里的改动文件，返回状态、路径和源码文件列表。扩展宿主和测试线程调用。 */
function changedFiles(repoRoot) {
  const root = path.resolve(repoRoot);
  const workspace = gitWorkspace.submoduleSnapshot(root);
  const submodules = new Map(workspace.submodules.map((item) => [item.path, item]));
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
    if (submodules.has(rel)) continue;
    files.push({ status: status, path: rel });
    if (isSourceExt(rel, root)) sourceFiles.push(rel);
  }
  for (const sub of workspace.submodules) {
    if (!sub.initialized) {
      if (sub.gitlink && sub.head !== sub.gitlink) {
        files.push({ status: ' M', path: sub.path, repository: sub.path, state: sub.state });
      }
      continue;
    }
    const subResult = git(sub.absolutePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { allowFail: true });
    let count = 0;
    if (subResult && subResult.status === 0) {
      const subParts = String(subResult.stdout || '').split('\0');
      for (const record of subParts) {
        if (!record || record.length < 4) continue;
        const subStatus = record.slice(0, 2);
        const subRel = slashRel(record.slice(3));
        if (!subRel) continue;
        const combined = sub.path + '/' + subRel;
        files.push({ status: subStatus, path: combined, repository: sub.path, repositoryPath: subRel });
        if (isSourceExt(subRel, sub.absolutePath)) sourceFiles.push(combined);
        count += 1;
      }
    }
    if (!count && sub.gitlink && sub.head && sub.gitlink !== sub.head) {
      files.push({ status: ' M', path: sub.path, repository: sub.path, state: sub.state });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  sourceFiles.sort((a, b) => a.localeCompare(b));
  return { available: true, files: files, sourceFiles: sourceFiles, error: null };
}

/** 合并 Git、native 安全、code 上下文和 Keil 状态，生成一次改动前预检结果。扩展宿主和测试线程调用。 */
function preflightView(repoRoot, changed, nativeCheck, code, keil, options) {
  const root = path.resolve(repoRoot);
  const opts = options && typeof options === 'object' ? options : {};
  const stage = String(opts.stage || 'before-edit');
  const workspaceRevision = opts.workspaceRevision || '';
  const gitInfo = changed || { available: false, files: [], sourceFiles: [], error: '未取得 Git 状态' };
  const codeInfo = code && typeof code === 'object' ? code : null;
  const keilInfo = keil && typeof keil === 'object' ? keil : null;
  const nextActions = [];
  const addAction = (tool, args, action, evidence) => nextActions.push({
    tool: tool, args: args || {}, action: action, evidence: evidence || '', workspaceRevision: workspaceRevision
  });
  if (!gitInfo.available) addAction('yt_native_status', { detail: 'full' }, '确认 Git 工作区状态', gitInfo.error || 'Git 状态不可用');
  if (!codeInfo || codeInfo.available === false) addAction('yt_code_context', { detail: 'full' }, '确认代码扩展和工程配置可用', '代码上下文不可用');
  else if (codeInfo.compileCommands && codeInfo.compileCommands.current === false) {
    addAction('yt_refresh_compile_commands', {}, '刷新落后的编译数据库', codeInfo.compileCommands.reasons || []);
  }
  if (nativeCheck && ((nativeCheck.blockingFiles && nativeCheck.blockingFiles.length)
    || (nativeCheck.summary && nativeCheck.summary.blocking > 0))) {
    const files = (nativeCheck.blockingFiles || []).map((item) => item.path || item.file || item).filter((value) => typeof value === 'string');
    addAction('yt_native_check_files', { files: files, detail: 'full' }, '处理编码或库目录阻断', files);
  }
  if (keilInfo && keilInfo.needsBuild === true) {
    addAction('yt_build', { includeLog: false }, '构建当前源码', keilInfo.input && keilInfo.input.digest || 'Keil 输入已变化');
  }
  if (gitInfo.files && gitInfo.files.length) {
    addAction('yt_check_impact', { action: 'symbols', detail: 'summary' }, '按改动文件检查受影响翻译单元', gitInfo.files.slice(0, 20));
  }
  const inputFile = opts.file ? String(opts.file).replace(/\\/g, '/') : '';
  if (inputFile && (!gitInfo.sourceFiles || gitInfo.sourceFiles.indexOf(inputFile) < 0)) {
    addAction('yt_check_impact', { action: 'file', file: inputFile, checkDiagnostics: false, detail: 'summary' },
      '查找该文件影响的构建单元', inputFile);
  }
  if (stage === 'pre-delivery' && keilInfo && keilInfo.needsBuild !== false) {
    addAction('yt_build', { includeLog: false }, '交付前确认源码对应当前产物', keilInfo.lastBuild ? keilInfo.lastBuild.status : '尚无构建结果');
  }
  const delivery = opts.delivery || null;
  if (stage === 'pre-delivery' && delivery && delivery.ok === false) {
    addAction('yt_gitmodules_check', { mode: 'delivery' }, '核对子模块固定值和交付状态', delivery.issues || []);
  }
  if (stage === 'diagnose' && opts.error) {
    addAction('yt_code_context', { detail: 'full' }, '按错误所属配置重新取证', String(opts.error).slice(0, 300));
  }
  const result = {
    schema: 1,
    readOnly: true,
    root: root,
    stage: stage,
    workspaceRevision: workspaceRevision,
    generatedAt: new Date().toISOString(),
    cached: false,
    partial: !!(gitInfo.available === false || !codeInfo || !keilInfo || gitInfo.truncated),
    scope: {
      file: inputFile || null,
      component: opts.component || null,
      files: (gitInfo.files || []).slice(0, 100),
      products: opts.affectedProducts || [],
      units: opts.affectedUnits || []
    },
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
      omittedFiles: nativeCheck.omittedFiles == null ? 0 : nativeCheck.omittedFiles,
      omittedAttentionFiles: nativeCheck.omittedAttentionFiles || 0,
      filesTruncated: !!nativeCheck.filesTruncated,
      warningsOmitted: nativeCheck.warningsOmitted || 0,
      warningsTruncated: !!nativeCheck.warningsTruncated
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
    delivery: delivery,
    nextActions: nextActions
  };
  result.revision = digest(stable({
    root: result.root, git: result.git.files, code: result.code.revision,
    codeCurrent: result.code.compileCommands && result.code.compileCommands.current,
    native: result.native && result.native.summary, keil: result.keil
  }));
  return result;
}

module.exports = {
  toolSkip,
  nativeStatus,
  fileStatus,
  checkFiles,
  changedFiles,
  preflightView,
  gitLocks,
  simulateManaged,
  resolveFile
};
