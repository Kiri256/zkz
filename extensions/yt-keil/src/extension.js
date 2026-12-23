'use strict';

const vscode = require('vscode');
const path = require('path');
const loadShared = require('./load_shared');
const jobs = loadShared('agent_jobs');
const workspaceModel = loadShared('workspace_model');
const { resolvePair } = loadShared('pair');
const statusBar = require('./status_bar');
const { DEBUG_TOOLS, createDebugController } = require('./debug_mcp');

let debugController = null;

function setPaired() {
  let ok = false;
  try {
    resolvePair();
    ok = true;
  } catch (_) { /* unpaired */ }
  void vscode.commands.executeCommand('setContext', 'ytKeil.paired', ok);
  return ok;
}

function ensureSettings() {
  try { loadShared('yt_settings').ensure(resolvePair().root); } catch (_) { /* unpaired */ }
}

const KEIL_TOOLS = [
  {
    name: 'yt_keil_status',
    description: '只读返回机型、Target、工程、操作锁、上次构建、源码变化计数和 HEX/AXF 状态摘要。detail=full 返回完整变化文件、诊断和依赖列表。默认不做 J-Link 探测；includeFlash=true 才执行调试器探测和烧录预检。',
    inputSchema: { type: 'object', properties: {
      includeFlash: { type: 'boolean', description: '默认 false；true 时额外探测 J-Link 调试器并计算 flash.ready' },
      detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回完整列表和诊断' }
    } }
  },
  {
    name: 'yt_build',
    description: '按当前机型增量编译，返回 JSON：成败、当前输入是否变化、结构化诊断、新增/原有/消失项、产物和下次建议。传 files 或 overrides 时改用真实 ARMCC 编译单文件或子集，overrides 只在系统临时预包含头中覆盖 yt_version.h，不生成固件、不改构建状态。background=true 时立即返回 jobId。输入和产物未变化时直接复用上次成功结果并返回 skipped=up-to-date；force=true 可强制调用 Keil。不烧录。',
    inputSchema: { type: 'object', properties: {
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 },
      force: { type: 'boolean', description: '源码、配置和产物未变化时仍实际调用 Keil 编译' },
      file: { type: 'string', description: '用真实 ARMCC 直编单个 C 源文件；相对路径按 Keil 工程目录解析' },
      files: { type: 'array', items: { type: 'string' }, description: '用真实 ARMCC 直编的 C 源文件；相对路径按 Keil 工程目录解析，省略时覆盖该 Target 全部 C 源文件' },
      overrides: {
        type: 'object', description: '只在本次 ARMCC 编译的临时预包含头中覆盖 yt_version.h 首个定义；不改磁盘版本头',
        additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] }
      },
      allowPreincludeRisk: { type: 'boolean', description: '版本头内部条件依赖提前预包含时尚不可知的普通宏时，明确允许继续；默认拒绝并返回 preinclude-risk' },
      background: { type: 'boolean', description: 'true 时立即返回 jobId，用 yt_job action=status 查询进度和结果' },
      includeLog: { type: 'boolean', description: '默认 false，不返回编译日志；true 时附带 logTail' }
    } }
  },
  {
    name: 'yt_rebuild',
    description: '按当前机型重新编译，返回与增量构建相同的结构化结果。background=true 时立即返回 jobId。构建超时会终止并返回结果。不烧录。',
    inputSchema: { type: 'object', properties: {
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 },
      background: { type: 'boolean', description: 'true 时立即返回 jobId，用 yt_job action=status 查询进度和结果' },
      includeLog: { type: 'boolean', description: '默认 false，不返回编译日志；true 时附带 logTail' }
    } }
  },
  {
    name: 'yt_build_plan',
    description: '只读分析相对上次构建的变化文件，映射源文件和头文件影响的翻译单元，返回是否需要构建、估算耗时、置信度和后续动作。',
    inputSchema: { type: 'object', properties: {
      maxHeaders: { type: 'integer', minimum: 1, maximum: 16, description: '最多分析多少个变化头文件，默认 6' }
    } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  },
  {
    name: 'yt_flash',
    description: '烧录当前机型应用 HEX。默认拒绝不是当前源码和配置对应的成功构建产物。F429 只烧应用区，不整片擦除；调试占用时先断开。allowStale=true 才允许烧旧产物。',
    inputSchema: { type: 'object', properties: {
      allowStale: { type: 'boolean', description: '明确允许来源或时效检查不通过时继续烧录' }
    } }
  }
].concat(DEBUG_TOOLS);

