'use strict';

const fs = require('fs');
const path = require('path');
const gitWorkspace = require('./load_shared')('git_workspace');
const { scanIncludeDirectives, includeDirs, normFile } = require('./include_graph');
const { bufferToText } = require('./encoding');
const { loadWorkspaceLists } = require('./lists');

const SOURCE_RE = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;

/** 判断路径是否属于应扫描的业务源码。 */
function includeScanPath(rel) {
  if (!SOURCE_RE.test(rel) || /(^|\/)(?:Obj|List|Listings|DebugConfig)(?:\/|$)/i.test(rel)) return false;
  const lists = loadWorkspaceLists();
  const parts = rel.split('/');
  const skip = new Set((lists.skipTopDirNames || []).concat(lists.excludeDirNames || []).concat(lists.libraryDirNames || []));
  return !parts.some((part) => skip.has(part));
}

/** 把文件所属仓库和路径映射为组件及层级。 */
function componentOf(root, file, components) {
  const repo = gitWorkspace.fileRepository(root, file);
  if (!repo.isSubmodule) return { name: 'product', path: '', layer: 'product', repositoryRel: repo.productRel };
  const hit = components.filter((item) => repo.productRel === item.path || repo.productRel.startsWith(item.path + '/'))
    .sort((left, right) => right.path.length - left.path.length)[0];
  const name = hit ? hit.path : repo.productRel.split('/')[0];
  let layer = 'component';
  if (name === 'platform') layer = 'platform';
  else if (name === 'product_common') layer = 'product_common';
  else if (/^process_/.test(name)) layer = 'process';
  return { name: name, path: hit ? hit.path : '', layer: layer, repositoryRel: repo.repositoryRel };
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

/** 建立文件名与路径索引，用于解析常见 Keil 包含路径。 */
function buildFileIndex(root, files) {
  const abs = new Map();
  const rel = new Map();
  const base = new Map();
  for (const item of files) {
    const file = path.resolve(root, item);
    abs.set(normFile(file), file);
    rel.set(item.toLowerCase(), file);
    const name = path.basename(item).toLowerCase();
    if (!base.has(name)) base.set(name, []);
    base.get(name).push(file);
  }
  return { abs: abs, rel: rel, base: base };
}

/** 解析 C include 到实际产品内文件；找不到或外部头返回空串。 */
function resolveInclude(root, fromFile, name, index, searchDirs) {
  const normalized = String(name || '').replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return '';
  const candidates = [path.resolve(path.dirname(fromFile), normalized), path.resolve(root, normalized)];
  for (const dir of searchDirs) candidates.push(path.resolve(dir, normalized));
  for (const candidate of candidates) {
    const found = index.abs.get(normFile(candidate));
    if (found) return found;
  }
  const direct = index.rel.get(normalized.toLowerCase());
  if (direct) return direct;
  const byName = index.base.get(path.basename(normalized).toLowerCase()) || [];
  return byName.length === 1 ? byName[0] : '';
}

/** 从编译数据库提取统一头文件搜索目录。 */
function compileSearchDirs(root) {
  const dirs = new Set();
  try {
    const list = JSON.parse(fs.readFileSync(path.join(root, 'compile_commands.json'), 'utf8'));
    for (const entry of Array.isArray(list) ? list : []) {
      const args = Array.isArray(entry.arguments) ? entry.arguments
        : String(entry.command || '').match(/"[^"]*"|\S+/g) || [];
      for (const dir of includeDirs(args.map((item) => String(item).replace(/^"|"$/g, '')))) dirs.add(path.resolve(dir));
    }
  } catch (_) { /* 没有编译数据库时使用相对路径和唯一文件名匹配 */ }
  return Array.from(dirs);
}

/** 扫描当前产品和子模块源码的跨组件 include，返回依赖边和分层违规。 */
function buildComponentBoundary(root, options) {
  const resolved = path.resolve(String(root || ''));
  const opts = options || {};
  const model = gitWorkspace.componentModel(resolved);
  const files = gitWorkspace.listWorkspaceFiles(resolved).filter(includeScanPath);
  const index = buildFileIndex(resolved, files);
  const searchDirs = compileSearchDirs(resolved);
  const owners = new Map();
  for (const rel of files) {
    const file = path.resolve(resolved, rel);
    owners.set(normFile(file), componentOf(resolved, file, model.components));
  }
  const violations = [];
  const edges = new Map();
  let resolvedCount = 0;
  let unresolvedCount = 0;
  for (const rel of files) {
    const file = path.resolve(resolved, rel);
    let text = '';
    try { text = bufferToText(fs.readFileSync(file)); } catch (_) { continue; }
    const from = owners.get(normFile(file));
    for (const directive of scanIncludeDirectives(text)) {
      if (directive.macro) continue;
      const target = resolveInclude(resolved, file, directive.name, index, searchDirs);
      if (!target) { unresolvedCount += 1; continue; }
      const to = owners.get(normFile(target));
      const fromRel = gitWorkspace.fileRepository(resolved, file).productRel;
      const toRel = gitWorkspace.fileRepository(resolved, target).productRel;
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
    mappingSource: model.source,
    components: model.components,
    products: model.products,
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
