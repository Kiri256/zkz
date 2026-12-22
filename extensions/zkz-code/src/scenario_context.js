'use strict';

const path = require('path');
const { resolveTargetConfiguration } = require('./compile_commands');
const { buildVariantContext, compileInitialMacros } = require('./variant_context');
const { loadVariantMacroTable, getYtVersionText } = require('./macros');

const MACRO_NAME = /^[A-Za-z_]\w*$/;
const HEADER_RE = /\.(h|hh|hpp|hxx)$/i;
const MAX_SCENARIOS = 12;
const MAX_OVERRIDES = 24;

/** 决定本次矩阵使用显式场景、设置预设还是当前配置，并按需补入当前场景。 */
function resolveBranchScenarios(inputScenarios, presetScenarios, includeCurrent) {
  let source = 'default';
  let scenarios = [{ name: 'current' }];
  if (Array.isArray(inputScenarios) && inputScenarios.length) {
    scenarios = inputScenarios.slice();
    source = 'explicit';
  } else if (Array.isArray(presetScenarios) && presetScenarios.length) {
    scenarios = presetScenarios.slice();
    source = 'settings';
  }
  if (includeCurrent && !scenarios.some((item) => item && item.name === 'current')) {
    scenarios.unshift({ name: 'current' });
  }
  return { scenarios: scenarios, source: source };
}

/** 把场景中的布尔、数字和字符串宏值规范成 yt_version 使用的文本。 */
function macroValue(value) {
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (/[\r\n]|\\\s*$/.test(text)) throw new Error('宏覆盖值不能包含换行或行尾续行符');
    return text;
  }
  throw new Error('宏覆盖值必须是字符串、数字或布尔值');
}

/** 校验并整理一个场景的宏覆盖表，返回规范化后的对象。 */
function normalizeOverrides(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('场景 overrides 必须是对象');
  const names = Object.keys(raw);
  if (names.length > MAX_OVERRIDES) throw new Error('单个场景最多覆盖 ' + MAX_OVERRIDES + ' 个宏');
  const out = {};
  for (const name of names) {
    if (!MACRO_NAME.test(name)) throw new Error('非法宏名: ' + name);
    out[name] = macroValue(raw[name]);
  }
  return out;
}

/** 去掉单行注释并维护块注释状态，返回当前行的可扫描文本和新状态。 */
function scanCommentLine(line, inBlock) {
  let out = '';
  let block = !!inBlock;
  let i = 0;
  while (i < line.length) {
    if (block) {
      const end = line.indexOf('*/', i);
      if (end < 0) break;
      block = false;
      i = end + 2;
      continue;
    }
    const start = line.indexOf('/*', i);
    const lineComment = line.indexOf('//', i);
    if (lineComment >= 0 && (start < 0 || lineComment < start)) {
      out += line.slice(i, lineComment);
      break;
    }
    if (start < 0) {
      out += line.slice(i);
      break;
    }
    out += line.slice(i, start);
    block = true;
    i = start + 2;
  }
  return { text: out, inBlock: block };
}