// 把内部机型写成 F429 或 H750。返回显示名。扩展宿主调用。
function flavorMark(flavor) {
  return flavor === 'h750' ? 'H750' : 'F429';
}

/** 压缩 Keil 状态，默认隐藏变化文件、诊断和依赖明细；detail=full 保留完整结构。 */
function keilStatusView(full, args) {
  if (String(args && args.detail || '').toLowerCase() === 'full') return full;
  const artifact = (item) => item ? { exists: !!item.exists, size: item.size || 0, digest: item.digest || '' } : null;
  const dependencies = full.dependencies ? {
    schema: full.dependencies.schema, capturedAt: full.dependencies.capturedAt,
    tool: full.dependencies.tool, product: full.dependencies.product,
    configuration: full.dependencies.configuration, inputDigest: full.dependencies.inputDigest,
    fileCount: full.dependencies.fileCount,
    submodules: (full.dependencies.submodules || []).map((item) => ({
      path: item.path, gitlink: item.gitlink, head: item.head, branch: item.branch,
      initialized: item.initialized, dirty: item.dirty, state: item.state
    })),
    changedComponents: full.dependencies.changedComponents || [],
    products: full.dependencies.products || [], build: full.dependencies.build
  } : null;
  return {
    schema: full.schema, flavor: full.flavor, label: full.label, target: full.target,
    project: full.project, projectExists: full.projectExists, native: full.native,
    busy: full.busy, operation: full.operation, needsBuild: full.needsBuild,
    input: {
      digest: full.input.digest, fileCount: full.input.fileCount, overflow: full.input.overflow,
      changeCount: (full.input.changesSinceBuild || []).length,
      changesTruncated: full.input.inputChangesTruncated,
      ignoredRemovedCount: full.input.ignoredRemovedCount
    },
    lastBuild: full.lastBuild ? {
      status: full.lastBuild.status, action: full.lastBuild.action, success: full.lastBuild.success,
      verified: full.lastBuild.verified, exitCode: full.lastBuild.exitCode, startedAt: full.lastBuild.startedAt,
      finishedAt: full.lastBuild.finishedAt, durationMs: full.lastBuild.durationMs,
      summary: full.lastBuild.summary, delta: full.lastBuild.delta,
      recommendedAction: full.lastBuild.recommendedAction, error: full.lastBuild.error
    } : null,
    dependencies: dependencies,
    artifacts: full.artifacts ? { hex: artifact(full.artifacts.hex), axf: artifact(full.artifacts.axf) } : null,
    flash: full.flash ? {
      fresh: full.flash.fresh, reasons: full.flash.reasons, checked: full.flash.checked,
      ready: full.flash.ready, rangeValid: full.flash.rangeValid, error: full.flash.error
    } : null
  };
}

// 判断共享工程锁是否有仍存活的持有者。扩展宿主调用。
function operationBusy(root) {
  const lock = loadShared('project_operation').readOperation(root);
  const pid = lock.owner && Number(lock.owner.pid);
  let ownerAlive = false;
  if (pid) {
    try { process.kill(pid, 0); ownerAlive = true; }
    catch (e) { ownerAlive = !!(e && e.code === 'EPERM'); }
  }
  return !!(lock.busy && ownerAlive);
}

