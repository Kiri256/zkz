'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = '.gitmodules-assistant.json';
const LEGACY_CONFIG_FILE = '.process-submodules.json';
const GITMODULES_FILE = '.gitmodules';
const ALLOWED_KEYS = new Set(['name', 'path', 'branchPrefix', 'tagPrefix', 'branchPattern', 'tagPattern']);
const TOOLBOX_EXTENSIONS = ['zkz-native', 'zkz-code', 'zkz-keil', 'gitmodules-assistant'];
const COMPONENT_CACHE_LIMIT = 16;
const componentCache = new Map();

/** 解析 Git 配置字符串值，去掉引号并处理常见反斜杠转义；配置层调用。 */
function gitConfigValue(raw) {
  const source = String(raw || '');
  let out = '';
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      out += ch === 'n' ? '\n' : ch === 't' ? '\t' : ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quoted) { escaped = true; continue; }
    if (ch === '"') { quoted = !quoted; continue; }
    if (!quoted && (ch === '#' || ch === ';') && (i === 0 || /\s/.test(source[i - 1]))) break;
    out += ch;
  }
  return out.trim();
}

/** 解析 .gitmodules 的 submodule 段，返回段名和路径列表；配置层调用。 */
function parseGitmodules(text) {
  const entries = [];
  let current = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] === '#' || line[0] === ';') continue;
    if (line[0] === '[') {
      const section = /^\[submodule\s+"((?:\\.|[^"])*)"\]/.exec(line);
      if (section) {
        current = { section: gitConfigValue('"' + section[1] + '"'), path: '' };
        entries.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (key === 'path') current.path = gitConfigValue(line.slice(eq + 1));
  }
  return entries.filter((item) => item.path);
}

/** 清理子模块名称中的控制字符，无法得到名称时返回空字符串；配置层调用。 */
function cleanComponentName(value) {
  return String(value || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

/** 规范化 .gitmodules 中的子模块路径，非法路径报错；配置层调用。 */
function normalizeSubmodulePath(value) {
  const rel = String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(GITMODULES_FILE + ' 包含无效子模块路径: ' + String(value || ''));
  }
  return rel;
}

/** 为一组 .gitmodules 条目分配唯一组件名，重名时改用完整路径；配置层调用。 */
function assignComponentNames(entries) {
  const counts = new Map();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) || 0) + 1);
  const used = new Set();
  for (const entry of entries) {
    let name = counts.get(entry.name) > 1 ? entry.path : entry.name;
    if (used.has(name)) {
      const base = name;
      let suffix = 2;
      do { name = base + ' (' + suffix++ + ')'; } while (used.has(name));
    }
    entry.name = name;
    used.add(name);
  }
  return entries;
}

/** 从 .gitmodules 发现全部子模块，返回组件、文件和是否存在；配置层调用。 */
function componentsFromGitmodules(repoRoot) {
  const file = path.join(path.resolve(repoRoot), GITMODULES_FILE);
  if (!fs.existsSync(file)) return { exists: false, file: '', components: [] };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { throw new Error('无法读取 ' + GITMODULES_FILE + ': ' + error.message); }
  const byPath = new Map();
  for (const entry of parseGitmodules(text)) {
    const rel = normalizeSubmodulePath(entry.path);
    const parts = rel.split('/');
    const base = parts[parts.length - 1];
    const match = /^process_([A-Za-z0-9_-]+)$/.exec(base);
    const name = match ? match[1] : cleanComponentName(entry.section) || cleanComponentName(base);
    if (!name) throw new Error(GITMODULES_FILE + ' 中的子模块缺少名称: ' + rel);
    byPath.set(rel, {
      name,
      path: rel,
      branchPrefix: match ? name : '',
      tagPrefix: match ? name + '-v' : ''
    });
  }
  const components = Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
  return { exists: true, file, components: assignComponentNames(components) };
}

/** 校验一个组件映射只包含目录与分支、标签前缀；配置层调用。 */
function validateComponent(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('组件映射第 ' + (index + 1) + ' 项必须是对象');
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) throw new Error('组件映射不允许记录 ' + key + '，只能记录 name、path、branchPrefix、tagPrefix、branchPattern、tagPattern');
  }
  const name = String(value.name || '').trim();
  const rel = String(value.path || '').trim().replace(/\\/g, '/');
  const branchPrefix = String(value.branchPrefix || '').trim();
  const tagPrefix = String(value.tagPrefix || '').trim();
  const branchPattern = String(value.branchPattern || '').trim();
  const tagPattern = String(value.tagPattern || '').trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name)) throw new Error('组件名称无效: ' + name);
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('组件目录必须是产品仓内的相对路径: ' + rel);
  for (const [label, pattern] of [['branchPattern', branchPattern], ['tagPattern', tagPattern]]) {
    if (!pattern) continue;
    try { new RegExp(pattern); }
    catch (error) { throw new Error('组件 ' + name + ' 的 ' + label + ' 无效: ' + error.message); }
  }
  const item = { name, path: rel, branchPrefix, tagPrefix };
  if (branchPattern) item.branchPattern = branchPattern;
  if (tagPattern) item.tagPattern = tagPattern;
  return item;
}

