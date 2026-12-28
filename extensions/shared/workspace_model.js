'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const gitWorkspace = require('./git_workspace');
const ytSettings = require('./yt_settings');

const REVISION_PREFIX = 'ws1-';
const GIT_STATUS_CONFIG = process.platform === 'win32' ? ['-c', 'core.fscache=false'] : [];
const snapshots = new Map();
const results = new Map();

/** 生成对象的稳定 JSON，键顺序不会改变内容修订号。扩展宿主和测试线程调用。 */
function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  return '{' + Object.keys(value).sort().filter((key) => value[key] !== undefined)
    .map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
}

/** 计算内容摘要；Buffer 直接按原始字节哈希，相同事实得到相同值。扩展宿主和测试线程调用。 */
function digest(value) {
  const input = Buffer.isBuffer(value) ? value
    : (value instanceof Uint8Array ? Buffer.from(value)
      : (typeof value === 'string' ? value : stable(value)));
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** 返回带版本前缀的稳定修订号。扩展宿主和测试线程调用。 */
function revision(value) {
  return REVISION_PREFIX + digest(value).slice(0, 24);
}

/** 读取文件原始内容摘要；文件不存在时返回固定标记。扩展宿主和测试线程调用。 */
function fileFingerprint(file) {
  try { return digest(fs.readFileSync(file)); }
  catch (error) { return error && error.code === 'ENOENT' ? 'missing' : 'unreadable'; }
}

/** 去掉 JSON 中的生成时间和耗时字段，避免仅重写元数据改变内容修订。扩展宿主和测试线程调用。 */
function semanticJson(value) {
  if (Array.isArray(value)) return value.map(semanticJson);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (/^(?:generatedAt|updatedAt|startedAt|finishedAt|checkedAt|at)$/.test(key)
      || /^(?:elapsedMs|durationMs|ms)$/.test(key)) continue;
    out[key] = semanticJson(value[key]);
  }
  return out;
}

/** 读取 JSON 文件并只对业务字段做摘要；非 JSON 文件按原字节摘要。扩展宿主和测试线程调用。 */
function semanticFileFingerprint(file) {
  if (!/\.json$/i.test(file)) return fileFingerprint(file);
  try { return digest(semanticJson(JSON.parse(fs.readFileSync(file, 'utf8')))); }
  catch (error) { return error && error.code === 'ENOENT' ? 'missing' : 'unreadable'; }
}

/** 生成只用于缓存校验的文件状态标记；它不进入修订号。扩展宿主和测试线程调用。 */
function fileMarker(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? [stat.size, stat.mtimeMs, stat.ctimeMs].join('|') : 'not-file';
  } catch (error) { return error && error.code === 'ENOENT' ? 'missing' : 'unreadable'; }
}

/** 运行只读 Git 命令并返回文本；不可用时返回空串。扩展宿主和测试线程调用。 */
function gitText(root, args) {
  try {
    return String(execFileSync(gitWorkspace.gitBin(), ['-C', path.resolve(root)].concat(args), {
      windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024
    }) || '');
  } catch (_) { return ''; }
}

/** 列出工作区中相对仓库根的脏文件，包含未跟踪文件。扩展宿主和测试线程调用。 */
function changedPaths(root) {
  const args = [
    ['diff', '--name-only', '-z'],
    ['diff', '--cached', '--name-only', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z']
  ];
  const out = new Set();
  for (const command of args) {
    for (const rel of gitText(root, command).split('\0')) if (rel) out.add(rel.replace(/\\/g, '/'));
  }
  return Array.from(out).sort();
}

/** 生成脏文件内容摘要，已脏文件再次改写也能改变工作区修订。扩展宿主和测试线程调用。 */
function changedFileFacts(root, paths) {
  const list = paths || changedPaths(root);
  return list.map((rel) => ({ path: rel, content: fileFingerprint(path.join(root, rel)) }));
}

/** 定位仓库的 git 目录；兼容 Git worktree 的 .git 文件。扩展宿主和测试线程调用。 */
function gitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    const match = /^gitdir:\s*(.+)$/mi.exec(fs.readFileSync(dotGit, 'utf8'));
    if (match) return path.resolve(root, match[1].trim());
  } catch (_) { /* 不是仓库时由调用方处理 */ }
  return '';
}

