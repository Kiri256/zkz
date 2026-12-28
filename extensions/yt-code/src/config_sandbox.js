'use strict';

const fs = require('fs');
const path = require('path');
const { resolveTargetConfiguration } = require('./compile_commands');
const { buildScenario, fileKey } = require('./scenario_context');
const { analyzePreprocessor } = require('./preprocessor');
const { bufferToText } = require('./encoding');
const { collectTasks } = require('./feature_atlas');
const { moduleOf } = require('./impact_plan');
const { buildRtosStateMap } = require('./rtos_state_map');
const { unverifiedCompileVerification } = require('./analysis_contract');

/** 返回预处理分支在指定宏环境下的 active / inactive / unknown 状态。 */
function branchState(branch) {
  if (!branch) return 'unknown';
  if (branch.unknown) return 'unknown';
  return branch.active ? 'active' : 'inactive';
}

/** 把场景内部对象转换成可写入结果的摘要。 */
function scenarioView(scenario) {
  return {
    name: scenario.name,
    flavor: scenario.flavor,
    target: scenario.target,
    project: scenario.project,
    unitCount: scenario.units.size,
    selectedMacros: scenario.selectedMacros,
    overrides: scenario.overrides,
    warnings: scenario.warnings
  };
}

/** 计算两个场景常用宏之间的值差异。 */
function macroDelta(before, after) {
  const names = Array.from(new Set(Object.keys(before.selectedMacros || {})
    .concat(Object.keys(after.selectedMacros || {})))).sort();
  const out = [];
  for (const name of names) {
    const left = before.selectedMacros[name] == null ? null : before.selectedMacros[name];
    const right = after.selectedMacros[name] == null ? null : after.selectedMacros[name];
    if (left !== right) out.push({ macro: name, before: left, after: right });
  }
  return out;
}

/** 按文件路径集合计算新增和移除的 Target 翻译单元。 */
function unitDelta(before, after, maxItems, detail) {
  const left = new Map((before.unitFiles || []).map((file) => [fileKey(file), file]));
  const right = new Map((after.unitFiles || []).map((file) => [fileKey(file), file]));
  const added = [];
  const removed = [];
  for (const [key, file] of right) if (!left.has(key)) added.push(file);
  for (const [key, file] of left) if (!right.has(key)) removed.push(file);
  const baseRoot = before.root || after.root;
  const relative = (file) => {
    const rel = path.relative(baseRoot, file).replace(/\\/g, '/');
    return rel && !rel.startsWith('../') ? rel : file.replace(/\\/g, '/');
  };
  const addedVisible = detail === 'full' ? added.length : Math.min(added.length, maxItems);
  const removedVisible = detail === 'full' ? removed.length : Math.min(removed.length, maxItems);
  return {
    beforeCount: left.size,
    afterCount: right.size,
    addedCount: added.length,
    removedCount: removed.length,
    commonCount: left.size - removed.length,
    addedUnits: added.slice(0, addedVisible).map(relative),
    removedUnits: removed.slice(0, removedVisible).map(relative),
    truncated: addedVisible < added.length || removedVisible < removed.length
  };
}

/** 读取基线或候选 Target 中出现的源码，返回统一源码列表。 */
function readSandboxSources(before, after) {
  const byKey = new Map();
  for (const file of (before.unitFiles || []).concat(after.unitFiles || [])) {
    const key = fileKey(file);
    if (byKey.has(key)) continue;
    try {
      byKey.set(key, {
        file: path.resolve(file),
        relative: path.relative(before.root, file).replace(/\\/g, '/'),
        text: bufferToText(fs.readFileSync(file))
      });
    } catch (_) { /* 文件在分析期间消失时跳过 */ }
  }
  return Array.from(byKey.values());
}

/** 判断相对路径是否位于列表指定的库目录。 */
function isLibraryPath(relative, libraryDirs) {
  const first = String(relative || '').split('/')[0].toLowerCase();
  return (libraryDirs || []).some((name) => String(name).toLowerCase() === first);
}

/** 比较基线和候选场景实际创建的任务，返回新增、移除和共通任务。 */
function taskDelta(before, after, sources) {
  const tasks = collectTasks(sources, [before, after], 'summary');
  const added = [];
  const removed = [];
  const common = [];
  for (const task of tasks) {
    const inBefore = task.scenarios.includes(before.name);
    const inAfter = task.scenarios.includes(after.name);
    const view = {
      name: task.name,
      function: task.function,
      file: task.file,
      line: task.line,
      stack: task.stack,
      priority: task.priority
    };
    if (inAfter && !inBefore) added.push(view);
    else if (inBefore && !inAfter) removed.push(view);
    else if (inBefore && inAfter) common.push(view);
  }
  return { added: added, removed: removed, common: common };
}

