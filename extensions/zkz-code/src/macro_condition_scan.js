'use strict';

const fs = require('fs');
const path = require('path');
const { analyzePreprocessor } = require('./preprocessor');
const { bufferToText } = require('./encoding');
const { normalizeModules, matchesModules } = require('./impact_plan');

const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', '.vscode', '.cursor', '.codex', '.claude', '.cache', '.zkz',
  'Project', 'Flash', 'Obj', 'Listings', 'DebugConfig', 'node_modules', '__pycache__'
]);

/** 枚举项目源码目录中的 C/C++ 文件，返回按模块过滤后的绝对路径。扩展宿主和测试线程调用。 */
function collectProjectFiles(root, options) {
  const opts = options || {};
  const base = path.resolve(root);
  const tops = Array.isArray(opts.scanTops) ? opts.scanTops : ['core', 'application', 'driver', 'User'];
  const libraries = new Set((opts.libraryDirs || []).map((item) => String(item).toLowerCase()));
  const modules = normalizeModules(opts.modules);
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || libraries.has(entry.name.toLowerCase())) continue;
        walk(full);
      } else if (entry.isFile() && /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(entry.name)) {
        const rel = path.relative(base, full).replace(/\\/g, '/');
        if (!modules.length || matchesModules(rel, modules)) out.push(full);
      }
    }
  };
  for (const top of tops) {
    const dir = path.join(base, top);
    if (!libraries.has(String(top).toLowerCase())) walk(dir);
  }
  return Array.from(new Set(out)).sort((a, b) => a.localeCompare(b));
}

/** 把预处理分支转换成 active / inactive / unknown 状态。测试和扩展宿主调用。 */
function branchState(item) {
  if (!item) return 'missing';
  if (item.unknown) return 'unknown';
  return item.active ? 'active' : 'inactive';
}

/** 比较修改前后的宏表，返回发生分支状态变化的文件、行和条件。扩展宿主和测试线程调用。 */
function scanMacroImpact(root, oldMacros, newMacros, options) {
  const opts = options || {};
  const files = collectProjectFiles(root, opts);
  const limit = Math.max(1, Number(opts.maxBranches) || 200);
  const changed = [];
  let truncated = false;
  let scannedFiles = 0;
  for (const file of files) {
    let text = '';
    try { text = bufferToText(fs.readFileSync(file)); } catch (_) { continue; }
    scannedFiles += 1;
    const oldBranches = analyzePreprocessor(text, oldMacros || {}).branches;
    const newBranches = analyzePreprocessor(text, newMacros || {}).branches;
    const oldMap = new Map();
    for (const item of oldBranches) oldMap.set(item.kind + ':' + item.dirLine, item);
    for (const next of newBranches) {
      const old = oldMap.get(next.kind + ':' + next.dirLine);
      if (!old) continue;
      const oldState = branchState(old);
      const newState = branchState(next);
      if (oldState === newState) continue;
      if (changed.length >= limit) { truncated = true; break; }
      changed.push({
        file: path.relative(path.resolve(root), file).replace(/\\/g, '/'),
        line: next.dirLine + 1,
        startLine: next.dirLine + 1,
        endLine: next.endLine + 1,
        kind: next.kind,
        condition: next.expression || '',
        oldState: oldState,
        newState: newState
      });
    }
    if (truncated) break;
  }
  const byFile = {};
  for (const item of changed) byFile[item.file] = (byFile[item.file] || 0) + 1;
  return {
    scannedFiles: scannedFiles,
    changedBranches: changed,
    changedFiles: Object.keys(byFile).sort(),
    byFile: byFile,
    truncated: truncated
  };
}

module.exports = { collectProjectFiles, scanMacroImpact, branchState };