/** 读取不启动 Git 的 HEAD 文件指印，用于跨调用判断分支和提交变化。扩展宿主和测试线程调用。 */
function headMarker(root) {
  const dir = gitDir(root);
  if (!dir) return 'missing';
  try {
    const head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(.+)$/.exec(head);
    if (!ref) return digest(head);
    let target = '';
    try { target = fs.readFileSync(path.join(dir, ref[1]), 'utf8').trim(); } catch (_) { /* packed ref */ }
    if (!target) {
      const packed = path.join(dir, 'packed-refs');
      try {
        const row = fs.readFileSync(packed, 'utf8').split(/\r?\n/).find((line) => line.endsWith(' ' + ref[1]));
        target = row ? row.split(' ')[0] : '';
      } catch (_) { /* 没有 packed refs */ }
    }
    return digest(head + '\0' + target);
  } catch (_) { return 'unreadable'; }
}

/** 读取索引轻量标记；文件状态改变时要求重算快照。扩展宿主和测试线程调用。 */
function indexMarker(root) {
  const dir = gitDir(root);
  if (!dir) return 'missing';
  for (const name of ['index', 'sharedindex.' + digest(root).slice(0, 8)]) {
    try {
      return fileMarker(path.join(dir, name));
    } catch (_) { /* 尝试下一个索引文件 */ }
  }
  return 'missing';
}

/** 列出产品仓内参与状态判断的轻量文件，不包含调用统计等易变日志。扩展宿主和测试线程调用。 */
function trackedRuntimeFiles(root) {
  return [
    '.gitmodules', '.yt-gitmodules.json', '.yt/settings.jsonc',
    '.yt/run/encoding-table.json', '.yt/run/encoding-blob.json', '.yt/run/keil-stamp.json',
    '.yt/run/compile-commands-cache.json', '.yt/run/keil-build-state.json',
    '.yt/run/keil-dependency-report.json', 'compile_commands.json'
  ].map((rel) => ({ path: rel, content: fileMarker(path.join(root, rel)) }));
}

/** 读取子模块声明的远端地址，不访问网络。扩展宿主和测试线程调用。 */
function remoteOf(root) {
  return gitText(root, ['config', '--get', 'remote.origin.url']).trim();
}

/** 解析 Git porcelain v2 的脏路径，用于保留子模块工作区内容摘要。扩展宿主和测试线程调用。 */
function parsePorcelainPaths(raw) {
  const records = String(raw || '').split('\0');
  const out = new Set();
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    if (record.startsWith('1 ') || record.startsWith('2 ') || record.startsWith('u ')) {
      let offset = 0;
      for (let field = 0; field < 8; field++) {
        offset = record.indexOf(' ', offset);
        if (offset < 0) break;
        offset += 1;
      }
      if (offset > 0) out.add(record.slice(offset));
      if (record.startsWith('2 ')) i += 1;
    } else if (record.startsWith('? ') || record.startsWith('! ')) out.add(record.slice(2));
  }
  return Array.from(out).filter(Boolean).sort();
}

/** 生成缓存校验标记；只读少量文件和 HEAD/index，不重跑完整子模块快照。扩展宿主和测试线程调用。 */
function probeWorkspace(root, previous) {
  const files = trackedRuntimeFiles(root);
  const submodules = ((previous && previous.submodules && previous.submodules.submodules) || []).map((item) => ({
    path: item.path, head: item.initialized ? headMarker(item.absolutePath) : 'missing',
    index: item.initialized ? indexMarker(item.absolutePath) : 'missing'
  }));
  const artifacts = Object.keys((previous && previous.artifacts) || {}).map((file) => ({ file: file, content: fileMarker(file) }));
  return digest({ head: headMarker(root), index: indexMarker(root), files: files,
    submodules: submodules, artifacts: artifacts });
}

/** 读取工作区配置摘要；解析失败只标记 partial，不修改文件。扩展宿主和测试线程调用。 */
function settingsFacts(root) {
  const file = path.join(root, '.yt', 'settings.jsonc');
  if (!fs.existsSync(file)) return { path: file, present: false, values: null };
  try { return { path: file, present: true, values: semanticJson(ytSettings.load(root)) }; }
  catch (_) { return { path: file, present: true, values: null, unreadable: true }; }
}

