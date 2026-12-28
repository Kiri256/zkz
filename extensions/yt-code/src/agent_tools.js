'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vscode = require('vscode');
const loadShared = require('./load_shared');
const { createVerifyTools } = require('./verify_tools');
const { createImpactTools } = require('./impact_tools');
const { createSymbolTools } = require('./symbol_tools');
const { createReportTools } = require('./report_tools');
const { createAnalysisTools } = require('./analysis_tools');
const { record: recordPerf, startTimer, elapsedMs } = loadShared('perf');
const { resolveMacroRoot } = require('./macros');
const { buildCodeContext, buildCodeContextAsync, readSource, compileCommandCovers } = require('./code_context');
const {
  contextRevision,
  revisionInfo,
  compileCommandsSummary,
  unverifiedCompileVerification
} = require('./analysis_contract');
const { explainPreprocessor } = require('./preprocessor');
const { requestCompileCommands } = require('./refresh_controller');
const { runClangdCheckReusable, runClangdChecks } = require('./clangd_check');
const { switchFlavor } = require('./flavor_switch');
const { buildVariantContext, variantSignature } = require('./variant_context');
const { listConfigurations, compileArguments, resolveTargetConfiguration } = require('./compile_commands');
const { affectedTranslationUnits, includeDirs, normFile } = require('./include_graph');
const {
  codeContextView,
  fileContextView,
  cachedFileContextPage,
  preprocessorHints,
  checkCppView,
  dedupeDiagnosticNotes,
  diagnosticEntriesFromList,
  impactDiagnosticEntries,
  diagnosticDeltaView,
  makeImpactFollowup,
  impactView
} = require('./agent_context');
const { loadRootMap, saveRootMap } = require('./agent_store');
const { selectImpactUnits } = require('./impact_plan');
const jobs = require('./agent_jobs');
const agentJobTools = loadShared('agent_job_tools');
const C_EXT_RE = /\.(c|cpp|cc|cxx)$/i;
const C_LIKE_RE = /\.(c|cpp|cc|cxx|h|hpp|hh|hxx)$/i;
const impactTools = createImpactTools({
  fs, path, crypto, loadShared, recordPerf, startTimer, elapsedMs, buildCodeContext, runClangdChecks,
  buildVariantContext, resolveTargetConfiguration, affectedTranslationUnits, includeDirs, normFile,
  checkCppView, dedupeDiagnosticNotes, diagnosticEntriesFromList, diagnosticDeltaView,
  impactDiagnosticEntries, makeImpactFollowup, impactView, loadRootMap, saveRootMap, selectImpactUnits,
  jobs, agentJobTools, activeRoot, resolveFileArg, lineArg, briefConfig, C_EXT_RE, C_LIKE_RE,
  clangdSettings: (...args) => clangdSettings(...args)
});
const { finishCppResult, checkImpactTool, startImpactJob, jobActionTool } = impactTools;

const verifyTools = createVerifyTools({
  fs, path, os, vscode, recordPerf, startTimer, elapsedMs, buildCodeContext, readSource,
  compileCommandCovers, requestCompileCommands, runClangdCheckReusable, buildVariantContext,
  variantSignature, compileArguments, resolveTargetConfiguration, checkCppView, dedupeDiagnosticNotes,
  diagnosticEntriesFromList, diagnosticDeltaView, resolveFileArg, rootForFile, briefConfig, C_LIKE_RE,
  finishCppResult
});
const { clangdSettings, failedVerification, verifyCppTool, addSummary, settleVerification } = verifyTools;

const symbolTools = createSymbolTools({
  activeRoot, resolveFileArg, rootForFile, lineArg, clangdSettings, C_LIKE_RE
});
const { symbolContextTool, unifiedDiffChanges, explicitImpactChanges, symbolImpactTool } = symbolTools;
const reportTools = createReportTools({ activeRoot, explicitImpactChanges });
const { reportGetTool, contextBriefTool } = reportTools;
const analysisTools = createAnalysisTools({ activeRoot, briefConfig, explicitImpactChanges });
const { macroImpactTool, branchMatrixTool, featureAtlasTool, configSandboxTool,
  rtosStateMapTool, componentBoundaryTool, configAnalysisTool } = analysisTools;

function activeRoot() {
  return loadShared('pair').resolvePair().root;
}

/** 从文件路径解析所属 yt 工程根，找不到时抛错。 */
function rootForFile(file) {
  try {
    const root = loadShared('pair').resolvePair(file).root;
    if (root) return root;
  } catch (_) { /* 文件不在当前工作区时再按路径找工程 */ }
  const found = resolveMacroRoot(file);
  if (found) return found;
  throw new Error('文件不在 yt 工程中: ' + file);
}