// 返回当前工程、操作锁、上次构建、产物和烧录预检状态。扩展宿主调用。
async function keilStatusText(args, sharedWorkspace) {
  const includeFlash = !!(args && args.includeFlash);
  const pair = loadShared('pair').resolvePair();
  const flavor = require('./keil_layout').resolveKeilLayout(pair.root).flavor;
  const mark = flavorMark(flavor);
  const layout = require('./keil_layout').resolveKeilLayout(pair.root);
  const nativeOn = await loadShared('native_installed').isNativeInstalledAsync(pair.root);
  const syncReady = nativeOn ? await require('./keil').nativeSyncCommandReady() : false;
  const buildState = require('./build_state');
  const lock = loadShared('project_operation').readOperation(pair.root);
  const busy = operationBusy(pair.root);
  const pre = await buildState.buildPreflightAsync(pair.root, layout, nativeOn, sharedWorkspace);
  const removalScope = pre.inputChanges.some((item) => item && item.change === 'removed')
    ? await targetInputScope(layout) : null;
  const classified = buildState.classifyBuildChanges(pre, removalScope);
  let saved = pre.state;
  if (saved && saved.status === 'running' && !busy) saved = Object.assign({}, saved, { status: 'interrupted' });
  const flashInfo = {
    fresh: !classified.required, reasons: classified.reasons.slice(), rangeValid: null,
    debuggerActive: null, debuggerKnown: false, error: null
  };
  if (includeFlash && pre.artifacts.hex.exists) {
    try {
      const flash = require('./keil_flash');
      const tool = flash.getJLinkFlashTool(pair.root, layout.flavor);
      if (layout.flavor === 'f429') flash.assertF429HexSkipsBoot(pre.artifacts.hex.path, () => { });
      else flash.assertH750HexQspiOnly(pre.artifacts.hex.path, () => { }, tool);
      flashInfo.rangeValid = true;
      const debuggers = await flash.findJLinkGdbServers(tool.exe);
      flashInfo.debuggerActive = debuggers.length > 0;
      flashInfo.debuggerKnown = !debuggers.unknown;
    } catch (e) {
      flashInfo.error = String(e && e.message ? e.message : e);
      if (flashInfo.rangeValid == null) flashInfo.rangeValid = false;
    }
  }
  const lastBuild = saved ? {
    status: saved.status, action: saved.action || '', success: saved.status === 'success',
    verified: !!(saved.result && saved.result.verified),
    startedAt: saved.startedAt || '', finishedAt: saved.finishedAt || '', durationMs: saved.durationMs || null,
    exitCode: saved.result ? saved.result.exitCode : null,
    summary: saved.result ? saved.result.summary : { errors: 0, warnings: 0 },
    delta: saved.result ? saved.result.deltaSummary : null,
    diagnostics: saved.result ? saved.result.diagnostics : [],
    recommendedAction: saved.recommendedAction || null,
    error: saved.error || null,
    artifacts: saved.artifacts || null
  } : null;
  const full = {
    schema: 1,
    flavor: layout.flavor, label: mark, target: layout.defaultTarget,
    project: layout.projectFile, projectExists: require('fs').existsSync(layout.projectFile),
    native: { enabled: nativeOn, syncReady: syncReady, syncBeforeBuild: nativeOn && syncReady,
      issue: nativeOn && !syncReady ? '未安装 yt-native，无法同步编烧树' : null },
    busy: busy, operation: busy ? {
      purpose: lock.owner.purpose || '', pid: lock.owner.pid || null, startedAt: lock.owner.startedAt || ''
    } : null,
    needsBuild: classified.required,
    input: { digest: pre.currentInput.digest, fileCount: pre.currentInput.fileCount, overflow: pre.currentInput.overflow,
      changesSinceBuild: pre.inputChanges, inputChangesTruncated: pre.inputChangesTruncated,
      ignoredRemovedCount: classified.irrelevantRemoved.length },
    lastBuild: lastBuild,
    dependencies: buildState.dependencyReport(pair.root, {
      state: saved, input: pre.currentInput, layout: layout, flavor: layout.flavor,
      target: layout.defaultTarget, nativeOn: nativeOn
    }),
    artifacts: pre.artifacts,
    flash: Object.assign(flashInfo, {
      checked: includeFlash,
      ready: includeFlash
        ? (!classified.required && flashInfo.rangeValid === true && flashInfo.debuggerKnown === true && flashInfo.debuggerActive === false)
        : null
    })
  };
  return JSON.stringify(keilStatusView(full, args));
}

