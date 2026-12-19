'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { directiveOfLine } = require('./pp_expr');
const { preprocessorLineStates } = require('./preprocessor');
const { bufferToText } = require('./encoding');
const bundledLists = require('./workspace_lists.json');

const SYSTEM_HEADERS = new Set([
  'assert.h', 'complex.h', 'ctype.h', 'errno.h', 'fenv.h', 'float.h', 'inttypes.h', 'iso646.h',
  'limits.h', 'locale.h', 'math.h', 'setjmp.h', 'signal.h', 'stdalign.h', 'stdarg.h', 'stdatomic.h',
  'stdbool.h', 'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'stdnoreturn.h', 'string.h',
  'tgmath.h', 'threads.h', 'time.h', 'uchar.h', 'wchar.h', 'wctype.h', 'windows.h'
]);

/** 按平台规则规范化绝对路径，返回用于 include 图节点比较的键。扩展宿主和测试线程调用。 */
function normFile(file) {
  const value = path.resolve(String(file || ''));
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** 从编译参数提取头文件搜索目录，返回绝对路径列表。扩展宿主和测试线程调用。 */
function includeDirs(args) {
  const out = [];
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '');
    if (arg === '-I' || arg === '-isystem') {
      if (list[i + 1]) out.push(path.resolve(String(list[++i])));
    } else if (arg.startsWith('-I') && arg.length > 2) {
      out.push(path.resolve(arg.slice(2)));
    } else if (arg.startsWith('-isystem') && arg.length > 8) {
      out.push(path.resolve(arg.slice(8)));
    }
  }
  return out;
}

/** 扫描源码里的 include 指令并返回行号，注释和字符串里的伪指令不算。扩展宿主和测试线程调用。 */
function scanIncludeDirectives(text) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  const comment = { inBlock: false };
  for (let i = 0; i < lines.length; i++) {
    const body = directiveOfLine(lines[i], comment);
    const m = body.match(/^include\s*(?:"([^"]+)"|<([^>]+)>)/);
    if (m) out.push({ name: m[1] || m[2], quoted: m[1] != null, line: i + 1 });
    else if (/^include\b/.test(body)) out.push({ name: body.replace(/^include\b/, '').trim(), quoted: false, line: i + 1, macro: true });
  }
  return out;
}

/**
 * 返回源码中可能生效的 include；提供宏表时去掉确定未激活条件里的项。
 * 扩展宿主和测试线程调用。
 */
function scanIncludes(text, macros) {
  const includes = scanIncludeDirectives(text);
  if (macros == null || !includes.length) return includes;
  const states = preprocessorLineStates(text, macros || {}, includes.map((item) => item.line));
  return includes.filter((item, index) => states[index] !== 'inactive');
}

/** 按文件所在目录和编译 include 目录解析一个 include，找不到返回空串。扩展宿主和测试线程调用。 */
function resolveInclude(fromFile, include, dirs) {
  if (!include || include.macro) return '';
  const candidates = [];
  if (include.quoted) candidates.push(path.dirname(fromFile));
  for (let i = 0; i < dirs.length; i++) candidates.push(dirs[i]);
  for (let i = 0; i < candidates.length; i++) {
    const abs = path.resolve(candidates[i], include.name);
    try { if (fs.statSync(abs).isFile()) return abs; } catch (_) { /* 下一个目录 */ }
  }
  return '';
}

const fileCache = new Map();

