'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vscode = require('vscode');
const loadShared = require('./load_shared');
const { record: recordPerf, startTimer, elapsedMs } = loadShared('perf');
const { resolveMacroRoot, parseFullMacroTable, getYtVersionText } = require('./macros');
const { buildCodeContext, buildCodeContextAsync, readSource, compileCommandCovers } = require('./code_context');
const { explainPreprocessor } = require('./preprocessor');
const { requestCompileCommands } = require('./refresh_controller');
const { runClangdCheck, runClangdCheckReusable, runClangdChecks, runClangdNavigation } = require('./clangd_check');
const { switchFlavor } = require('./flavor_switch');
const { buildVariantContext, variantSignature, compileInitialMacros } = require('./variant_context');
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
const { scanMacroImpact } = require('./macro_condition_scan');
const { buildBranchMatrix } = require('./branch_matrix');
const { resolveBranchScenarios, resolveScenarioTarget, rewriteAllDefinitions } = require('./scenario_context');
const { buildRtosStateMap } = require('./rtos_state_map');
const { buildFeatureAtlas } = require('./feature_atlas');
const { buildConfigSandbox } = require('./config_sandbox');
const { buildComponentBoundary } = require('./component_boundary');
const { readReportSlice, listReports, readReport } = require('./report_store');
const { buildContextMarkdown, saveContextBrief } = require('./context_brief');
const {
  parseDiffChangedLines,
  functionsForChangedLines,
  affectedFiles: symbolAffectedFiles
} = require('./symbol_impact');

const C_EXT_RE = /\.(c|cpp|cc|cxx)$/i;
const C_LIKE_RE = /\.(c|cpp|cc|cxx|h|hpp|hh|hxx)$/i;
const IMPACT_CACHE_LIMIT = 16;
const IMPACT_BASELINE_LIMIT = 32;
const CHECK_CPP_BASELINE_LIMIT = 128;
const CLANGD_UNIT_CACHE_LIMIT = 512;
const impactResultCacheByRoot = new Map();
const impactBaselineByRoot = new Map();
const checkCppBaselineByRoot = new Map();
const clangdUnitCacheByRoot = new Map();
const impactStoresLoaded = new Set();

/** 返回指定工程的内存 Map，不存在时创建。扩展宿主调用。 */
function rootMap(store, root) {
  const key = path.resolve(String(root || ''));
  if (!store.has(key)) store.set(key, new Map());
  return store.get(key);
}

/** 把 Map 裁剪到指定条数，保留最近写入项。扩展宿主和测试线程调用。 */
function trimMap(map, limit) {
  while (map.size > limit) map.delete(map.keys().next().value);
  return map;
}

/** 首次访问工程时从 .yt/run 载入影响面缓存、影响面基线和 check_cpp 基线。扩展宿主调用。 */
function ensureImpactStores(root) {
  const key = path.resolve(String(root || ''));
  if (impactStoresLoaded.has(key)) return;
  impactStoresLoaded.add(key);
  const cache = rootMap(impactResultCacheByRoot, key);
  for (const pair of loadRootMap(key, 'impact-cache.json')) cache.set(pair[0], pair[1]);
  trimMap(cache, IMPACT_CACHE_LIMIT);
  const impact = rootMap(impactBaselineByRoot, key);
  for (const pair of loadRootMap(key, 'impact-baseline.json')) impact.set(pair[0], pair[1]);
  trimMap(impact, IMPACT_BASELINE_LIMIT);
  const cpp = rootMap(checkCppBaselineByRoot, key);
  for (const pair of loadRootMap(key, 'check-cpp-baseline.json')) cpp.set(pair[0], pair[1]);
  trimMap(cpp, CHECK_CPP_BASELINE_LIMIT);
  const units = rootMap(clangdUnitCacheByRoot, key);
  for (const pair of loadRootMap(key, 'clangd-unit-cache.json')) units.set(pair[0], pair[1]);
  trimMap(units, CLANGD_UNIT_CACHE_LIMIT);
}

/** 把 clangd 命令绝对路径规范成平台统一形式，返回用于缓存键的设置副本。扩展宿主和测试线程调用。 */
function cacheClangdSettings(settings) {
  const out = Object.assign({}, settings || {});
  if (out.command && path.isAbsolute(String(out.command))) out.command = path.resolve(String(out.command));
  return out;
}