// 把机型改成参数指定的 F429 或 H750。返回切换后的机型。扩展宿主调用。
async function switchToFlavor(args) {
  const raw = args && args.flavor;
  const want = String(raw || '').trim().toLowerCase();
  if (want !== 'f429' && want !== 'h750') throw new Error('机型只能是 F429 或 H750');
  const root = loadShared('pair').resolvePair().root;
  const lease = await loadShared('project_operation').acquireProjectOperation(root, {
    purpose: 'yt-keil:switch-flavor',
    timeoutMs: Number(require('./keil_config').getNumber(root, 'buildTimeoutMs', 600000)) || 600000
  });
  try {
    const flavor = loadShared('yt_settings').selectFlavor(root, want);
    require('./status_bar').refresh();
    const mark = flavorMark(flavor);
    void loadShared('notice').showNotice('已切换到 ' + mark);
    return '机型 ' + mark;
  } finally {
    lease.release();
  }
}

/** 编译或重建并返回持久化结果、输入变化、诊断增量和产物；超时或锁冲突也返回 JSON。 */
async function runAgentBuildResult(action, args, onProgress, control) {
  const reportProgress = (progress) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(progress); } catch (_) { /* 进度回调失败不影响构建 */ }
  };
  reportProgress({ phase: 'checking', action: action });
  if (control) control.throwIfCancelled();
  const armccRequested = action === 'build' && args
    && (inputHasFiles(args.files) || inputHasFiles(args.file) || inputHasOverrides(args.overrides));
  if (armccRequested) {
    reportProgress({ phase: 'armcc-checking', files: Array.isArray(args.files) ? args.files.length : (args.file || args.files ? 1 : null) });
    const result = await require('./armcc_check').runArmccCheck(resolvePair().root, args, { control: control });
    if (control) control.throwIfCancelled();
    reportProgress({ phase: 'complete', state: result.state });
    return result;
  }
  const lines = [];
  let code = null;
  let failure = null;
  const requestStarted = Date.now();
  const initialPair = resolvePair();
  const initialLayout = require('./keil_layout').resolveKeilLayout(initialPair.root);
  const initialNative = loadShared('native_installed').isNativeInstalled(initialPair.root);
  const initialState = require('./build_state');
  const pre = initialState.buildPreflight(initialPair.root, initialLayout, initialNative);
  const busy = operationBusy(initialPair.root);
  const removalScope = !busy && action === 'build' && pre.inputChanges.some((item) => item && item.change === 'removed')
    ? await targetInputScope(initialLayout) : null;
  const checkedPre = removalScope
    ? initialState.buildPreflight(initialPair.root, initialLayout, initialNative) : pre;
  const skipReason = checkedPre.currentInput.digest !== pre.currentInput.digest ? ''
    : initialState.reuseBuildReason(action, args, pre, busy, removalScope);
  if (skipReason) {
    reportProgress({ phase: 'checking', fastPath: true, skipped: skipReason });
    const saved = pre.state;
    const result = saved.result;
    return {
      schema: 1, action: action, status: 'success', success: true, compileSuccess: true, verified: true,
      exitCode: 0, flavor: saved.flavor, target: saved.target,
      startedAt: saved.startedAt || null, finishedAt: saved.finishedAt || null, durationMs: saved.durationMs || null,
      requestDurationMs: Date.now() - requestStarted, skipped: skipReason,
      summary: result.summary || { errors: 0, warnings: 0 },
      diagnostics: result.diagnostics || [],
      delta: result.delta || { new: [], preexisting: [], resolved: [], summary: { new: 0, preexisting: 0, resolved: 0 } },
      input: { digest: saved.input && saved.input.digest || '', reasons: result.inputReasons || [],
        changes: result.inputChanges || [] },
      artifacts: saved.artifacts || null,
      recommendedAction: saved.recommendedAction || 'none',
      error: null, logTail: []
    };
  }
  try {
    const token = control ? {
      get isCancellationRequested() { return control.isCancelRequested(); },
      onCancellationRequested(listener) { return control.onCancel(listener); }
    } : {
      isCancellationRequested: false, onCancellationRequested() { return { dispose() { } }; }
    };
    code = await require('./keil').runKeilAction(action, {
      log: (msg) => {
        if (!msg) return;
        const text = String(msg);
        lines.push(text);
        let phase = '';
        if (/同步编烧树|native:/i.test(text)) phase = 'syncing';
        else if (/重新编译|编译|链接|生成|Building|Linking/i.test(text)) phase = action === 'rebuild' ? 'rebuilding' : 'compiling';
        if (phase) reportProgress({ phase: phase, lastMessage: text.slice(0, 200) });
      },
      token: token,
      cancel() { }, progress: null,
      timeoutMs: args && args.timeoutMs, force: !!(args && args.force)
    });
  } catch (e) {
    failure = e;
  }
  const pair = resolvePair();
  const layout = require('./keil_layout').resolveKeilLayout(pair.root);
  const saved = require('./build_state').readBuildState(pair.root);
  if (failure) {
    return {
      schema: 1, action: action, success: false, status: failure.code === 'YT_BUILD_TIMEOUT' ? 'timeout' :
        (failure.code === 'YT_OPERATION_BUSY' ? 'busy' : 'error'),
      error: String(failure.message || failure), code: failure.code || null,
      flavor: layout.flavor, target: layout.defaultTarget, logTail: lines.slice(-200)
    };
  }
  const result = saved && saved.result || { diagnostics: [], summary: { errors: 0, warnings: 0 } };
  return {
    schema: 1, action: action, status: saved ? saved.status : (code ? 'failed' : 'success'),
    success: !!saved && saved.status === 'success', compileSuccess: code === 0, verified: !!result.verified,
    exitCode: code, flavor: saved ? saved.flavor : layout.flavor,
    target: saved ? saved.target : layout.defaultTarget,
    startedAt: saved && saved.startedAt || null, finishedAt: saved && saved.finishedAt || null,
    durationMs: saved && saved.durationMs || null,
    summary: result.summary || { errors: 0, warnings: 0 },
    diagnostics: result.diagnostics || [],
    delta: result.delta || { new: [], preexisting: [], resolved: [], summary: { new: 0, preexisting: 0, resolved: 0 } },
    input: { digest: saved && saved.input && saved.input.digest || '',
      reasons: result.inputReasons || [], changes: result.inputChanges || [] },
    artifacts: saved && saved.artifacts || null,
    recommendedAction: saved && saved.recommendedAction || null,
    error: failure ? String(failure.message || failure) : null,
    logTail: lines.slice(-200)
  };
}

