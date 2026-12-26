'use strict';

/** ??????clangd ????????????? agent_tools ?????????? */
function createImpactTools(deps) {
  const { fs, path, crypto, loadShared, recordPerf, startTimer, elapsedMs, buildCodeContext, runClangdChecks,
    buildVariantContext, resolveTargetConfiguration, affectedTranslationUnits, includeDirs, normFile,
    checkCppView, dedupeDiagnosticNotes, diagnosticEntriesFromList, diagnosticDeltaView,
    impactDiagnosticEntries, makeImpactFollowup, impactView, loadRootMap, saveRootMap,
    selectImpactUnits, jobs, agentJobTools, activeRoot, resolveFileArg, lineArg, briefConfig,
    clangdSettings, C_EXT_RE, C_LIKE_RE } = deps;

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

  return { finishCppResult, checkImpactTool, startImpactJob, jobActionTool };
}

module.exports = { createImpactTools };
