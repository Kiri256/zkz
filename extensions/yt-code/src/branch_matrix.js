'use strict';

const fs = require('fs');
const path = require('path');
const { resolveTargetConfiguration } = require('./compile_commands');
const { explainPreprocessor } = require('./preprocessor');
const { bufferToText } = require('./encoding');
const {
  HEADER_RE, MAX_SCENARIOS, resolveBranchScenarios, macroValue, normalizeOverrides,
  rewriteFirstDefinitions, buildScenario, scenarioView, relativeFile, fileKey
} = require('./scenario_context');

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