/** 比较两个场景下源码条件分支的有效状态，返回激活、停用和其他状态变化。 */
function branchDelta(root, before, after, sources, maxItems, detail) {
  const activated = [];
  const deactivated = [];
  const changed = [];
  const byModule = {};
  const byFile = {};
  for (const source of sources) {
    const key = fileKey(source.file);
    const beforeInTarget = before.units.has(key);
    const afterInTarget = after.units.has(key);
    const left = analyzePreprocessor(source.text, before.macros).branches || [];
    const rightBranches = analyzePreprocessor(source.text, after.macros).branches || [];
    const rightMap = new Map();
    for (const branch of rightBranches) rightMap.set(branch.kind + ':' + branch.dirLine, branch);
    for (const branch of left) {
      const right = rightMap.get(branch.kind + ':' + branch.dirLine);
      const from = beforeInTarget ? branchState(branch) : 'not-in-target';
      const to = afterInTarget ? branchState(right) : 'not-in-target';
      if (from === to) continue;
      const item = {
        file: source.relative,
        line: branch.dirLine + 1,
        endLine: (branch.endLine == null ? branch.dirLine : branch.endLine) + 1,
        condition: branch.expression || '',
        from: from,
        to: to
      };
      let list;
      if (to === 'active' && from !== 'active') {
        list = activated;
        item.change = 'activated';
      } else if (from === 'active' && to !== 'active') {
        list = deactivated;
        item.change = 'deactivated';
      } else {
        list = changed;
        item.change = 'changed';
      }
      list.push(item);
      const module = moduleOf(root, source.file);
      if (!byModule[module]) byModule[module] = { activated: 0, deactivated: 0, changed: 0 };
      byModule[module][item.change] += 1;
      if (!byFile[source.relative]) byFile[source.relative] = { activated: 0, deactivated: 0, changed: 0 };
      byFile[source.relative][item.change] += 1;
    }
  }
  const limit = detail === 'full' ? Math.max(maxItems, 2000) : maxItems;
  return {
    activatedCount: activated.length,
    deactivatedCount: deactivated.length,
    otherChangedCount: changed.length,
    byModule: byModule,
    byFile: byFile,
    activated: activated.slice(0, limit),
    deactivated: deactivated.slice(0, limit),
    changed: changed.slice(0, limit),
    truncated: activated.length > limit || deactivated.length > limit || changed.length > limit
  };
}

/** 生成风险的稳定比较键，忽略等级以便单独识别等级变化。 */
function riskIdentity(risk) {
  if (risk.stateId) return 'state|' + risk.stateId + '|' + risk.code;
  return 'api|' + risk.code + '|' + (risk.function || '') + '|' + (risk.api || '');
}

/** 返回风险的人类可读摘要，保留状态、函数、等级和归属证据。 */
function riskView(risk) {
  return {
    identity: riskIdentity(risk),
    state: risk.state || null,
    stateId: risk.stateId || null,
    function: risk.function || null,
    api: risk.api || null,
    code: risk.code,
    severity: risk.severity,
    confidence: risk.confidence || null,
    owners: risk.owners || null,
    message: risk.message || ''
  };
}

/** 比较两份状态地图风险列表，返回新增、消失和等级/归属发生变化的候选。 */
function diffRiskMaps(beforeMap, afterMap, maxItems, detail) {
  const left = new Map((beforeMap.risks || []).map((risk) => [riskIdentity(risk), risk]));
  const right = new Map((afterMap.risks || []).map((risk) => [riskIdentity(risk), risk]));
  const added = [];
  const resolved = [];
  const changed = [];
  const ownerSignature = (risk) => {
    const owners = risk.owners || {};
    return (owners.tasks || []).join(',') + '|' + (owners.isrs || []).join(',');
  };
  for (const [key, risk] of right) {
    if (!left.has(key)) {
      added.push(riskView(risk));
      continue;
    }
    const old = left.get(key);
    if (old.severity !== risk.severity || ownerSignature(old) !== ownerSignature(risk) ||
      (old.pattern || '') !== (risk.pattern || '')) {
      changed.push({ before: riskView(old), after: riskView(risk) });
    }
  }
  for (const [key, risk] of left) if (!right.has(key)) resolved.push(riskView(risk));
  const limit = detail === 'full' ? Math.max(maxItems, 2000) : maxItems;
  return {
    beforeSummary: beforeMap.summary,
    afterSummary: afterMap.summary,
    addedCount: added.length,
    resolvedCount: resolved.length,
    changedCount: changed.length,
    added: added.slice(0, limit),
    resolved: resolved.slice(0, limit),
    changed: changed.slice(0, limit),
    truncated: added.length > limit || resolved.length > limit || changed.length > limit
  };
}

