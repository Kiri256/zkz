'use strict';

const fs = require('fs');
const path = require('path');
const { resolveTargetConfiguration } = require('./compile_commands');
const { buildScenario, fileKey } = require('./scenario_context');
const { analyzePreprocessor } = require('./preprocessor');
const { collectProjectFiles } = require('./macro_condition_scan');
const { bufferToText } = require('./encoding');
const { filterInactiveLines, parseTaskCreates } = require('./rtos_state_map');

const HEADER_RE = /\.(h|hh|hpp|hxx)$/i;
const SOURCE_RE = /\.(c|cc|cpp|cxx)$/i;
const MAX_SCENARIOS = 12;

/** 返回预处理分支在指定宏环境下的 active / inactive / unknown 状态。 */
function branchState(branch) {
  if (!branch) return 'unknown';
  if (branch.unknown) return 'unknown';
  return branch.active ? 'active' : 'inactive';
}

/** 返回文件 Target 归属的分类名称。 */
function targetClass(kind, targetScenarios, scenarioCount) {
  if (kind === 'header') return 'header';
  if (!targetScenarios.length) return 'never-target';
  if (targetScenarios.length === scenarioCount) return 'all-targets';
  return targetScenarios.length === 1 ? 'exclusive-target' : 'partial-target';
}

/** 生成文件级中文结论，说明 Target 归属和独占分支。 */
function fileConclusion(fileView) {
  const parts = [];
  if (fileView.kind === 'source') {
    if (!fileView.targetScenarios.length) parts.push('未加入任何所选场景的 Target');
    else if (fileView.targetScenarios.length === fileView.scenarioCount) parts.push('所有所选场景均编译此文件');
    else parts.push('仅进入 ' + fileView.targetScenarios.join('、') + ' 的 Target');
  }
  if (fileView.exclusiveBranches.length) {
    const counts = {};
    for (const item of fileView.exclusiveBranches) {
      for (const name of item.exclusiveIn) counts[name] = (counts[name] || 0) + 1;
    }
    parts.push('独占分支：' + Object.keys(counts)
      .map((name) => name + ' ' + counts[name] + ' 个').join('、'));
  } else if (fileView.branchTotal) {
    parts.push('条件分支在各场景中无独占差异');
  }
  return parts.join('；') || '头文件条件分支无独占差异';
}

/** 汇总文件的条件分支列表，返回每个分支的跨场景状态和独占归属。 */
function analyzeFileBranches(text, scenarios, sourceMembership, detail, maxBranches) {
  const base = analyzePreprocessor(text, scenarios[0].macros).branches || [];
  const maps = scenarios.map((scenario, index) => {
    if (index === 0) {
      const map = new Map();
      for (const branch of base) map.set(branch.kind + ':' + branch.dirLine, branch);
      return map;
    }
    const next = new Map();
    for (const branch of analyzePreprocessor(text, scenario.macros).branches || []) {
      next.set(branch.kind + ':' + branch.dirLine, branch);
    }
    return next;
  });
  const all = [];
  const scenarioActiveCounts = {};
  for (const scenario of scenarios) scenarioActiveCounts[scenario.name] = 0;
  for (const branch of base) {
    const key = branch.kind + ':' + branch.dirLine;
    const states = {};
    const activeIn = [];
    const unknownIn = [];
    for (let i = 0; i < scenarios.length; i++) {
      const scenario = scenarios[i];
      const membership = sourceMembership[scenario.name];
      const state = membership === 'not-in-target' ? 'not-in-target' :
        branchState(maps[i].get(key));
      states[scenario.name] = state;
      if (state === 'active') {
        activeIn.push(scenario.name);
        scenarioActiveCounts[scenario.name] += 1;
      } else if (state === 'unknown') {
        unknownIn.push(scenario.name);
      }
    }
    const distinct = new Set(Object.values(states));
    all.push({
      line: branch.dirLine + 1,
      endLine: (branch.endLine == null ? branch.dirLine : branch.endLine) + 1,
      kind: branch.kind,
      condition: branch.expression || '',
      states: states,
      activeIn: activeIn,
      exclusiveIn: activeIn.length === 1 ? activeIn.slice() : [],
      unknownIn: unknownIn,
      varying: distinct.size > 1
    });
  }
  const exclusive = all.filter((item) => item.exclusiveIn.length);
  const varying = all.filter((item) => item.varying || item.exclusiveIn.length || item.unknownIn.length);
  let visible = detail === 'full' ? all.slice() : varying.slice();
  let truncated = false;
  if (visible.length > maxBranches) {
    visible = visible.slice(0, maxBranches);
    truncated = true;
  }
  return {
    branches: visible,
    all: all,
    exclusive: exclusive,
    varyingCount: varying.length,
    activeCounts: scenarioActiveCounts,
    truncated: truncated
  };
}

