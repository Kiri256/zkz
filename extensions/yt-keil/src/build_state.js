'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const loadShared = require('./load_shared');
const gitWorkspace = loadShared('git_workspace');

const INPUT_EXT_RE = /\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx|inc|s|asm|a|lib|sct|scf|icf|ld|uvproj|uvprojx)$/i;
const SKIP_DIR_RE = /^(?:\.git|\.yt|\.cache|node_modules)$/i;
const STATE_REL = path.join('.yt', 'run', 'keil-build-state.json');

/** 把工程路径写成当前平台稳定形式；Windows 盘符统一为大写。 */
function canonicalPath(file) {
  if (!file) return '';
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.charAt(0).toUpperCase() + resolved.slice(1) : resolved;
}

/** 比较两个工程路径，返回是否指向同一文件。 */
function samePath(left, right) {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 构建状态文件路径。 */
function statePath(root) {
  return path.join(path.resolve(root), STATE_REL);
}

/** 计算一段文本或缓冲区的 SHA-256。 */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 原子写入 JSON，先写同目录临时文件再替换。 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(5).toString('hex');
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) { /* ignore */ }
    throw e;
  }
}

/** 读取上次构建状态；不存在或损坏返回 null。 */
function readBuildState(root) {
  try {
    const value = JSON.parse(fs.readFileSync(statePath(root), 'utf8'));
    if (!value || value.version !== 1) return null;
    return value;
  } catch (_) { return null; }
}

/** 写入构建状态。 */
function writeBuildState(root, value) {
  const previous = readBuildState(root);
  writeJsonAtomic(statePath(root), value);
  try { writeDependencyReport(root, dependencyReport(root, {
    state: value, input: value.input, previousInput: previous && previous.input
  })); }
  catch (_) { /* 依赖报告写失败不影响构建状态 */ }
}

/** 返回 Keil 扩展版本；读取失败返回空串。 */
function extensionVersion() {
  try { return String(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || ''); }
  catch (_) { return ''; }
}

/** 读取当前分支名；detached 时返回空串。 */
function gitBranch(root) {
  try {
    return String(execFileSync('git', ['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
      windowsHide: true, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }) || '').trim();
  } catch (_) { return ''; }
}

/** 返回独立构建依赖报告路径。 */
function dependencyReportPath(root) {
  return path.join(path.resolve(root), '.yt', 'run', 'keil-dependency-report.json');
}

/** 写入独立构建依赖报告。 */
function writeDependencyReport(root, report) {
  writeJsonAtomic(dependencyReportPath(root), report);
}

/** 读取最近一次持久化依赖报告；缺失或损坏返回 null。 */
function readDependencyReport(root) {
  try {
    const value = JSON.parse(fs.readFileSync(dependencyReportPath(root), 'utf8'));
    return value && value.schema === 1 ? value : null;
  } catch (_) { return null; }
}

/** 比较前后构建输入中的组件集合，返回发生提交或脏状态变化的组件路径。 */
function changedComponents(previous, current) {
  const before = new Map(((previous && previous.submodules) || []).map((item) => [item.path, item]));
  const changed = new Set();
  for (const item of (current && current.submodules) || []) {
    const old = before.get(item.path);
    if (!old || old.gitlink !== item.gitlink || old.head !== item.head
      || old.initialized !== item.initialized || old.dirty !== item.dirty) changed.add(item.path);
  }
  for (const rel of before.keys()) if (!((current.submodules || []).some((item) => item.path === rel))) changed.add(rel);
  return Array.from(changed).sort();
}