/** 按文件时间和大小缓存文本与原始 include，返回缓存项或 null。扩展宿主和测试线程调用。 */
function cachedSource(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  const key = [stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
  const old = fileCache.get(file);
  if (old && old.key === key) return old;
  let text = '';
  try { text = bufferToText(fs.readFileSync(file)); } catch (_) { return null; }
  const item = {
    key: key, digest: crypto.createHash('sha1').update(text, 'utf8').digest('hex'),
    text: text, includes: scanIncludeDirectives(text), activeIncludes: new Map()
  };
  fileCache.set(file, item);
  return item;
}

/** 返回文件在指定宏表下生效的 include，命中同版本缓存时不再预处理。扩展宿主和测试线程调用。 */
function includesFor(file, macros, macroKey) {
  const source = cachedSource(file);
  if (!source) return [];
  const key = String(macroKey || 'default');
  if (source.activeIncludes.has(key)) return source.activeIncludes.get(key);
  let includes = source.includes;
  if (includes.length) {
    const states = preprocessorLineStates(source.text, macros || {}, includes.map((item) => item.line));
    includes = includes.filter((item, index) => states[index] !== 'inactive');
  }
  source.activeIncludes.set(key, includes);
  return includes;
}

/** 把缺失 include 按头文件名聚合并限制样例数量，返回紧凑条目。测试和扩展宿主调用。 */
function unresolvedView(item) {
  return {
    include: item.include,
    count: item.count,
    files: item.files.size,
    blocking: item.blocking,
    macro: item.macro,
    sample: item.sample
  };
}

/**
 * 根据 compile_commands 的当前 Target 源文件和 include 目录查找受影响翻译单元。
 * 支持按翻译单元提供宏表，去掉确定未激活分支里的 include；只读返回紧凑覆盖信息。
 */
function affectedTranslationUnits(entries, targetFile, opts) {
  const target = normFile(targetFile);
  const limit = Math.max(1, Number(opts && opts.maxFiles) || 6000);
  const edgeCache = new Map();
  const memo = new Map();
  const missing = new Map();
  const existsCache = new Map();
  const resolveCache = new Map();
  const fileKeys = new Map();
  const touched = new Set();
  const libraryDirs = (opts && Array.isArray(opts.libraryDirs) ? opts.libraryDirs : bundledLists.libraryDirNames || [])
    .map((name) => String(name).toLowerCase());
  let truncated = false;

  const exists = (file) => {
    if (existsCache.has(file)) return existsCache.get(file);
    let ok = false;
    try { ok = fs.statSync(file).isFile(); } catch (_) { ok = false; }
    existsCache.set(file, ok);
    return ok;
  };

  const resolveEdge = (from, include, dirs, dirsKey) => {
    if (!include || include.macro) return '';
    if (include.quoted) {
      const local = path.resolve(path.dirname(from), include.name);
      if (exists(local)) return local;
    }
    const key = dirsKey + '\0' + include.name;
    if (resolveCache.has(key)) return resolveCache.get(key);
    let found = '';
    for (let i = 0; i < dirs.length; i++) {
      const candidate = path.resolve(dirs[i], include.name);
      if (exists(candidate)) { found = candidate; break; }
    }
    resolveCache.set(key, found);
    return found;
  };

  const addMissing = (miss, blocking) => {
    let item = missing.get(miss.include);
    if (!item) {
      item = { include: miss.include, count: 0, files: new Set(), blocking: false, macro: false, sample: [] };
      missing.set(miss.include, item);
    }
    item.count += 1;
    item.files.add(normFile(miss.from));
    item.blocking = item.blocking || !!blocking;
    item.macro = item.macro || !!miss.macro;
    if (item.sample.length < 3) item.sample.push({ from: miss.from, line: miss.line });
  };

  const edgesOf = (file, dirsKey, dirs, macros, macroKey) => {
    const key = normFile(file) + '\0' + dirsKey + '\0' + macroKey;
    if (edgeCache.has(key)) return edgeCache.get(key);
    if (touched.size >= limit) { truncated = true; return { children: [], unresolved: [] }; }
    const beforeTouched = touched.size;
    touched.add(normFile(file));
    const includes = includesFor(file, macros, macroKey);
    if (touched.size !== beforeTouched) {
      const cached = fileCache.get(file);
      fileKeys.set(normFile(file), cached ? cached.key : 'missing');
    }
    const children = [];
    const absent = [];
    for (let i = 0; i < includes.length; i++) {
      const resolved = resolveEdge(file, includes[i], dirs, dirsKey);
      if (resolved) children.push(resolved);
      else absent.push({ from: file, include: includes[i].name, line: includes[i].line, macro: !!includes[i].macro, quoted: includes[i].quoted });
    }
    const value = { children: children, unresolved: absent };
    edgeCache.set(key, value);
    return value;
  };

  const reaches = (file, dirsKey, dirs, macros, macroKey, stack) => {
    const key = normFile(file) + '\0' + dirsKey + '\0' + macroKey;
    if (memo.has(key)) return memo.get(key);
    if (normFile(file) === target) { memo.set(key, true); return true; }
    if (stack.has(key)) return false;
    stack.add(key);
    const edges = edgesOf(file, dirsKey, dirs, macros, macroKey);
    for (let i = 0; i < edges.unresolved.length; i++) {
      const miss = edges.unresolved[i];
      const parts = normFile(miss.from).split(/[\\/]+/);
      const external = SYSTEM_HEADERS.has(path.basename(miss.include).toLowerCase())
        || parts.some((part) => libraryDirs.includes(part));
      const blocking = !external && (miss.macro || miss.quoted
        || path.basename(miss.include).toLowerCase() === path.basename(targetFile).toLowerCase());
      addMissing(miss, blocking);
    }
    let found = false;
    for (let i = 0; i < edges.children.length; i++) {
      if (reaches(edges.children[i], dirsKey, dirs, macros, macroKey, stack)) { found = true; break; }
    }
    stack.delete(key);
    memo.set(key, found);
    return found;
  };

  const affected = [];
  const unitInputs = new Map();
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || !entry.file) continue;
    if (normFile(entry.file) === target) { affected.push(path.resolve(entry.file)); continue; }
    const info = opts && typeof opts.macrosForEntry === 'function' ? opts.macrosForEntry(entry) : null;
    const macros = info && info.macros ? info.macros : {};
    const macroKey = info && info.key ? String(info.key) : 'conservative';
    const dirs = includeDirs(entry.arguments);
    const dirsKey = dirs.map(normFile).join('|');
    if (reaches(entry.file, dirsKey, dirs, macros, macroKey, new Set())) {
      affected.push(path.resolve(entry.file));
      unitInputs.set(normFile(entry.file), {
        dirsKey: dirsKey, dirs: dirs, macros: macros, macroKey: macroKey
      });
    }
  }
  const allMissing = Array.from(missing.values()).sort((a, b) => b.count - a.count || a.include.localeCompare(b.include));
  const unresolved = allMissing.filter((item) => item.blocking).map(unresolvedView);
  const ignored = allMissing.filter((item) => !item.blocking);
  const unique = Array.from(new Set(affected)).sort((a, b) => a.localeCompare(b));
  const unitFingerprints = {};
  if (opts && opts.collectDependencies && !truncated) {
    for (const file of unique) {
      const info = unitInputs.get(normFile(file));
      if (!info) continue;
      const stack = [file];
      const visited = new Set();
      const files = [];
      const missingKeys = [];
      let blocked = false;
      while (stack.length) {
        const current = stack.pop();
        const normalized = normFile(current);
        if (visited.has(normalized)) continue;
        visited.add(normalized);
        const edges = edgesOf(current, info.dirsKey, info.dirs, info.macros, info.macroKey);
        const cached = fileCache.get(current);
        files.push([normalized, cached ? cached.digest : 'missing']);
        for (const miss of edges.unresolved) {
          const parts = normalized.split(/[\\/]+/);
          const external = SYSTEM_HEADERS.has(path.basename(miss.include).toLowerCase())
            || parts.some((part) => libraryDirs.includes(part));
          const blocking = !external && (miss.macro || miss.quoted
            || path.basename(miss.include).toLowerCase() === path.basename(targetFile).toLowerCase());
          if (blocking) blocked = true;
          missingKeys.push([normalized, miss.line, miss.include, miss.macro ? 1 : 0]);
        }
        for (const child of edges.children) stack.push(child);
      }
      if (!blocked && files.length) {
        files.sort((a, b) => a[0].localeCompare(b[0]));
        missingKeys.sort();
        unitFingerprints[normFile(file)] = crypto.createHash('sha1').update(JSON.stringify({
          version: 1, dirs: info.dirsKey, macro: info.macroKey, files: files, missing: missingKeys
        })).digest('hex');
      }
    }
  }
  const fingerprint = truncated ? '' : crypto.createHash('sha1').update(JSON.stringify({
    files: Array.from(fileKeys.entries()).sort((a, b) => a[0].localeCompare(b[0])),
    exists: Array.from(existsCache.entries()).sort((a, b) => a[0].localeCompare(b[0]))
  })).digest('hex');
  return {
    translationUnits: unique,
    scannedFiles: touched.size,
    truncated: truncated,
    unresolved: unresolved,
    blockingUnresolved: unresolved,
    ignoredUnresolved: {
      count: ignored.reduce((total, item) => total + item.count, 0),
      unique: ignored.length,
      top: ignored.slice(0, 20).map((item) => ({ include: item.include, count: item.count }))
    },
    fingerprint: fingerprint,
    unitFingerprints: unitFingerprints,
    complete: !truncated && unresolved.length === 0
  };
}

module.exports = {
  scanIncludes,
  scanIncludeDirectives,
  includeDirs,
  resolveInclude,
  affectedTranslationUnits,
  normFile
};