/** 把工具参数中的绝对或相对文件路径解析成绝对路径。 */
function resolveFileArg(args, root) {
  const raw = args && args.file;
  if (!raw || typeof raw !== 'string') throw new Error('缺少 file 参数');
  if (path.isAbsolute(raw)) return path.resolve(raw);
  return path.resolve(root || activeRoot(), raw);
}

/** 校验工具参数里的正整数行号。 */
function lineArg(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(name + ' 必须是正整数');
  return n;
}

/** 取上下文中的机型、目标和工程，写入工具结果。 */
function briefConfig(context) {
  return {
    flavor: context.configuration.flavor,
    target: context.configuration.target,
    project: context.configuration.project
  };
}

/** 执行只读上下文查询并按摘要或完整模式返回 JSON 对象。扩展宿主调用。 */
function getCodeContextTool(args) {
  return codeContextView(buildCodeContext(activeRoot()), args, {
    defaultMacroNames: require('./lists').loadWorkspaceLists().macroKeys
  });
}

/** 异步返回代码上下文摘要；返回结构与同步入口一致。 */
async function getCodeContextToolAsync(args) {
  return codeContextView(await buildCodeContextAsync(activeRoot()), args, {
    defaultMacroNames: require('./lists').loadWorkspaceLists().macroKeys
  });
}

/** 按 action 返回工程上下文或全部配置，保持入口参数校验。扩展宿主调用。 */
function codeContextTool(args) {
  const action = String(args && args.action || 'context').trim();
  if (action === 'context') return getCodeContextTool(args);
  if (action === 'configurations') return listConfigurationsTool(args);
  throw new Error('action 必须是 context 或 configurations');
}

/** 异步执行只读上下文查询；返回配置分析或代码上下文。 */
async function codeContextToolAsync(args) {
  const action = String(args && args.action || 'context').trim();
  if (action === 'context') return getCodeContextToolAsync(args);
  if (action === 'configurations') return listConfigurationsTool(args);
  throw new Error('action 必须是 context 或 configurations');
}

/** 返回指定机型和 Target 的直接源文件、源码目录和头文件搜索目录，供其他扩展判断删除路径是否相关。 */
function targetInputsTool(args) {
  const root = activeRoot();
  const config = resolveTargetConfiguration(root, { flavor: args && args.flavor, target: args && args.target });
  const entries = config.built && Array.isArray(config.built.entries) ? config.built.entries : [];
  const files = entries.map((item) => path.resolve(item.file));
  const includeDirectories = new Set();
  for (const entry of entries) {
    for (const directory of includeDirs(entry.arguments)) includeDirectories.add(path.resolve(directory));
  }
  const sourceDirectories = Array.from(new Set(files.map((file) => path.dirname(file))));
  return {
    schema: 1,
    readOnly: true,
    available: true,
    root: root,
    configuration: { flavor: config.flavor, target: config.target, project: config.projectFile },
    files: files,
    sourceDirectories: sourceDirectories,
    includeDirectories: Array.from(includeDirectories)
  };
}

/** 列出 F429、H750 的工程、Target 和当前选择，不写文件。 */
function listConfigurationsTool() {
  const root = activeRoot();
  const context = buildCodeContext(root);
  return Object.assign({
    schema: 1,
    readOnly: true,
    revision: context.revision,
    revisionInfo: revisionInfo('configuration'),
    compileVerification: unverifiedCompileVerification('context'),
    compileCommands: compileCommandsSummary(context.compileCommands),
    currentFlavor: context.configuration.flavor,
    currentTarget: context.configuration.target
  }, listConfigurations(root));
}

/** 返回某个文件对应的 Keil 参数、宏来源和冲突，不修改工作区。 */
function fileContextTool(args) {
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能查询 C/C++ 源文件或头文件');
  if (!fs.existsSync(file)) throw new Error('文件不存在: ' + file);
  const root = rootForFile(file);
  const context = buildCodeContext(root);
  const source = readSource(file);
  if (!source.exists) throw new Error('文件不存在: ' + file);
  const variant = buildVariantContext(root, file, {
    flavor: args && args.flavor,
    target: args && args.target
  });
  const revision = contextRevision('file', {
    configuration: context.revision,
    file: path.resolve(file),
    sourceDigest: source.digest,
    variant: variantSignature(variant)
  });
  if (args && args.cursor) {
    const cached = cachedFileContextPage(args.cursor, file, revision, args);
    if (cached) return cached;
  }
  const values = {};
  const origins = {};
  for (const name of Object.keys(variant.table.macros).sort()) {
    values[name] = String(variant.table.macros[name] == null ? '' : variant.table.macros[name]);
    origins[name] = variant.table.origins[name] || { kind: 'unknown', file: '', line: null };
  }
  return fileContextView({
    schema: 1,
    readOnly: true,
    revision: revision,
    revisionInfo: revisionInfo('file'),
    compileVerification: unverifiedCompileVerification('file-context'),
    compileCommands: compileCommandsSummary(context.compileCommands),
    file: file,
    source: { kind: source.source, digest: source.digest, version: source.version },
    configuration: {
      flavor: variant.flavor,
      target: variant.target,
      project: variant.projectFile,
      virtual: variant.virtual,
      fileCoverage: variant.fileCoverage,
      compiler: variant.compiler,
      unsupported: variant.unsupported,
      ignored: variant.ignored
    },
    compileCommand: variant.entry ? {
      arguments: variant.entry.arguments,
      directory: variant.entry.directory
    } : null,
    targetFlags: variant.targetFlags,
    fileFlags: variant.fileFlags,
    macroSources: variant.macroSources,
    macroConflicts: variant.macroConflicts,
    effectiveMacros: { values: values, origins: origins }
  }, args);
}

