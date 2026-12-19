'use strict';

const vscode = require('vscode');
const loadShared = require('./load_shared');
const { resolvePair } = loadShared('pair');
const statusBar = require('./status_bar');

function setPaired() {
  let ok = false;
  try {
    resolvePair();
    ok = true;
  } catch (_) { /* unpaired */ }
  void vscode.commands.executeCommand('setContext', 'zkzKeil.paired', ok);
  return ok;
}

function ensureSettings() {
  try { loadShared('zkz_settings').ensure(resolvePair().root); } catch (_) { /* unpaired */ }
}

const KEIL_TOOLS = [
  {
    name: 'zkz_keil_status',
    description: '只读返回机型、Target、工程、操作锁、上次构建、诊断增量、源码是否改动和 HEX/AXF 状态。默认不做 J-Link 探测；includeFlash=true 才执行调试器探测和烧录预检。不编译，不烧录。',
    inputSchema: { type: 'object', properties: {
      includeFlash: { type: 'boolean', description: '默认 false；true 时额外探测 J-Link 调试器并计算 flash.ready' }
    } }
  },
  {
    name: 'zkz_switch_flavor',
    description: '把机型改成 F429 或 H750。已经是目标机型时不改文件。不编译，不烧录。',
    inputSchema: {
      type: 'object',
      properties: {
        flavor: { type: 'string', enum: ['F429', 'H750'], description: '目标机型' }
      },
      required: ['flavor']
    }
  },
  {
    name: 'zkz_build',
    description: '按当前机型增量编译，返回 JSON：成败、当前输入是否变化、结构化诊断、新增/原有/消失项、产物和下次建议。输入和产物未变化时直接复用上次成功结果并返回 skipped=up-to-date；force=true 可强制调用 Keil。不烧录。',
    inputSchema: { type: 'object', properties: {
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 },
      force: { type: 'boolean', description: '源码、配置和产物未变化时仍实际调用 Keil 编译' }
    } }
  },
  {
    name: 'zkz_rebuild',
    description: '按当前机型重新编译，返回与增量构建相同的结构化结果。构建超时会终止并返回结果。不烧录。',
    inputSchema: { type: 'object', properties: { timeoutMs: { type: 'integer', minimum: 1000, maximum: 3600000 } } }
  },
  {
    name: 'zkz_flash',
    description: '烧录当前机型应用 HEX。默认拒绝不是当前源码和配置对应的成功构建产物。F429 只烧应用区，不整片擦除；调试占用时先断开。allowStale=true 才允许烧旧产物。',
    inputSchema: { type: 'object', properties: {
      allowStale: { type: 'boolean', description: '明确允许来源或时效检查不通过时继续烧录' }
    } }
  }
];

