'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = '.process-submodules.json';
const GITMODULES_FILE = '.gitmodules';
const ALLOWED_KEYS = new Set(['name', 'path', 'branchPrefix', 'tagPrefix', 'branchPattern', 'tagPattern']);
const TOOLBOX_EXTENSIONS = ['zkz-native', 'zkz-code', 'zkz-keil', 'process-assistant'];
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

/** 按 process_<name> 约定从 .gitmodules 发现组件，返回组件、文件和是否存在。配置层调用。 */
function componentsFromGitmodules(repoRoot) {
  const file = path.join(path.resolve(repoRoot), GITMODULES_FILE);
  if (!fs.existsSync(file)) return { exists: false, file: '', components: [] };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { throw new Error('无法读取 ' + GITMODULES_FILE + ': ' + error.message); }
  const byPath = new Map();
  for (const entry of parseGitmodules(text)) {
    const rel = entry.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    const parts = rel.split('/');
    if (parts.length !== 1) continue;
    const match = /^process_([A-Za-z0-9_-]+)$/.exec(parts[0]);
    if (!match) continue;
    const name = match[1];
    byPath.set(parts[0], { name, path: parts[0], branchPrefix: name, tagPrefix: name + '-v' });
  }
  return { exists: true, file, components: Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path)) };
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
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('组件名称无效: ' + name);
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('组件目录必须是产品仓内的相对路径: ' + rel);
  if (!branchPrefix && !branchPattern) throw new Error('组件 ' + name + ' 缺少分支前缀或 branchPattern');
  if (!tagPrefix && !tagPattern) throw new Error('组件 ' + name + ' 缺少标签前缀或 tagPattern');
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
  return root + '\0' + fileSignature(path.join(root, GITMODULES_FILE)) + '\0' + fileSignature(path.join(root, CONFIG_FILE));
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
  const file = path.join(root, CONFIG_FILE);
  const manifestExists = fs.existsSync(file);
  const discovered = componentsFromGitmodules(root);
  const merged = discovered.components.slice();
  const overrides = [];
  const added = [];
  if (manifestExists) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { throw new Error('无法解析 ' + CONFIG_FILE + ': ' + error.message); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some((item) => item !== 'components')) {
      throw new Error(CONFIG_FILE + ' 只能包含 components 字段');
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
  if (!component) throw new Error('未知工艺组件: ' + name);
  return component;
}

/** 判断名称是否以配置前缀开头；状态和操作校验调用。 */
function matchesPrefix(name, prefix) {
  return !!name && String(name).startsWith(prefix);
}

/** 按前缀或可选正则判断名称，优先使用完整 pattern；状态和动作校验调用。 */
function matchesRule(name, prefix, pattern) {
  if (!name) return false;
  if (pattern) return new RegExp(pattern).test(String(name));
  return prefix ? String(name).startsWith(prefix) : false;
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
  CONFIG_FILE, GITMODULES_FILE,
  parseGitmodules, componentsFromGitmodules, validateComponents,
  loadComponents, resolveComponents, configReport, findComponent,
  matchesPrefix, matchesBranch, matchesTag, looksLikeToolboxRoot
};
