'use strict';

/** ?????????? agent_tools ?????????????? */
function createAnalysisTools(deps) {
  const { activeRoot, briefConfig, explicitImpactChanges } = deps;
  const path = require('path');
  const loadShared = require('./load_shared');
  const { parseFullMacroTable, getYtVersionText } = require('./macros');
  const { buildCodeContext } = require('./code_context');
  const { buildVariantContext, compileInitialMacros } = require('./variant_context');
  const { resolveTargetConfiguration } = require('./compile_commands');
  const { scanMacroImpact } = require('./macro_condition_scan');
  const { buildBranchMatrix } = require('./branch_matrix');
  const { resolveBranchScenarios, resolveScenarioTarget, rewriteAllDefinitions } = require('./scenario_context');
  const { buildFeatureAtlas } = require('./feature_atlas');
  const { buildConfigSandbox } = require('./config_sandbox');
  const { buildRtosStateMap } = require('./rtos_state_map');
  const { buildComponentBoundary } = require('./component_boundary');
  const {
    revisionInfo,
    compileCommandsSummary,
    unverifiedCompileVerification
  } = require('./analysis_contract');

  /** 给静态配置分析补充版本令牌、编译验证状态和数据库新鲜度。 */
  function analysisEnvelope(context, result, scope) {
    return Object.assign({
      revision: context.revision,
      revisionInfo: revisionInfo('configuration'),
      compileVerification: unverifiedCompileVerification(scope),
      configuration: briefConfig(context),
      compileCommands: compileCommandsSummary(context.compileCommands)
    }, result || {});
  }

function macroImpactTool(args) {
  const macro = String(args && args.macro != null ? args.macro : '').trim();
  if (!/^[A-Za-z_]\w*$/.test(macro)) throw new Error('macro 必须是合法宏名');
  if (!args || !Object.prototype.hasOwnProperty.call(args, 'value')) throw new Error('缺少 value 参数');
  const value = String(args.value == null ? '' : args.value).trim();
  const root = activeRoot();
  const opts = { flavor: args.flavor, target: args.target };
  const resolved = resolveScenarioTarget(root, opts);
  const config = resolved.config;
  const variant = resolved.variant;
  const initial = compileInitialMacros(config, variant.detail);
  const ytFile = variant.table.filePath || '';
  let oldMacros = Object.assign({}, variant.table.macros || {});
  let newMacros = Object.assign({}, oldMacros);
  let replaced = false;
  if (ytFile) {
    try {
      const text = getYtVersionText(ytFile);
      oldMacros = parseFullMacroTable(text, initial.macros || {}).macros || oldMacros;
      const rewrite = rewriteAllDefinitions(text, { [macro]: value });
      replaced = Object.prototype.hasOwnProperty.call(rewrite.applied, macro);
      if (replaced) newMacros = parseFullMacroTable(rewrite.text, initial.macros || {}).macros || newMacros;
    } catch (_) { /* 读不到 yt_version 时直接在当前宏表上模拟 */ }
  }
  if (!replaced) newMacros[macro] = value;
  const lists = require('./lists').loadWorkspaceLists();
  const scan = scanMacroImpact(root, oldMacros, newMacros, {
    scanTops: lists.scanTops, libraryDirs: lists.libraryDirNames,
    modules: args.modules, maxBranches: args.maxBranches
  });
  const context = buildCodeContext(root);
  return analysisEnvelope(context, Object.assign({
    schema: 1,
    readOnly: true,
    macro: macro,
    oldValue: Object.prototype.hasOwnProperty.call(oldMacros, macro) ? oldMacros[macro] : null,
    newValue: value,
    configuration: {
      flavor: config.flavor, target: config.target, project: config.projectFile,
      virtual: config.virtual, ytVersion: ytFile
    }
  }, scan), 'macro-impact');
}

/** 计算改动行在多个虚拟机型配置下的条件编译覆盖矩阵。扩展宿主调用。 */
function branchMatrixTool(args) {
  const input = args || {};
  const root = activeRoot();
  const maxFiles = Math.max(1, Math.min(100, Number(input.maxFiles) || 20));
  let changes = explicitImpactChanges(root, input, maxFiles);
  if (Array.isArray(input.files) && input.files.length) {
    const selected = new Set(input.files.map((file) => String(file).replace(/\\/g, '/')));
    changes = changes.filter((item) => selected.has(item.relative));
  }
  const lists = require('./lists').loadWorkspaceLists();
  let settings = {};
  try { settings = loadShared('yt_settings').load(root) || {}; } catch (_) { settings = {}; }
  const presets = settings.code && settings.code.branchMatrix &&
    settings.code.branchMatrix.scenarios;
  const resolved = resolveBranchScenarios(input.scenarios, presets, !!input.includeCurrent);
  const result = buildBranchMatrix(root, changes, {
    scenarios: resolved.scenarios,
    macroKeys: lists.macroKeys,
    maxFiles: maxFiles,
    maxLines: input.maxLines,
    detail: input.detail
  });
  const context = buildCodeContext(root);
  return analysisEnvelope(context, Object.assign({
    scenarioSource: resolved.source
  }, result), 'branch-matrix');
}

/** 扫描整个工程生成配置功能、条件分支和任务激活地图。扩展宿主调用。 */
function featureAtlasTool(args) {
  const input = args || {};
  const root = activeRoot();
  const lists = require('./lists').loadWorkspaceLists();
  let settings = {};
  try { settings = loadShared('yt_settings').load(root) || {}; } catch (_) { settings = {}; }
  const presets = settings.code && settings.code.branchMatrix &&
    settings.code.branchMatrix.scenarios;
  const resolved = resolveBranchScenarios(input.scenarios, presets, !!input.includeCurrent);
  const result = buildFeatureAtlas(root, {
    scenarios: resolved.scenarios,
    macroKeys: lists.macroKeys,
    scanTops: lists.scanTops,
    libraryDirs: lists.libraryDirNames,
    modules: input.modules,
    query: input.query,
    detail: input.detail,
    maxFiles: input.maxFiles,
    maxBranchesPerFile: input.maxBranchesPerFile
  });
  const context = buildCodeContext(root);
  return analysisEnvelope(context, Object.assign({
    scenarioSource: resolved.source
  }, result), 'feature-atlas');
}

/** 比较两个虚拟配置的宏、任务、编译单元、分支和并发风险差异。扩展宿主调用。 */
function configSandboxTool(args) {
  const input = args || {};
  const root = activeRoot();
  const lists = require('./lists').loadWorkspaceLists();
  let settings = {};
  try { settings = loadShared('yt_settings').load(root) || {}; } catch (_) { settings = {}; }
  const presets = settings.code && settings.code.branchMatrix &&
    settings.code.branchMatrix.scenarios;
  const choose = (spec, label, fallback) => {
    if (spec == null) {
      if (fallback) return { name: 'current' };
      throw new Error('缺少 ' + label);
    }
    if (typeof spec === 'string') {
      if (spec === 'current') return { name: 'current' };
      const found = (presets || []).find((item) => item && item.name === spec);
      if (!found) throw new Error(label + ' 找不到预设场景: ' + spec);
      return found;
    }
    if (typeof spec !== 'object' || Array.isArray(spec)) throw new Error(label + ' 必须是场景对象或预设名');
    return spec;
  };
  const baseline = choose(input.baseline, 'baseline', true);
  const candidate = choose(input.candidate, 'candidate', false);
  const stateConfig = settings.code && settings.code.rtosStateMap || {};
  const result = buildConfigSandbox(root, {
    baseline: baseline,
    candidate: candidate,
    macroKeys: lists.macroKeys,
    scanTops: lists.scanTops,
    libraryDirs: lists.libraryDirNames,
    modules: input.modules,
    stateConfig: stateConfig,
    includeRisks: input.includeRisks,
    maxChanges: input.maxChanges,
    detail: input.detail
  });
  const context = buildCodeContext(root);
  return analysisEnvelope(context, result, 'config-sandbox');
}

/** 读取落盘报告索引或指定数组字段的一页内容。扩展宿主调用。 */

function rtosStateMapTool(args) {
  const input = args || {};
  const root = activeRoot();
  const lists = require('./lists').loadWorkspaceLists();
  let settings = {};
  try { settings = loadShared('yt_settings').load(root) || {}; } catch (_) { settings = {}; }
  const stateConfig = settings.code && settings.code.rtosStateMap || {};
  let macros = null;
  let unitFiles = [];
  try {
    const config = resolveTargetConfiguration(root, {});
    const entries = config.built && Array.isArray(config.built.entries) ? config.built.entries : [];
    unitFiles = entries.map((item) => item.file);
    if (entries.length) macros = buildVariantContext(root, entries[0].file, {}).table.macros;
  } catch (_) {
    /* 当前配置不能建立时仍可扫描全部源码，但结果会包含未激活分支 */
  }
  const result = buildRtosStateMap(root, {
    scanTops: lists.scanTops,
    libraryDirs: lists.libraryDirNames,
    modules: input.modules,
    query: input.query,
    detail: input.detail,
    maxStates: input.maxStates,
    maxAccesses: input.maxAccesses,
    macros: macros,
    unitFiles: unitFiles,
    stateConfig: stateConfig
  });
  const context = buildCodeContext(root);
  return analysisEnvelope(context, result, 'rtos-state-map');
}

/** 扫描组件间 include 方向和分层违规，返回带当前代码 revision 的只读结果。扩展宿主调用。 */
function componentBoundaryTool(args) {
  const input = args || {};
  const root = activeRoot();
  const context = buildCodeContext(root);
  return analysisEnvelope(context, buildComponentBoundary(root, {
    files: input.files,
    from: input.from,
    to: input.to,
    maxViolations: input.maxViolations || 20
  }), 'component-boundary');
}

/** 按 action 分派配置分析工具，返回对应只读分析结果。扩展宿主调用。 */
function configAnalysisTool(args) {
  const action = String(args && args.action || '').trim();
  if (action === 'macro-impact') return macroImpactTool(args);
  if (action === 'branch-matrix') return branchMatrixTool(args);
  if (action === 'feature-atlas') return featureAtlasTool(args);
  if (action === 'sandbox') return configSandboxTool(args);
  if (action === 'rtos-state-map') return rtosStateMapTool(args);
  if (action === 'component-boundary') return componentBoundaryTool(args);
  throw new Error('action 必须是 macro-impact、branch-matrix、feature-atlas、sandbox、rtos-state-map 或 component-boundary');
}

/** 经共享队列刷新编译数据库并返回实际落盘配置。 */

  return { macroImpactTool, branchMatrixTool, featureAtlasTool, configSandboxTool, rtosStateMapTool, componentBoundaryTool, configAnalysisTool };
}

module.exports = { createAnalysisTools };