/** 校验完整组件列表并拒绝重复名称和目录；配置层调用。 */
function validateComponents(value) {
  if (!Array.isArray(value) || !value.length) throw new Error('组件映射必须是非空数组');
  const items = value.map(validateComponent);
  const names = new Set();
  const paths = new Set();
  for (const item of items) {
    const key = item.path.toLowerCase();
    if (names.has(item.name)) throw new Error('组件名称重复: ' + item.name);
    if (paths.has(key)) throw new Error('组件目录重复: ' + item.path);
    names.add(item.name);
    paths.add(key);
  }
  return items;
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
  return root + '\0' + fileSignature(path.join(root, GITMODULES_FILE)) + '\0' +
    fileSignature(path.join(root, CONFIG_FILE)) + '\0' + fileSignature(path.join(root, LEGACY_CONFIG_FILE));
}

/** 复制组件缓存结果，避免调用方修改污染内存缓存。配置层调用。 */
function cloneComponentResult(result) {
  return Object.assign({}, result, {
    components: result.components.map((item) => Object.assign({}, item)),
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
  const primaryFile = path.join(root, CONFIG_FILE);
  const legacyFile = path.join(root, LEGACY_CONFIG_FILE);
  const file = fs.existsSync(primaryFile) ? primaryFile : (fs.existsSync(legacyFile) ? legacyFile : '');
  const manifestExists = !!file;
  const manifestName = file ? path.basename(file) : CONFIG_FILE;
  const discovered = componentsFromGitmodules(root);
  const merged = discovered.components.slice();
  const overrides = [];
  const added = [];
  if (manifestExists) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { throw new Error('无法解析 ' + manifestName + ': ' + error.message); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some((item) => item !== 'components')) {
      throw new Error(manifestName + ' 只能包含 components 字段');
    }
    for (const component of validateComponents(parsed.components)) {
      const byPath = merged.findIndex((item) => item.path.toLowerCase() === component.path.toLowerCase());
      const byName = merged.findIndex((item) => item.name === component.name);
      if (byPath >= 0 && byName >= 0 && byPath !== byName) {
        throw new Error('产品配置与 .gitmodules 组件冲突: ' + component.name + ' / ' + component.path);
      }
      const index = byPath >= 0 ? byPath : byName;
      if (index >= 0) {
        merged[index] = component;
        overrides.push(component.name);
      } else {
        merged.push(component);
        added.push(component.name);
      }
    }
  }
  const source = manifestExists && discovered.exists ? 'product+gitmodules'
    : manifestExists ? 'product' : discovered.exists ? 'gitmodules' : 'none';
  const result = {
    root,
    components: merged.length ? validateComponents(merged) : [],
    source,
    file: manifestExists ? file : discovered.file,
    files: [discovered.file, manifestExists ? file : ''].filter(Boolean),
    discoveredCount: discovered.components.length,
    overrides, added
  };
  componentCache.set(key, result);
  while (componentCache.size > COMPONENT_CACHE_LIMIT) componentCache.delete(componentCache.keys().next().value);
  return cloneComponentResult(result);
}

/** 加载组件映射，复用未变化文件的解析结果；配置层调用。 */
function loadComponents(repoRoot) {
  const result = resolveComponents(repoRoot);
  return {
    components: result.components, source: result.source, file: result.file
  };
}

/** 返回只读组件配置诊断，说明发现数量、覆盖项和追加项；命令与 MCP 调用。 */
function configReport(repoRoot) {
  const result = resolveComponents(repoRoot);
  return {
    schema: 1, readOnly: true, productRoot: result.root,
    mappingSource: result.source, mappingFile: result.file, mappingFiles: result.files,
    discoveredCount: result.discoveredCount, overrides: result.overrides, added: result.added,
    components: result.components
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
  return matchesRule(name, component.branchPrefix, component.branchPattern);
}

/** 判断标签名是否符合组件配置规则。状态与动作层调用。 */
function matchesTag(name, component) {
  return matchesRule(name, component.tagPrefix, component.tagPattern);
}

/** 判断目录是否为 zkz 工具仓自身，避免把工具源码仓当成产品仓启动 MCP。 */
function looksLikeToolboxRoot(root) {
  if (!root) return false;
  const base = path.resolve(root);
  return TOOLBOX_EXTENSIONS.some((name) => fs.existsSync(path.join(base, 'extensions', name, 'package.json')));
}

module.exports = {
  CONFIG_FILE, LEGACY_CONFIG_FILE, GITMODULES_FILE,
  parseGitmodules, componentsFromGitmodules, validateComponents,
  loadComponents, resolveComponents, configReport, findComponent,
  matchesBranch, matchesTag, hasBranchRule, hasTagRule, looksLikeToolboxRoot
};