/** 生成当前构建的完整依赖身份、产品组合和受影响消费产品矩阵。 */
function dependencyReport(root, options) {
  const opts = options || {};
  const resolved = path.resolve(String(root || ''));
  const state = opts.state || readBuildState(resolved) || null;
  const input = opts.input || inputSnapshot(resolved, opts);
  const previousInput = opts.previousInput !== undefined ? opts.previousInput : (state && state.input);
  const model = gitWorkspace.componentModel(resolved);
  const currentBranch = gitBranch(resolved);
  const changed = new Set(changedComponents(previousInput, input));
  const available = new Set((input.submodules || [])
    .filter((item) => item.initialized && item.gitlink).map((item) => item.path));
  let products = model.products.map((item) => {
    const needed = item.components;
    return {
      name: item.name,
      branch: item.branch,
      current: !!currentBranch && item.branch === currentBranch,
      components: needed,
      missing: needed.filter((rel) => !available.has(rel)),
      affected: needed.some((rel) => changed.has(rel)),
      needsBuild: needed.some((rel) => changed.has(rel))
    };
  });
  if (!products.length) products = [{
    name: currentBranch || 'current', branch: currentBranch, current: true,
    components: Array.from(available).sort(), missing: [],
    affected: changed.size > 0, needsBuild: changed.size > 0
  }];
  return {
    schema: 1,
    capturedAt: new Date().toISOString(),
    tool: { name: 'yt-keil', version: extensionVersion() },
    product: { root: resolved, branch: currentBranch, head: gitHead(resolved) },
    configuration: {
      flavor: opts.flavor || (state && state.flavor) || '',
      target: opts.target || (state && state.target) || '',
      project: (opts.layout && opts.layout.projectFile) || (state && state.projectFile) || '',
      nativeOn: opts.nativeOn !== undefined ? !!opts.nativeOn : !!(state && state.nativeOn)
    },
    inputDigest: input && input.digest || '',
    fileCount: input && input.fileCount || 0,
    submodules: (input.submodules || []).map((item) => Object.assign({}, item)),
    changedComponents: Array.from(changed).sort(),
    products: products,
    build: state ? {
      status: state.status || '', action: state.action || '',
      startedAt: state.startedAt || '', finishedAt: state.finishedAt || '',
      verified: !!(state.result && state.result.verified)
    } : null
  };
}

/** 读取 Git HEAD，失败返回空串。 */
function gitHead(root) {
  try {
    return String(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      windowsHide: true, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }) || '').trim();
  } catch (_) { return ''; }
}

/** 异步读取 Git HEAD；失败时返回空串。 */
function gitHeadAsync(root) {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, 'rev-parse', 'HEAD'], {
      windowsHide: true, timeout: 3000, encoding: 'utf8'
    }, (error, stdout) => resolve(error ? '' : String(stdout || '').trim()));
  });
}

/** 异步执行 Git 查询；返回成功标记和 stdout，便于调用方区分空输出与失败。 */
function gitOutputAsync(root, args, maxBuffer) {
  return new Promise((resolve) => {
    execFile('git', ['-C', root].concat(args), {
      windowsHide: true, timeout: 5000, encoding: 'utf8', maxBuffer: maxBuffer
    }, (error, stdout) => resolve({ ok: !error, text: error ? '' : String(stdout || '') }));
  });
}

/** 从 ls-files 和 status 输出构造 Git 输入状态；返回 OID、脏文件和未跟踪集合。 */
function parseGitInputState(rawStage, rawStatus) {
  const oids = new Map();
  for (const rec of String(rawStage || '').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const parts = rec.slice(0, tab).trim().split(/\s+/);
    if (parts.length >= 3 && parts[2] === '0') oids.set(rec.slice(tab + 1).replace(/\\/g, '/'), parts[1]);
  }
  const worktreeDirty = new Set();
  const untracked = new Set();
  for (const rec of String(rawStatus || '').split('\0')) {
    if (rec.length < 4) continue;
    const x = rec.charAt(0);
    const y = rec.charAt(1);
    const rel = rec.slice(3).replace(/\\/g, '/');
    if (x === '?' && y === '?') untracked.add(rel);
    else if (y !== ' ') worktreeDirty.add(rel);
  }
  return { oids: oids, worktreeDirty: worktreeDirty, untracked: untracked };
}

/** 读取索引 blob 和工作区脏文件集合；Git 不可用返回 null，调用方退回元数据。 */
function gitInputState(root) {
  try {
    const raw = execFileSync('git', ['-C', root, 'ls-files', '--stage', '-z'], {
      windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024
    });
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], {
      windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024
    });
    return parseGitInputState(raw, status);
  } catch (_) { return null; }
}

/** 并发读取一个仓库的索引 OID 和工作区状态；失败时返回 null。 */
async function gitInputStateAsync(root) {
  const stageReady = gitOutputAsync(root, ['ls-files', '--stage', '-z'], 64 * 1024 * 1024);
  const statusReady = gitOutputAsync(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], 16 * 1024 * 1024);
  const values = await Promise.all([stageReady, statusReady]);
  if (!values[0].ok || !values[1].ok) return null;
  return parseGitInputState(values[0].text, values[1].text);
}

