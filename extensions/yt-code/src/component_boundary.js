'use strict';

const fs = require('fs');
const path = require('path');
const { cachedSource, includeDirs, normFile } = require('./include_graph');
const { loadWorkspaceLists } = require('./lists');

const SOURCE_RE = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;
let compiledDirsCache = { file: '', stamp: '', dirs: [] };
const WORKSPACE_LISTS = loadWorkspaceLists();
const SKIP_SCAN_PARTS = new Set((WORKSPACE_LISTS.skipTopDirNames || [])
  .concat(WORKSPACE_LISTS.excludeDirNames || [], WORKSPACE_LISTS.libraryDirNames || []));

/** 判断路径是否属于应扫描的业务源码。 */
function includeScanPath(rel) {
  if (!SOURCE_RE.test(rel) || /(^|\/)(?:Obj|List|Listings|DebugConfig)(?:\/|$)/i.test(rel)) return false;
  const parts = rel.split('/');
  return !parts.some((part) => part === '.git' || SKIP_SCAN_PARTS.has(part));
}

/** 按工程内目录把文件映射为组件及层级。 */
function componentOf(root, file, components) {
  const rel = path.relative(path.resolve(root), path.resolve(file)).replace(/\\/g, '/');
  const list = Array.isArray(components) ? components : [];
  return componentFromRel(rel, list, list.map((item) => item.path || item.name).filter(Boolean));
}

/** 根据已扫描的产品相对路径快速判断组件，避免逐文件访问文件系统。 */
function componentFromRel(rel, components, submodulePaths) {
  const under = submodulePaths.some((item) => rel === item || rel.startsWith(item + '/'));
  if (!under) return { name: 'product', path: '', layer: 'product', repositoryRel: rel, productRel: rel };
  const hit = components.filter((item) => rel === item.path || rel.startsWith(item.path + '/'))
    .sort((left, right) => right.path.length - left.path.length)[0];
  const name = hit ? hit.path : rel.split('/')[0];
  let layer = 'component';
  if (name === 'platform') layer = 'platform';
  else if (name === 'product_common') layer = 'product_common';
  else if (/^process_/.test(name)) layer = 'process';
  const repositoryRel = hit && rel.startsWith(hit.path + '/') ? rel.slice(hit.path.length + 1) : rel;
  return { name: name, path: hit ? hit.path : '', layer: layer, repositoryRel: repositoryRel, productRel: rel };
}

/** 判断组件之间是否允许 include，返回空串表示允许。 */
function dependencyRule(from, to) {
  if (!from || !to || from.name === to.name || from.layer === 'product') return '';
  if (from.layer === 'platform') return 'platform 不得依赖上层组件 ' + to.name;
  if (from.layer === 'process') {
    if (to.layer === 'platform') return '';
    if (to.layer === 'process') return '工艺组件不得依赖其他工艺: ' + from.name + ' -> ' + to.name;
    return '工艺组件只可依赖 platform: ' + from.name + ' -> ' + to.name;
  }
  if (from.layer === 'product_common') {
    if (to.layer === 'platform' || to.layer === 'process' || to.layer === 'product_common') return '';
    return 'product_common 不得依赖具体产品: ' + to.name;
  }
  if (to.layer === 'platform' || to.name === from.name) return '';
  return '共享组件不得依赖上层组件: ' + from.name + ' -> ' + to.name;
}

/** 从工程目录枚举源码，不读取 .gitmodules 或 Git 状态。 */
function listComponentSourceFiles(root) {
  const resolved = path.resolve(root);
  const out = [];
  const walk = (dir, relDir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git' || SKIP_SCAN_PARTS.has(entry.name)) continue;
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile() && includeScanPath(rel)) out.push(rel);
    }
  };
  walk(resolved, '');
  return out;
}

/** 按组件配置和标准目录识别共享组件；不读取 Git 状态。 */
function componentDirectories(root) {
  const byPath = new Map();
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, '.yt-gitmodules.json'), 'utf8'));
    for (const item of Array.isArray(config.components) ? config.components : []) {
      const rel = String(item && (item.path || item.name) || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) continue;
      byPath.set(rel, { name: String(item.name || rel), path: rel });
    }
  } catch (_) { /* 没有组件配置时按标准目录识别 */ }
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'platform' || entry.name === 'product_common' || /^process_/.test(entry.name)) {
      if (!byPath.has(entry.name)) byPath.set(entry.name, { name: entry.name, path: entry.name });
    }
  }
  const names = Array.from(byPath.values());
  names.sort((a, b) => a.path.localeCompare(b.path));
  return names;
}

/** 建立文件名与路径索引，用于解析常见 Keil 包含路径。 */
function buildFileIndex(root, files) {
  const abs = new Map();
  const rel = new Map();
  const relativeByAbs = new Map();
  const base = new Map();
  for (const item of files) {
    const file = path.resolve(root, item);
    abs.set(normFile(file), file);
    relativeByAbs.set(normFile(file), item);
    rel.set(item.toLowerCase(), file);
    const name = path.basename(item).toLowerCase();
    if (!base.has(name)) base.set(name, []);
    base.get(name).push(file);
  }
  return { abs: abs, rel: rel, base: base, relativeByAbs: relativeByAbs };
}