/** 判断构建参数是否显式请求真实 ARMCC 单文件或子集检查。 */
function inputHasFiles(value) {
  return typeof value === 'string' ? !!value : Array.isArray(value) && value.length > 0;
}

/** 判断构建参数是否带有非空 yt_version 宏覆盖。 */
function inputHasOverrides(value) {
  return !!(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length);
}

/** 烧录并返回 JSON；旧产物拒绝和烧录失败都作为结果返回。 */
async function runAgentFlash(args) {
  const lines = [];
  try {
    const code = await require('./keil').runKeilAction('flash', {
      log: (msg) => { if (msg) lines.push(String(msg)); },
      token: { isCancellationRequested: false, onCancellationRequested() { return { dispose() { } }; } },
      cancel() { }, progress: null,
      allowStale: !!(args && args.allowStale), timeoutMs: args && args.timeoutMs,
      refuseActiveDebug: true
    });
    return {
      schema: 1, success: code === 0, exitCode: code, allowStale: !!(args && args.allowStale),
      error: code ? '烧录失败，退出码 ' + code : null, logTail: lines.slice(-200)
    };
  } catch (e) {
    return {
      schema: 1, success: false, exitCode: null, allowStale: !!(args && args.allowStale),
      error: String(e && e.message ? e.message : e), code: e && e.code || null, logTail: lines.slice(-200)
    };
  }
}