/** 按并发上限执行异步任务；返回与输入顺序一致的结果。 */
async function mapLimited(items, limit, worker) {
  const source = Array.isArray(items) ? items : [];
  const out = new Array(source.length);
  let next = 0;
  async function run() {
    for (;;) {
      const index = next++;
      if (index >= source.length) return;
      out[index] = await worker(source[index], index);
    }
  }
  const count = Math.max(1, Math.min(source.length, Number(limit) || 1));
  await Promise.all(Array.from({ length: count }, () => run()));
  return out;
}

/** 计算文件元数据和内容摘要，缺失文件返回 exists=false。 */
function fileArtifact(file) {
  try {
    const st = fs.statSync(file);
    const digest = sha256(fs.readFileSync(file));
    return { path: path.resolve(file), exists: true, size: st.size, mtimeMs: st.mtimeMs, digest: digest };
  } catch (_) {
    return { path: path.resolve(file), exists: false, size: 0, mtimeMs: 0, digest: '' };
  }
}

/** 返回 HEX 和 AXF 的当前状态。 */
function artifactSnapshot(root, layout) {
  const resolved = path.resolve(root);
  return {
    hex: fileArtifact(path.join(resolved, layout.relHex)),
    axf: fileArtifact(path.join(resolved, layout.relAxf))
  };
}

/** 扫描影响 Keil 构建的源文件、头文件、库、链接脚本和工程文件元数据。 */
function inputSnapshot(root, context, preloaded) {
  const resolved = path.resolve(root);
  const prepared = preloaded || null;
  const layout = context.layout || {};
  const excluded = new Set();
  for (const rel of [layout.relHex, layout.relAxf]) {
    if (rel) {
      const outputDir = path.dirname(path.resolve(resolved, rel));
      if (outputDir.toLowerCase() !== resolved.toLowerCase()) excluded.add(outputDir.toLowerCase());
      if (path.basename(outputDir).toLowerCase() === 'obj' && outputDir.toLowerCase() !== resolved.toLowerCase()) {
        excluded.add(path.join(path.dirname(outputDir), 'List').toLowerCase());
      }
    }
  }
  const files = {};
  const visited = new Set();
  const gitState = prepared && prepared.gitState ? prepared.gitState : gitInputState(resolved);
  const workspace = prepared && prepared.workspace ? prepared.workspace : gitWorkspace.submoduleSnapshot(resolved);
  const repositories = [{ prefix: '', root: resolved, state: gitState }];
  for (let i = 0; i < workspace.submodules.length; i++) {
    const item = workspace.submodules[i];
    if (!item.initialized) continue;
    repositories.push({
      prefix: item.path,
      root: item.absolutePath,
      state: prepared && prepared.submoduleStates && prepared.submoduleStates[i] !== undefined
        ? prepared.submoduleStates[i] : gitInputState(item.absolutePath)
    });
  }
  let overflow = false;
  let fileCount = 0;
  const normalizeReal = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  let rootReal = '';
  try { rootReal = normalizeReal(fs.realpathSync(resolved)); } catch (_) { return null; }
  const walk = (dir, relDir, depth, knownReal) => {
    if (depth > 32 || overflow) { overflow = true; return; }
    const real = knownReal || '';
    if (!real) return;
    if (visited.has(real)) return;
    visited.add(real);
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_DIR_RE.test(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      const lowAbs = abs.toLowerCase();
      let inOutput = false;
      for (const dir of excluded) {
        if (lowAbs === dir || lowAbs.startsWith(dir + path.sep)) { inOutput = true; break; }
      }
      if (inOutput && lowAbs !== path.resolve(resolved).toLowerCase()) continue;
      let isDir = entry.isDirectory();
      let childReal = '';
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(abs).isDirectory();
          if (isDir) childReal = normalizeReal(fs.realpathSync(abs));
        } catch (_) { continue; }
      } else if (isDir) {
        childReal = normalizeReal(path.join(real, entry.name));
      }
      if (isDir) { walk(abs, rel, depth + 1, childReal); continue; }
      if (!INPUT_EXT_RE.test(entry.name)) continue;
      if (fileCount >= 30000) { overflow = true; return; }
      let owner = repositories[0];
      for (let i = 1; i < repositories.length; i++) {
        const prefix = repositories[i].prefix + '/';
        if (rel.startsWith(prefix) && prefix.length > owner.prefix.length) owner = repositories[i];
      }
      const repoRel = owner.prefix ? rel.slice(owner.prefix.length + 1) : rel;
      const ownerState = owner.state;
      if (ownerState && ownerState.oids.has(repoRel) && !ownerState.worktreeDirty.has(repoRel) && !ownerState.untracked.has(repoRel)) {
        files[rel] = 'b:' + ownerState.oids.get(repoRel);
        fileCount += 1;
        continue;
      }
      try {
        const st = fs.statSync(abs);
        files[rel] = [st.size, Math.trunc(st.mtimeMs), Math.trunc(st.ctimeMs)];
        fileCount += 1;
      } catch (_) { /* 文件在扫描中消失 */ }
    }
  };
  walk(resolved, '', 0, rootReal);
  const head = prepared && prepared.head !== undefined ? prepared.head : gitHead(resolved);
  const projectFile = layout.projectFile || '';
  const project = fileArtifact(projectFile);
  const submodules = workspace.submodules.map((item) => ({
    path: item.path,
    gitlink: item.gitlink,
    committedGitlink: item.committedGitlink || '',
    stagedGitlink: item.stagedGitlink || '',
    head: item.head,
    declaredBranch: item.declaredBranch || '',
    branch: item.branch || '',
    initialized: item.initialized,
    dirty: item.dirty,
    state: item.state
  }));
  const value = {
    version: 1,
    flavor: context.flavor || layout.flavor || '',
    target: context.target || layout.defaultTarget || '',
    nativeOn: !!context.nativeOn,
    head: head,
    projectFile: projectFile ? canonicalPath(projectFile) : '',
    projectDigest: project.digest,
    fileCount: fileCount,
    overflow: overflow,
    submodules: submodules,
    files: files
  };
  value.digest = sha256(JSON.stringify({ flavor: value.flavor, target: value.target, nativeOn: value.nativeOn, head: value.head,
    projectFile: value.projectFile, projectDigest: value.projectDigest, overflow: value.overflow,
    submodules: value.submodules, files: value.files }));
  return value;
}