/** 分析 native 事实：过滤器、编码表、本地保护和恢复快照。扩展宿主和测试线程调用。 */
function nativeFacts(root) {
  const config = gitText(root, ['config', '--get-regexp', '^filter\\.ytnative\\.']).trim();
  const keep = path.join(root, '.yt', 'local');
  let localEntries = [];
  try { localEntries = fs.readdirSync(keep).sort(); } catch (_) { localEntries = []; }
  let recovery = [];
  try {
    recovery = fs.readdirSync(path.join(root, '.yt', 'run')).filter((name) => /^shim-(?:snap|hold)-/.test(name)).sort()
      .map((name) => ({ name: name, digest: fileFingerprint(path.join(root, '.yt', 'run', name)) }));
  } catch (_) { recovery = []; }
  return {
    filterDigest: digest(config), filterInstalled: /filter\.ytnative\.(?:clean|smudge|process)/.test(config),
    encodingTable: semanticFileFingerprint(path.join(root, '.yt', 'run', 'encoding-table.json')),
    encodingBlob: semanticFileFingerprint(path.join(root, '.yt', 'run', 'encoding-blob.json')),
    settings: settingsFacts(root), localProtection: localEntries.length > 0, localEntries: localEntries,
    recovery: recovery
  };
}

/** 分析代码扩展事实：编译数据库、宏配置和源文件内容摘要。扩展宿主和测试线程调用。 */
function codeFacts(root, changed) {
  const versionFiles = changed.map((item) => item.path).filter((rel) => /yt_version\.h$/i.test(rel));
  const versionPath = gitText(root, ['ls-files', '-z', '*yt_version.h']).split('\0').filter(Boolean);
  const macroFiles = versionFiles.concat(versionPath).map((rel) => ({ path: rel, digest: fileFingerprint(path.join(root, rel)) }));
  return {
    compileDatabase: fileFingerprint(path.join(root, 'compile_commands.json')),
    compileCache: semanticFileFingerprint(path.join(root, '.yt', 'run', 'compile-commands-cache.json')),
    settings: settingsFacts(root),
    macroFiles: Array.from(new Map(macroFiles.map((item) => [item.path, item])).values()).sort((a, b) => a.path.localeCompare(b.path)),
    sources: digest(changed)
  };
}

/** 分析 Keil 事实：目标配置、构建输入和产物摘要。扩展宿主和测试线程调用。 */
function keilFacts(root, changed) {
  const projects = gitText(root, ['ls-files', '-z', '*.uvproj', '*.uvprojx']).split('\0').filter(Boolean).map((rel) => ({ path: rel, digest: fileFingerprint(path.join(root, rel)) }));
  return {
    target: settingsFacts(root),
    settings: settingsFacts(root),
    inputs: { sources: digest(changed), projects: projects },
    buildState: semanticFileFingerprint(path.join(root, '.yt', 'run', 'keil-build-state.json')),
    dependencyReport: semanticFileFingerprint(path.join(root, '.yt', 'run', 'keil-dependency-report.json')),
    artifacts: null
  };
}

/** 从构建状态提取现有产物路径，供校验标记和 buildRevision 使用。扩展宿主和测试线程调用。 */
function artifactFacts(root) {
  const stateFile = path.join(root, '.yt', 'run', 'keil-build-state.json');
  const out = {};
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const artifacts = state && state.artifacts && typeof state.artifacts === 'object' ? state.artifacts : {};
    for (const key of Object.keys(artifacts).sort()) {
      const item = artifacts[key];
      const file = item && (item.path || item.absolutePath);
      if (!file || typeof file !== 'string') continue;
      const absolute = path.isAbsolute(file) ? file : path.join(root, file);
      out[absolute] = { key: key, digest: fileFingerprint(absolute), exists: fs.existsSync(absolute) };
    }
  } catch (_) { /* 没有构建状态时仍建立基础快照 */ }
  return out;
}

