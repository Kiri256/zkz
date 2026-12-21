'use strict';

const fs = require('fs');
const path = require('path');
const { resolveTargetConfiguration } = require('./compile_commands');
const { buildVariantContext, compileInitialMacros } = require('./variant_context');
const { loadVariantMacroTable, getYtVersionText } = require('./macros');
const { explainPreprocessor } = require('./preprocessor');
const { bufferToText } = require('./encoding');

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

/** 校验并整理一个场景的宏覆盖表，返回按名称排序的对象和错误列表。 */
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

/** 只改写每个宏在 yt_version 中的首个定义，保留后续客户块和组合机型的覆盖逻辑。 */
function rewriteFirstDefinitions(text, overrides) {
  const values = overrides || {};
  const pending = new Set(Object.keys(values));
  const applied = {};
  const parts = String(text || '').split(/(\r?\n)/);
  let inBlock = false;
  for (let i = 0; i < parts.length; i += 2) {
    const scanned = scanCommentLine(parts[i], inBlock);
    inBlock = scanned.inBlock;
    const m = scanned.text.match(/^(\s*)#\s*define\s+([A-Za-z_]\w*)(?![A-Za-z0-9_(])/);
    if (!m || !pending.has(m[2])) continue;
    const name = m[2];
    const value = values[name];
    parts[i] = m[1] + '#define ' + name + (value === '' ? '' : ' ' + value);
    applied[name] = i / 2 + 1;
    pending.delete(name);
  }
  return {
    text: parts.join(''),
    applied: applied,
    missing: Array.from(pending).sort()
  };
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

/** 根据当前工程和场景覆盖生成虚拟宏表、目标文件集合及可展示摘要。 */
function buildScenario(root, spec, fallback, macroKeys, index, usedNames) {
  const input = spec && typeof spec === 'object' ? spec : {};
  const name = uniqueScenarioName(input.name, usedNames, index);
  const opts = {};
  if (input.flavor) opts.flavor = input.flavor;
  else opts.flavor = fallback.flavor;
  if (input.target) opts.target = input.target;
  else if (!input.flavor || String(input.flavor).toLowerCase() === String(fallback.flavor).toLowerCase()) {
    opts.target = fallback.target;
  }
  const config = resolveTargetConfiguration(root, opts);
  const entries = config.built && Array.isArray(config.built.entries) ? config.built.entries : [];
  if (!entries.length) throw new Error('场景 ' + name + ' 的 Target 没有源文件');
  const variant = buildVariantContext(root, entries[0].file, opts);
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

/** 返回指定行号在一份源码中的条件状态和完整条件帧。 */
function lineInfoMap(text, macros, lines) {
  const sorted = lines.slice().sort((a, b) => a - b);
  if (!sorted.length) return new Map();
  const explained = explainPreprocessor(text, macros, {
    startLine: sorted[0],
    endLine: sorted[sorted.length - 1]
  });
  const out = new Map();
  let segmentIndex = 0;
  for (const line of sorted) {
    while (segmentIndex < explained.segments.length &&
      explained.segments[segmentIndex].endLine < line) segmentIndex += 1;
    const segment = explained.segments[segmentIndex];
    if (!segment || line < segment.startLine || line > segment.endLine) {
      out.set(line, { state: 'unknown', frames: [], unknownMacros: [] });
    } else {
      out.set(line, {
        state: segment.state,
        frames: segment.frames,
        unknownMacros: segment.unknownMacros
      });
    }
  }
  return out;
}

/** 汇总一行在多个场景中的编译覆盖类型。 */
function coverageOf(states, membership, isHeader) {
  const applicable = Object.keys(states).filter((name) => isHeader || membership[name] === 'unit');
  if (!applicable.length) return 'not-in-any-target';
  const active = applicable.filter((name) => states[name] === 'active').length;
  const inactive = applicable.filter((name) => states[name] === 'inactive').length;
  const unknown = applicable.filter((name) => states[name] === 'unknown').length;
  if (active === applicable.length) return 'active-everywhere';
  if (inactive === applicable.length) return 'inactive-everywhere';
  if (unknown === applicable.length) return 'unknown-only';
  if (active > 0) return 'partially-active';
  return 'mixed';
}

/** 把状态相同的相邻结果行合并成区间，返回紧凑矩阵和区间数。 */
function groupCoverageRows(rows) {
  const ranges = [];
  let current = null;
  for (const row of rows) {
    const key = JSON.stringify([row.coverage, row.states, row.effectiveStates]);
    if (current && current.key === key && row.line === current.range.endLine + 1) {
      current.range.endLine = row.line;
      current.range.lineCount += 1;
      continue;
    }
    current = {
      key: key,
      range: {
        startLine: row.line,
        endLine: row.line,
        lineCount: 1,
        coverage: row.coverage,
        states: row.states,
        effectiveStates: row.effectiveStates
      }
    };
    ranges.push(current.range);
  }
  return ranges;
}

/** 根据各场景的生效行统计生成文件级结论。 */
function fileConclusion(scenarioStats, order) {
  const active = [];
  const inactive = [];
  for (const name of order) {
    const item = scenarioStats[name];
    if (item && item.active > 0) active.push(name);
    else inactive.push(name);
  }
  if (!active.length) {
    if (inactive.length && order.every((name) => scenarioStats[name].notInTarget > 0 &&
      scenarioStats[name].active === 0 && scenarioStats[name].inactive === 0 &&
      scenarioStats[name].unknown === 0)) {
      return '文件未加入任何所选场景的 Target';
    }
    return '改动在所有所选场景中均未生效';
  }
  if (!inactive.length) return '改动在所有所选场景中均有生效行';
  return '改动在 ' + active.join('、') + ' 生效；在 ' + inactive.join('、') + ' 未生效';
}

/** 读取文件并计算改动行在全部场景下的条件编译覆盖矩阵。 */
function buildBranchMatrix(root, changes, options) {
  const opts = options || {};
  const baseRoot = path.resolve(root);
  const baseConfig = resolveTargetConfiguration(baseRoot, {});
  const fallback = {
    flavor: baseConfig.flavor,
    target: baseConfig.target
  };
  const specs = Array.isArray(opts.scenarios) && opts.scenarios.length ? opts.scenarios : [{ name: 'current' }];
  if (specs.length > MAX_SCENARIOS) throw new Error('一次最多分析 ' + MAX_SCENARIOS + ' 个场景');
  const usedNames = new Set();
  const scenarios = specs.map((spec, index) => buildScenario(
    baseRoot, spec, fallback, opts.macroKeys || [], index, usedNames
  ));
  const maxFiles = Math.max(1, Math.min(100, Number(opts.maxFiles) || 20));
  const maxLines = Math.max(1, Math.min(2000, Number(opts.maxLines) || 300));
  const detail = opts.detail === 'full' ? 'full' : 'summary';
  const input = Array.isArray(changes) ? changes : [];
  const summary = {
    files: 0,
    lines: 0,
    ranges: 0,
    activeEverywhere: 0,
    partiallyActive: 0,
    inactiveEverywhere: 0,
    unknownOnly: 0,
    notInAnyTarget: 0,
    mixed: 0,
    errors: 0
  };
  const files = [];
  const errors = [];
  let truncated = false;
  let lineBudget = maxLines;
  for (const item of input.slice(0, maxFiles)) {
    if (!item || !item.file) continue;
    const abs = path.resolve(baseRoot, item.file);
    const rel = relativeFile(baseRoot, abs);
    let text = '';
    try { text = bufferToText(fs.readFileSync(abs)); }
    catch (e) {
      errors.push({ file: rel, error: String(e && e.message ? e.message : e) });
      summary.errors += 1;
      continue;
    }
    const lineCount = text.split(/\r?\n/).length;
    const wanted = Array.from(new Set((item.lines || []).map(Number)
      .filter((line) => Number.isInteger(line) && line >= 1 && line <= lineCount)))
      .sort((a, b) => a - b);
    const take = Math.min(wanted.length, lineBudget);
    if (take < wanted.length) truncated = true;
    const lines = wanted.slice(0, take);
    lineBudget -= lines.length;
    if (!lines.length) continue;
    const isHeader = HEADER_RE.test(abs);
    const sourceLines = text.split(/\r?\n/);
    const directive = new Map(lines.map((line) => [line, /^\s*#/.test(sourceLines[line - 1] || '')]));
    const hasCodeLines = lines.some((line) => !directive.get(line));
    const perScenario = new Map();
    for (const scenario of scenarios) {
      perScenario.set(scenario.name, lineInfoMap(text, scenario.macros, lines));
    }
    const membership = {};
    for (const scenario of scenarios) {
      membership[scenario.name] = isHeader ? 'header' :
        (scenario.units.has(fileKey(abs)) ? 'unit' : 'not-in-target');
    }
    const lineRows = [];
    const scenarioStats = {};
    for (const scenario of scenarios) {
      scenarioStats[scenario.name] = {
        active: 0, inactive: 0, unknown: 0, notInTarget: 0, directives: 0
      };
    }
    for (const line of lines) {
      const rawStates = {};
      const effectiveStates = {};
      const details = {};
      for (const scenario of scenarios) {
        const info = perScenario.get(scenario.name).get(line);
        rawStates[scenario.name] = info.state;
        effectiveStates[scenario.name] = membership[scenario.name] === 'not-in-target' ?
          'not-in-target' : info.state;
        if (detail === 'full') {
          details[scenario.name] = {
            state: info.state,
            frames: info.frames,
            unknownMacros: info.unknownMacros
          };
        }
      }
      const coverage = coverageOf(rawStates, membership, isHeader);
      const key = {
        'active-everywhere': 'activeEverywhere',
        'partially-active': 'partiallyActive',
        'inactive-everywhere': 'inactiveEverywhere',
        'unknown-only': 'unknownOnly',
        'not-in-any-target': 'notInAnyTarget',
        'mixed': 'mixed'
      }[coverage];
      summary[key] += 1;
      summary.lines += 1;
      const row = {
        line: line,
        coverage: coverage,
        states: rawStates,
        effectiveStates: effectiveStates
      };
      if (detail === 'full') row.details = details;
      lineRows.push(row);
      for (const scenario of scenarios) {
        const state = effectiveStates[scenario.name];
        const stats = scenarioStats[scenario.name];
        if (directive.get(line)) {
          stats.directives += 1;
          if (hasCodeLines) continue;
        }
        if (state === 'active') stats.active += 1;
        else if (state === 'unknown') stats.unknown += 1;
        else if (state === 'not-in-target') stats.notInTarget += 1;
        else stats.inactive += 1;
      }
    }
    const ranges = groupCoverageRows(lineRows);
    const order = scenarios.map((item) => item.name);
    const fileView = {
      file: rel,
      kind: isHeader ? 'header' : 'source',
      membership: membership,
      ranges: ranges,
      summary: {
        lines: lineRows.length,
        ranges: ranges.length,
        scenarios: scenarioStats,
        message: fileConclusion(scenarioStats, order)
      }
    };
    if (detail === 'full') fileView.lines = lineRows;
    files.push(fileView);
    summary.ranges += ranges.length;
    summary.files += 1;
    if (lineBudget <= 0) {
      if (input.length > files.length || wanted.length > lines.length) truncated = true;
      break;
    }
  }
  if (input.length > maxFiles) truncated = true;
  return {
    schema: 1,
    readOnly: true,
    root: baseRoot,
    scenarios: scenarios.map(scenarioView),
    files: files,
    summary: summary,
    truncated: truncated,
    errors: errors,
    limits: { maxFiles: maxFiles, maxLines: maxLines },
    limitations: [
      '条件状态由轻量预处理器解析器判断；无法确定的宏保留为 unknown。',
      '源文件按 Keil Target 文件清单判断是否参与编译；头文件只报告自身条件状态。',
      '场景覆盖只改写 yt_version.h 的首个定义，后续客户块和组合机型块仍按源码执行。'
    ]
  };
}

module.exports = {
  resolveBranchScenarios,
  macroValue,
  normalizeOverrides,
  rewriteFirstDefinitions,
  buildScenario,
  buildBranchMatrix,
  groupCoverageRows,
  relativeFile,
  fileKey
};
