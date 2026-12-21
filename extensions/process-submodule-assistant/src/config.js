'use strict';

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = '.process-submodules.json';
const DEFAULT_COMPONENTS = Object.freeze([
  Object.freeze({ name: 'screw', path: 'process_screw', branchPrefix: 'screw', tagPrefix: 'screw-v' }),
  Object.freeze({ name: 'dispense', path: 'process_dispense', branchPrefix: 'dispense', tagPrefix: 'dispense-v' }),
  Object.freeze({ name: 'weld', path: 'process_weld', branchPrefix: 'weld', tagPrefix: 'weld-v' })
]);
const ALLOWED_KEYS = new Set(['name', 'path', 'branchPrefix', 'tagPrefix']);
const TOOLBOX_EXTENSIONS = ['zkz-native', 'zkz-code', 'zkz-keil', 'process-submodule-assistant'];

/** 校验一个组件映射只包含目录与分支、标签前缀；配置层调用。 */
function validateComponent(value, index) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('组件映射第 ' + (index + 1) + ' 项必须是对象');
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) throw new Error('组件映射不允许记录 ' + key + '，只能记录 name、path、branchPrefix、tagPrefix');
  }
  const name = String(value.name || '').trim();
  const rel = String(value.path || '').trim().replace(/\\/g, '/');
  const branchPrefix = String(value.branchPrefix || '').trim();
  const tagPrefix = String(value.tagPrefix || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('组件名称无效: ' + name);
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('组件目录必须是产品仓内的相对路径: ' + rel);
  if (!branchPrefix || !tagPrefix) throw new Error('组件 ' + name + ' 缺少分支或标签前缀');
  return { name, path: rel, branchPrefix, tagPrefix };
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

/** 加载产品仓组件映射；有产品配置时用它，否则返回内置三工艺映射。 */
function loadComponents(repoRoot) {
  const file = path.join(path.resolve(repoRoot), CONFIG_FILE);
  if (!fs.existsSync(file)) {
    return { components: DEFAULT_COMPONENTS.map((item) => ({ ...item })), source: 'builtin', file: '' };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('无法解析 ' + CONFIG_FILE + ': ' + error.message);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some((key) => key !== 'components')) {
    throw new Error(CONFIG_FILE + ' 只能包含 components 字段');
  }
  return { components: validateComponents(parsed.components), source: 'product', file };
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

/** 判断目录是否为 zkz 工具仓自身，避免把工具源码仓当成产品仓启动 MCP。 */
function looksLikeToolboxRoot(root) {
  if (!root) return false;
  const base = path.resolve(root);
  return TOOLBOX_EXTENSIONS.some((name) => fs.existsSync(path.join(base, 'extensions', name, 'package.json')));
}

module.exports = { CONFIG_FILE, DEFAULT_COMPONENTS, validateComponents, loadComponents, findComponent, matchesPrefix, looksLikeToolboxRoot };