/** 收集一次完整工作区事实并计算内容修订；同一次调用可把结果传给其他模块复用。扩展宿主和测试线程异步调用。 */
async function collectWorkspaceSnapshot(root, options) {
  const productRoot = path.resolve(String(root || ''));
  const repository = await gitWorkspace.repositoryStateAsync(productRoot);
  const submoduleFacts = await gitWorkspace.submoduleSnapshotAsync(productRoot);
  const dirty = changedPaths(productRoot);
  const changed = changedFileFacts(productRoot, dirty);
  const submodules = submoduleFacts.submodules.map((item) => {
    if (!item.initialized) return Object.assign({}, item, { remote: '' });
    const subDirty = parsePorcelainPaths(gitText(item.absolutePath, GIT_STATUS_CONFIG.concat(['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames'])));
    return Object.assign({}, item, {
      remote: remoteOf(item.absolutePath), dirtyFiles: changedFileFacts(item.absolutePath, subDirty)
    });
  });
  const normalizedSubmodules = Object.assign({}, submoduleFacts, { submodules: submodules });
  const native = nativeFacts(productRoot);
  const code = codeFacts(productRoot, changed);
  const keil = keilFacts(productRoot, changed);
  const config = settingsFacts(productRoot);
  const artifacts = artifactFacts(productRoot);
  keil.artifacts = artifacts;
  const git = {
    root: productRoot, branch: repository.branch || '', head: repository.head || '', dirty: !!repository.dirty,
    changed: changed, submodules: submodules, index: indexMarker(productRoot)
  };
  const revisions = {
    gitRevision: revision(git),
    encodingRevision: revision({ native: native, source: digest(changed), head: repository.head || '' }),
    codeRevision: revision({ code: code, head: repository.head || '', submodules: submodules }),
    buildRevision: revision({ keil: keil, native: native, head: repository.head || '', submodules: submodules })
  };
  const facts = { product: git, config: config, submodules: normalizedSubmodules, native: native, code: code, keil: keil };
  const unreadable = config.unreadable || native.settings && native.settings.unreadable
    || code.settings && code.settings.unreadable || keil.settings && keil.settings.unreadable
    || [native.encodingTable, native.encodingBlob, code.compileDatabase, code.compileCache,
      keil.buildState, keil.dependencyReport].some((value) => value === 'unreadable');
  const snapshot = {
    schema: 1, root: productRoot, workspaceRevision: revision({ facts: facts, revisions: revisions }), revisions: revisions,
    facts: facts, config: config, git: git, submodules: normalizedSubmodules, native: native, code: code, keil: keil,
    artifacts: artifacts, partial: !!(options && options.partial || unreadable || !repository.head && dirty.length > 0)
  };
  snapshot.probe = probeWorkspace(productRoot, snapshot);
  return snapshot;
}

/** 返回当前共享快照；轻量标记未变时直接复用进程内对象。扩展宿主和测试线程异步调用。 */
async function getWorkspaceSnapshot(root, options) {
  const productRoot = path.resolve(String(root || ''));
  const key = gitWorkspace.comparable(productRoot);
  const cached = snapshots.get(key);
  if (cached && !(options && options.force)) {
    const probe = probeWorkspace(productRoot, cached);
    if (probe === cached.probe) return Object.assign({}, cached, { cached: true });
  }
  const snapshot = await collectWorkspaceSnapshot(productRoot, options);
  snapshot.cached = false;
  snapshots.set(key, snapshot);
  while (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value);
  return snapshot;
}

/** 主动失效指定工程的快照，供文件事件和写操作完成后立即调用。扩展宿主和测试线程调用。 */
function invalidateWorkspace(root, reason) {
  const key = gitWorkspace.comparable(path.resolve(String(root || '')));
  return snapshots.delete(key);
}

/** 清空工程的结果缓存；冷启动性能工具和测试线程调用。扩展宿主和测试线程调用。 */
function clearWorkspaceCache(root) {
  const key = gitWorkspace.comparable(path.resolve(String(root || '')));
  snapshots.delete(key);
  results.delete(key);
}

/** 把稳定元数据写到工具结果，完整模式携带四类子修订，摘要保持精简。扩展宿主和测试线程调用。 */
function attachMetadata(value, snapshot, options) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const opts = options || {};
  const out = Object.assign({}, value);
  out.workspaceRevision = snapshot.workspaceRevision;
  out.generatedAt = opts.generatedAt || out.generatedAt || new Date().toISOString();
  out.cached = opts.cached === true;
  out.partial = opts.partial === true || snapshot.partial === true || out.partial === true;
  if (opts.full) Object.assign(out, snapshot.revisions);
  return out;
}