/** 解释指定文件行范围的条件编译并返回带版本的结果。 */
function explainPreprocessorTool(args) {
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能解释 C/C++ 源文件或头文件');
  const projectRoot = rootForFile(file);
  const startLine = lineArg(args && args.startLine, 'startLine');
  const endLine = args && args.endLine != null ? lineArg(args.endLine, 'endLine') : startLine;
  if (endLine < startLine) throw new Error('endLine 不能小于 startLine');
  const source = readSource(file);
  if (!source.exists) throw new Error('文件不存在: ' + file);
  const lineCount = source.text.split(/\r?\n/).length;
  if (startLine > lineCount) throw new Error('startLine 超出文件行数 ' + lineCount);
  const context = buildCodeContext(projectRoot);
  const variant = buildVariantContext(projectRoot, file, {
    flavor: args && args.flavor,
    target: args && args.target
  });
  const explained = explainPreprocessor(source.text, variant.table.macros, {
    sources: variant.table.origins,
    filePath: file,
    startLine: startLine,
    endLine: Math.min(endLine, lineCount)
  });
  const extra = preprocessorHints(explained);
  const range = explained.range;
  const revision = contextRevision('file', {
    configuration: context.revision,
    file: path.resolve(file),
    sourceDigest: source.digest,
    variant: variantSignature(variant),
    range: range
  });
  return {
    schema: 1,
    readOnly: true,
    revision: revision,
    revisionInfo: revisionInfo('file'),
    compileVerification: unverifiedCompileVerification('preprocessor'),
    compileCommands: compileCommandsSummary(context.compileCommands),
    file: file,
    source: { kind: source.source, digest: source.digest },
    configuration: briefConfig(context),
    analysisConfiguration: {
      flavor: variant.flavor,
      target: variant.target,
      virtual: variant.virtual,
      fileCoverage: variant.fileCoverage,
      compiler: variant.compiler,
      unsupported: variant.unsupported,
      ignored: variant.ignored
    },
    macroTableKey: variant.table.key,
    macroConflicts: variant.macroConflicts,
    range: explained.range,
    state: explained.state,
    segments: explained.segments,
    unknownMacros: extra.unknownMacros,
    hints: extra.hints
  };
}

async function refreshCompileCommandsTool() {
  const root = activeRoot();
  const refreshed = await requestCompileCommands(root, { log: () => { } });
  const context = await buildCodeContextAsync(root);
  return {
    schema: 1,
    refreshed: true,
    revision: context.revision,
    revisionInfo: revisionInfo('configuration'),
    compileVerification: unverifiedCompileVerification('context'),
    configuration: briefConfig(context),
    compileCommands: {
      path: context.compileCommands.path,
      status: context.compileCommands.status,
      current: context.compileCommands.current,
      reasons: context.compileCommands.reasons,
      entries: context.compileCommands.entries,
      digest: context.compileCommands.digest
    },
    result: refreshed
  };
}

/** 切换当前工程机型，等待编译数据库同步完成并返回实际结果。 */
async function switchFlavorTool(args) {
  return switchFlavor(activeRoot(), args && args.flavor, { log: () => { } });
}

module.exports = {
  getCodeContextTool,
  getCodeContextToolAsync,
  codeContextTool,
  codeContextToolAsync,
  targetInputsTool,
  listConfigurationsTool,
  fileContextTool,
  explainPreprocessorTool,
  verifyCppTool,
  checkImpactTool,
  startImpactJob,
  jobActionTool,
  unifiedDiffChanges,
  explicitImpactChanges,
  symbolContextTool,
  symbolImpactTool,
  macroImpactTool,
  branchMatrixTool,
  featureAtlasTool,
  configSandboxTool,
  reportGetTool,
  contextBriefTool,
  rtosStateMapTool,
  componentBoundaryTool,
  configAnalysisTool,
  refreshCompileCommandsTool,
  switchFlavorTool,
  clangdSettings,
  settleVerification
};