/** 返回当前编辑器窗口配对出的工程根。 */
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
  if (args && args.cursor) {
    const cached = cachedFileContextPage(args.cursor, file, context.revision, args);
    if (cached) return cached;
  }
  if (!readSource(file).exists) throw new Error('文件不存在: ' + file);
  const variant = buildVariantContext(root, file, {
    flavor: args && args.flavor,
    target: args && args.target
  });
  const values = {};
  const origins = {};
  for (const name of Object.keys(variant.table.macros).sort()) {
    values[name] = String(variant.table.macros[name] == null ? '' : variant.table.macros[name]);
    origins[name] = variant.table.origins[name] || { kind: 'unknown', file: '', line: null };
  }
  return fileContextView({
    schema: 1,
    readOnly: true,
    revision: context.revision,
    file: file,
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
  return {
    schema: 1,
    readOnly: true,
    revision: context.revision,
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

/** 返回 VS Code 系产品可能安装托管 clangd 的目录。 */
function installCandidates() {
  const roots = [];
  const appData = process.env.APPDATA || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Roaming') : '');
  if (appData) {
    const products = ['Code', 'Cursor', 'VSCodium'];
    for (let i = 0; i < products.length; i++) {
      roots.push(path.join(appData, products[i], 'User', 'globalStorage', 'llvm-vs-code-extensions.vscode-clangd', 'install'));
    }
  }
  return roots;
}

/** 把目录名中的版本号转换成可比较的分数。 */
function versionScore(name) {
  const m = String(name || '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return -1;
  return Number(m[1]) * 1000000 + Number(m[2] || 0) * 1000 + Number(m[3] || 0);
}

/** 查找版本最高的已下载 clangd 可执行文件，找不到返回空串。 */
function findManagedClangd() {
  let best = '';
  let bestScore = -1;
  const roots = installCandidates();
  for (let i = 0; i < roots.length; i++) {
    let versions = [];
    try { versions = fs.readdirSync(roots[i]); } catch (_) { continue; }
    versions.sort((a, b) => versionScore(b) - versionScore(a));
    for (let v = 0; v < versions.length; v++) {
      const score = versionScore(versions[v]);
      if (score <= bestScore) break;
      const base = path.join(roots[i], versions[v]);
      const names = process.platform === 'win32' ? ['clangd.exe'] : ['clangd'];
      const stack = [{ dir: base, depth: 0 }];
      let found = '';
      while (stack.length) {
        const item = stack.pop();
        if (item.depth > 4) continue;
        let children = [];
        try { children = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (_) { continue; }
        for (let c = 0; c < children.length; c++) {
          const child = children[c];
          const full = path.join(item.dir, child.name);
          if (child.isDirectory()) stack.push({ dir: full, depth: item.depth + 1 });
          else if (names.indexOf(child.name.toLowerCase()) >= 0) {
            found = full;
            break;
          }
        }
        if (found) break;
      }
      if (found) {
        best = found;
        bestScore = score;
        break;
      }
    }
  }
  return best;
}

/** 读取当前工作区的 clangd 路径、参数和 fallback 标志。 */
function clangdSettings(root) {
  let config = null;
  try {
    const folder = vscode.workspace.getWorkspaceFolder && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
    config = vscode.workspace.getConfiguration('clangd', folder ? folder.uri : null);
  } catch (_) { config = vscode.workspace.getConfiguration('clangd'); }
  const configured = String(config.get('path', 'clangd') || 'clangd').trim() || 'clangd';
  let command = configured;
  if (path.isAbsolute(configured)) {
    if (fs.existsSync(configured)) command = configured;
  } else if (configured.includes('/') || configured.includes('\\')) {
    const resolved = path.resolve(root, configured);
    if (fs.existsSync(resolved)) command = resolved;
  } else if (configured === 'clangd') {
    const managed = findManagedClangd();
    if (managed) command = managed;
  }
  return {
    command: command,
    args: Array.isArray(config.get('arguments', [])) ? config.get('arguments', []).map(String) : [],
    fallbackFlags: Array.isArray(config.get('fallbackFlags', [])) ? config.get('fallbackFlags', []).map(String) : []
  };
}

/** 生成 verified=false 的统一校验失败结果。 */
function failedVerification(state, message, extra) {
  return Object.assign({
    schema: 1,
    verified: false,
    state: state,
    message: message,
    diagnostics: [],
    summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
  }, extra || {});
}

/** 根据诊断确认状态及检查前后的源码和配置版本，决定结果能否算 verified。 */
function settleVerification(checked, sourceDigest, afterSourceDigest, checkedRevision, afterRevision, common) {
  if (!checked.confirmed) {
    return failedVerification(checked.state === 'timeout' ? 'timeout' : 'unconfirmed', checked.message, common);
  }
  if (afterSourceDigest !== sourceDigest) {
    return failedVerification('source-changed', 'clangd 检查期间文件内容发生了变化，本次诊断作废', common);
  }
  if (afterRevision !== checkedRevision) {
    return failedVerification('configuration-changed', 'clangd 检查期间工程配置、宏或编译数据库发生变化，本次诊断作废', common);
  }
  return Object.assign({}, common, {
    schema: 1,
    verified: true,
    state: checked.state,
    message: checked.message,
    diagnostics: checked.diagnostics,
    summary: checked.summary
  });
}

/** 判断参数是否包含至少一项 yt_version 宏覆盖。 */
function hasMacroOverrides(args) {
  return !!(args && args.overrides && typeof args.overrides === 'object'
    && !Array.isArray(args.overrides) && Object.keys(args.overrides).length);
}

/** 把公共命令字符串结果转成对象；不是对象时返回 null。 */
function commandObject(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) { return null; }
}

/** 记录一次 clangd 检查耗时；检查异常仍原样抛给调用方。扩展宿主调用。 */
async function timedCppClangdCheck(root, mode, options) {
  const started = startTimer();
  try {
    const checked = await runClangdCheckReusable(options);
    recordPerf(root, 'yt-code.checkCpp.clangd', {
      ms: elapsedMs(started), mode: mode, state: checked.state,
      confirmed: !!checked.confirmed, diagnostics: Array.isArray(checked.diagnostics) ? checked.diagnostics.length : 0,
      reusedSession: !!checked.reusedSession, sessionChecks: checked.sessionChecks || 0
    });
    return checked;
  } catch (error) {
    recordPerf(root, 'yt-code.checkCpp.clangd', {
      ms: elapsedMs(started), mode: mode, ok: false,
      error: String(error && error.message ? error.message : error).slice(0, 200)
    });
    throw error;
  }
}

/** 经 yt-keil 公共命令运行真实 ARMCC，并把结果补成 check_cpp 的统一结构。 */
async function verifyCppWithArmcc(root, file, args, source) {
  const started = startTimer();
  try {
    const result = await verifyCppWithArmccRequest(root, file, args, source);
    recordPerf(root, 'yt-code.checkCpp.armcc', {
      ms: elapsedMs(started), state: result.state, verified: !!result.verified,
      errors: result.summary ? Number(result.summary.errors) || 0 : 0,
      warnings: result.summary ? Number(result.summary.warnings) || 0 : 0
    });
    return result;
  } catch (error) {
    recordPerf(root, 'yt-code.checkCpp.armcc', {
      ms: elapsedMs(started), ok: false,
      error: String(error && error.message ? error.message : error).slice(0, 200)
    });
    throw error;
  }
}

/** 请求 yt-keil 执行真实 ARMCC 检查并整理返回值。扩展宿主调用。 */
async function verifyCppWithArmccRequest(root, file, args, source) {
  let revision = '';
  try { revision = buildCodeContext(root).revision; } catch (_) { /* 配置可能只存在于虚拟参数中 */ }
  const common = {
    schema: 1, revision: revision, file: file, fileDigest: source.digest,
    configurationMode: hasMacroOverrides(args) || args.flavor != null || args.target != null ? 'virtual' : 'current',
    writesWorkspace: false, compileCommandsRefreshed: false, overrides: args.overrides || {}
  };
  if (args.compiler === 'clangd' && hasMacroOverrides(args)) {
    return failedVerification('armcc-required', 'overrides 必须用真实 ARMCC 校验，不能由 clangd 结果代替', common);
  }
  let raw;
  try {
    raw = await vscode.commands.executeCommand('yt-keil.agentArmccCheck', {
      file: file, flavor: args.flavor, target: args.target,
      overrides: args.overrides || {}, timeoutMs: args.timeoutMs || 45000,
      allowPreincludeRisk: !!args.allowPreincludeRisk
    });
  } catch (error) {
    return failedVerification('armcc-unavailable', '无法调用 yt-keil 的真实 ARMCC 校验: '
      + String(error && error.message ? error.message : error), common);
  }
  const result = commandObject(raw);
  if (!result) return failedVerification('armcc-unavailable', 'yt-keil 没有返回 ARMCC 结果', common);
  if (!result.verified) {
    return failedVerification(result.state || 'armcc-unavailable', result.error || 'ARMCC 校验未确认', Object.assign({}, common, {
      configuration: result.configuration || null, compiler: result.compiler || null,
      preinclude: result.preinclude || null, fidelity: result.fidelity || null,
      diagnostics: result.diagnostics || [], summary: result.summary || { errors: 0, warnings: 0 }
    }));
  }
  const summary = Object.assign({ errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }, result.summary || {});
  const checked = Object.assign({}, common, result, {
    summary: summary,
    message: result.state === 'clean' ? '真实 ARMCC 编译通过'
      : (result.state === 'warnings' ? '真实 ARMCC 编译通过，有警告' : '真实 ARMCC 编译失败')
  });
  // ARMCC 结果不使用 clangd 基线；覆盖配置之间不会把诊断误判成新增或原有。
  return checkCppView(checked, args, {
    delta: { available: false, reason: 'compiler-verification-has-no-shared-baseline' }
  });
}

/** 刷新落后的数据库并用独立 clangd 校验文件，返回当前版本结果。 */
async function verifyCppSingleTool(args) {
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能校验 C/C++ 源文件或头文件');
  const root = rootForFile(file);
  const firstSource = readSource(file);
  if (!firstSource.exists) throw new Error('文件不存在: ' + file);
  const armccRequested = !!args && (args.compiler === 'armcc' || hasMacroOverrides(args));
  if (armccRequested) return verifyCppWithArmcc(root, file, args, firstSource);

  if (args && (args.flavor != null || args.target != null)) {
    let variant;
    try { variant = buildVariantContext(root, file, { flavor: args.flavor, target: args.target }); }
    catch (e) {
      return failedVerification('configuration-unavailable', String(e && e.message ? e.message : e), {
        configurationMode: 'virtual', writesWorkspace: false
      });
    }
    let entry = variant.entry;
    if (!entry && C_LIKE_RE.test(file) && variant.fileCoverage !== 'header-target-only') {
      return failedVerification('configuration-unavailable', '目标配置里没有这个源文件的编译参数', {
        configurationMode: 'virtual', writesWorkspace: false,
        configuration: { flavor: variant.flavor, target: variant.target, project: variant.projectFile },
        fileCoverage: 'missing'
      });
    }
    if (!entry) {
      entry = {
        file: file,
        directory: variant.mdk,
        arguments: compileArguments(variant.targetFlags, variant.mdk)
      };
    }
    const checkedSignature = variantSignature(variant);
    const context = buildCodeContext(root);
    const source = readSource(file);
    const settings = clangdSettings(root);
    let checked;
    try {
      checked = await timedCppClangdCheck(root, 'virtual', {
        root: root,
        file: file,
        text: source.text,
        command: settings.command,
        clangdArgs: settings.args,
        fallbackFlags: settings.fallbackFlags,
        compileCommands: [entry],
        sessionRevision: checkedSignature,
        sessionLane: args.sessionLane,
        timeoutMs: args.timeoutMs
      });
    } catch (e) {
      return failedVerification('clangd-unavailable', String(e && e.message ? e.message : e), {
        revision: context.revision,
        checkedRevision: checkedSignature,
        configurationMode: 'virtual', writesWorkspace: false,
        configuration: { flavor: variant.flavor, target: variant.target, project: variant.projectFile },
        fileCoverage: variant.fileCoverage,
        compiler: variant.compiler,
        unsupported: variant.unsupported,
        ignored: variant.ignored
      });
    }
    const afterSource = readSource(file);
    let afterSignature = '';
    try { afterSignature = variantSignature(buildVariantContext(root, file, { flavor: args.flavor, target: args.target })); }
    catch (_) { afterSignature = ''; }
    const common = {
      revision: context.revision,
      checkedRevision: checkedSignature,
      configurationMode: 'virtual',
      writesWorkspace: false,
      file: file,
      fileDigest: source.digest,
      configuration: { flavor: variant.flavor, target: variant.target, project: variant.projectFile },
      compileCommandsRefreshed: false,
      fileCoverage: variant.fileCoverage,
      compiler: variant.compiler,
      unsupported: variant.unsupported,
      ignored: variant.ignored,
      clangd: { command: checked.command, state: checked.state, confirmed: !!checked.confirmed }
    };
    const settled = settleVerification(
      checked, source.digest, afterSource.digest,
      checkedSignature, afterSignature, common
    );
    return finishCppResult(settled, args, root, file, settings);
  }

  let context = buildCodeContext(root);
  let refreshed = false;
  if (!context.configuration.projectExists) {
    return failedVerification('configuration-unavailable', '找不到当前配置对应的 Keil 工程', {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context)
    });
  }
  if (!context.compileCommands.current) {
    try {
      await requestCompileCommands(root, { log: () => { } });
      refreshed = true;
    } catch (e) {
      return failedVerification('refresh-failed', String(e && e.message ? e.message : e), {
        revision: context.revision,
        checkedRevision: context.revision,
        configuration: briefConfig(context)
      });
    }
    context = buildCodeContext(root);
  }
  if (!context.configuration.projectExists) {
    return failedVerification('configuration-unavailable', '找不到当前配置对应的 Keil 工程', {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed
    });
  }
  if (!context.compileCommands.current) {
    return failedVerification('configuration-unavailable', 'compile_commands.json 仍未跟上当前配置: ' + context.compileCommands.reasons.join(', '), {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed
    });
  }
  const coverage = C_EXT_RE.test(file) ? compileCommandCovers(root, file) : null;
  if (coverage === false) {
    return failedVerification('configuration-unavailable', 'compile_commands.json 没有这个源文件的编译参数', {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed,
      fileCoverage: 'missing'
    });
  }

  const checkedRevision = context.revision;
  const source = readSource(file);
  const settings = clangdSettings(root);
  let compiler = null;
  let unsupported = [];
  let ignored = [];
  try {
    const currentConfig = resolveTargetConfiguration(root, {});
    const detail = currentConfig.built.details.find((item) => normFile(item.file) === normFile(file));
    compiler = currentConfig.compiler;
    unsupported = detail ? detail.unsupported : currentConfig.unsupported;
    ignored = detail ? detail.ignored : currentConfig.ignored;
  } catch (_) { /* 使用已经验证可用的磁盘编译数据库 */ }
  let checked;
  try {
    checked = await timedCppClangdCheck(root, 'workspace', {
      root: root,
      file: file,
      text: source.text,
      command: settings.command,
      clangdArgs: settings.args,
      fallbackFlags: settings.fallbackFlags,
      sessionRevision: checkedRevision,
      sessionLane: args && args.sessionLane,
      timeoutMs: args && args.timeoutMs
    });
  } catch (e) {
    return failedVerification('clangd-unavailable', String(e && e.message ? e.message : e), {
      revision: context.revision,
      checkedRevision: checkedRevision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed,
      fileCoverage: coverage === null ? 'header' : 'direct'
    });
  }

  const afterSource = readSource(file);
  const afterContext = buildCodeContext(root);
  const common = {
    revision: afterContext.revision,
    checkedRevision: checkedRevision,
    file: file,
    fileDigest: source.digest,
    configuration: briefConfig(context),
    configurationMode: 'workspace',
    writesWorkspace: refreshed,
    compiler: compiler,
    unsupported: unsupported,
    ignored: ignored,
    compileCommandsRefreshed: refreshed,
    fileCoverage: coverage === null ? 'header' : 'direct',
    clangd: { command: checked.command, state: checked.state, confirmed: !!checked.confirmed }
  };
  const settled = settleVerification(
    checked, source.digest, afterSource.digest,
    checkedRevision, afterContext.revision, common
  );
  return finishCppResult(settled, args, root, file, settings);
}

/** 读取批量校验文件列表并去重，返回受限数量的规范路径。批量 C/C++ 校验调用。 */
function batchCheckFiles(args) {
  if (!args || args.files == null) return null;
  if (!Array.isArray(args.files)) throw new Error('files 必须是字符串数组');
  const maxFiles = args.maxFiles == null ? 32 : Number(args.maxFiles);
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 50) throw new Error('maxFiles 必须是 1 到 50 之间的整数');
  const files = [];
  const seen = new Set();
  let uniqueCount = 0;
  for (const item of args.files) {
    const value = String(item || '').trim();
    if (!value) continue;
    const key = value.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCount += 1;
    if (files.length < maxFiles) files.push(value);
  }
  if (!files.length) throw new Error('files 不能为空');
  return { files: files, requested: args.files.length, unique: uniqueCount, maxFiles: maxFiles };
}

/** 依次批量校验多个 C/C++ 文件，返回逐文件结果和汇总状态。批量 MCP 工具调用。 */
async function verifyCppBatchTool(args, batch) {
  const timeoutBudgetMs = args && args.timeoutMs != null ? Number(args.timeoutMs) : 45000;
  if (!Number.isFinite(timeoutBudgetMs) || timeoutBudgetMs <= 0) throw new Error('timeoutMs 必须是正数');
  const concurrency = args && args.concurrency != null ? Number(args.concurrency) : 2;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 2) throw new Error('concurrency 只能是 1 或 2');
  const started = Date.now();
  const deadline = started + timeoutBudgetMs;
  const files = new Array(batch.files.length);
  let nextFile = 0;
  const runWorker = async (lane) => {
    for (; ;) {
      const index = nextFile;
      nextFile += 1;
      if (index >= batch.files.length) return;
      const file = batch.files[index];
      const remainingMs = Math.floor(deadline - Date.now());
      if (remainingMs <= 0) {
        files[index] = {
          schema: 1, verified: false, state: 'timeout', file: file,
          error: '批次总超时，未开始校验该文件',
          diagnostics: [], summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
        };
        continue;
      }
      const one = Object.assign({}, args, { file: file });
      delete one.files;
      delete one.maxFiles;
      delete one.concurrency;
      if (concurrency > 1) one.sessionLane = lane;
      else delete one.sessionLane;
      one.timeoutMs = Math.max(1, remainingMs);
      try {
        files[index] = await verifyCppSingleTool(one);
      } catch (error) {
        files[index] = {
          schema: 1, verified: false, state: 'error', file: file,
          error: String(error && error.message ? error.message : error),
          diagnostics: [], summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
        };
      }
    }
  };
  const workers = [];
  for (let lane = 0; lane < Math.min(concurrency, batch.files.length); lane++) workers.push(runWorker(lane));
  await Promise.all(workers);
  const summary = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
  let verifiedCount = 0;
  let failedCount = 0;
  let errorFiles = 0;
  let warningFiles = 0;
  let reusedItems = 0;
  let timeoutCount = 0;
  const revisions = new Set();
  for (const item of files) {
    addSummary(summary, item.summary || {});
    const revision = item.revision || item.checkedRevision || '';
    if (revision) revisions.add(revision);
    if (item.verified) verifiedCount += 1;
    else failedCount += 1;
    if (item.state === 'timeout') timeoutCount += 1;
    if (item.state === 'errors' || Number(item.summary && item.summary.errors) > 0) errorFiles += 1;
    else if (item.state === 'warnings' || Number(item.summary && item.summary.warnings) > 0) warningFiles += 1;
    if (item.cached === true || item.baselineSource === 'saved') reusedItems += 1;
  }
  const completeCache = files.length > 0 && files.every((item) => item.cached === true);
  const cacheKind = completeCache ? 'full-hit' : (reusedItems ? 'partial' : 'none');
  const consistentRevision = revisions.size <= 1;
  const filesTruncated = batch.unique > files.length;
  const verified = !filesTruncated && failedCount === 0 && consistentRevision;
  return {
    schema: 1, batch: true, readOnly: false, total: files.length,
    requestedFiles: batch.requested, uniqueFiles: batch.unique, maxFiles: batch.maxFiles,
    filesTruncated: filesTruncated,
    verified: verified, success: verified, verifiedCount: verifiedCount, failedCount: failedCount,
    consistentRevision: consistentRevision, revisions: Array.from(revisions),
    state: failedCount || !consistentRevision ? 'unverified' : (filesTruncated ? 'partial' : (errorFiles ? 'errors' : (warningFiles ? 'warnings' : 'clean'))),
    summary: summary, errorFiles: errorFiles, warningFiles: warningFiles,
    timeoutMs: timeoutBudgetMs, concurrency: concurrency, timedOut: timeoutCount > 0,
    timeoutCount: timeoutCount, elapsedMs: Date.now() - started,
    cacheKind: cacheKind, cache: { kind: cacheKind, complete: completeCache, reusedItems: reusedItems },
    files: files
  };
}

/** 校验一个文件或 files 列表，返回单文件兼容结果或批量汇总。MCP 工具调用。 */
async function verifyCppTool(args) {
  const batch = batchCheckFiles(args);
  if (batch) {
    if (args && args.file != null) throw new Error('file 和 files 只能提供一种');
    return verifyCppBatchTool(args, batch);
  }
  return verifyCppSingleTool(args);
}

/** 汇总多组诊断数量。 */
function addSummary(total, item) {
  const keys = ['errors', 'warnings', 'information', 'hints', 'unknown'];
  for (let i = 0; i < keys.length; i++) total[keys[i]] += Number(item && item[keys[i]] || 0);
  return total;
}

/** 按文件规范化路径建立编译条目映射。 */
function entryMap(entries) {
  const map = new Map();
  for (const entry of (entries || [])) {
    if (entry && entry.file) map.set(normFile(entry.file), entry);
  }
  return map;
}

/** 读取内存编译配置和文件集合，生成用于发现并发变化的签名。 */
function impactSignature(root, file, opts, entries) {
  const variant = buildVariantContext(root, file, opts);
  return JSON.stringify({
    variant: variantSignature(variant),
    entries: (entries || []).map((entry) => ({ file: normFile(entry.file), arguments: entry.arguments, directory: entry.directory }))
  });
}

/** 按编译参数去重建立翻译单元宏表，返回供 include 图使用的查询函数。扩展宿主调用。 */
function impactMacroResolver(root, config, opts) {
  const byEntry = new Map();
  const bySignature = new Map();
  const entries = config && config.built && Array.isArray(config.built.entries) ? config.built.entries : [];
  for (const entry of entries) {
    const signature = JSON.stringify([entry.arguments || [], entry.directory || '']);
    let info = bySignature.get(signature);
    if (!info) {
      try {
        const variant = buildVariantContext(root, entry.file, opts);
        info = { macros: variant.table.macros || {}, key: variant.table.key || '' };
      } catch (_) {
        info = { macros: {}, key: 'unavailable' };
      }
      bySignature.set(signature, info);
    }
    byEntry.set(entry, info);
  }
  return (entry) => byEntry.get(entry) || { macros: {}, key: 'unavailable' };
}

/** 生成影响面检查缓存键，返回基于目标摘要、配置、依赖指纹和 clangd 设置的 SHA-1。扩展宿主调用。 */
function impactCacheKey(workspaceContext, file, targetDigest, beforeSignature, discovery, settings, selection) {
  if (!discovery || !discovery.fingerprint) return '';
  const normalized = cacheClangdSettings(settings);
  let binary = null;
  try {
    const st = fs.statSync(settings.command);
    binary = { path: normalized.command, size: st.size, mtimeMs: st.mtimeMs };
  } catch (_) { binary = { path: normalized.command || '' }; }
  return crypto.createHash('sha1').update(JSON.stringify({
    revision: workspaceContext.revision,
    file: normFile(file),
    targetDigest: targetDigest,
    beforeSignature: beforeSignature,
    fingerprint: discovery.fingerprint,
    clangd: normalized,
    clangdBinary: binary,
    selection: selection
  })).digest('hex');
}

/** 生成单个翻译单元的 clangd 结果缓存键，返回依赖指纹、参数和工具版本的 SHA-1。扩展宿主调用。 */
function clangdUnitCacheKey(file, unitFingerprint, entry, targetDigest, revision, settings) {
  if (!unitFingerprint || !entry) return '';
  const normalized = cacheClangdSettings(settings);
  let binary = { path: normalized.command || '' };
  try {
    const st = fs.statSync(settings.command);
    binary = { path: normalized.command, size: st.size, mtimeMs: st.mtimeMs };
  } catch (_) { /* 使用路径即可 */ }
  return crypto.createHash('sha1').update(JSON.stringify({
    version: 1,
    file: normFile(file),
    dependencies: unitFingerprint,
    arguments: entry.arguments,
    directory: entry.directory,
    targetDigest: targetDigest,
    revision: revision,
    clangd: normalized,
    binary: binary
  })).digest('hex');
}

/** 把稳定的影响面结果放入有限缓存并持久化到 .yt/run。扩展宿主调用。 */
function rememberImpactResult(root, key, result) {
  if (!key) return;
  const cache = rootMap(impactResultCacheByRoot, root);
  cache.delete(key);
  cache.set(key, result);
  trimMap(cache, IMPACT_CACHE_LIMIT);
  try { saveRootMap(root, 'impact-cache.json', cache); } catch (_) { /* 缓存写失败不影响检查 */ }
}

/** 生成同一文件、配置和 clangd 设置下的影响面诊断基线键，返回 SHA-1。扩展宿主调用。 */
function impactBaselineKey(file, config, settings) {
  return crypto.createHash('sha1').update(JSON.stringify({
    file: normFile(file),
    flavor: config.flavor,
    target: config.target,
    clangd: settings ? cacheClangdSettings(settings) : null
  })).digest('hex');
}

/** 按目录保存最近一次影响面诊断基线，限制数量避免长期占用内存。扩展宿主调用。 */
function rememberImpactBaseline(root, key, entries) {
  if (!key) return;
  const baseline = rootMap(impactBaselineByRoot, root);
  baseline.delete(key);
  baseline.set(key, entries);
  trimMap(baseline, IMPACT_BASELINE_LIMIT);
  try { saveRootMap(root, 'impact-baseline.json', baseline); } catch (_) { /* 基线写失败不影响本次结果 */ }
}

/** 给影响面完整结果补充诊断增量、后续调用参数和摘要/完整视图，返回给 Agent 的对象。扩展宿主调用。 */
function finishImpactResult(raw, args, options) {
  const opts = options || {};
  const diagnostics = raw.state === 'discovery-only' ? [] : impactDiagnosticEntries(raw);
  const key = opts.settings ? impactBaselineKey(opts.file, opts.config, opts.settings) : '';
  const baseline = key ? rootMap(impactBaselineByRoot, opts.root) : null;
  const previous = key && baseline.has(key) ? baseline.get(key) : null;
  const delta = raw.state === 'discovery-only'
    ? { available: false, reason: 'discovery-only' }
    : diagnosticDeltaView(previous, diagnostics, args, opts.root);
  const coverage = raw.coverage || {};
  const followup = makeImpactFollowup(opts.root, opts.file, opts.uniqueUnits, args, {
    coverageComplete: !!coverage.complete,
    truncated: !!coverage.truncated,
    discoveryComplete: !!(coverage.discovery && coverage.discovery.complete)
  });
  const viewed = impactView(raw, args, {
    root: opts.root,
    delta: delta,
    followup: followup,
    cached: !!opts.cached
  });
  if (key && opts.canStoreBaseline) rememberImpactBaseline(opts.root, key, diagnostics);
  return viewed;
}

/** 生成单文件诊断基线键，返回文件、配置版本和 clangd 设置的 SHA-1。扩展宿主调用。 */
function checkCppBaselineKey(file, revision, settings) {
  return crypto.createHash('sha1').update(JSON.stringify({
    file: normFile(file), revision: revision || '',
    clangd: settings ? cacheClangdSettings(settings) : null
  })).digest('hex');
}

/** 给 check_cpp 结果补充持久化基线增量，并按需只显示新增诊断。扩展宿主调用。 */
function finishCppResult(result, args, root, file, settings) {
  ensureImpactStores(root);
  const baseline = rootMap(checkCppBaselineByRoot, root);
  const revision = result && (result.checkedRevision || result.revision) || '';
  const key = checkCppBaselineKey(file, revision, settings);
  const previous = baseline.has(key) ? baseline.get(key) : null;
  const cleaned = dedupeDiagnosticNotes(result && result.diagnostics || []);
  const current = diagnosticEntriesFromList(cleaned, result && result.file || file, 'file');
  const delta = diagnosticDeltaView(previous, current, args, root);
  const detail = args && args.detail != null ? String(args.detail).trim().toLowerCase() : 'summary';
  const restrictNew = delta.available && detail !== 'full' && !(args && args.showAll);
  let onlyNewKeys = null;
  if (restrictNew) {
    const old = new Set((previous || []).map((item) => item.key));
    onlyNewKeys = new Set(current.filter((item) => !old.has(item.key)).map((item) => item.key));
  }
  const viewed = checkCppView(result, args, { delta: delta, onlyNewKeys: onlyNewKeys });
  if (result && result.verified) {
    baseline.set(key, current);
    trimMap(baseline, CHECK_CPP_BASELINE_LIMIT);
    try { saveRootMap(root, 'check-cpp-baseline.json', baseline); } catch (_) { /* 基线写失败不影响本次结果 */ }
  }
  viewed.baselineSource = previous ? 'saved' : 'none';
  return viewed;
}

/** 发现头文件可能影响的翻译单元，并用同一个 clangd 进程全部校验。只读工作区。 */
async function checkImpactTool(args, onProgress) {
  const action = String(args && args.action || 'file').trim();
  if (action === 'symbols') return symbolImpactTool(args);
  if (action !== 'file') throw new Error('action 必须是 file 或 symbols');
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能分析 C/C++ 源文件或头文件');
  const root = rootForFile(file);
  ensureImpactStores(root);
  const workspaceContext = buildCodeContext(root);
  const targetSource = readSource(file);
  if (!targetSource.exists) throw new Error('文件不存在: ' + file);
  const isHeader = !C_EXT_RE.test(file);
  const opts = { flavor: args && args.flavor, target: args && args.target };
  const discoverOnly = !!(args && args.checkDiagnostics === false);
  let config;
  try { config = resolveTargetConfiguration(root, opts); }
  catch (e) {
    return failedVerification('configuration-unavailable', String(e && e.message ? e.message : e), {
      configurationMode: 'virtual', writesWorkspace: false
    });
  }
  const byFile = entryMap(config.built.entries);
  let units;
  let discovery;
  let unitFingerprints = {};
  if (Array.isArray(args && args.translationUnits)) {
    units = args.translationUnits.map((item) => path.isAbsolute(String(item)) ? path.resolve(String(item)) : path.resolve(root, String(item)));
    discovery = { mode: 'explicit', complete: true, scannedFiles: units.length, unresolved: [], truncated: false };
  } else if (!isHeader) {
    units = [file];
    discovery = { mode: 'source', complete: true, scannedFiles: 1, unresolved: [], truncated: false };
  } else {
    const graph = affectedTranslationUnits(config.built.entries, file, {
      macrosForEntry: impactMacroResolver(root, config, opts),
      libraryDirs: require('./lists').loadWorkspaceLists().libraryDirNames,
      collectDependencies: !discoverOnly
    });
    unitFingerprints = graph.unitFingerprints || {};
    delete graph.unitFingerprints;
    discovery = Object.assign({ mode: 'static-include-graph' }, graph);
    units = discovery.translationUnits;
  }
  const defaultMaxUnits = discoverOnly ? 256 : 64;
  const maxUnits = Math.min(256, Math.max(1, Number(args && args.maxTranslationUnits) || defaultMaxUnits));
  const plan = selectImpactUnits(root, units, maxUnits, args && args.modules);
  const uniqueUnits = plan.candidates;
  const selected = plan.selected;
  const selection = plan.selection;
  const truncated = uniqueUnits.length > maxUnits;
  reportImpactProgress(onProgress, { phase: 'discovered', discoveredUnits: units.length,
    requestedUnits: uniqueUnits.length, selectedUnits: selected.length, truncated: truncated });
  const unchecked = [];
  const checkable = [];
  const sources = new Map();
  for (const unit of selected) {
    const entry = byFile.get(normFile(unit));
    const source = readSource(unit);
    if (!entry) { unchecked.push({ file: unit, reason: 'not-in-compile-commands' }); continue; }
    if (!source.exists) { unchecked.push({ file: unit, reason: 'source-missing' }); continue; }
    checkable.push({ file: unit, entry: entry, source: source });
    sources.set(normFile(unit), source);
  }
  const baseCoverageComplete = !truncated && !!discovery.complete && unchecked.length === 0 && checkable.length > 0;
  const configuration = {
    flavor: config.flavor, target: config.target, project: config.projectFile,
    virtual: config.virtual, compiler: config.compiler,
    unsupported: config.unsupported, ignored: config.ignored
  };
  if (!checkable.length) {
    return failedVerification('no-affected-translation-units', '没有找到可校验的受影响翻译单元', {
      configurationMode: 'virtual', writesWorkspace: false, configuration: configuration,
      coverage: { complete: false, discovery: discovery, unchecked: unchecked, truncated: truncated }
    });
  }
  if (discoverOnly) {
    const zero = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
    const raw = {
      schema: 1,
      verified: false,
      state: 'discovery-only',
      revision: workspaceContext.revision,
      configurationMode: 'virtual',
      writesWorkspace: false,
      file: file,
      fileDigest: targetSource.digest,
      configuration: configuration,
      coverage: {
        complete: baseCoverageComplete,
        discovery: discovery,
        truncated: truncated,
        selection: selection,
        requestedUnits: uniqueUnits.length,
        checkedUnits: 0,
        unchecked: unchecked
      },
      diagnostics: zero,
      units: checkable.map((item) => ({
        file: item.file, verified: false, state: 'not-checked', diagnostics: [],
        summary: Object.assign({}, zero), confirmed: false
      })),
      headerDiagnostics: [],
      headerChecks: [],
      headerVariantsTruncated: false,
      clangd: null,
      cached: false
    };
    reportImpactProgress(onProgress, { phase: 'complete', requestedUnits: uniqueUnits.length,
      checkedUnits: 0, cached: false });
    return finishImpactResult(raw, args, {
      root: root, file: file, config: config, settings: null,
      uniqueUnits: uniqueUnits, cached: false, canStoreBaseline: false
    });
  }
  const entries = checkable.map((item) => item.entry);
  let beforeSignature;
  try { beforeSignature = impactSignature(root, file, opts, entries); }
  catch (e) {
    return failedVerification('configuration-changed', String(e && e.message ? e.message : e), {
      configurationMode: 'virtual', writesWorkspace: false, configuration: configuration
    });
  }
  const settings = clangdSettings(root);
  const cacheKey = impactCacheKey(workspaceContext, file, targetSource.digest, beforeSignature, discovery, settings, selection);
  const cache = rootMap(impactResultCacheByRoot, root);
  if (cacheKey && cache.has(cacheKey)) {
    const hit = cache.get(cacheKey);
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    try { saveRootMap(root, 'impact-cache.json', cache); } catch (_) { /* 缓存热更新失败不影响命中 */ }
    reportImpactProgress(onProgress, { phase: 'complete', requestedUnits: uniqueUnits.length,
      checkedUnits: hit.coverage && hit.coverage.checkedUnits || 0, cached: true });
    return finishImpactResult(hit, args, {
      root: root, file: file, config: config, settings: settings,
      uniqueUnits: uniqueUnits, cached: true, canStoreBaseline: true
    });
  }
  const unitCache = rootMap(clangdUnitCacheByRoot, root);
  const unitCacheKeys = new Map();
  const cachedUnitResults = [];
  const pendingChecks = [];
  for (const item of checkable) {
    const fp = unitFingerprints[normFile(item.file)] || '';
    const cacheItemKey = clangdUnitCacheKey(item.file, fp, item.entry, targetSource.digest,
      workspaceContext.revision, settings);
    if (cacheItemKey) unitCacheKeys.set(normFile(item.file), cacheItemKey);
    if (cacheItemKey && unitCache.has(cacheItemKey)) {
      cachedUnitResults.push(Object.assign({}, unitCache.get(cacheItemKey), { file: item.file }));
    } else {
      pendingChecks.push(item);
    }
  }
  const timeoutMs = Math.min(120000, Math.max(1000, Number(args && args.timeoutMs) || 45000));
  const deadline = Date.now() + timeoutMs;
  let checked;
  const headerChecks = [];
  let headerVariantsTruncated = false;
  try {
    if (isHeader) {
      const unique = new Map();
      for (const item of checkable) {
        const sig = JSON.stringify(item.entry.arguments);
        if (!unique.has(sig)) unique.set(sig, { arguments: item.entry.arguments.slice(), directory: item.entry.directory });
      }
      const variants = Array.from(unique.values());
      headerVariantsTruncated = variants.length > 8;
      for (const variant of variants.slice(0, 8)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          headerChecks.push({
            state: 'timeout', confirmed: false, diagnostics: [],
            summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
          });
          break;
        }
        const headerCheck = await runClangdCheck({
          root: root, file: file, text: targetSource.text,
          command: settings.command, clangdArgs: settings.args, fallbackFlags: settings.fallbackFlags,
          compileCommands: [{ file: file, directory: variant.directory, arguments: variant.arguments }],
          timeoutMs: remaining
        });
        headerChecks.push(headerCheck);
        reportImpactProgress(onProgress, { phase: 'checking-header', headerVariantsDone: headerChecks.length,
          headerVariantsTotal: Math.min(8, variants.length) });
      }
    }
    reportImpactProgress(onProgress, { phase: 'checking', checkedUnits: cachedUnitResults.length,
      totalUnits: checkable.length, receivedUnits: cachedUnitResults.length });
    if (pendingChecks.length) {
      const fresh = await runClangdChecks({
        root: root, command: settings.command, clangdArgs: settings.args,
        fallbackFlags: settings.fallbackFlags,
        compileCommands: pendingChecks.map((item) => item.entry),
        documents: pendingChecks.map((item) => ({ file: item.file, text: item.source.text })),
        timeoutMs: Math.max(1000, deadline - Date.now()),
        onProgress: typeof onProgress === 'function' ? (item) => {
          reportImpactProgress(onProgress, { phase: 'checking',
            checkedUnits: cachedUnitResults.length + item.received,
            totalUnits: checkable.length,
            receivedUnits: cachedUnitResults.length + item.received,
            currentFile: item.file });
        } : null
      });
      const results = cachedUnitResults.concat(fresh.results || []);
      checked = {
        state: fresh.state, command: fresh.command,
        confirmed: !!fresh.confirmed && cachedUnitResults.every((item) => item.confirmed),
        results: results
      };
    } else {
      checked = {
        state: cachedUnitResults.every((item) => item.confirmed) ? 'complete' : 'unconfirmed',
        command: settings.command,
        confirmed: cachedUnitResults.every((item) => item.confirmed),
        results: cachedUnitResults
      };
    }
  } catch (e) {
    if (e && e.code === 'YT_JOB_CANCELLED') throw e;
    return failedVerification('clangd-unavailable', String(e && e.message ? e.message : e), {
      configurationMode: 'virtual', writesWorkspace: false, configuration: configuration
    });
  }
  const afterTarget = readSource(file);
  const targetChanged = afterTarget.digest !== targetSource.digest;
  let afterSignature = '';
  let currentConfig = null;
  try {
    currentConfig = resolveTargetConfiguration(root, opts);
    const currentMap = entryMap(currentConfig.built.entries);
    const currentEntries = checkable.map((item) => currentMap.get(normFile(item.file))).filter(Boolean);
    afterSignature = impactSignature(root, file, opts, currentEntries);
  } catch (_) { afterSignature = ''; }
  const configurationChanged = afterSignature !== beforeSignature;
  const resultMap = new Map((checked.results || []).map((item) => [normFile(item.file), item]));
  const total = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
  const unitResults = [];
  let sourceChanged = false;
  for (const item of checkable) {
    const result = resultMap.get(normFile(item.file));
    const after = readSource(item.file);
    const fileChanged = after.digest !== item.source.digest;
    if (fileChanged) sourceChanged = true;
    const unit = result || {
      file: item.file, state: 'timeout', confirmed: false, diagnostics: [],
      summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
    };
    const verified = !!unit.confirmed && !fileChanged && !targetChanged && !configurationChanged;
    addSummary(total, unit.summary);
    unitResults.push({
      file: item.file, verified: verified, state: fileChanged ? 'source-changed' : unit.state,
      diagnostics: unit.diagnostics || [], summary: unit.summary, confirmed: !!unit.confirmed
    });
  }
  const headerDiagnostics = [];
  const headerSeen = new Set();
  const stable = !targetChanged && !configurationChanged;
  const headerResults = [];
  for (let i = 0; i < headerChecks.length; i++) {
    const item = headerChecks[i];
    const verifiedHeader = !!item.confirmed && stable;
    const diagnostics = item.diagnostics || [];
    for (const diagnostic of diagnostics) {
      const key = [diagnostic.severity, diagnostic.line, diagnostic.column, diagnostic.code || '', diagnostic.message].join('|');
      if (headerSeen.has(key)) continue;
      headerSeen.add(key);
      headerDiagnostics.push(diagnostic);
      const bucket = diagnostic.severity === 'error' ? 'errors' : diagnostic.severity === 'warning' ? 'warnings'
        : diagnostic.severity === 'information' ? 'information' : diagnostic.severity === 'hint' ? 'hints' : 'unknown';
      total[bucket] += 1;
    }
    headerResults.push({ verified: verifiedHeader, state: item.state, confirmed: !!item.confirmed, diagnostics: diagnostics });
  }
  const headerCoverageComplete = !isHeader || (!headerVariantsTruncated && headerChecks.length > 0 && headerChecks.every((item) => item.confirmed));
  const coverageComplete = baseCoverageComplete && headerCoverageComplete;
  const allConfirmed = checked.confirmed && unitResults.every((item) => item.confirmed) && headerCoverageComplete;
  let state = 'clean';
  if (targetChanged || sourceChanged) state = 'source-changed';
  else if (configurationChanged) state = 'configuration-changed';
  else if (checked.state === 'timeout') state = 'timeout';
  else if (!allConfirmed) state = 'unconfirmed';
  else if (total.errors) state = 'errors';
  else if (!coverageComplete) state = 'impact-incomplete';
  const verified = allConfirmed && !targetChanged && !sourceChanged && !configurationChanged && coverageComplete;
  const raw = {
    schema: 1,
    verified: verified,
    state: state,
    revision: workspaceContext.revision,
    configurationMode: 'virtual',
    writesWorkspace: false,
    file: file,
    fileDigest: targetSource.digest,
    configuration: configuration,
    coverage: {
      complete: coverageComplete, discovery: discovery, truncated: truncated,
      selection: selection,
      requestedUnits: uniqueUnits.length, checkedUnits: checkable.length, unchecked: unchecked,
      unitCache: { hits: cachedUnitResults.length, missed: pendingChecks.length }
    },
    diagnostics: total,
    units: unitResults,
    headerDiagnostics: headerDiagnostics,
    headerChecks: headerResults,
    headerVariantsTruncated: headerVariantsTruncated,
    clangd: { command: checked.command, state: checked.state, confirmed: !!checked.confirmed },
    cached: false
  };
  const canStoreBaseline = stable && allConfirmed;
  if (cacheKey && canStoreBaseline) rememberImpactResult(root, cacheKey, raw);
  if (canStoreBaseline && pendingChecks.length) {
    let changed = false;
    for (const item of pendingChecks) {
      const key = unitCacheKeys.get(normFile(item.file));
      const result = resultMap.get(normFile(item.file));
      if (!key || !result || !result.confirmed) continue;
      unitCache.set(key, Object.assign({}, result, { file: item.file }));
      changed = true;
    }
    if (changed) {
      trimMap(unitCache, CLANGD_UNIT_CACHE_LIMIT);
      try { saveRootMap(root, 'clangd-unit-cache.json', unitCache); } catch (_) { /* 单元缓存写失败不影响结果 */ }
    }
  }
  reportImpactProgress(onProgress, { phase: 'complete', requestedUnits: uniqueUnits.length,
    checkedUnits: checkable.length, cached: false });
  return finishImpactResult(raw, args, {
    root: root, file: file, config: config, settings: settings,
    uniqueUnits: uniqueUnits, cached: false, canStoreBaseline: canStoreBaseline
  });
}