// 把内部机型写成 F429 或 H750。返回显示名。扩展宿主调用。
function flavorMark(flavor) {
  return flavor === 'h750' ? 'H750' : 'F429';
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
async function keilStatusText(args) {
  const includeFlash = !!(args && args.includeFlash);
  const pair = loadShared('pair').resolvePair();
  const flavor = require('./keil_layout').resolveKeilLayout(pair.root).flavor;
  const mark = flavorMark(flavor);
  const layout = require('./keil_layout').resolveKeilLayout(pair.root);
  const nativeOn = loadShared('native_installed').isNativeInstalled(pair.root);
  const syncReady = nativeOn ? await require('./keil').nativeSyncCommandReady() : false;
  const buildState = require('./build_state');
  const lock = loadShared('project_operation').readOperation(pair.root);
  const busy = operationBusy(pair.root);
  const pre = buildState.buildPreflight(pair.root, layout, nativeOn);
  let saved = pre.state;
  if (saved && saved.status === 'running' && !busy) saved = Object.assign({}, saved, { status: 'interrupted' });
  const flashInfo = {
    fresh: pre.fresh, reasons: pre.reasons.slice(), rangeValid: null,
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
  return JSON.stringify({
    schema: 1,
    flavor: layout.flavor, label: mark, target: layout.defaultTarget,
    project: layout.projectFile, projectExists: require('fs').existsSync(layout.projectFile),
    native: { enabled: nativeOn, syncReady: syncReady, syncBeforeBuild: nativeOn && syncReady,
      issue: nativeOn && !syncReady ? '未安装 zkz-native，无法同步编烧树' : null },
    busy: busy, operation: busy ? {
      purpose: lock.owner.purpose || '', pid: lock.owner.pid || null, startedAt: lock.owner.startedAt || ''
    } : null,
    needsBuild: !pre.fresh || !pre.artifacts.hex.exists,
    input: { digest: pre.currentInput.digest, fileCount: pre.currentInput.fileCount, overflow: pre.currentInput.overflow,
      changesSinceBuild: pre.inputChanges, inputChangesTruncated: pre.inputChangesTruncated },
    lastBuild: lastBuild,
    artifacts: pre.artifacts,
    flash: Object.assign(flashInfo, {
      checked: includeFlash,
      ready: includeFlash
        ? (pre.fresh && flashInfo.rangeValid === true && flashInfo.debuggerKnown === true && flashInfo.debuggerActive === false)
        : null
    })
  });
}

// 把机型改成参数指定的 F429 或 H750。返回切换后的机型。扩展宿主调用。
async function switchToFlavor(args) {
  const raw = args && args.flavor;
  const want = String(raw || '').trim().toLowerCase();
  if (want !== 'f429' && want !== 'h750') throw new Error('机型只能是 F429 或 H750');
  const root = loadShared('pair').resolvePair().root;
  const lease = await loadShared('project_operation').acquireProjectOperation(root, {
    purpose: 'zkz-keil:switch-flavor',
    timeoutMs: Number(require('./keil_config').getNumber(root, 'buildTimeoutMs', 600000)) || 600000
  });
  try {
    const flavor = loadShared('zkz_settings').selectFlavor(root, want);
    require('./status_bar').refresh();
    const mark = flavorMark(flavor);
    void loadShared('notice').showNotice('已切换到 ' + mark);
    return '机型 ' + mark;
  } finally {
    lease.release();
  }
}

/** 编译或重建并返回持久化结果、输入变化、诊断增量和产物；超时或锁冲突也返回 JSON。 */
async function runAgentBuildResult(action, args) {
  const lines = [];
  let code = null;
  let failure = null;
  const requestStarted = Date.now();
  const initialPair = resolvePair();
  const initialLayout = require('./keil_layout').resolveKeilLayout(initialPair.root);
  const initialNative = loadShared('native_installed').isNativeInstalled(initialPair.root);
  const initialState = require('./build_state');
  const pre = initialState.buildPreflight(initialPair.root, initialLayout, initialNative);
  const skipReason = initialState.reuseBuildReason(action, args, pre, operationBusy(initialPair.root));
  if (skipReason) {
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
    code = await require('./keil').runKeilAction(action, {
      log: (msg) => { if (msg) lines.push(String(msg)); },
      token: { isCancellationRequested: false, onCancellationRequested() { return { dispose() { } }; } },
      cancel() { }, progress: null,
      timeoutMs: args && args.timeoutMs
    });
  } catch (e) {
    failure = e;
  }
  const pair = resolvePair();
  const layout = require('./keil_layout').resolveKeilLayout(pair.root);
  const saved = require('./build_state').readBuildState(pair.root);
  if (failure) {
    return {
      schema: 1, action: action, success: false, status: failure.code === 'ZKZ_BUILD_TIMEOUT' ? 'timeout' :
        (failure.code === 'ZKZ_OPERATION_BUSY' ? 'busy' : 'error'),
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

/** 烧录并返回 JSON；旧产物拒绝和烧录失败都作为结果返回。 */
async function runAgentFlash(args) {
  const lines = [];
  try {
    const code = await require('./keil').runKeilAction('flash', {
      log: (msg) => { if (msg) lines.push(String(msg)); },
      token: { isCancellationRequested: false, onCancellationRequested() { return { dispose() { } }; } },
      cancel() { }, progress: null,
      allowStale: !!(args && args.allowStale), timeoutMs: args && args.timeoutMs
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

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name, args) {
  if (name === 'zkz_keil_status') return keilStatusText(args);
  if (name === 'zkz_switch_flavor') return switchToFlavor(args);
  if (name === 'zkz_build') return JSON.stringify(await runAgentBuildResult('build', args));
  if (name === 'zkz_rebuild') return JSON.stringify(await runAgentBuildResult('rebuild', args));
  if (name === 'zkz_flash') return JSON.stringify(await runAgentFlash(args));
  throw new Error('未知工具 ' + name);
}

function activate(context) {
  statusBar.create(context, setPaired);
  ensureSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(ensureSettings));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-keil.agentStatus', async (args) => {
    return JSON.parse(await keilStatusText(args || {}));
  }));
  require('./keil').activate(context);
  require('./keil_tasks').activate(context);
  loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: 'zkz-keil',
    tools: KEIL_TOOLS,
    invoke: invokeAgentTool
  });
}

function deactivate() {
  void vscode.commands.executeCommand('setContext', 'zkzKeil.paired', false);
}

module.exports = { activate, deactivate, runAgentBuildResult, keilStatusText };
