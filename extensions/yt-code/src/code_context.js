'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadMacroTable } = require('./macros');
const {
  readHeadName,
  readCompileCommandsStamp,
  isCompileCommandsBranchStale,
  isCompileCommandsLayoutStale
} = require('./cc_stamp');
const { resolveKeilLayout } = require('./compile_commands');
const { lastCompileRefresh } = require('./refresh_controller');
const { bufferToText } = require('./encoding');
const gitWorkspace = require('./load_shared')('git_workspace');

/** 计算 UTF-8 文本的 SHA-1 摘要。 */
function sha1(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex');
}

/** 递归按键名排序，保证同内容得到同一序列化结果。 */
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  const keys = Object.keys(value).sort();
  for (let i = 0; i < keys.length; i++) out[keys[i]] = stableValue(value[keys[i]]);
  return out;
}

/** 把对象序列化成稳定的 JSON 文本。 */
function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

/** 按生成编译数据库时的 UTF-8 读取方式计算工程 XML 摘要。 */
function projectDigest(file) {
  try { return sha1(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (_) { return ''; }
}

/** 读取文件内容、字节数和摘要，缺失时返回空结果。 */
function fileInfo(file) {
  try {
    const buffer = fs.readFileSync(file);
    return {
      exists: true,
      digest: crypto.createHash('sha1').update(buffer).digest('hex'),
      size: buffer.length,
      text: bufferToText(buffer).replace(/^\uFEFF/, '')
    };
  } catch (_) {
    return { exists: false, digest: '', size: 0, text: '' };
  }
}

/** 优先读取编辑器中的未保存内容，否则按工程编码读取磁盘文件。 */
function readSource(file) {
  let vscode = null;
  try { vscode = require('vscode'); } catch (_) { /* 测试或不带编辑器的宿主 */ }
  if (vscode && vscode.workspace && vscode.workspace.textDocuments) {
    const normalize = (p) => {
      const value = path.resolve(p);
      return process.platform === 'win32' ? value.toLowerCase() : value;
    };
    const want = normalize(file);
    const docs = vscode.workspace.textDocuments || [];
    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const fp = doc && doc.uri && doc.uri.fsPath;
      if (fp && normalize(fp) === want) {
        const text = doc.getText();
        return {
          exists: true,
          digest: sha1(text),
          size: Buffer.byteLength(text, 'utf8'),
          text: text,
          source: 'editor',
          version: doc.version
        };
      }
    }
  }
  const info = fileInfo(file);
  info.source = info.exists ? 'disk' : 'missing';
  info.version = null;
  return info;
}

/** 汇总编译数据库的内容、标记和当前可用原因。 */
function compileCommandsInfo(root, layout, branch, branchStale, layoutStale, projectDigest) {
  const file = path.join(root, 'compile_commands.json');
  const info = fileInfo(file);
  const stamp = readCompileCommandsStamp(root);
  const reasons = [];
  if (!info.exists) reasons.push('missing');
  if (info.exists && !stamp) reasons.push('missing-stamp');
  if (info.exists && stamp && stamp.version !== 2) reasons.push('stamp-outdated');
  if (info.exists && branchStale) reasons.push('branch-mismatch');
  if (info.exists && layoutStale) reasons.push('configuration-mismatch');
  if (info.exists && stamp && !stamp.flavor) reasons.push('stamp-missing-layout');
  if (info.exists && stamp && !stamp.projectDigest) reasons.push('stamp-missing-project');
  if (info.exists && stamp && stamp.projectDigest && stamp.projectDigest !== projectDigest) {
    reasons.push('project-changed');
  }
  if (info.exists && stamp && !stamp.outputDigest) reasons.push('stamp-missing-output');
  if (info.exists && stamp && stamp.outputDigest && stamp.outputDigest !== info.digest) {
    reasons.push('content-mismatch');
  }
  let entries = null;
  let parseError = '';
  if (info.exists) {
    try {
      const parsed = JSON.parse(info.text);
      if (Array.isArray(parsed)) entries = parsed.length;
      else parseError = 'compile_commands.json 不是数组';
    } catch (e) {
      parseError = String(e && e.message ? e.message : e);
    }
  }
  if (parseError) reasons.push('invalid-json');
  return {
    path: file,
    exists: info.exists,
    current: info.exists && reasons.length === 0,
    reasons: reasons,
    digest: info.digest || null,
    size: info.size,
    entries: entries,
    parseError: parseError || null,
    stamp: stamp ? {
      branch: stamp.branch || '',
      flavor: stamp.flavor || '',
      target: stamp.target || '',
      project: stamp.project || '',
      projectDigest: stamp.projectDigest || '',
      outputDigest: stamp.outputDigest || ''
    } : null,
    expected: layout ? {
      branch: branch,
      flavor: layout.flavor || '',
      target: layout.defaultTarget || ''
    } : null,
    lastRefresh: lastCompileRefresh(root)
  };
}

/** 返回当前宏值以及每个宏来自 clangd、yt_version 还是未知来源。 */
function macroContext(root) {
  const table = loadMacroTable({ workspaceRoot: root });
  const values = {};
  const sources = {};
  const names = Object.keys(table.macros).sort();
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    values[name] = String(table.macros[name] == null ? '' : table.macros[name]);
    sources[name] = table.origins && table.origins[name]
      ? table.origins[name]
      : { kind: 'unknown', file: '', line: null };
  }
  return {
    scope: 'yt_version.h+.clangd',
    ready: !!table.ready,
    key: table.key || '',
    file: table.filePath || '',
    count: names.length,
    values: values,
    sources: sources
  };
}