/** 按首个或全部定义改写 yt_version 宏值，返回新文本、应用行号和缺失宏。 */
function rewriteDefinitions(text, overrides, firstOnly) {
  const values = overrides || {};
  const names = Object.keys(values);
  const pending = new Set(names);
  const applied = {};
  const parts = String(text || '').split(/(\r?\n)/);
  let inBlock = false;
  for (let i = 0; i < parts.length; i += 2) {
    const scanned = scanCommentLine(parts[i], inBlock);
    inBlock = scanned.inBlock;
    const m = scanned.text.match(/^(\s*)#\s*define\s+([A-Za-z_]\w*)(?![A-Za-z0-9_(])/);
    if (!m || !Object.prototype.hasOwnProperty.call(values, m[2]) || (firstOnly && !pending.has(m[2]))) continue;
    const name = m[2];
    const value = values[name];
    parts[i] = m[1] + '#define ' + name + (value === '' ? '' : ' ' + value);
    if (!Object.prototype.hasOwnProperty.call(applied, name)) applied[name] = i / 2 + 1;
    if (firstOnly) pending.delete(name);
  }
  return {
    text: parts.join(''),
    applied: applied,
    missing: names.filter((name) => !Object.prototype.hasOwnProperty.call(applied, name)).sort()
  };
}

/** 只改写每个宏在 yt_version 中的首个定义，保留后续客户块和组合机型的覆盖逻辑。 */
function rewriteFirstDefinitions(text, overrides) {
  return rewriteDefinitions(text, overrides, true);
}

/** 改写每个宏在 yt_version 中的全部定义，用于模拟宏值整体变化。 */
function rewriteAllDefinitions(text, overrides) {
  return rewriteDefinitions(text, overrides, false);
}

/** 把绝对路径规范成用于 Windows 大小写兼容比较的键。 */
function fileKey(file) {
  const resolved = path.resolve(String(file || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 把文件路径转换成相对工程根的斜杠路径。 */
function relativeFile(root, file) {
  const rel = path.relative(path.resolve(root), path.resolve(file)).replace(/\\/g, '/');
  return rel && !rel.startsWith('../') ? rel : path.resolve(file).replace(/\\/g, '/');
}

/** 为场景生成确定且唯一的显示名称。 */
function uniqueScenarioName(name, used, index) {
  let base = String(name || '').trim() || ('scenario-' + (index + 1));
  let next = base;
  let n = 2;
  while (used.has(next)) {
    next = base + '-' + n;
    n += 1;
  }
  used.add(next);
  return next;
}

/** 解析场景对应的 Keil 配置和首选源文件上下文；label 用于保留场景错误说明。 */
function resolveScenarioTarget(root, spec, fallback, label) {
  const input = spec && typeof spec === 'object' ? spec : {};
  const fallbackOpts = fallback || {};
  const opts = {};
  if (input.flavor) opts.flavor = input.flavor;
  else opts.flavor = fallbackOpts.flavor;
  if (input.target) opts.target = input.target;
  else if (!input.flavor || String(input.flavor).toLowerCase() === String(fallbackOpts.flavor).toLowerCase()) {
    opts.target = fallbackOpts.target;
  }
  const config = resolveTargetConfiguration(root, opts);
  const entries = config.built && Array.isArray(config.built.entries) ? config.built.entries : [];
  if (!entries.length) {
    throw new Error(label ? '场景 ' + label + ' 的 Target 没有源文件' : '当前 Target 没有源文件');
  }
  const variant = buildVariantContext(root, entries[0].file, opts);
  return { input, opts, config, entries, variant };
}

/** 根据当前工程和场景覆盖生成虚拟宏表、目标文件集合及可展示摘要。 */
function buildScenario(root, spec, fallback, macroKeys, index, usedNames) {
  const input = spec && typeof spec === 'object' ? spec : {};
  const name = uniqueScenarioName(input.name, usedNames, index);
  const resolved = resolveScenarioTarget(root, input, fallback, name);
  const config = resolved.config;
  const entries = resolved.entries;
  const variant = resolved.variant;
  const ytFile = variant.table.filePath || '';
  const overrides = normalizeOverrides(input.overrides);
  const names = Object.keys(overrides);
  let table = variant.table;
  let rewrite = { applied: {}, missing: [], text: '' };
  if (names.length) {
    if (!ytFile) throw new Error('场景 ' + name + ' 找不到 yt_version.h，不能应用宏覆盖');
    const original = getYtVersionText(ytFile);
    rewrite = rewriteFirstDefinitions(original, overrides);
    if (rewrite.missing.length) {
      throw new Error('场景 ' + name + ' 的覆盖宏未在 yt_version.h 中出现: ' + rewrite.missing.join(', '));
    }
    const initial = compileInitialMacros(config, variant.detail);
    table = loadVariantMacroTable({
      workspaceRoot: root,
      text: rewrite.text,
      initialMacros: initial.macros,
      initialSources: initial.origins
    });
  }
  const unitSet = new Set(entries.map((item) => fileKey(item.file)));
  const warnings = [];
  const overrideResults = names.map((macro) => {
    const effective = Object.prototype.hasOwnProperty.call(table.macros, macro) ? table.macros[macro] : null;
    const requested = overrides[macro];
    const laterOverride = Object.prototype.hasOwnProperty.call(rewrite.applied, macro) &&
      effective !== requested;
    if (laterOverride) {
      warnings.push('场景 ' + name + ' 的 ' + macro + ' 请求值 ' + requested +
        ' 被后续条件覆盖为 ' + String(effective));
    }
    return {
      macro: macro,
      requested: requested,
      effective: effective,
      baseline: Object.prototype.hasOwnProperty.call(variant.table.macros, macro) ?
        variant.table.macros[macro] : null,
      definitionLine: rewrite.applied[macro] || null,
      overriddenLater: laterOverride
    };
  });
  const selectedMacros = {};
  const summaryNames = Array.from(new Set((macroKeys || []).concat(names)));
  for (const macro of summaryNames) {
    selectedMacros[macro] = Object.prototype.hasOwnProperty.call(table.macros, macro) ?
      table.macros[macro] : null;
  }
  return {
    name: name,
    flavor: variant.flavor,
    target: variant.target,
    project: variant.projectFile,
    virtual: !!config.virtual,
    units: unitSet,
    unitFiles: entries.map((item) => path.resolve(item.file)),
    macros: table.macros || {},
    locs: table.locs || {},
    origins: table.origins || {},
    overrides: overrideResults,
    selectedMacros: selectedMacros,
    warnings: warnings
  };
}

/** 从场景对象中移除内部文件集合，返回可写入 MCP 结果的摘要。 */
function scenarioView(scenario) {
  return {
    name: scenario.name,
    flavor: scenario.flavor,
    target: scenario.target,
    project: scenario.project,
    virtual: scenario.virtual,
    unitCount: scenario.units.size,
    overrides: scenario.overrides,
    selectedMacros: scenario.selectedMacros,
    warnings: scenario.warnings
  };
}

module.exports = {
  HEADER_RE, MAX_SCENARIOS, resolveBranchScenarios, macroValue, normalizeOverrides,
  rewriteFirstDefinitions, rewriteAllDefinitions, resolveScenarioTarget, buildScenario,
  scenarioView, relativeFile, fileKey
};