/** 根据沙盘差异生成中文静态分析结论，概括配置变化的主要影响。 */
function sandboxConclusion(delta) {
  const parts = [];
  if (delta.macros.length) parts.push('宏变化 ' + delta.macros.length + ' 项');
  if (delta.tasks.added.length) parts.push('新增任务 ' + delta.tasks.added.length + ' 个');
  if (delta.tasks.removed.length) parts.push('移除任务 ' + delta.tasks.removed.length + ' 个');
  if (delta.targetUnits.addedCount) parts.push('新增编译单元 ' + delta.targetUnits.addedCount + ' 个');
  if (delta.targetUnits.removedCount) parts.push('移除编译单元 ' + delta.targetUnits.removedCount + ' 个');
  if (delta.branches.activatedCount) parts.push('激活分支 ' + delta.branches.activatedCount + ' 个');
  if (delta.branches.deactivatedCount) parts.push('停用分支 ' + delta.branches.deactivatedCount + ' 个');
  if (delta.risks && !delta.risks.skipped) {
    if (delta.risks.addedCount) parts.push('新增风险候选 ' + delta.risks.addedCount + ' 条');
    if (delta.risks.changedCount) parts.push('风险等级或归属变化 ' + delta.risks.changedCount + ' 条');
  }
  const summary = parts.length ? parts.join('；') : '候选配置与基线在已支持的静态分析项上未发现差异';
  return '源码配置差异：' + summary + '；未执行编译验证。';
}

/** 比较两个虚拟配置的宏、任务、编译单元、条件分支和并发风险候选。 */
function buildConfigSandbox(root, options) {
  const opts = options || {};
  const baseRoot = path.resolve(root);
  const baseConfig = resolveTargetConfiguration(baseRoot, {});
  const fallback = { flavor: baseConfig.flavor, target: baseConfig.target };
  const usedNames = new Set();
  const macroKeys = Array.isArray(opts.macroKeys) ? opts.macroKeys.slice() : [];
  const beforeSpec = opts.baseline || { name: 'current' };
  const afterSpec = opts.candidate;
  if (!afterSpec) throw new Error('缺少 candidate 候选配置');
  const names = new Set(macroKeys);
  for (const spec of [beforeSpec, afterSpec]) {
    for (const name of Object.keys(spec && spec.overrides || {})) names.add(name);
  }
  const before = buildScenario(baseRoot, beforeSpec, fallback, Array.from(names), 0, usedNames);
  before.root = baseRoot;
  const after = buildScenario(baseRoot, afterSpec, fallback, Array.from(names), 1, usedNames);
  after.root = baseRoot;
  const maxItems = Math.max(1, Math.min(500, Number(opts.maxChanges) || 100));
  const detail = opts.detail === 'full' ? 'full' : 'summary';
  const sources = readSandboxSources(before, after);
  const projectSources = sources.filter((item) => !isLibraryPath(item.relative, opts.libraryDirs));
  const delta = {
    macros: macroDelta(before, after),
    tasks: taskDelta(before, after, projectSources),
    targetUnits: unitDelta(before, after, maxItems, detail),
    branches: branchDelta(baseRoot, before, after, projectSources, maxItems, detail)
  };
  if (opts.includeRisks !== false) {
    const scanOptions = {
      scanTops: opts.scanTops,
      libraryDirs: opts.libraryDirs,
      modules: opts.modules,
      stateConfig: opts.stateConfig,
      detail: 'summary',
      maxStates: 500,
      maxAccesses: 1
    };
    const beforeRisks = buildRtosStateMap(baseRoot, Object.assign({}, scanOptions, {
      macros: before.macros,
      unitFiles: before.unitFiles
    }));
    const afterRisks = buildRtosStateMap(baseRoot, Object.assign({}, scanOptions, {
      macros: after.macros,
      unitFiles: after.unitFiles
    }));
    delta.risks = diffRiskMaps(beforeRisks, afterRisks, maxItems, detail);
  } else {
    delta.risks = { skipped: true };
  }
  return {
    schema: 1,
    readOnly: true,
    analysisKind: 'source-configuration-diff',
    compileVerification: unverifiedCompileVerification('config-sandbox'),
    root: baseRoot,
    baseline: scenarioView(before),
    candidate: scenarioView(after),
    delta: delta,
    conclusion: sandboxConclusion(delta),
    truncated: !!(delta.targetUnits.truncated || delta.branches.truncated ||
      delta.risks && delta.risks.truncated),
    detectedRoot: baseRoot,
    limitations: [
      '配置沙盘只计算结果，不修改 yt_version.h、settings.jsonc、编译数据库或固件产物。',
      '配置沙盘不调用编译器、类型检查器、链接器或 Keil 构建；compileVerification.status 始终为 unverified。',
      '任务入口只识别活动条件分支中的直接 xTaskCreate/xTaskCreateStatic 调用。',
      '分支状态由轻量预处理器解析器判断，未知宏保留为 unknown。',
      '并发风险候选依赖文本调用图近似，最终结论需要源码复核或运行态证据。'
    ]
  };
}

module.exports = {
  buildConfigSandbox,
  macroDelta,
  unitDelta,
  taskDelta,
  branchDelta,
  diffRiskMaps,
  riskIdentity,
  sandboxConclusion
};