/** 异步生成构建输入快照；返回与同步版本相同的文件摘要和 Git 状态。 */
async function inputSnapshotAsync(root, context) {
  const resolved = path.resolve(root);
  const workspace = context && context.workspaceSnapshot
    ? context.workspaceSnapshot.submodules : await gitWorkspace.submoduleSnapshotAsync(resolved);
  const roots = [resolved].concat(workspace.submodules.filter((item) => item.initialized).map((item) => item.absolutePath));
  const statesReady = mapLimited(roots, 5, (repoRoot) => gitInputStateAsync(repoRoot));
  const headReady = gitHeadAsync(resolved);
  const values = await Promise.all([statesReady, headReady]);
  const states = values[0];
  const submoduleStates = new Array(workspace.submodules.length).fill(null);
  let stateIndex = 1;
  for (let i = 0; i < workspace.submodules.length; i++) {
    if (workspace.submodules[i].initialized) submoduleStates[i] = states[stateIndex++];
  }
  return inputSnapshot(resolved, context, {
    workspace: workspace,
    gitState: states[0],
    submoduleStates: submoduleStates,
    head: values[1]
  });
}

/** 比较两次输入快照，返回配置和文件变化原因。 */
function compareSnapshots(previous, current) {
  if (previous && current && previous.version === current.version
    && previous.digest && previous.digest === current.digest) {
    return { same: true, reasons: [], changedFiles: [] };
  }
  const reasons = [];
  const changed = [];
  if (!previous || !current) return { same: false, reasons: ['missing-snapshot'], changedFiles: changed };
  for (const key of ['flavor', 'target', 'nativeOn', 'head', 'projectFile', 'projectDigest']) {
    const differs = key === 'projectFile'
      ? !samePath(previous[key], current[key]) : previous[key] !== current[key];
    if (differs) reasons.push(key + '-changed');
  }
  if (JSON.stringify(previous.submodules || []) !== JSON.stringify(current.submodules || [])) {
    reasons.push('submodules-changed');
  }
  if (previous.overflow || current.overflow) reasons.push('snapshot-overflow');
  const a = previous.files || {};
  const b = current.files || {};
  const names = new Set(Object.keys(a).concat(Object.keys(b)));
  for (const name of Array.from(names).sort()) {
    const av = a[name];
    const bv = b[name];
    if (!av) changed.push({ file: name, change: 'added' });
    else if (!bv) changed.push({ file: name, change: 'removed' });
    else if (JSON.stringify(av) !== JSON.stringify(bv)) changed.push({ file: name, change: 'modified' });
  }
  if (changed.length) reasons.push('source-changed');
  return { same: previous.digest === current.digest && reasons.length === 0, reasons: Array.from(new Set(reasons)), changedFiles: changed };
}