/** 解析 C include 到实际产品内文件；找不到或外部头返回空串。 */
function resolveInclude(root, fromFile, name, index, searchDirs, cache) {
  const normalized = String(name || '').replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return '';
  const cacheKey = normFile(path.dirname(fromFile)) + '\0' + normalized.toLowerCase();
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
  const candidates = [path.resolve(path.dirname(fromFile), normalized), path.resolve(root, normalized)];
  for (const dir of searchDirs) candidates.push(path.resolve(dir, normalized));
  for (const candidate of candidates) {
    const found = index.abs.get(normFile(candidate));
    if (found) { if (cache) cache.set(cacheKey, found); return found; }
  }
  const direct = index.rel.get(normalized.toLowerCase());
  if (direct) { if (cache) cache.set(cacheKey, direct); return direct; }
  const byName = index.base.get(path.basename(normalized).toLowerCase()) || [];
  const resolved = byName.length === 1 ? byName[0] : '';
  if (cache) cache.set(cacheKey, resolved);
  return resolved;
}

/** 从编译数据库提取统一头文件搜索目录。 */
function compileSearchDirs(root) {
  const file = path.join(root, 'compile_commands.json');
  let stamp = '';
  try {
    const st = fs.statSync(file);
    stamp = [st.size, st.mtimeMs, st.ctimeMs].join(':');
  } catch (_) { return []; }
  if (compiledDirsCache.file === file && compiledDirsCache.stamp === stamp) return compiledDirsCache.dirs.slice();
  const dirs = new Set();
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const entry of Array.isArray(list) ? list : []) {
      const args = Array.isArray(entry.arguments) ? entry.arguments
        : String(entry.command || '').match(/"[^"]*"|\S+/g) || [];
      for (const dir of includeDirs(args.map((item) => String(item).replace(/^"|"$/g, '')))) dirs.add(path.resolve(dir));
    }
  } catch (_) { /* 没有编译数据库时使用相对路径和唯一文件名匹配 */ }
  const value = Array.from(dirs);
  compiledDirsCache = { file: file, stamp: stamp, dirs: value };
  return value.slice();
}

/** 扫描当前产品和子模块源码的跨组件 include，返回依赖边和分层违规。 */
function buildComponentBoundary(root, options) {
  const resolved = path.resolve(String(root || ''));
  const opts = options || {};
  const components = componentDirectories(resolved);
  const componentPaths = components.map((item) => item.path);
  const files = listComponentSourceFiles(resolved);
  const index = buildFileIndex(resolved, files);
  const searchDirs = compileSearchDirs(resolved);
  const owners = new Map();
  for (const rel of files) {
    const file = path.resolve(resolved, rel);
    owners.set(normFile(file), componentFromRel(rel, components, componentPaths));
  }
  const resolveCache = new Map();
  const violations = [];
  const edges = new Map();
  let resolvedCount = 0;
  let unresolvedCount = 0;
  for (const rel of files) {
    const file = path.resolve(resolved, rel);
    const source = cachedSource(file);
    if (!source) continue;
    const from = owners.get(normFile(file));
    for (const directive of source.includes) {
      if (directive.macro) continue;
      const target = resolveInclude(resolved, file, directive.name, index, searchDirs, resolveCache);
      if (!target) { unresolvedCount += 1; continue; }
      const to = owners.get(normFile(target));
      const fromRel = rel;
      const toRel = to && to.productRel || index.relativeByAbs.get(normFile(target)) || '';
      resolvedCount += 1;
      if (from && to && from.name !== to.name) {
        const edgeKey = from.name + '\0' + to.name;
        if (!edges.has(edgeKey)) edges.set(edgeKey, {
          fromComponent: from.name, toComponent: to.name, fromLayer: from.layer, toLayer: to.layer, count: 0
        });
        edges.get(edgeKey).count += 1;
      }
      const rule = dependencyRule(from, to);
      if (rule) violations.push({
        from: fromRel, fromComponent: from.name, fromLayer: from.layer,
        to: toRel, toComponent: to.name, toLayer: to.layer,
        include: directive.name, line: directive.line, rule: rule
      });
    }
  }
  const fileFilter = Array.isArray(opts.files) ? new Set(opts.files.map((item) => String(item).replace(/\\/g, '/'))) : null;
  const fromFilter = String(opts.from || '').trim();
  const toFilter = String(opts.to || '').trim();
  const filtered = violations.filter((item) => {
    if (fileFilter && !fileFilter.has(item.from) && !fileFilter.has(item.to)) return false;
    if (fromFilter && item.fromComponent !== fromFilter) return false;
    if (toFilter && item.toComponent !== toFilter) return false;
    return true;
  });
  const dependencies = Array.from(edges.values()).sort((a, b) =>
    b.count - a.count || a.fromComponent.localeCompare(b.fromComponent) || a.toComponent.localeCompare(b.toComponent));
  return {
    schema: 1,
    readOnly: true,
    root: resolved,
    mappingSource: 'directories',
    components: components,
    products: [],
    summary: {
      scannedFiles: files.length,
      resolvedIncludes: resolvedCount,
      unresolvedIncludes: unresolvedCount,
      crossComponentEdges: dependencies.length,
      violations: filtered.length,
      ok: filtered.length === 0
    },
    dependencies: dependencies,
    violations: filtered.slice(0, Math.max(1, Math.min(2000, Number(opts.maxViolations) || 500))),
    violationsTruncated: filtered.length > (Number(opts.maxViolations) || 500)
  };
}

module.exports = { buildComponentBoundary, dependencyRule, componentOf };