/** 向后台任务报告影响面进度；取消错误继续抛出，其他进度回调错误忽略。扩展宿主调用。 */
function reportImpactProgress(onProgress, progress) {
  if (typeof onProgress !== 'function') return;
  try { onProgress(progress); }
  catch (e) {
    if (e && e.code === 'YT_JOB_CANCELLED') throw e;
  }
}

/** 启动后台影响面检查并立即返回任务号。扩展宿主调用。 */
function startImpactJob(args) {
  const input = Object.assign({}, args || {});
  delete input.background;
  const root = activeRoot();
  return jobs.startJob('impact', async (progress, control) => {
    const result = await checkImpactTool(input, (item) => {
      control.throwIfCancelled();
      progress(item);
    });
    control.throwIfCancelled();
    return result;
  }, { root: root, extension: 'yt-code' });
}

/** 执行 yt-code 自己的后台任务 status、cancel、list，并默认压缩完整结果。扩展宿主调用。 */
function jobActionTool(args, rootOverride) {
  const root = rootOverride || activeRoot();
  return agentJobTools.jobAction(args, root, { extension: 'yt-code', toolName: 'yt_job' });
}

/** 用 clangd 查询定义、引用、头文件链接和调用层次，返回结构化位置。扩展宿主调用。 */
async function symbolContextTool(args) {
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能查询 C/C++ 源文件或头文件');
  const root = rootForFile(file);
  const source = readSource(file);
  if (!source.exists) throw new Error('文件不存在: ' + file);
  const line = lineArg(args && args.line, 'line');
  const column = args && args.column != null ? lineArg(args.column, 'column') : 1;
  const lineCount = source.text.split(/\r?\n/).length;
  if (line > lineCount) throw new Error('line 超出文件行数 ' + lineCount);
  const validActions = ['definition', 'references', 'callHierarchy', 'headers'];
  let actions = args && args.actions != null ? args.actions : validActions;
  if (!Array.isArray(actions)) throw new Error('actions 必须是字符串数组');
  actions = Array.from(new Set(actions.map((item) => String(item || '').trim())))
    .filter((item) => validActions.includes(item));
  if (!actions.length) actions = validActions.slice();
  const context = buildCodeContext(root);
  const variantOpts = { flavor: args && args.flavor, target: args && args.target };
  const variant = buildVariantContext(root, file, variantOpts);
  const entry = variant.entry || {
    file: file, directory: variant.mdk,
    arguments: compileArguments(variant.targetFlags, variant.mdk)
  };
  const settings = clangdSettings(root);
  try {
    const nav = await runClangdNavigation({
      root: root, file: file, text: source.text, line: line, column: column,
      actions: actions, command: settings.command, clangdArgs: settings.args,
      fallbackFlags: settings.fallbackFlags, compileCommands: [entry],
      timeoutMs: args && args.timeoutMs
    });
    return {
      schema: 1,
      readOnly: true,
      verified: true,
      state: 'complete',
      revision: context.revision,
      file: file,
      position: { line: line, column: column },
      configuration: {
        flavor: variant.flavor, target: variant.target, project: variant.projectFile,
        virtual: variant.virtual, fileCoverage: variant.fileCoverage
      },
      actions: actions,
      results: nav.results,
      clangd: { command: nav.command, state: nav.state, confirmed: nav.confirmed }
    };
  } catch (e) {
    return {
      schema: 1, readOnly: true, verified: false, state: 'clangd-unavailable',
      revision: context.revision, file: file, position: { line: line, column: column },
      actions: actions, error: String(e && e.message ? e.message : e)
    };
  }
}