/** 把公共命令返回结果转换成对象，失败时返回 null。扩展宿主和测试线程调用。 */
function objectValue(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) { return null; }
}

/** 计算数字数组的中位数，空数组返回 0。扩展宿主和测试线程调用。 */
function median(values) {
  const list = (values || []).filter((item) => Number.isFinite(item)).sort((a, b) => a - b);
  if (!list.length) return 0;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

/** 读取 yt-code 的当前 Target 输入范围；扩展不可用返回 null，调用方保守地把删除视为相关。 */
async function targetInputScope(layout) {
  try {
    const value = objectValue(await vscode.commands.executeCommand('yt-code.agentTargetInputs', {
      flavor: layout.flavor, target: layout.defaultTarget
    }));
    return value && value.available !== false && value.root && Array.isArray(value.files) ? value : null;
  } catch (_) {
    return null;
  }
}

/** 估算构建所需翻译单元、耗时和置信度，返回构建计划 JSON。扩展宿主调用。 */
async function buildPlanTool(args) {
  const pair = resolvePair();
  const root = pair.root;
  const layout = require('./keil_layout').resolveKeilLayout(root);
  const state = require('./build_state');
  const nativeOn = await loadShared('native_installed').isNativeInstalledAsync(root);
  const pre = await state.buildPreflightAsync(root, layout, nativeOn);
  const busy = operationBusy(root);
  const changes = Array.isArray(pre.inputChanges) ? pre.inputChanges : [];
  // 已删除路径不再属于当前 Target 的输入，只留计数和少量样本，避免目录清理淹没有效变化。
  const removalScope = changes.some((item) => item && item.change === 'removed')
    ? await targetInputScope(layout) : null;
  const classified = state.classifyBuildChanges(pre, removalScope);
  const activeChanges = classified.activeChanges;
  const removedChanges = classified.removedChanges;
  const groups = { sources: [], headers: [], configs: [], other: [] };
  for (const item of activeChanges) {
    const rel = String(item && item.file || '').replace(/\\/g, '/');
    if (!rel) continue;
    const entry = { file: rel, change: item.change || '' };
    if (/\.(c|cc|cpp|cxx)$/i.test(rel)) groups.sources.push(entry);
    else if (/\.(h|hh|hpp|hxx)$/i.test(rel)) groups.headers.push(entry);
    else if (/(^|\/)(\.clangd|settings\.jsonc)$/i.test(rel) || /\.(uvproj|uvprojx|uvoptx)$/i.test(rel)) groups.configs.push(entry);
    else groups.other.push(entry);
  }
  const maxHeaders = Math.max(1, Math.min(16, Number(args && args.maxHeaders) || 6));
  const affected = new Set(groups.sources.map((item) => item.file));
  const modules = new Set();
  const headerImpacts = [];
  for (const header of groups.headers.slice(0, maxHeaders)) {
    let result = null;
    try {
      result = objectValue(await vscode.commands.executeCommand('yt-code.agentImpact', {
        file: path.join(root, header.file), checkDiagnostics: false, maxTranslationUnits: 256
      }));
    } catch (e) {
      result = { available: false, error: String(e && e.message ? e.message : e) };
    }
    if (!result || result.available === false || result.state !== 'discovery-only') {
      headerImpacts.push({ file: header.file, available: false, error: result && result.error || '影响面发现失败' });
      continue;
    }
    const units = result.followup && result.followup.nextArgs
      ? result.followup.nextArgs.translationUnits || []
      : (result.units || []).map((item) => item.file);
    for (const unit of units) affected.add(String(unit).replace(/\\/g, '/'));
    const discovered = result.coverage && result.coverage.selection && result.coverage.selection.discoveredByModule || {};
    for (const module of Object.keys(discovered)) modules.add(module);
    headerImpacts.push({
      file: header.file, available: true, affectedUnits: units.length,
      complete: !!(result.coverage && result.coverage.complete),
      unresolved: (result.coverage && result.coverage.discovery && result.coverage.discovery.unresolved || [])
        .map((item) => item.include)
    });
  }
  for (const unit of affected) {
    const parts = unit.split('/');
    if (parts.length > 1 && (parts[0] === 'core' || parts[0] === 'application' || parts[0] === 'driver')) {
      modules.add(parts[0] + '/' + parts[1]);
    } else if (parts[0]) modules.add(parts[0]);
  }
  const required = classified.required;
  const reasons = classified.reasons.slice();
  if (groups.sources.length) reasons.push('source-changed');
  if (groups.headers.length) reasons.push('header-changed');
  if (groups.configs.length) reasons.push('config-changed');
  const fullRebuildRisk = groups.configs.length > 0 || pre.reasons.includes('project-changed')
    || groups.headers.some((item) => /(^|\/)yt_version\.h$/i.test(item.file));
  const history = state.readBuildHistory(root);
  const samples = history.filter((item) => item && item.success && item.action === 'build'
    && item.durationMs > 0 && (item.compiledCount > 0 || item.inputChangedCount > 0)).slice(-5);
  const perUnit = samples.map((item) => item.durationMs / Math.max(1, item.compiledCount || item.inputChangedCount || 1));
  let estimatedMs = null;
  let minMs = null;
  let maxMs = null;
  let confidence = 'unknown';
  let basis = 'no-history';
  if (!required) {
    estimatedMs = 0;
    minMs = 0;
    maxMs = 0;
    confidence = 'high';
    basis = 'up-to-date';
  } else if (perUnit.length) {
    const units = Math.max(1, affected.size || activeChanges.length + classified.relevantRemoved.length);
    const scaled = perUnit.map((item) => Math.min(600000, Math.max(1000, item * units)));
    estimatedMs = Math.round(median(scaled));
    minMs = Math.round(Math.min.apply(null, scaled));
    maxMs = Math.round(Math.max.apply(null, scaled));
    confidence = fullRebuildRisk || headerImpacts.some((item) => !item.available)
      ? 'rough' : (samples.length >= 3 ? 'high' : 'estimated');
    basis = 'history-duration-per-compiled-unit';
  } else if (pre.state && pre.state.durationMs) {
    estimatedMs = pre.state.durationMs;
    minMs = Math.round(estimatedMs * 0.7);
    maxMs = Math.round(estimatedMs * 1.5);
    confidence = 'rough';
    basis = 'last-build-duration';
  }
  const nextActions = required ? [{ tool: 'yt_build', args: {}, reason: '当前输入或产物需要更新' }] : [];
  return {
    schema: 1,
    readOnly: true,
    root: root,
    flavor: layout.flavor,
    target: layout.defaultTarget,
    busy: busy,
    required: required,
    canFastSkip: !required,
    reasons: Array.from(new Set(reasons)),
    changes: {
      total: activeChanges.length + classified.relevantRemoved.length,
      examined: changes.length,
      truncated: !!pre.inputChangesTruncated,
      sources: groups.sources,
      headers: groups.headers,
      configs: groups.configs,
      other: groups.other,
      removed: {
        count: removedChanges.length,
        relevantCount: classified.relevantRemoved.length,
        ignoredCount: classified.irrelevantRemoved.length,
        files: classified.relevantRemoved.concat(classified.irrelevantRemoved).slice(0, 8)
          .map((item) => String(item.file || '').replace(/\\/g, '/')).filter(Boolean),
        truncated: !!(classified.truncated || removedChanges.length > 8)
      },
      headersScanned: Math.min(groups.headers.length, maxHeaders),
      headersOmitted: Math.max(0, groups.headers.length - maxHeaders)
    },
    impact: {
      affectedUnits: affected.size,
      modules: Array.from(modules).sort(),
      headers: headerImpacts,
      impactIncomplete: headerImpacts.some((item) => !item.available || !item.complete),
      fullRebuildRisk: fullRebuildRisk
    },
    estimate: { ms: estimatedMs, minMs: minMs, maxMs: maxMs, confidence: confidence, basis: basis, samples: samples.length },
    history: { count: history.length, recent: history.slice(-5) },
    nextActions: nextActions
  };
}

/** 启动 Keil 后台构建或重建任务并立即返回任务号。扩展宿主调用。 */
function startBuildJob(action, args) {
  const input = Object.assign({}, args || {});
  delete input.background;
  const root = resolvePair().root;
  return jobs.startJob(action, async (progress, control) => {
    progress({ phase: 'checking', action: action });
    control.throwIfCancelled();
    const result = await runAgentBuildResult(action, input, progress, control);
    if (control.isCancelRequested() && !result.success) {
      const error = new Error('任务已取消');
      error.code = 'YT_JOB_CANCELLED';
      throw error;
    }
    return result;
  }, { root: root, extension: 'yt-keil' });
}

/** 返回上次 Keil 构建保存的诊断，不触发构建。扩展宿主和测试线程调用。 */
function agentBuildDiagnostics() {
  const root = resolvePair().root;
  const state = require('./build_state').readBuildState(root);
  const result = state && state.result || {};
  return {
    schema: 1, readOnly: true, root: root,
    status: state && state.status || 'missing',
    action: state && state.action || '',
    finishedAt: state && state.finishedAt || null,
    verified: !!result.verified,
    diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : []
  };
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name, args) {
  if (name.startsWith('yt_debug_')) {
    if (!debugController) throw new Error('调试控制器尚未初始化');
    return JSON.stringify(await debugController.invoke(name, args || {}));
  }
  if ((name === 'yt_build' || name === 'yt_rebuild' || name === 'yt_flash') && debugController && debugController.hasActiveSession()) {
    return JSON.stringify({ schema: 1, success: false, status: 'debug-active', error: '调试会话正在运行；请先通过 yt_debug_control action=stop 停止或由用户结束调试' });
  }
  if (name === 'yt_keil_status') {
    const input = args && typeof args === 'object' ? args : {};
    const root = resolvePair().root;
    if (input.includeFlash) {
      const snapshot = await workspaceModel.getWorkspaceSnapshot(root);
      return keilStatusText(input, snapshot);
    }
    const value = await workspaceModel.cachedWorkspaceResult(root, 'yt_keil_status', input, async (snapshot) => {
      return JSON.parse(await keilStatusText(input, snapshot));
    }, { full: String(input.detail || '').toLowerCase() === 'full' });
    return JSON.stringify(value);
  }
  if (name === 'yt_build' || name === 'yt_rebuild') {
    const action = name === 'yt_build' ? 'build' : 'rebuild';
    const result = args && args.background ? startBuildJob(action, args) : await runAgentBuildResult(action, args);
    if (result && !(args && args.includeLog) && Array.isArray(result.logTail)) {
      result.logTailLines = result.logTail.length;
      delete result.logTail;
    }
    return JSON.stringify(result);
  }
  if (name === 'yt_build_plan') return JSON.stringify(await buildPlanTool(args));
  if (name === 'yt_flash') return JSON.stringify(await runAgentFlash(args));
  throw new Error('未知工具 ' + name);
}

function activate(context) {
  statusBar.create(context, setPaired);
  ensureSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(ensureSettings));
  context.subscriptions.push(vscode.commands.registerCommand('yt-keil.agentStatus', async (args) => {
    return JSON.parse(await keilStatusText(args || {}));
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-keil.agentDiagnostics', () => {
    return agentBuildDiagnostics();
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-keil.agentArmccCheck', (args) => {
    return require('./armcc_check').runArmccCheck(resolvePair().root, args || {});
  }));
  require('./keil').activate(context);
  require('./keil_tasks').activate(context);
  debugController = createDebugController(vscode);
  debugController.install(context);
  loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: 'yt-keil',
    tools: KEIL_TOOLS,
    invoke: invokeAgentTool
  });
}

function deactivate() {
  if (debugController) debugController.dispose();
  void vscode.commands.executeCommand('setContext', 'ytKeil.paired', false);
}

module.exports = {
  activate, deactivate, runAgentBuildResult, keilStatusText,
  buildPlanTool, startBuildJob, agentBuildDiagnostics,
  KEIL_TOOLS, invokeAgentTool
};