/** 生成供 agent 查询的一份只读代码上下文；revision 随配置、宏和编译数据库内容变化。 */
function codeContextFrom(resolvedRoot, layout, layoutError, branch, submoduleState) {
  const revisionRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const branchStale = isCompileCommandsBranchStale(resolvedRoot);
  const layoutStale = isCompileCommandsLayoutStale(resolvedRoot);
  const projectFile = layout && layout.projectFile ? layout.projectFile : '';
  const projectExists = !!projectFile && fs.existsSync(projectFile);
  const digest = projectExists ? projectDigest(projectFile) : '';
  const cc = compileCommandsInfo(resolvedRoot, layout, branch, branchStale, layoutStale, digest);
  const macros = macroContext(resolvedRoot);
  if (!projectExists && cc.current) {
    cc.current = false;
    cc.reasons.push('missing-project');
  }
  const revision = sha1(stableStringify({
    root: revisionRoot,
    branch: branch,
    flavor: layout && layout.flavor || '',
    target: layout && layout.defaultTarget || '',
    project: projectFile,
    projectDigest: digest,
    macros: { key: macros.key, values: macros.values },
    compileCommands: { digest: cc.digest, stamp: cc.stamp },
    submodules: submoduleState.submodules.map((item) => ({
      path: item.path, gitlink: item.gitlink, head: item.head,
      initialized: item.initialized, dirty: item.dirty, state: item.state
    }))
  }));
  return {
    schema: 1,
    readOnly: true,
    revision: revision,
    workspace: {
      root: resolvedRoot,
      branch: branch,
      submodules: submoduleState.submodules.map((item) => ({
        path: item.path, absolutePath: item.absolutePath, declaredBranch: item.declaredBranch,
        gitlink: item.gitlink, head: item.head, branch: item.branch, initialized: item.initialized,
        dirty: item.dirty, changed: item.changed, matchesPin: item.matchesPin, state: item.state
      }))
    },
    configuration: {
      flavor: layout && layout.flavor || '',
      target: layout && layout.defaultTarget || '',
      project: projectFile,
      projectExists: projectExists,
      error: layoutError || null
    },
    compileCommands: cc,
    macros: macros
  };
}

/** 同步生成代码上下文；保留给同步调用方，返回完整上下文对象。 */
function buildCodeContext(root) {
  const resolvedRoot = path.resolve(String(root || ''));
  const branch = readHeadName(resolvedRoot);
  let layout = null;
  let layoutError = '';
  try { layout = resolveKeilLayout(resolvedRoot); }
  catch (e) { layoutError = String(e && e.message ? e.message : e); }
  const submoduleState = gitWorkspace.submoduleSnapshot(resolvedRoot);
  return codeContextFrom(resolvedRoot, layout, layoutError, branch, submoduleState);
}

/** 异步生成代码上下文；并发读取子模块后返回与同步版本相同的结构。 */
async function buildCodeContextAsync(root, sharedWorkspace) {
  const resolvedRoot = path.resolve(String(root || ''));
  const branch = readHeadName(resolvedRoot);
  let layout = null;
  let layoutError = '';
  try { layout = resolveKeilLayout(resolvedRoot); }
  catch (e) { layoutError = String(e && e.message ? e.message : e); }
  const submoduleState = sharedWorkspace && sharedWorkspace.submodules
    ? sharedWorkspace.submodules : await gitWorkspace.submoduleSnapshotAsync(resolvedRoot);
  return codeContextFrom(resolvedRoot, layout, layoutError, branch, submoduleState);
}

/** 某个绝对文件是否直接出现在 compile_commands 中；头文件允许由 clangd 推导线。 */
function compileCommandCovers(root, file) {
  const info = fileInfo(path.join(root, 'compile_commands.json'));
  if (!info.exists) return false;
  let entries;
  try { entries = JSON.parse(info.text); } catch (_) { return false; }
  if (!Array.isArray(entries)) return false;
  const want = path.resolve(file);
  const norm = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry && typeof entry.file === 'string' && norm(entry.file) === norm(want)) return true;
  }
  return false;
}

module.exports = {
  buildCodeContext,
  buildCodeContextAsync,
  readSource,
  compileCommandCovers,
  stableStringify,
  fileInfo
};