/** 返回只读结果的稳定错误码；未知错误统一为 YT_UNKNOWN。扩展宿主和测试线程调用。 */
function errorCode(error) {
  const code = error && error.code ? String(error.code) : '';
  if (/^YT_[A-Z0-9_]+$/.test(code)) return code;
  const message = String(error && error.message || error || '');
  if (/未找到产品仓|不是 Git/.test(message)) return 'YT_REPOSITORY_NOT_FOUND';
  if (/无法解析|解析失败/.test(message)) return 'YT_PARSE_ERROR';
  if (/detail 只能/.test(message)) return 'YT_INVALID_ARGUMENT';
  if (/不存在|缺少/.test(message)) return 'YT_NOT_FOUND';
  return 'YT_UNKNOWN';
}

/** 返回带稳定错误码的错误对象，MCP 层用它生成结构化失败响应。扩展宿主和测试线程调用。 */
function codedError(error) {
  const source = error instanceof Error ? error : new Error(String(error || '未知错误'));
  if (!source.code || !/^YT_[A-Z0-9_]+$/.test(String(source.code))) source.code = errorCode(source);
  return source;
}

/** 复制结果对象，避免缓存命中调用方改动影响后续调用。扩展宿主和测试线程调用。 */
function cloneResult(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
}

/** 缓存只读结果；相同工作区修订直接返回原时间，构建失败时用旧结果并标 partial。扩展宿主和测试线程异步调用。 */
async function cachedWorkspaceResult(root, scope, args, build, options) {
  const opts = options || {};
  const snapshot = opts.snapshot || await getWorkspaceSnapshot(root);
  const rootKey = gitWorkspace.comparable(snapshot.root);
  const argsKey = digest(args || {});
  const bucket = results.get(rootKey) || { scope: {} };
  const key = String(scope) + ':' + argsKey;
  const old = bucket.scope && bucket.scope[key];
  if (!opts.force && old && old.workspaceRevision === snapshot.workspaceRevision && snapshot.partial !== true) {
    const hit = attachMetadata(cloneResult(old.result), snapshot, {
      generatedAt: old.generatedAt, cached: true, partial: false, full: !!opts.full
    });
    return hit;
  }
  try {
    const built = await build(snapshot);
    if (!built || typeof built !== 'object') throw Object.assign(new Error('只读结果不是对象'), { code: 'YT_RESULT_INVALID' });
    const generatedAt = built.generatedAt || new Date().toISOString();
    const value = attachMetadata(built, snapshot, { generatedAt: generatedAt, cached: false, full: !!opts.full });
    bucket.scope = bucket.scope || {};
    bucket.scope[key] = { workspaceRevision: snapshot.workspaceRevision, generatedAt: generatedAt, result: cloneResult(value) };
    results.set(rootKey, bucket);
    const scopedKeys = Object.keys(bucket.scope);
    for (let i = 0; i < scopedKeys.length - 128; i++) delete bucket.scope[scopedKeys[i]];
    while (results.size > 32) results.delete(results.keys().next().value);
    return value;
  } catch (error) {
    if (old && old.result) {
      const fallback = attachMetadata(cloneResult(old.result), snapshot, {
        generatedAt: old.generatedAt, cached: true, partial: true, full: !!opts.full
      });
      fallback.error = { code: errorCode(error), message: String(error && error.message || error), stale: true };
      return fallback;
    }
    throw codedError(error);
  }
}

/** 供测试和诊断读取进程内缓存规模但不暴露可变缓存对象。扩展宿主和测试线程调用。 */
function cacheInfo(root) {
  const key = root ? gitWorkspace.comparable(path.resolve(String(root))) : '';
  if (key) return { snapshots: snapshots.has(key) ? 1 : 0, resultBuckets: results.has(key) ? 1 : 0 };
  return { snapshots: snapshots.size, resultBuckets: results.size };
}

module.exports = {
  stable, digest, revision, getWorkspaceSnapshot, collectWorkspaceSnapshot,
  invalidateWorkspace, clearWorkspaceCache, attachMetadata, cachedWorkspaceResult,
  errorCode, codedError, cacheInfo, fileFingerprint
};