/** 汇总各场景创建的任务，返回每个任务出现的配置和独占归属。 */
function collectTasks(sources, scenarios, detail) {
  const byTask = new Map();
  const sourceByKey = new Map(sources.map((item) => [fileKey(item.file), item]));
  for (const scenario of scenarios) {
    for (const file of scenario.units) {
      const source = sourceByKey.get(fileKey(file));
      if (!source) continue;
      const filtered = filterInactiveLines(source.text, scenario.macros);
      const parsed = parseTaskCreates({
        file: source.file,
        relative: source.relative,
        text: filtered
      });
      for (const task of parsed) {
        const key = task.file + '\0' + task.function + '\0' + task.name;
        if (!byTask.has(key)) {
          byTask.set(key, {
            name: task.name,
            function: task.function,
            file: task.file,
            line: task.line,
            stack: task.stack,
            priority: task.priority,
            scenarios: []
          });
        }
        const item = byTask.get(key);
        if (!item.scenarios.includes(scenario.name)) item.scenarios.push(scenario.name);
      }
    }
  }
  return Array.from(byTask.values()).map((task) => Object.assign({}, task, {
    exclusiveIn: task.scenarios.length === 1 ? task.scenarios.slice() : []
  })).sort((a, b) => b.exclusiveIn.length - a.exclusiveIn.length ||
    a.file.localeCompare(b.file) || a.line - b.line);
}

