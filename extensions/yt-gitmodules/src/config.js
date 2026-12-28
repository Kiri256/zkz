'use strict';

const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const gitWorkspace = loadShared('git_workspace');

const CONFIG_FILE = '.yt-gitmodules.json';
const GITMODULES_FILE = '.gitmodules';
const TOOLBOX_EXTENSIONS = ['yt-native', 'yt-code', 'yt-keil', 'yt-gitmodules'];
const COMPONENT_CACHE_LIMIT = 16;
const componentCache = new Map();

/** 解析 .gitmodules 的 submodule 段，返回段名和路径列表；配置层调用。 */
function parseGitmodules(text) {
  return gitWorkspace.parseGitmodules(text);
}

/** 规范化 .gitmodules 中的子模块路径，非法路径报错；配置层调用。 */
function normalizeSubmodulePath(value) {
  return gitWorkspace.normalizeComponentPath(value);
}

/** 从 .gitmodules 发现全部子模块，返回组件、文件和是否存在；配置层调用。 */
function componentsFromGitmodules(repoRoot) {
  const file = path.join(path.resolve(repoRoot), GITMODULES_FILE);
  if (!fs.existsSync(file)) return { exists: false, file: '', components: [] };
  const byPath = new Map();
  for (const entry of gitWorkspace.readGitmodules(repoRoot)) {
    const rel = normalizeSubmodulePath(entry.path);
    byPath.set(rel, gitWorkspace.defaultComponent(rel, entry.branch));
  }
  const components = Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
  return { exists: true, file, components };
}

/** 校验完整组件列表并拒绝重复名称和目录；配置层调用。 */
function validateComponents(value) {
  return gitWorkspace.validateComponentList(value);
}

/** 返回文件状态签名；文件缺失返回 null。配置缓存调用。 */
function fileSignature(file) {
  try {
    const st = fs.statSync(file);
    return [st.size, st.mtimeMs, st.ctimeMs, st.ino || 0].join(':');
  } catch (_) { return ''; }
}

/** 返回组件配置缓存键，文件内容状态变化时自然失效。配置缓存调用。 */
function componentCacheKey(repoRoot) {
  const root = path.resolve(repoRoot);
  const branch = gitWorkspace.gitText(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true).trim();
  return root + '\0' + branch + '\0' + fileSignature(path.join(root, GITMODULES_FILE)) + '\0' +
    fileSignature(path.join(root, CONFIG_FILE));
}

/** 复制组件缓存结果，避免调用方修改污染内存缓存。配置层调用。 */
function cloneComponentResult(result) {
  return Object.assign({}, result, {
    components: result.components.map((item) => Object.assign({}, item)),
    products: (result.products || []).map((item) => Object.assign({}, item, { components: item.components.slice() })),
    files: (result.files || []).slice(),
    overrides: (result.overrides || []).slice(),
    added: (result.added || []).slice()
  });
}

/** 解析组件映射，合并 .gitmodules 约定和产品清单覆盖，并生成诊断信息。配置层调用。 */
function resolveComponents(repoRoot) {
  const root = path.resolve(repoRoot);
  const key = componentCacheKey(root);
  const hit = componentCache.get(key);
  if (hit) {
    componentCache.delete(key);
    componentCache.set(key, hit);
    return cloneComponentResult(hit);
  }
  const result = gitWorkspace.componentModel(root);
  componentCache.set(key, result);
  while (componentCache.size > COMPONENT_CACHE_LIMIT) componentCache.delete(componentCache.keys().next().value);
  return cloneComponentResult(result);
}

/** 加载组件映射，复用未变化文件的解析结果；配置层调用。 */
function loadComponents(repoRoot) {
  const result = resolveComponents(repoRoot);
  return {
    components: result.components, products: result.products || [], source: result.source, file: result.file
  };
}

/** 返回只读组件配置诊断，说明发现数量、覆盖项和追加项；命令与 MCP 调用。 */
function configReport(repoRoot) {
  const result = resolveComponents(repoRoot);
  return {
    schema: 1, readOnly: true, productRoot: result.root,
    mappingSource: result.source, mappingFile: result.file, mappingFiles: result.files,
    discoveredCount: result.discoveredCount, overrides: result.overrides, added: result.added,
    components: result.components, products: result.products || []
  };
}

/** 按名称查找组件，不存在时给出明确错误；命令层和扩展宿主调用。 */
function findComponent(loaded, name) {
  const component = loaded.components.find((item) => item.name === name);
  if (!component) throw new Error('未知子模块: ' + name);
  return component;
}

/** 按前缀或可选正则判断名称，优先使用完整 pattern；状态和动作校验调用。 */
function matchesRule(name, prefix, pattern) {
  if (!name) return false;
  if (pattern) return new RegExp(pattern).test(String(name));
  return prefix ? String(name).startsWith(prefix) : true;
}

/** 判断组件是否声明分支规则，只有声明者参与跨组件前缀归属判断；检查层调用。 */
function hasBranchRule(component) {
  return !!(component && (component.branchPrefix || component.branchPattern));
}

/** 判断组件是否声明标签规则，只有声明者参与跨组件前缀归属判断；检查层调用。 */
function hasTagRule(component) {
  return !!(component && (component.tagPrefix || component.tagPattern));
}

/** 判断分支名是否符合组件配置规则。状态与动作层调用。 */
function matchesBranch(name, component) {
  if (!name) return false;
  if (component.branchPattern) return matchesRule(name, '', component.branchPattern);
  const prefix = component.branchPrefix;
  if (!prefix) return true;
  const value = String(name);
  if (!value.startsWith(prefix)) return false;
  if (value === prefix || /[-_/]$/.test(prefix)) return true;
  return /[-_/]/.test(value[prefix.length] || '');
}

/** 判断标签名是否符合组件配置规则。状态与动作层调用。 */
function matchesTag(name, component) {
  return matchesRule(name, component.tagPrefix, component.tagPattern);
}

/** 判断目录是否为 yt 工具仓自身，避免把工具源码仓当成产品仓启动 MCP。 */
function looksLikeToolboxRoot(root) {
  if (!root) return false;
  const base = path.resolve(root);
  return TOOLBOX_EXTENSIONS.some((name) => fs.existsSync(path.join(base, 'extensions', name, 'package.json')));
}

module.exports = {
  CONFIG_FILE, GITMODULES_FILE,
  parseGitmodules, componentsFromGitmodules, validateComponents,
  loadComponents, resolveComponents, configReport, findComponent,
  matchesBranch, matchesTag, hasBranchRule, hasTagRule, looksLikeToolboxRoot
};