/** 解码 Git quotePath 使用的双引号和八进制路径，返回普通文件路径。 */
function unquoteGitPath(raw) {
  if (!(raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const text = raw.slice(1, -1);
  const bytes = [];
  const escapes = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '\\': 92, '"': 34 };
  for (let i = 0; i < text.length;) {
    if (text[i] !== '\\') {
      const char = String.fromCodePoint(text.codePointAt(i));
      bytes.push.apply(bytes, Buffer.from(char, 'utf8'));
      i += char.length;
      continue;
    }
    const next = text[i + 1] || '';
    const octal = next >= '0' && next <= '7' ? text.slice(i + 1).match(/^[0-7]{1,3}/)[0] : '';
    if (octal) {
      bytes.push(parseInt(octal, 8));
      i += 1 + octal.length;
    } else {
      bytes.push(Object.prototype.hasOwnProperty.call(escapes, next) ? escapes[next] : next.charCodeAt(0));
      i += next ? 2 : 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** 从调用方提供的统一 diff 提取改动文件和新文件行号，不执行 Git。 */
function unifiedDiffChanges(root, diffText, maxFiles) {
  const out = [];
  const blocks = String(diffText || '').split(/(?=^diff --git )/m).filter((item) => item.trim());
  for (const block of blocks) {
    const plus = block.match(/^\+\+\+\s+(.+)$/m);
    if (!plus) continue;
    let raw = plus[1].trim().split('\t')[0];
    raw = unquoteGitPath(raw);
    if (raw === '/dev/null') continue;
    raw = raw.replace(/^b\//, '').replace(/\\/g, '/');
    const abs = path.resolve(root, raw);
    const rel = path.relative(path.resolve(root), abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel) || !C_LIKE_RE.test(rel)) continue;
    const source = readSource(abs);
    if (!source.exists) continue;
    const lines = parseDiffChangedLines(block, source.text.split(/\r?\n/).length);
    if (lines.length) out.push({ file: abs, relative: rel, lines: lines });
    if (out.length >= maxFiles) break;
  }
  return out;
}

/** 把显式 changes 参数整理成文件绝对路径和去重行号，返回矩阵输入。 */
function explicitBranchChanges(root, changes) {
  const out = [];
  for (const item of changes || []) {
    if (!item || !item.file) throw new Error('changes 每项都需要 file');
    const abs = path.resolve(root, String(item.file));
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) throw new Error('文件不在当前工程内: ' + item.file);
    const source = readSource(abs);
    if (!source.exists) throw new Error('文件不存在: ' + item.file);
    const lineCount = source.text.split(/\r?\n/).length;
    const lines = [];
    for (const value of item.lines || []) {
      const line = Number(value);
      if (!Number.isInteger(line) || line < 1 || line > lineCount) {
        throw new Error('非法行号 ' + value + ': ' + item.file);
      }
      lines.push(line);
    }
    for (const range of item.ranges || []) {
      const start = Number(range && range.startLine);
      const end = Number(range && range.endLine);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lineCount) {
        throw new Error('非法行范围: ' + item.file);
      }
      for (let line = start; line <= end; line++) lines.push(line);
    }
    if (!lines.length && !(item.lines && item.lines.length) && !(item.ranges && item.ranges.length)) {
      for (let line = 1; line <= lineCount; line++) lines.push(line);
    }
    out.push({ file: abs, relative: rel, lines: Array.from(new Set(lines)).sort((a, b) => a - b) });
  }
  return out;
}

/** 取得调用方提供的改动集，优先 changes，其次统一 diff；不读取 Git 工作区。 */
function explicitImpactChanges(root, args, limit) {
  const input = args || {};
  const maxFiles = Math.max(1, Math.min(100, Number(limit) || 6));
  if (Array.isArray(input.changes) && input.changes.length) {
    return explicitBranchChanges(root, input.changes).slice(0, maxFiles);
  }
  if (typeof input.diff === 'string' && input.diff.trim()) {
    return unifiedDiffChanges(root, input.diff, maxFiles);
  }
  throw new Error('changes 或 diff 不能为空；yt-code 不读取 Git 工作区');
}

/** 根据显式改动行定位变化函数，并用 clangd 查询引用、调用者和受影响文件。扩展宿主调用。 */
async function symbolImpactTool(args) {
  const root = activeRoot();
  const opts = { flavor: args && args.flavor, target: args && args.target };
  const maxFiles = Math.max(1, Math.min(20, Number(args && args.maxFiles) || 6));
  const maxFunctions = Math.max(1, Math.min(32, Number(args && args.maxFunctions) || 8));
  const changed = explicitImpactChanges(root, args, maxFiles);
  const settings = clangdSettings(root);
  const functions = [];
  const errors = [];
  let truncated = false;
  for (const fileInfo of changed) {
    let variant;
    try { variant = buildVariantContext(root, fileInfo.file, opts); }
    catch (e) { errors.push({ file: fileInfo.relative, error: String(e && e.message ? e.message : e) }); continue; }
    const entry = variant.entry || {
      file: fileInfo.file, directory: variant.mdk,
      arguments: compileArguments(variant.targetFlags, variant.mdk)
    };
    let symbolsNav;
    try {
      symbolsNav = await runClangdNavigation({
        root: root, file: fileInfo.file, text: readSource(fileInfo.file).text,
        line: 1, column: 1, actions: ['symbols'], command: settings.command,
        clangdArgs: settings.args, fallbackFlags: settings.fallbackFlags,
        compileCommands: [entry], timeoutMs: args && args.timeoutMs
      });
    } catch (e) {
      errors.push({ file: fileInfo.relative, error: String(e && e.message ? e.message : e) });
      continue;
    }
    const matched = functionsForChangedLines(
      symbolsNav.results && symbolsNav.results.symbols && symbolsNav.results.symbols.items || [],
      fileInfo.lines
    );
    if (functions.length + matched.length > maxFunctions) truncated = true;
    for (const item of matched.slice(0, Math.max(0, maxFunctions - functions.length))) {
      try {
        const nav = await runClangdNavigation({
          root: root, file: fileInfo.file, text: readSource(fileInfo.file).text,
          line: item.symbol.selectionLine || item.symbol.line,
          column: item.symbol.selectionColumn || item.symbol.column,
          actions: ['definition', 'references', 'callHierarchy'], command: settings.command,
          clangdArgs: settings.args, fallbackFlags: settings.fallbackFlags,
          compileCommands: [entry], timeoutMs: args && args.timeoutMs
        });
        const result = nav.results || {};
        const references = (result.references && result.references.items || []).map((ref) => Object.assign({}, ref, {
          file: displayRelative(root, ref.file)
        }));
        const hierarchy = result.callHierarchy || {};
        const incoming = (hierarchy.incoming || []).map((call) => Object.assign({}, call, {
          file: displayRelative(root, call.file)
        }));
        const outgoing = (hierarchy.outgoing || []).map((call) => Object.assign({}, call, {
          file: displayRelative(root, call.file)
        }));
        functions.push({
          file: fileInfo.relative, name: item.symbol.name, kind: item.symbol.kind,
          line: item.symbol.line, column: item.symbol.column, changedLines: item.changedLines,
          references: { count: references.length, items: references.slice(0, 100), truncated: references.length > 100 },
          callers: { incoming: incoming.slice(0, 100), outgoing: outgoing.slice(0, 100) },
          affectedFiles: symbolAffectedFiles(references, incoming, outgoing)
        });
      } catch (e) {
        errors.push({ file: fileInfo.relative, function: item.symbol.name,
          error: String(e && e.message ? e.message : e) });
      }
    }
  }
  const affected = new Set();
  for (const fn of functions) for (const file of fn.affectedFiles) affected.add(file);
  return {
    schema: 1,
    readOnly: true,
    root: root,
    changedFiles: changed.map((item) => ({ file: item.relative, changedLines: item.lines.length })),
    functions: functions,
    summary: {
      changedFiles: changed.length,
      functions: functions.length,
      affectedFiles: affected.size,
      errors: errors.length
    },
    affectedFiles: Array.from(affected).sort(),
    truncated: truncated,
    errors: errors
  };
}

/** 把绝对路径转成工程内相对路径，返回展示用文本。扩展宿主调用。 */
function displayRelative(root, file) {
  const abs = path.resolve(String(file || ''));
  const rel = path.relative(path.resolve(root), abs).replace(/\\/g, '/');
  return rel && !rel.startsWith('../') ? rel : String(file || '').replace(/\\/g, '/');
}

/** 模拟修改一个 yt_version 宏，扫描条件分支变化并返回影响文件和行。扩展宿主调用。 */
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
  return Object.assign({
    schema: 1,
    readOnly: true,
    macro: macro,
    oldValue: Object.prototype.hasOwnProperty.call(oldMacros, macro) ? oldMacros[macro] : null,
    newValue: value,
    configuration: {
      flavor: config.flavor, target: config.target, project: config.projectFile,
      virtual: config.virtual, ytVersion: ytFile
    }
  }, scan);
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
  return Object.assign({
    revision: context.revision,
    configuration: briefConfig(context),
    scenarioSource: resolved.source
  }, result);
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
  return Object.assign({
    revision: context.revision,
    configuration: briefConfig(context),
    scenarioSource: resolved.source
  }, result);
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
  return Object.assign({
    revision: context.revision,
    configuration: briefConfig(context)
  }, result);
}

/** 读取落盘报告索引或指定数组字段的一页内容。扩展宿主调用。 */
function reportGetTool(args) {
  return readReportSlice(activeRoot(), args || {});
}

/** 生成并保存紧凑的会话交接摘要，返回路径和小结果。扩展宿主调用。 */
function contextBriefTool(args) {
  const input = args || {};
  const root = activeRoot();
  const context = buildCodeContext(root);
  const changed = Array.isArray(input.changes) || typeof input.diff === 'string'
    ? explicitImpactChanges(root, input, 20).map((item) => ({ relative: item.relative, lines: item.lines }))
    : [];
  let settings = {};
  try { settings = loadShared('yt_settings').load(root) || {}; } catch (_) { settings = {}; }
  const scenarios = settings.code && settings.code.branchMatrix &&
    Array.isArray(settings.code.branchMatrix.scenarios) ?
    settings.code.branchMatrix.scenarios : [];
  const recent = listReports(root, { limit: 8 });
  let reports = recent;
  if (Array.isArray(input.reportIds) && input.reportIds.length) {
    reports = input.reportIds.slice(0, 20).map((id) => {
      const record = readReport(root, id);
      return {
        id: record.id,
        tool: record.tool,
        createdAt: record.createdAt,
        bytes: record.bytes,
        path: record.path
      };
    });
  }
  const generatedAt = new Date().toISOString();
  const markdown = buildContextMarkdown({
    root: root,
    generatedAt: generatedAt,
    project: {
      flavor: context.configuration.flavor,
      target: context.configuration.target,
      compileCurrent: context.compileCommands.current,
      entries: context.compileCommands.entries
    },
    changes: changed,
    scenarios: scenarios,
    notes: Array.isArray(input.notes) ? input.notes : [],
    reports: reports
  });
  const saved = saveContextBrief(root, markdown);
  const result = {
    schema: 1,
    root: root,
    saved: true,
    path: saved.path,
    bytes: saved.bytes,
    generatedAt: generatedAt,
    summary: {
      notes: Array.isArray(input.notes) ? input.notes.length : 0,
      changes: changed.length,
      scenarios: scenarios.length,
      reports: reports.length
    }
  };
  if (input.includeMarkdown !== false) result.markdown = markdown;
  return result;
}

/** 生成 FreeRTOS 任务、中断、共享状态访问和保护区间静态地图。扩展宿主调用。 */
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
  return Object.assign({
    revision: context.revision,
    configuration: briefConfig(context)
  }, result);
}

/** 扫描组件间 include 方向和分层违规，返回带当前代码 revision 的只读结果。扩展宿主调用。 */
function componentBoundaryTool(args) {
  const input = args || {};
  const root = activeRoot();
  const context = buildCodeContext(root);
  return Object.assign({
    revision: context.revision,
    configuration: briefConfig(context)
  }, buildComponentBoundary(root, {
    files: input.files,
    from: input.from,
    to: input.to,
    maxViolations: input.maxViolations || 20
  }));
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
async function refreshCompileCommandsTool() {
  const root = activeRoot();
  const refreshed = await requestCompileCommands(root, { log: () => { } });
  const context = await buildCodeContextAsync(root);
  return {
    schema: 1,
    refreshed: true,
    revision: context.revision,
    configuration: briefConfig(context),
    compileCommands: {
      path: context.compileCommands.path,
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