/** 扫描工程生成配置功能地图，返回文件归属、条件分支和任务激活矩阵。 */
function buildFeatureAtlas(root, options) {
  const opts = options || {};
  const baseRoot = path.resolve(root);
  const baseConfig = resolveTargetConfiguration(baseRoot, {});
  const fallback = { flavor: baseConfig.flavor, target: baseConfig.target };
  const specs = Array.isArray(opts.scenarios) && opts.scenarios.length ? opts.scenarios : [{ name: 'current' }];
  if (specs.length > MAX_SCENARIOS) throw new Error('一次最多分析 ' + MAX_SCENARIOS + ' 个场景');
  const usedNames = new Set();
  const scenarios = specs.map((spec, index) => buildScenario(
    baseRoot, spec, fallback, opts.macroKeys || [], index, usedNames
  ));
  const files = collectProjectFiles(baseRoot, {
    scanTops: opts.scanTops,
    libraryDirs: opts.libraryDirs,
    modules: opts.modules
  });
  const detail = opts.detail === 'full' ? 'full' : 'summary';
  const maxFiles = Math.max(1, Math.min(500, Number(opts.maxFiles) || 80));
  const maxBranches = Math.max(1, Math.min(200, Number(opts.maxBranchesPerFile) || 12));
  const query = String(opts.query || '').trim().toLowerCase();
  const sources = [];
  const errors = [];
  for (const file of files) {
    try {
      sources.push({
        file: path.resolve(file),
        relative: path.relative(baseRoot, file).replace(/\\/g, '/'),
        text: bufferToText(fs.readFileSync(file))
      });
    } catch (e) {
      errors.push({ file: path.relative(baseRoot, file).replace(/\\/g, '/'),
        error: String(e && e.message ? e.message : e) });
    }
  }
  const summary = {
    scannedFiles: sources.length,
    targetFiles: 0,
    neverTargetFiles: 0,
    exclusiveTargetFiles: 0,
    partialTargetFiles: 0,
    allTargetFiles: 0,
    headerFiles: 0,
    branches: 0,
    varyingBranches: 0,
    exclusiveBranches: 0,
    unknownBranches: 0,
    tasks: 0,
    exclusiveTasks: 0,
    errors: errors.length
  };
  const exclusiveByScenario = {};
  for (const scenario of scenarios) {
    exclusiveByScenario[scenario.name] = { files: 0, tasks: 0, branches: 0 };
  }
  const taskList = collectTasks(sources, scenarios, detail);
  const fileViews = [];
  for (const source of sources) {
    const kind = HEADER_RE.test(source.file) ? 'header' :
      (SOURCE_RE.test(source.file) ? 'source' : 'other');
    const targetScenarios = kind === 'source' ?
      scenarios.filter((scenario) => scenario.units.has(fileKey(source.file)))
        .map((scenario) => scenario.name) : [];
    const membership = {};
    for (const scenario of scenarios) {
      membership[scenario.name] = kind === 'header' ? 'header' :
        (targetScenarios.includes(scenario.name) ? 'unit' : 'not-in-target');
    }
    const neverTarget = kind === 'source' && !targetScenarios.length;
    const branchResult = neverTarget || kind === 'other' ? {
      branches: [], all: [], exclusive: [], varyingCount: 0,
      activeCounts: Object.fromEntries(scenarios.map((item) => [item.name, 0])), truncated: false
    } : analyzeFileBranches(source.text, scenarios, membership, detail, maxBranches);
    const cls = targetClass(kind, targetScenarios, scenarios.length);
    const fileView = {
      file: source.relative,
      kind: kind,
      targetClass: cls,
      targetScenarios: kind === 'header' ? null : targetScenarios,
      membership: membership,
      branchTotal: branchResult.all.length,
      branchActiveCounts: branchResult.activeCounts,
      varyingBranchCount: branchResult.varyingCount,
      exclusiveBranches: branchResult.exclusive.map((item) => ({
        line: item.line, endLine: item.endLine, condition: item.condition,
        activeIn: item.activeIn, exclusiveIn: item.exclusiveIn
      })),
      branches: branchResult.branches,
      branchesTruncated: branchResult.truncated,
      scenarioCount: scenarios.length
    };
    fileView.conclusion = fileConclusion(fileView);
    delete fileView.scenarioCount;
    if (kind === 'source') {
      summary.targetFiles += targetScenarios.length ? 1 : 0;
      summary.neverTargetFiles += targetScenarios.length ? 0 : 1;
      if (cls === 'exclusive-target') {
        summary.exclusiveTargetFiles += 1;
        exclusiveByScenario[targetScenarios[0]].files += 1;
      } else if (cls === 'partial-target') {
        summary.partialTargetFiles += 1;
      } else if (cls === 'all-targets') {
        summary.allTargetFiles += 1;
      }
    } else if (kind === 'header') {
      summary.headerFiles += 1;
    }
    summary.branches += branchResult.all.length;
    summary.varyingBranches += branchResult.varyingCount;
    summary.exclusiveBranches += branchResult.exclusive.length;
    summary.unknownBranches += branchResult.all.filter((item) => item.unknownIn.length).length;
    for (const branch of branchResult.exclusive) {
      exclusiveByScenario[branch.exclusiveIn[0]].branches += 1;
    }
    const queryHit = !query || source.relative.toLowerCase().includes(query) ||
      branchResult.all.some((item) => item.condition.toLowerCase().includes(query)) ||
      taskList.some((task) => task.file === source.relative &&
        (task.name.toLowerCase().includes(query) || task.function.toLowerCase().includes(query)));
    if (queryHit) fileViews.push(fileView);
  }
  const tasks = taskList.filter((task) => !query ||
    task.name.toLowerCase().includes(query) || task.function.toLowerCase().includes(query) ||
    task.file.toLowerCase().includes(query) ||
    task.scenarios.some((name) => name.toLowerCase().includes(query)));
  for (const task of taskList) {
    if (task.exclusiveIn.length) {
      summary.tasks += 1;
      summary.exclusiveTasks += 1;
      exclusiveByScenario[task.exclusiveIn[0]].tasks += 1;
    } else {
      summary.tasks += 1;
    }
  }
  const priority = (item) => {
    if (item.exclusiveBranches.length) return 0;
    if (item.targetClass === 'exclusive-target' || item.targetClass === 'partial-target') return 1;
    if (item.targetClass === 'never-target') return 2;
    return 3;
  };
  fileViews.sort((a, b) => priority(a) - priority(b) ||
    b.varyingBranchCount - a.varyingBranchCount || a.file.localeCompare(b.file));
  let filesTruncated = false;
  let visibleFiles = fileViews;
  if (visibleFiles.length > maxFiles) {
    visibleFiles = visibleFiles.slice(0, maxFiles);
    filesTruncated = true;
  }
  return {
    schema: 1,
    readOnly: true,
    root: baseRoot,
    detail: detail,
    query: query || null,
    scenarios: scenarios.map((scenario) => ({
      name: scenario.name,
      flavor: scenario.flavor,
      target: scenario.target,
      project: scenario.project,
      unitCount: scenario.units.size,
      overrides: scenario.overrides,
      selectedMacros: scenario.selectedMacros,
      warnings: scenario.warnings
    })),
    exclusiveByScenario: exclusiveByScenario,
    tasks: tasks,
    files: visibleFiles,
    summary: summary,
    truncated: filesTruncated ||
      visibleFiles.some((item) => item.branchesTruncated),
    limits: { maxFiles: maxFiles, maxBranchesPerFile: maxBranches },
    errors: errors,
    limitations: [
      '配置覆盖只改写 yt_version.h 的首个定义，后续客户块和组合机型块仍按源码执行。',
      '文件级 Target 归属来自 Keil 工程；条件分支使用轻量预处理器解析器，未知宏保留为 unknown。',
      '任务入口只识别活动条件分支中的直接 xTaskCreate/xTaskCreateStatic 调用。',
      '函数指针回调、间接调用和宏展开后的动态任务不在首版功能地图范围内。'
    ]
  };
}

module.exports = {
  buildFeatureAtlas,
  analyzeFileBranches,
  collectTasks,
  fileConclusion,
  targetClass
};