/** 判断路径是否位于指定目录或其子目录。 */
function pathWithin(file, directory) {
  const rel = path.relative(path.resolve(directory), path.resolve(file));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** 判断已删除路径是否属于当前 Target 的源文件、头文件搜索范围或固定构建输入。 */
function removedPathRelevant(rel, scope) {
  if (!scope || scope.available === false || !scope.root) return true;
  const raw = String(rel || '');
  const file = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(String(scope.root), raw);
  const key = process.platform === 'win32' ? file.toLowerCase() : file;
  const files = new Set((scope.files || []).map((item) => {
    const resolved = path.resolve(String(item || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }));
  if (/\.(?:c|cc|cpp|cxx)$/i.test(file)) return files.has(key);
  const directories = (scope.sourceDirectories || []).concat(scope.includeDirectories || []);
  if (/\.(?:h|hh|hpp|hxx|inc)$/i.test(file)) return directories.some((dir) => pathWithin(file, dir));
  if (/\.(?:s|asm|a|lib|sct|scf|icf|ld|uvproj|uvprojx|uvoptx)$/i.test(file)) return true;
  return directories.some((dir) => pathWithin(file, dir));
}

/** 按当前 Target 范围区分有效变化和无关删除，返回构建是否仍需要更新。 */
function classifyBuildChanges(pre, scope) {
  const changes = Array.isArray(pre && pre.inputChanges) ? pre.inputChanges : [];
  const activeChanges = changes.filter((item) => !item || item.change !== 'removed');
  const removedChanges = changes.filter((item) => item && item.change === 'removed');
  const truncated = !!(pre && pre.inputChangesTruncated);
  const relevantRemoved = [];
  const irrelevantRemoved = [];
  for (const item of removedChanges) {
    if (truncated || removedPathRelevant(item.file, scope)) relevantRemoved.push(item);
    else irrelevantRemoved.push(item);
  }
  const nonFileReasons = ((pre && pre.reasons) || []).filter((reason) => reason !== 'source-changed');
  const sourceChanged = activeChanges.length > 0 || relevantRemoved.length > 0 || truncated;
  const reasons = nonFileReasons.slice();
  if (sourceChanged) reasons.push('source-changed');
  const explicitEvidence = Array.isArray(pre.inputChanges) || ((pre.reasons || []).length > 0);
  const required = !pre.artifacts || !pre.artifacts.hex.exists || nonFileReasons.length > 0 || sourceChanged
    || (pre.fresh === false && !explicitEvidence);
  return {
    required: required,
    reasons: Array.from(new Set(reasons)),
    activeChanges: activeChanges,
    removedChanges: removedChanges,
    relevantRemoved: relevantRemoved,
    irrelevantRemoved: irrelevantRemoved,
    sourceChanged: sourceChanged,
    truncated: truncated
  };
}

/** 比较产物当前状态和构建时记录，返回是否一致和原因。 */
function compareArtifacts(recorded, current) {
  const reasons = [];
  for (const name of ['hex', 'axf']) {
    const a = recorded && recorded[name];
    const b = current && current[name];
    if (!a || !a.exists) reasons.push(name + '-missing-at-build');
    else if (!b || !b.exists) reasons.push(name + '-missing');
    else if (a.size !== b.size || a.digest !== b.digest) reasons.push(name + '-changed');
  }
  return { same: reasons.length === 0, reasons: reasons };
}

/** 比较本次和上次诊断，找出新增、原有和已消失项。 */
function compareDiagnostics(previous, current) {
  const oldList = Array.isArray(previous) ? previous : [];
  const nextList = Array.isArray(current) ? current : [];
  const key = (d) => [d.file ? path.resolve(d.file).toLowerCase() : '', d.line || 0, d.severity || '', d.code || '', d.message || ''].join('|');
  const oldMap = new Map();
  const nextMap = new Map();
  for (const d of oldList) oldMap.set(key(d), d);
  for (const d of nextList) nextMap.set(key(d), d);
  const added = nextList.filter((d) => !oldMap.has(key(d)));
  const resolved = oldList.filter((d) => !nextMap.has(key(d)));
  return {
    new: added,
    preexisting: nextList.filter((d) => oldMap.has(key(d))),
    resolved: resolved,
    summary: { new: added.length, preexisting: nextList.length - added.length, resolved: resolved.length }
  };
}

/**
 * 生成烧录和状态查询用的只读预检：构建是否成功、输入是否变化、HEX/AXF 是否仍一致。
 */
function buildPreflight(root, layout, nativeOn) {
  const state = readBuildState(root);
  const currentInput = inputSnapshot(root, { layout: layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: nativeOn });
  const artifacts = artifactSnapshot(root, layout);
  return buildPreflightResult(state, currentInput, artifacts);
}

/** 用已读取的构建状态、输入和产物生成预检结果；返回统一结构。 */
function buildPreflightResult(state, currentInput, artifacts) {
  const reasons = [];
  let inputCompare = { same: false, reasons: ['no-build-state'], changedFiles: [] };
  let artifactCompare = { same: false, reasons: ['no-build-state'] };
  if (!state) reasons.push('no-build-state');
  else {
    inputCompare = compareSnapshots(state.input, currentInput);
    artifactCompare = compareArtifacts(state.artifacts, artifacts);
    if (state.status !== 'success') reasons.push('last-build-not-success');
    reasons.push.apply(reasons, inputCompare.reasons);
    reasons.push.apply(reasons, artifactCompare.reasons);
  }
  const unique = Array.from(new Set(reasons));
  return {
    fresh: unique.length === 0,
    reasons: unique,
    state: state,
    currentInput: currentInput,
    artifacts: artifacts,
    inputChanges: inputCompare.changedFiles.slice(0, 100),
    inputChangesTruncated: inputCompare.changedFiles.length > 100,
    artifactChanges: artifactCompare.reasons
  };
}

/** 异步生成构建预检；返回与同步版本相同的结果。 */
async function buildPreflightAsync(root, layout, nativeOn, workspaceSnapshot) {
  const state = readBuildState(root);
  const currentInput = await inputSnapshotAsync(root, {
    layout: layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: nativeOn,
    workspaceSnapshot: workspaceSnapshot
  });
  const artifacts = artifactSnapshot(root, layout);
  return buildPreflightResult(state, currentInput, artifacts);
}

/** 返回 Keil 构建历史文件路径。扩展宿主和测试线程调用。 */
function historyPath(root) {
  return path.join(path.resolve(root), '.yt', 'run', 'keil-build-history.json');
}

/** 从 Keil 构建日志统计实际编译、汇编和链接活动，返回去重后的数量与文件名。扩展宿主和测试线程调用。 */
function summarizeBuildActivity(logText) {
  const compiled = new Set();
  const assembled = new Set();
  let linked = false;
  for (const line of String(logText || '').split(/\r?\n/)) {
    let match = line.match(/\bcompiling\s+([^\s:]+\.(?:c|cc|cpp))\b/i);
    if (match) compiled.add(match[1].replace(/\\/g, '/').toLowerCase());
    match = line.match(/\bassembling\s+([^\s:]+\.(?:s|asm))\b/i);
    if (match) assembled.add(match[1].replace(/\\/g, '/').toLowerCase());
    if (/\blinking\b/i.test(line)) linked = true;
  }
  return {
    compiledCount: compiled.size,
    assembledCount: assembled.size,
    linked: linked,
    compiledFiles: Array.from(compiled).slice(0, 100),
    assembledFiles: Array.from(assembled).slice(0, 50)
  };
}

/** 读取最近构建历史，文件缺失或损坏时返回空数组。扩展宿主和测试线程调用。 */
function readBuildHistory(root) {
  try {
    const value = JSON.parse(fs.readFileSync(historyPath(root), 'utf8'));
    if (value && value.version === 1 && Array.isArray(value.entries)) return value.entries;
    if (Array.isArray(value)) return value;
    return [];
  } catch (_) { return []; }
}

/** 追加一次构建历史并只保留最近 50 条，返回实际追加记录。扩展宿主和测试线程调用。 */
function recordBuildHistory(root, state, limit) {
  if (!state || !state.finishedAt) return null;
  const result = state.result || {};
  const record = {
    action: state.action || '',
    status: state.status || '',
    success: state.status === 'success',
    startedAt: state.startedAt || '',
    finishedAt: state.finishedAt || '',
    durationMs: Number(state.durationMs) || 0,
    inputChangedCount: Array.isArray(result.inputChanges) ? result.inputChanges.length : 0,
    preBuildChangedCount: state.preBuild ? Number(state.preBuild.changedCount) || 0 : 0,
    preBuildReasons: state.preBuild && Array.isArray(state.preBuild.reasons) ? state.preBuild.reasons : [],
    preBuildChanges: state.preBuild && Array.isArray(state.preBuild.changedFiles) ? state.preBuild.changedFiles.slice(0, 20) : [],
    compiledCount: result.activity ? Number(result.activity.compiledCount) || 0 : 0,
    assembledCount: result.activity ? Number(result.activity.assembledCount) || 0 : 0,
    linked: !!(result.activity && result.activity.linked),
    errors: result.summary ? Number(result.summary.errors) || 0 : 0,
    warnings: result.summary ? Number(result.summary.warnings) || 0 : 0,
    verified: !!result.verified,
    flavor: state.flavor || '',
    target: state.target || '',
    timings: state.timings && typeof state.timings === 'object' ? state.timings : {}
  };
  const entries = readBuildHistory(root);
  const duplicate = entries.findIndex((item) => item && item.action === record.action
    && item.startedAt === record.startedAt && item.finishedAt === record.finishedAt);
  if (duplicate >= 0) entries[duplicate] = record;
  else entries.push(record);
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  const kept = entries.slice(-max);
  try { writeJsonAtomic(historyPath(root), { version: 1, entries: kept }); } catch (_) { /* 历史写失败不影响构建 */ }
  return record;
}

/** 根据上次状态、当前输入和当前产物判断能否复用成功构建；扩展宿主调用。 */
function buildReuseReason(options) {
  const opts = options || {};
  const state = opts.state;
  if (opts.action !== 'build' || opts.force || opts.busy) return '';
  if (!state || state.status !== 'success' || !state.result || !state.result.verified) return '';
  if (opts.inputChanged || opts.artifactsChanged) return '';
  if (!opts.currentArtifacts) return '';
  if (!opts.currentArtifacts.hex || !opts.currentArtifacts.hex.exists) return '';
  return 'up-to-date';
}

/** 判断增量构建能否直接复用上次成功结果；返回空串或 up-to-date。扩展宿主和测试线程调用。 */
function reuseBuildReason(action, args, pre, busy, removalScope) {
  if (!pre || action !== 'build' || (args && args.force) || busy) return '';
  if (!pre.state || pre.state.status !== 'success') return '';
  const classified = classifyBuildChanges(pre, removalScope);
  return buildReuseReason({
    action: action, force: !!(args && args.force), busy: !!busy, state: pre.state,
    inputChanged: classified.required, artifactsChanged: false,
    currentArtifacts: pre.artifacts
  });
}

module.exports = {
  statePath,
  sha256,
  writeJsonAtomic,
  readBuildState,
  writeBuildState,
  dependencyReportPath,
  writeDependencyReport,
  readDependencyReport,
  dependencyReport,
  fileArtifact,
  artifactSnapshot,
  inputSnapshot,
  inputSnapshotAsync,
  compareSnapshots,
  classifyBuildChanges,
  removedPathRelevant,
  compareArtifacts,
  compareDiagnostics,
  buildPreflight,
  buildPreflightAsync,
  reuseBuildReason,
  buildReuseReason,
  historyPath,
  readBuildHistory,
  recordBuildHistory,
  summarizeBuildActivity
};
