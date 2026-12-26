'use strict';

const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const { createBoundedCache } = loadShared('bounded_cache');

const DEFAULT_REGISTERS = ['pc', 'sp', 'lr', 'xpsr', 'r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12'];

/** 构造一个调试 MCP 工具定义，统一补充对象输入约束和标注。 */
function tool(name, description, properties, required, annotations) {
  const inputSchema = { type: 'object', properties: properties || {}, additionalProperties: false };
  if (required && required.length) inputSchema.required = required;
  return { name, description, inputSchema, annotations };
}

const SESSION_ID = { type: 'string', description: 'MCP 启动的调试会话号；省略时使用当前唯一会话' };
const TIMEOUT = { type: 'integer', minimum: 100, maximum: 30000, description: '等待或请求超时毫秒数' };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const CONTROL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };

const DEBUG_TOOLS = [
  tool('yt_debug_status', '只读返回调试会话、MCP 所有权、停止或运行状态、AXF 产物时效和写入配置状态。不探测 J-Link，不启动调试。', {}, [], READ_ONLY),
  tool('yt_debug_control', '控制原生 Cortex-Debug 会话。action=prepare 生成调试产物；start 不隐式编译或烧录；stop/pause/resume/step/restart 只作用于 MCP 启动的会话。step 需要 mode=over|into|out。', {
    action: { type: 'string', enum: ['prepare', 'start', 'stop', 'pause', 'resume', 'step', 'restart'] },
    sessionId: SESSION_ID,
    allowStale: { type: 'boolean', description: 'start 时允许与当前构建状态不一致的 AXF，默认 false' },
    settleMs: { type: 'integer', minimum: 100, maximum: 30000, description: 'start 等待适配器状态的毫秒数' },
    mode: { type: 'string', enum: ['over', 'into', 'out'], description: 'step 的单步类型' },
    threadId: { type: 'integer', minimum: 1 },
    timeoutMs: TIMEOUT
  }, ['action'], CONTROL),
  tool('yt_debug_inspect', '只读观察调试会话。action=threads|stack|scopes|variables|registers|evaluate|read_memory|breakpoints；按 action 提供对应字段。evaluate 仅接受不含圆括号的只读简单表达式。', {
    action: { type: 'string', enum: ['threads', 'stack', 'scopes', 'variables', 'registers', 'evaluate', 'read_memory', 'breakpoints'] },
    sessionId: SESSION_ID,
    threadId: { type: 'integer', minimum: 1 },
    startFrame: { type: 'integer', minimum: 0 },
    levels: { type: 'integer', minimum: 1, maximum: 50, description: 'stack 默认 12 帧，上限 50' },
    frameId: { type: 'integer', minimum: 0 },
    variablesReference: { type: 'integer', minimum: 1 },
    filter: { type: 'string', enum: ['indexed', 'named'] },
    start: { type: 'integer', minimum: 0 },
    count: { type: 'integer', minimum: 1, maximum: 200 },
    names: { type: 'array', maxItems: 40, items: { type: 'string' }, description: 'registers 要读取的寄存器名' },
    expression: { type: 'string', description: 'evaluate 表达式' },
    context: { type: 'string', enum: ['watch', 'hover'], description: 'evaluate 上下文，默认 watch' },
    address: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }], description: 'read_memory 地址' },
    timeoutMs: TIMEOUT
  }, ['action'], READ_ONLY),
  tool('yt_debug_breakpoints', '管理本 MCP 创建的源码断点。action=set 批量设置；remove 按 id 或 file+line 移除；clear 清除全部或指定文件的 MCP 断点。不会删除用户手动断点。', {
    action: { type: 'string', enum: ['set', 'remove', 'clear'] },
    breakpoints: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', properties: {
      file: { type: 'string' }, line: { type: 'integer', minimum: 1 }, column: { type: 'integer', minimum: 1 },
      condition: { type: 'string' }, hitCondition: { type: 'string' }, logMessage: { type: 'string' }, enabled: { type: 'boolean' }
    }, required: ['file', 'line'], additionalProperties: false } },
    id: { type: 'integer', minimum: 1 },
    file: { type: 'string' },
    line: { type: 'integer', minimum: 1 },
    column: { type: 'integer', minimum: 1 }
  }, ['action'], { readOnlyHint: false, destructiveHint: true, idempotentHint: false }),
  tool('yt_debug_write', '受控写目标。action=variable|memory|register；默认全部关闭，启用后仍逐次人工确认，只作用于暂停的 MCP 会话。memory 需要 address+hex 且位于配置范围；register 的 value 只接受 32 位整数字面量。', {
    action: { type: 'string', enum: ['variable', 'memory', 'register'] },
    sessionId: SESSION_ID,
    variablesReference: { type: 'integer', minimum: 1 },
    name: { type: 'string', maxLength: 256 },
    value: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
    address: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }] },
    hex: { type: 'string' },
    frameId: { type: 'integer', minimum: 0 },
    timeoutMs: TIMEOUT
  }, ['action'], CONTROL)
];

/** 延迟若干毫秒，用于等待原生调试事件或取消后的收尾。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把异常统一成带 message 的 Error，保留 DAP 错误内容。 */
function asError(value, fallback) {
  if (value instanceof Error) return value;
  const message = value && value.message ? value.message : String(value || fallback || '未知错误');
  return new Error(message);
}

/** 判断表达式是否不含直接的赋值、自增或函数调用，默认拒绝可能产生目标副作用的求值。 */
function expressionIsSafe(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (/\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<=|>>=/.test(text)) return false;
  if (/(?:^|[^=!<>])=(?!=)/.test(text)) return false;
  if (/[()]/.test(text)) return false;
  return true;
}

/** 将地址输入解析成非负安全整数，拒绝无效或无符号范围的文本。 */
function parseAddress(value) {
  const text = typeof value === 'number' ? String(Math.trunc(value)) : String(value || '').trim();
  const number = /^0x[0-9a-f]+$/i.test(text) ? parseInt(text, 16) : (/^\d+$/.test(text) ? parseInt(text, 10) : NaN);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('地址无效: ' + value);
  return number;
}

/** 校验并解析允许写入的地址范围数组，返回闭区间起止地址。 */
function parseMemoryRanges(values) {
  if (!Array.isArray(values)) return [];
  return values.map((value) => {
    const match = /^\s*(0x[0-9a-f]+|\d+)\s*-\s*(0x[0-9a-f]+|\d+)\s*$/i.exec(String(value || ''));
    if (!match) throw new Error('debugWrites.memoryRanges 范围无效: ' + value);
    const start = parseAddress(match[1]);
    const end = parseAddress(match[2]);
    if (end < start) throw new Error('debugWrites.memoryRanges 结束地址小于开始地址: ' + value);
    return { start, end, text: String(value) };
  });
}

/** 把十六进制文本解析为有限字节数组，供受控内存写入使用。 */
function parseHexBytes(value) {
  let text = String(value || '').replace(/\s+/g, '');
  if (/^0x/i.test(text)) text = text.slice(2);
  if (!text || text.length % 2 || !/^[0-9a-f]+$/i.test(text)) throw new Error('hex 必须是偶数位十六进制文本');
  if (text.length > 512) throw new Error('单次内存写入最多 256 字节');
  return Buffer.from(text, 'hex');
}

/** 校验寄存器写入只使用整数标量字面量，防止把任意表达式带入目标。 */
function parseRegisterLiteral(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('寄存器 value 必须是整数字面量');
    if (value < -2147483648 || value > 4294967295) throw new Error('寄存器 value 超出 32 位范围');
    return String(value);
  }
  const text = String(value || '').trim();
  if (!/^(?:0x[0-9a-f]+|-?\d+)$/i.test(text)) throw new Error('寄存器 value 只接受十进制或 0x 十六进制整数字面量');
  const number = BigInt(text);
  if (number < -2147483648n || number > 4294967295n) throw new Error('寄存器 value 超出 32 位范围');
  return text;
}

/** 截断可能很长的调试字符串并返回是否发生截断，避免单个值淹没代理上下文。 */
function clipText(value, max) {
  const text = String(value == null ? '' : value);
  const limit = Math.max(16, Number(max) || 256);
  return text.length > limit ? { text: text.slice(0, limit) + '…', truncated: true } : { text, truncated: false };
}

/** 把文件参数解析为产品仓内的绝对路径，拒绝越出产品仓的断点文件。 */
function resolveProjectFile(root, file) {
  const base = path.resolve(root);
  const target = path.isAbsolute(String(file || '')) ? path.resolve(String(file)) : path.resolve(base, String(file || ''));
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('文件必须位于产品仓内: ' + file);
  return target;
}

/** 创建当前扩展的唯一调试控制器，负责原生会话生命周期、DAP 状态跟踪和安全工具调用。 */
function createDebugController(host, injected) {
  const deps = injected || {};
  const api = host && host.debug;
  const records = new Map();
  const managed = new Map();
  const managedBreakpoints = [];
  let pendingStart = null;
  let activeLease = null;
  let activeLeaseRoot = '';
  let disposables = [];
  const READINESS_CACHE_TTL_MS = 5000;
  const readinessCache = createBoundedCache({ maxEntries: 8, ttlMs: READINESS_CACHE_TTL_MS, sizeOf: () => 1 });

  const defaultArtifactReadiness = async (root) => {
    const layout = require('./keil_layout').resolveKeilLayout(root);
    const state = require('./build_state');
    const nativeOn = loadShared('native_installed').isNativeInstalled(root);
    const pre = state.buildPreflight(root, layout, nativeOn);
    let fresh = pre.fresh;
    const reasons = pre.reasons.slice();
    if (!fresh) {
      let scope = null;
      try {
        const value = await host.commands.executeCommand('yt-code.agentTargetInputs', { flavor: layout.flavor, target: layout.defaultTarget });
        if (value && value.available !== false && value.root && Array.isArray(value.files)) scope = value;
      } catch (_) { /* 没有 yt-code 时保留保守判断 */ }
      const classified = state.classifyBuildChanges(pre, scope);
      if (!classified.required) {
        fresh = true;
        reasons.length = 0;
        reasons.push.apply(reasons, classified.reasons || []);
      }
    }
    return { fresh, reasons, axf: pre.artifacts.axf, hex: pre.artifacts.hex, flavor: layout.flavor, target: layout.defaultTarget };
  };
  const readinessSource = deps.readiness || defaultArtifactReadiness;
  /** 生成产物时效缓存的低成本变化键，返回文件与目标配置标识。本控制器状态查询调用。 */
  function readinessKey(root) {
    const layout = require('./keil_layout').resolveKeilLayout(root);
    const state = require('./build_state');
    const identity = (file) => {
      try {
        const st = require('fs').statSync(file);
        return [st.size, st.mtimeMs, st.ctimeMs, st.ino].join(':');
      } catch (_) { return 'missing'; }
    };
    return JSON.stringify([
      path.resolve(root).toLowerCase(), layout.flavor, layout.defaultTarget, layout.projectFile,
      identity(layout.projectFile), identity(state.statePath(root)),
      identity(path.join(root, '.yt', 'settings.jsonc'))
    ]);
  }

  /** 读取或复用产物时效快照，返回值和缓存元数据；强制刷新用于调试启动前核查。本控制器调用。 */
  async function readinessResult(root, force) {
    const keyRoot = path.resolve(root).toLowerCase();
    const key = readinessKey(root);
    const cached = readinessCache.get(keyRoot);
    const now = Date.now();
    if (!force && cached && cached.key === key) {
      return {
        value: cached.value, cached: true, generatedAt: cached.generatedAt,
        ageMs: now - cached.at, ttlMs: READINESS_CACHE_TTL_MS
      };
    }
    const value = await readinessSource(root);
    const generatedAt = new Date(now).toISOString();
    readinessCache.set(keyRoot, { key: key, value: value, at: now, generatedAt: generatedAt });
    return { value: value, cached: false, generatedAt: generatedAt, ageMs: 0, ttlMs: READINESS_CACHE_TTL_MS };
  }
  const prepare = deps.prepare || (async (root, timeoutMs, operationToken) => {
    const lines = [];
    const code = await require('./keil').runKeilAction('prepare', {
      log: (line) => { if (line) lines.push(String(line)); },
      token: { isCancellationRequested: false, onCancellationRequested() { return { dispose() { } }; } },
      cancel() { }, progress: null, timeoutMs, operationToken
    });
    return { code, logs: lines };
  });
  const acquireLease = deps.acquireLease || ((root, options) => loadShared('project_operation').acquireProjectOperation(root, options));
  const debugConfig = deps.debugConfiguration || ((root, name) => require('./keil_launch').debugConfiguration(root, name));
  const getWriteConfig = deps.getWriteConfig || ((root) => loadShared('yt_settings').get(root, 'keil', 'debugWrites', {
    enabled: false, memoryRanges: []
  }));
  const confirmWrite = deps.confirmWrite || (async (detail) => {
    if (!host.window || typeof host.window.showWarningMessage !== 'function') return false;
    const picked = await host.window.showWarningMessage(
      'MCP 将写入目标内存或处理器状态',
      { modal: true, detail: detail },
      '确认写入'
    );
    return picked === '确认写入';
  });

  /** 取得指定会话的本地事件记录，没有时创建一个未知状态记录。 */
  function recordFor(session) {
    const id = session && session.id != null ? String(session.id) : '';
    if (!id) return null;
    if (!records.has(id)) {
      records.set(id, { session, state: 'unknown', reason: '', threadId: null, text: '', updatedAt: null, revision: 0, lastOutput: [] });
    }
    return records.get(id);
  }

  /** 读取并校验受控写入配置，未显式开启时拒绝所有目标写入。 */
  function writePolicy(root) {
    const value = getWriteConfig(root);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { enabled: false, ranges: [] };
    return {
      enabled: value.enabled === true,
      ranges: value.enabled === true ? parseMemoryRanges(value.memoryRanges || []) : []
    };
  }

  /** 把一次写入确认和结果追加到产品仓运行日志，便于审计实际执行过的目标写入。 */
  function appendWriteAudit(root, entry) {
    const file = path.join(root, '.yt', 'run', 'debug-writes.jsonl');
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(Object.assign({ at: new Date().toISOString(), root }, entry)) + '\n', 'utf8');
    } catch (_) { /* 审计写失败不改变已确认动作，但工具结果仍返回 */ }
  }

  /** 要求写入功能已显式启用，返回当前策略和可写范围。 */
  function requireWritePolicy(root) {
    const policy = writePolicy(root);
    if (!policy.enabled) {
      throw new Error('调试写入未启用；请先在产品仓 .yt/settings.jsonc 设置 keil.debugWrites.enabled=true');
    }
    return policy;
  }

  /** 为一次受控写入请求人工确认，未确认时记录拒绝并返回明确错误。 */
  async function confirmTargetWrite(root, session, operation, target, currentValue, nextValue) {
    const info = {
      projectRoot: root,
      sessionId: String(session.id),
      sessionName: session.name || '',
      operation,
      target,
      currentValue: currentValue == null ? '未知' : String(currentValue),
      nextValue: String(nextValue)
    };
    const detail = [
      '项目：' + info.projectRoot,
      '会话：' + info.sessionName + ' (' + info.sessionId + ')',
      '操作：' + info.operation,
      '目标：' + info.target,
      '当前值：' + info.currentValue,
      '写入值：' + info.nextValue
    ].join('\n');
    let approved = false;
    try { approved = !!(await confirmWrite(detail, info)); } catch (_) { approved = false; }
    appendWriteAudit(root, { phase: 'confirmation', approved, operation: info.operation, target: info.target, currentValue: info.currentValue, nextValue: info.nextValue, sessionId: info.sessionId });
    if (!approved) throw new Error('用户未确认调试写入');
    return info;
  }

  /** 执行已经确认的写入请求并追加成功或失败审计记录。 */
  async function executeAuditedWrite(root, info, action) {
    try {
      const result = await action();
      appendWriteAudit(root, { phase: 'result', success: true, operation: info.operation, target: info.target, sessionId: info.sessionId, result });
      return result;
    } catch (error) {
      appendWriteAudit(root, { phase: 'result', success: false, operation: info.operation, target: info.target, sessionId: info.sessionId, error: asError(error).message });
      throw error;
    }
  }

  /** 更新会话状态并记录最后事件时间和摘要。 */
  function setState(session, state, detail) {
    const rec = recordFor(session);
    if (!rec) return;
    const info = detail || {};
    rec.state = state;
    if (info.reason != null) rec.reason = String(info.reason || '');
    if (info.threadId != null) rec.threadId = Number(info.threadId) || null;
    if (info.text != null) rec.text = String(info.text || '');
    if (info.allThreadsStopped != null) rec.allThreadsStopped = !!info.allThreadsStopped;
    if (info.hitBreakpointIds != null) rec.hitBreakpointIds = info.hitBreakpointIds.slice();
    rec.updatedAt = new Date().toISOString();
    rec.revision = (Number(rec.revision) || 0) + 1;
  }

  /** 释放 MCP 调试准备和启动阶段持有的工程操作锁，允许异常终止后恢复。 */
  function releaseLease() {
    if (activeLease) {
      try { activeLease.release(); } catch (_) { /* 锁已经释放 */ }
    }
    activeLease = null;
    activeLeaseRoot = '';
  }

  /** 等待条件成立或超时，返回是否在限定时间内满足。 */
  async function waitUntil(predicate, timeoutMs) {
    const end = Date.now() + Math.max(10, Number(timeoutMs) || 1000);
    while (Date.now() < end) {
      if (predicate()) return true;
      await delay(40);
    }
    return !!predicate();
  }

  /** 处理会话开始事件并认领当前正在启动的 MCP 会话。 */
  function onDidStart(session) {
    setState(session, 'starting');
    if (pendingStart && !pendingStart.sessionId) {
      pendingStart.sessionId = String(session.id);
      managed.set(String(session.id), session);
    }
  }

  /** 处理会话终止事件并更新状态，调试正文不长期持有工程锁。 */
  function onDidTerminate(session) {
    setState(session, 'terminated');
    managed.delete(String(session.id));
    if (!managed.size) releaseLease();
  }

  /** 创建 Cortex-Debug 适配器事件跟踪器，记录 stopped、continued 和输出摘要。 */
  function createTracker(session) {
    return {
      onDidSendMessage(message) {
        if (!message || message.type !== 'event') return;
        const body = message.body || {};
        if (message.event === 'stopped') {
          setState(session, 'stopped', {
            reason: body.reason || '', threadId: body.threadId, text: body.text || body.description || '',
            allThreadsStopped: body.allThreadsStopped, hitBreakpointIds: body.hitBreakpointIds
          });
        } else if (message.event === 'continued') {
          setState(session, 'running', { threadId: body.threadId, reason: body.reason || '' });
        } else if (message.event === 'terminated' || message.event === 'exited') {
          setState(session, 'terminated', { text: body.text || '' });
        } else if (message.event === 'output') {
          const rec = recordFor(session);
          const text = String(body.output || '').trim();
          if (rec && text) {
            rec.lastOutput.push(text.slice(0, 500));
            if (rec.lastOutput.length > 20) rec.lastOutput.shift();
          }
        }
      },
      onError(error) {
        const rec = recordFor(session);
        if (rec) rec.lastError = asError(error).message;
      },
      onExit(code) {
        const rec = recordFor(session);
        if (rec) rec.exitCode = code;
      }
    };
  }

  /** 注册原生调试事件和 Cortex-Debug 跟踪器，并在扩展停用时清理 MCP 会话。 */
  function install(context) {
    if (!api || typeof api.onDidStartDebugSession !== 'function') return;
    let subs = [];
    subs.push(api.onDidStartDebugSession(onDidStart));
    if (typeof api.onDidTerminateDebugSession === 'function') subs.push(api.onDidTerminateDebugSession(onDidTerminate));
    if (typeof api.registerDebugAdapterTrackerFactory === 'function') {
      subs.push(api.registerDebugAdapterTrackerFactory('cortex-debug', { createDebugAdapterTracker: createTracker }));
    }
    if (typeof api.onDidChangeBreakpoints === 'function') {
      subs.push(api.onDidChangeBreakpoints(reconcileBreakpoints));
    }
    subs.push({ dispose() {
      for (const session of Array.from(managed.values())) {
        try { api.stopDebugging(session); } catch (_) { /* 会话已经结束 */ }
      }
      releaseLease();
      for (const entry of managedBreakpoints.splice(0)) {
        try { if (typeof api.removeBreakpoints === 'function') api.removeBreakpoints([entry.breakpoint]); } catch (_) { /* 断点已不存在 */ }
      }
    } });
    disposables = subs;
    if (context && Array.isArray(context.subscriptions)) context.subscriptions.push.apply(context.subscriptions, subs);
  }

  /** 读取当前活动原生调试会话，没有时返回 null。 */
  function activeSession() {
    return api && api.activeDebugSession ? api.activeDebugSession : null;
  }

  /** 从 MCP 断点记录中移除用户已经在界面删除的断点，避免陈旧引用影响后续移除。 */
  function reconcileBreakpoints() {
    const current = api && Array.isArray(api.breakpoints) ? api.breakpoints : [];
    for (let i = managedBreakpoints.length - 1; i >= 0; i -= 1) {
      if (!current.includes(managedBreakpoints[i].breakpoint)) managedBreakpoints.splice(i, 1);
    }
  }

  /** 按可选 sessionId 选择活动会话；管理动作只接受本 MCP 启动的会话。 */
  function selectSession(args, managedOnly) {
    const active = activeSession();
    const id = args && args.sessionId != null ? String(args.sessionId) : '';
    if (id) {
      if (managedOnly) {
        const session = managed.get(id);
        if (!session) throw new Error('调试会话不是由本 MCP 启动或已经结束: ' + id);
        return session;
      }
      if (active && String(active.id) === id) return active;
      throw new Error('调试会话不在活动状态: ' + id);
    }
    if (managedOnly) {
      if (active && managed.has(String(active.id))) return active;
      if (managed.size === 1) return Array.from(managed.values())[0];
      if (managed.size > 1) throw new Error('存在多个 MCP 调试会话，请显式提供 sessionId');
      throw new Error(active ? '当前调试会话由用户手动启动；MCP 只控制自己启动的会话' : '当前没有由本 MCP 启动的活动调试会话');
    }
    if (!active) throw new Error('当前没有活动调试会话');
    return active;
  }

  /** 对活动 DAP 会话发送请求，超时返回明确错误但不伪造取消成功。 */
  async function request(session, command, args, timeoutMs) {
    if (!session || typeof session.customRequest !== 'function') throw new Error('当前调试会话不支持 DAP customRequest');
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('DAP ' + command + ' 超时')), Math.max(100, Number(timeoutMs) || 5000));
    });
    try {
      return await Promise.race([Promise.resolve(session.customRequest(command, args || {})), timeout]);
    } catch (error) {
      throw asError(error, 'DAP 请求失败: ' + command);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 要求会话已经暂停，避免对运行中的目标发送依赖 stopped 状态的 DAP 请求。 */
  function requireStopped(session) {
    const rec = recordFor(session);
    if (!rec || rec.state !== 'stopped') throw new Error('目标当前未暂停，请先调用 yt_debug_control action=pause 并等待 stopped');
    return rec;
  }

  /** 返回可用线程号，优先使用调用参数和最近 stopped 事件，必要时向 DAP 查询线程。 */
  async function resolveThread(session, args, timeoutMs) {
    if (args && Number.isInteger(args.threadId) && args.threadId > 0) return args.threadId;
    const rec = recordFor(session);
    if (rec && Number.isInteger(rec.threadId) && rec.threadId > 0) return rec.threadId;
    const result = await request(session, 'threads', {}, timeoutMs);
    const first = result && Array.isArray(result.threads) ? result.threads.find((item) => item && item.id > 0) : null;
    if (!first) throw new Error('没有可用调试线程');
    return first.id;
  }

  /** 构造当前会话的公开状态，隐藏 VS Code 内部对象。 */
  function sessionStatus(session, active) {
    if (!session) return { active: false, state: 'inactive' };
    const rec = recordFor(session) || {};
    const text = clipText(rec.text || '', 160);
    const lastError = clipText(rec.lastError || '', 200);
    return {
      active: !!active,
      ownedByMcp: managed.has(String(session.id)),
      sessionId: String(session.id),
      name: clipText(session.name || '', 120).text,
      state: rec.state || (active ? 'unknown' : 'terminated'),
      reason: rec.reason || '',
      threadId: rec.threadId || null,
      text: text.text,
      textTruncated: text.truncated,
      allThreadsStopped: rec.allThreadsStopped == null ? null : !!rec.allThreadsStopped,
      hitBreakpointIds: Array.isArray(rec.hitBreakpointIds) ? rec.hitBreakpointIds.slice() : [],
      lastError: lastError.text || null
    };
  }

  /** 返回产品仓当前根目录，缺少配对工程时抛出明确错误。 */
  function currentRoot() {
    return deps.root || loadShared('pair').resolvePair().root;
  }

  /** 返回调试状态和产物准备情况，只读取本地信息，不启动 J-Link。 */
  async function status() {
    const root = currentRoot();
    const active = activeSession();
    if (!active && activeLease) releaseLease();
    let artifact = null;
    let artifactCache = null;
    let error = null;
    try {
      const ready = await readinessResult(root, false);
      artifact = ready.value;
      artifactCache = {
        cached: ready.cached, generatedAt: ready.generatedAt, ageMs: ready.ageMs,
        ttlMs: ready.ttlMs, policy: 'build-input-snapshot-ttl'
      };
    } catch (e) { error = asError(e).message; }
    let writes = { enabled: false, rangeCount: 0, error: null };
    try {
      const policy = writePolicy(root);
      writes = { enabled: policy.enabled, rangeCount: policy.ranges.length, error: null };
    } catch (writeError) { writes.error = asError(writeError).message; }
    const layout = require('./keil_layout').resolveKeilLayout(root);
    return {
      schema: 1, readOnly: true, root, flavor: layout.flavor, target: layout.defaultTarget,
      session: sessionStatus(active, !!active),
      managedSessionCount: managed.size,
      operationLockHeld: !!activeLease,
      cacheKind: artifactCache ? (artifactCache.cached ? 'full-hit' : 'generated') : 'none',
      artifactCache: artifactCache,
      artifact: artifact ? { fresh: !!artifact.fresh, reasons: (artifact.reasons || []).slice(0, 12), axfExists: !!(artifact.axf && artifact.axf.exists) } : null,
      writes,
      readinessError: error
    };
  }

  /** 以无界面方式执行调试准备，复用工程锁和现有 AXF/GDB 映射生成逻辑。 */
  async function prepareDebug(args) {
    if (activeSession()) throw new Error('已有调试会话，请先停止再准备调试产物');
    const root = currentRoot();
    const timeoutMs = Number(args && args.timeoutMs) || Number(require('./keil_config').getNumber(root, 'buildTimeoutMs', 600000)) || 600000;
    const result = await prepare(root, timeoutMs);
    if (result.code) throw new Error('准备调试失败，退出码 ' + result.code);
    const readyResult = await readinessResult(root, true);
    const ready = readyResult.value;
    const logs = result.logs || [];
    return {
      schema: 1, success: true, action: 'prepare',
      logs: logs.slice(-3).map((line) => clipText(line, 200).text), logsOmitted: Math.max(0, logs.length - 3),
      artifact: { fresh: !!ready.fresh, reasons: (ready.reasons || []).slice(0, 8), axfExists: !!(ready.axf && ready.axf.exists) }
    };
  }

  /** 核查当前构建产物并由 MCP 保持 Cortex-Debug 所有权，启动现有原生“调试”配置。 */
  async function startDebug(args) {
    if (pendingStart) throw new Error('已有调试会话正在启动');
    if (activeSession()) throw new Error('已有活动调试会话；MCP 不抢占用户或其他工具的调试');
    const root = currentRoot();
    if (!api || typeof api.startDebugging !== 'function') throw new Error('当前编辑器不支持 vscode.debug.startDebugging');
    const timeoutMs = Number(args && args.timeoutMs) || Number(require('./keil_config').getNumber(root, 'buildTimeoutMs', 600000)) || 600000;
    const lease = await acquireLease(root, { purpose: 'yt-keil:debug', timeoutMs });
    activeLease = lease;
    activeLeaseRoot = root;
    let prepared;
    try {
      const checkedResult = await readinessResult(root, true);
      const checked = checkedResult.value;
      if (!checked.axf || !checked.axf.exists) throw new Error('缺少 AXF 调试产物，请先成功编译');
      if (!checked.fresh && !(args && args.allowStale)) throw new Error('AXF 不是当前源码和配置对应的成功构建（' + (checked.reasons || []).join(', ') + '）；请先编译或显式 allowStale=true');
      prepared = await prepare(root, timeoutMs, lease.token);
      if (prepared.code) throw new Error('准备调试失败，退出码 ' + prepared.code);
      if (activeSession()) throw new Error('已有活动调试会话；MCP 不抢占用户或其他工具的调试');
      const config = debugConfig(root, '调试');
      delete config.preLaunchTask;
      const folders = host.workspace && Array.isArray(host.workspace.workspaceFolders) ? host.workspace.workspaceFolders : [];
      const folder = folders.find((item) => path.resolve(item.uri.fsPath).toLowerCase() === path.resolve(root).toLowerCase());
      pendingStart = { sessionId: '', startedAt: Date.now() };
      const accepted = await api.startDebugging(folder, config);
      if (!accepted) throw new Error('VS Code 拒绝了 Cortex-Debug 启动请求');
      await waitUntil(() => {
        if (pendingStart && pendingStart.sessionId) return true;
        const active = activeSession();
        if (active) {
          pendingStart.sessionId = String(active.id);
          managed.set(String(active.id), active);
          return true;
        }
        return false;
      }, 10000);
      if (!pendingStart.sessionId) throw new Error('Cortex-Debug 启动超时，未收到调试会话开始事件');
      const sessionId = pendingStart.sessionId;
      pendingStart = null;
      const settleMs = Math.max(100, Math.min(30000, Number(args && args.settleMs) || 8000));
      await waitUntil(() => {
        const rec = records.get(sessionId);
        return !!(rec && (rec.state === 'stopped' || rec.state === 'running'));
      }, settleMs);
      const session = managed.get(sessionId) || activeSession();
      const logs = prepared.logs || [];
      // AXF 已复制到 .yt/output.axf，调试运行期间释放锁以允许继续编译。
      releaseLease();
      return {
        schema: 1, success: true, action: 'start',
        preparedLogs: logs.slice(-3).map((line) => clipText(line, 200).text), preparedLogsOmitted: Math.max(0, logs.length - 3),
        session: sessionStatus(session, !!session)
      };
    } catch (error) {
      pendingStart = null;
      const active = activeSession();
      if (active && activeLease && managed.has(String(active.id))) {
        try { await api.stopDebugging(active); } catch (_) { /* 启动失败后的会话已经消失 */ }
        const ended = await waitUntil(() => !activeSession(), 3000);
        if (!ended) throw error;
      }
      releaseLease();
      throw error;
    }
  }

  /** 停止指定的 MCP 管理会话并等待终止事件，不触碰用户手动会话。 */
  async function stopDebug(args) {
    if (!api || typeof api.stopDebugging !== 'function') throw new Error('当前编辑器不支持 vscode.debug.stopDebugging');
    const session = selectSession(args, true);
    const id = String(session.id);
    const timeoutMs = Math.max(100, Math.min(30000, Number(args && args.timeoutMs) || 5000));
    await api.stopDebugging(session);
    const ended = await waitUntil(() => {
      const rec = records.get(id);
      return !managed.has(id) || !!(rec && rec.state === 'terminated');
    }, timeoutMs);
    if (ended && !managed.size) releaseLease();
    const current = activeSession();
    const stillActive = !!(current && String(current.id) === id);
    const rec = records.get(id) || {};
    return { schema: 1, success: ended, action: 'stop', sessionId: id, active: stillActive, timedOut: !ended, state: rec.state || 'unknown' };
  }

  /** 发送 DAP continue，并确认会话进入 running 或超时后返回实际状态。 */
  async function resume(args) {
    const session = selectSession(args, true);
    const timeoutMs = Number(args && args.timeoutMs) || 5000;
    const rec = recordFor(session);
    if (rec && rec.state === 'running') return { schema: 1, session: sessionStatus(session, true), requested: false, reason: 'already-running' };
    const threadId = await resolveThread(session, args, timeoutMs);
    await request(session, 'continue', { threadId, singleThread: false }, timeoutMs);
    await waitUntil(() => { const current = records.get(String(session.id)); return !!(current && current.state === 'running'); }, timeoutMs);
    return { schema: 1, session: sessionStatus(session, true), requested: true, threadId };
  }

  /** 发送 DAP pause 并等待目标进入 stopped。 */
  async function pause(args) {
    const session = selectSession(args, true);
    const timeoutMs = Number(args && args.timeoutMs) || 5000;
    const rec = recordFor(session);
    if (rec && rec.state === 'stopped') return { schema: 1, session: sessionStatus(session, true), requested: false, reason: 'already-stopped' };
    const threadId = await resolveThread(session, args, timeoutMs);
    await request(session, 'pause', { threadId }, timeoutMs);
    await waitUntil(() => { const current = records.get(String(session.id)); return !!(current && current.state === 'stopped'); }, timeoutMs);
    return { schema: 1, session: sessionStatus(session, true), requested: true, threadId };
  }

  /** 发送单步 DAP 请求并等待下一次 stopped 事件。 */
  async function step(args) {
    const session = selectSession(args, true);
    requireStopped(session);
    const timeoutMs = Number(args && args.timeoutMs) || 5000;
    const threadId = await resolveThread(session, args, timeoutMs);
    const command = args.mode === 'into' ? 'stepIn' : (args.mode === 'out' ? 'stepOut' : (args.mode === 'over' ? 'next' : ''));
    if (!command) throw new Error('step mode 必须是 over、into 或 out');
    const before = records.get(String(session.id)).revision;
    await request(session, command, { threadId }, timeoutMs);
    await waitUntil(() => {
      const rec = records.get(String(session.id));
      return rec.state === 'stopped' && rec.revision !== before;
    }, timeoutMs);
    return { schema: 1, session: sessionStatus(session, true), requested: command, threadId };
  }

  /** 通过标准 DAP restart 请求重启目标并等待下一条 stopped 或 running 事件。 */
  async function restart(args) {
    const session = selectSession(args, true);
    const timeoutMs = Number(args && args.timeoutMs) || 8000;
    const before = records.get(String(session.id)).revision;
    await request(session, 'restart', {}, timeoutMs);
    await waitUntil(() => {
      const rec = records.get(String(session.id));
      return rec.revision !== before && (rec.state === 'stopped' || rec.state === 'running');
    }, timeoutMs);
    return { schema: 1, session: sessionStatus(session, true), requested: 'restart' };
  }

  /** 读取目标线程列表，允许人工会话供观察，写控制仍只限 MCP 会话。 */
  async function threads(args) {
    const session = selectSession(args, false);
    const result = await request(session, 'threads', {}, Number(args && args.timeoutMs) || 5000);
    const all = result && Array.isArray(result.threads) ? result.threads : [];
    const list = all.slice(0, 100).map((item) => ({ id: item.id, name: clipText(item.name || '', 120).text }));
    return { schema: 1, sessionId: String(session.id), threads: list, omitted: Math.max(0, all.length - list.length) };
  }

  /** 读取已暂停线程的调用栈，默认最多返回 12 帧并省略适配器展示冗余字段。 */
  async function stack(args) {
    const session = selectSession(args, false);
    requireStopped(session);
    const timeoutMs = Number(args && args.timeoutMs) || 5000;
    const threadId = await resolveThread(session, args, timeoutMs);
    const result = await request(session, 'stackTrace', {
      threadId, startFrame: Math.max(0, Number(args && args.startFrame) || 0),
      levels: Math.max(1, Math.min(50, Number(args && args.levels) || 12))
    }, timeoutMs);
    const raw = result && Array.isArray(result.stackFrames) ? result.stackFrames : [];
    const frames = raw.map((frame) => {
      const source = frame.source || {};
      return {
        id: frame.id, name: clipText(frame.name || '', 160).text,
        file: clipText(source.path || source.name || '', 300).text,
        line: frame.line || 0, column: frame.column || 0,
        address: frame.instructionPointerReference || null
      };
    });
    return { schema: 1, sessionId: String(session.id), threadId, stackFrames: frames, totalFrames: result && result.totalFrames || null, omitted: Math.max(0, (result && result.totalFrames || raw.length) - raw.length) };
  }

  /** 读取指定栈帧的作用域列表。 */
  async function scopes(args) {
    const session = selectSession(args, false);
    requireStopped(session);
    if (!Number.isInteger(args.frameId) || args.frameId < 0) throw new Error('缺少有效 frameId');
    const result = await request(session, 'scopes', { frameId: args.frameId }, Number(args.timeoutMs) || 5000);
    const raw = result && Array.isArray(result.scopes) ? result.scopes : [];
    const scopes = raw.map((item) => ({ name: clipText(item.name || '', 120).text, variablesReference: item.variablesReference, expensive: !!item.expensive }));
    return { schema: 1, sessionId: String(session.id), frameId: args.frameId, scopes };
  }

  /** 按 variablesReference 读取变量，限制每次数量避免报告过大。 */
  async function variables(args) {
    const session = selectSession(args, false);
    requireStopped(session);
    const reference = Number(args.variablesReference);
    if (!Number.isInteger(reference) || reference < 1) throw new Error('variablesReference 必须大于 0');
    const start = Math.max(0, Number(args.start) || 0);
    const count = Math.max(1, Math.min(200, Number(args.count) || 100));
    const params = { variablesReference: reference };
    if (args.filter === 'indexed' || args.filter === 'named') {
      params.filter = args.filter;
      params.start = start;
      params.count = count;
    }
    const result = await request(session, 'variables', params, Number(args.timeoutMs) || 5000);
    const all = result && Array.isArray(result.variables) ? result.variables : [];
    const values = params.filter ? all : all.slice(start, start + count);
    const variables = values.map((item) => {
      const value = clipText(item.value == null ? '' : item.value, 512);
      const out = { name: clipText(item.name || '', 160).text, value: value.text, variablesReference: item.variablesReference || 0 };
      if (value.truncated) out.valueTruncated = true;
      if (item.type) out.type = clipText(item.type, 80).text;
      if (item.evaluateName) out.evaluateName = clipText(item.evaluateName, 200).text;
      return out;
    });
    return { schema: 1, sessionId: String(session.id), variablesReference: reference, variables, omitted: Math.max(0, all.length - (params.filter ? all.length : Math.min(all.length, start + count))) };
  }

  /** 读取 Cortex-M 常用寄存器，逐项返回成功值或适配器错误。 */
  async function registers(args) {
    const session = selectSession(args, false);
    requireStopped(session);
    const names = Array.isArray(args.names) && args.names.length ? args.names : DEFAULT_REGISTERS;
    if (names.length > 40) throw new Error('一次最多读取 40 个寄存器');
    for (const name of names) if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error('寄存器名无效: ' + name);
    const timeoutMs = Number(args.timeoutMs) || 5000;
    const values = {};
    for (const name of names) {
      try {
        const params = { expression: '$' + name, context: 'watch' };
        if (Number.isInteger(args.frameId)) params.frameId = args.frameId;
        const result = await request(session, 'evaluate', params, timeoutMs);
        const value = clipText(result && result.result, 256);
        values[name] = { value: value.text, type: clipText(result && result.type || '', 48).text, variablesReference: result && result.variablesReference || 0 };
      } catch (error) {
        values[name] = { error: asError(error).message };
      }
    }
    return { schema: 1, sessionId: String(session.id), registers: values };
  }

  /** 在已暂停目标上执行只读表达式求值，拒绝赋值、圆括号和函数调用。 */
  async function evaluate(args) {
    const session = selectSession(args, false);
    requireStopped(session);
    const expression = String(args.expression || '').trim();
    if (!expression) throw new Error('缺少 expression');
    if (expression.length > 2000) throw new Error('expression 过长');
    if (!expressionIsSafe(expression)) {
      throw new Error('表达式不是允许的只读简单表达式；写入请使用受控 debug write 工具');
    }
    const context = args.context === 'hover' ? 'hover' : 'watch';
    const params = { expression, context };
    if (Number.isInteger(args.frameId)) params.frameId = args.frameId;
    const result = await request(session, 'evaluate', params, Number(args.timeoutMs) || 5000);
    const value = clipText(result && result.result, 1024);
    return { schema: 1, sessionId: String(session.id), expression, context, result: value.text, resultTruncated: value.truncated, type: clipText(result && result.type || '', 80).text, variablesReference: result && result.variablesReference || 0 };
  }

  /** 通过 DAP readMemory 读取有限目标内存并以十六进制返回，永不写内存。 */
  async function readMemory(args) {
    const session = selectSession(args, false);
    requireStopped(session);
    const address = parseAddress(args.address);
    const count = Number(args.count);
    if (!Number.isInteger(count) || count < 1 || count > 4096) throw new Error('count 必须在 1 到 4096 之间');
    const result = await request(session, 'readMemory', { memoryReference: '0x' + address.toString(16), count }, Number(args.timeoutMs) || 5000);
    const buffer = result && result.data ? Buffer.from(result.data, 'base64') : Buffer.alloc(0);
    return { schema: 1, sessionId: String(session.id), address: result && result.address || '0x' + address.toString(16), bytes: buffer.length, unreadableBytes: result && result.unreadableBytes || 0, hex: buffer.toString('hex') };
  }

  /** 在默认关闭的写入策略下，经逐次确认后修改一个变量并返回适配器结果。 */
  async function writeVariable(args) {
    const root = currentRoot();
    requireWritePolicy(root);
    const session = selectSession(args, true);
    requireStopped(session);
    const reference = Number(args.variablesReference);
    const name = String(args.name || '');
    const value = String(args.value == null ? '' : args.value);
    if (!Number.isInteger(reference) || reference < 1) throw new Error('variablesReference 必须大于 0');
    if (!name || name.length > 256 || /[\x00-\x1f]/.test(name)) throw new Error('变量名无效');
    if (value.length > 512 || /\x00/.test(value)) throw new Error('变量值无效或过长');
    const timeoutMs = Number(args.timeoutMs) || 5000;
    const listed = await request(session, 'variables', { variablesReference: reference }, timeoutMs);
    const current = listed && Array.isArray(listed.variables) ? listed.variables.find((item) => item && item.name === name) : null;
    if (!current) throw new Error('当前作用域中没有找到变量: ' + name);
    const info = await confirmTargetWrite(root, session, 'write_variable', name + ' @ ' + reference, current.value, value);
    const result = await executeAuditedWrite(root, info, () => request(session, 'setVariable', {
      variablesReference: reference, name, value
    }, timeoutMs));
    return { schema: 1, sessionId: String(session.id), variablesReference: reference, name, previous: current.value, value: result && result.value, type: result && result.type || '', newVariablesReference: result && result.variablesReference || 0 };
  }

  /** 在配置允许的内存范围内，经逐次确认后写内存并尽可能回读校验。 */
  async function writeMemory(args) {
    const root = currentRoot();
    const policy = requireWritePolicy(root);
    const session = selectSession(args, true);
    requireStopped(session);
    const address = parseAddress(args.address);
    const bytes = parseHexBytes(args.hex);
    const end = address + bytes.length - 1;
    if (!policy.ranges.length) throw new Error('未配置 keil.debugWrites.memoryRanges，拒绝写入任何目标内存');
    if (!Number.isSafeInteger(end) || !policy.ranges.some((range) => address >= range.start && end <= range.end)) {
      throw new Error('内存写入范围不在 keil.debugWrites.memoryRanges 允许范围内: 0x' + address.toString(16) + '-0x' + end.toString(16));
    }
    const timeoutMs = Number(args.timeoutMs) || 5000;
    let previousHex = '';
    try {
      const old = await request(session, 'readMemory', { memoryReference: '0x' + address.toString(16), count: bytes.length }, timeoutMs);
      previousHex = old && old.data ? Buffer.from(old.data, 'base64').toString('hex') : '';
    } catch (_) { previousHex = ''; }
    const detailValue = '0x' + address.toString(16) + ' [' + bytes.length + ' 字节] ' + bytes.toString('hex');
    const info = await confirmTargetWrite(root, session, 'write_memory', detailValue, previousHex || '无法读取', bytes.toString('hex'));
    await executeAuditedWrite(root, info, () => request(session, 'writeMemory', {
      memoryReference: '0x' + address.toString(16), data: bytes.toString('base64')
    }, timeoutMs));
    let readbackHex = '';
    let verified = null;
    try {
      const after = await request(session, 'readMemory', { memoryReference: '0x' + address.toString(16), count: bytes.length }, timeoutMs);
      readbackHex = after && after.data ? Buffer.from(after.data, 'base64').toString('hex') : '';
      verified = readbackHex.toLowerCase() === bytes.toString('hex');
    } catch (_) { verified = null; }
    return { schema: 1, sessionId: String(session.id), address: '0x' + address.toString(16), bytes: bytes.length, hex: bytes.toString('hex'), previousHex, readbackHex, verified };
  }

  /** 在启用写入并经逐次确认后，通过受限 GDB 寄存器赋值修改一个处理器寄存器。 */
  async function writeRegister(args) {
    const root = currentRoot();
    requireWritePolicy(root);
    const session = selectSession(args, true);
    requireStopped(session);
    const name = String(args.name || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error('寄存器名无效');
    const literal = parseRegisterLiteral(args.value);
    const timeoutMs = Number(args.timeoutMs) || 5000;
    let previous = '';
    const readParams = { expression: '$' + name, context: 'watch' };
    if (Number.isInteger(args.frameId)) readParams.frameId = args.frameId;
    try { const old = await request(session, 'evaluate', readParams, timeoutMs); previous = old && old.result || ''; } catch (_) { previous = ''; }
    const info = await confirmTargetWrite(root, session, 'write_register', '$' + name, previous || '无法读取', literal);
    const params = { expression: '$' + name + ' = ' + literal, context: 'repl' };
    if (Number.isInteger(args.frameId)) params.frameId = args.frameId;
    const result = await executeAuditedWrite(root, info, () => request(session, 'evaluate', params, timeoutMs));
    const resultValue = clipText(result && result.result, 256);
    return { schema: 1, sessionId: String(session.id), name, previous: clipText(previous, 256).text, value: literal, result: resultValue.text, type: clipText(result && result.type || '', 80).text };
  }

  /** 返回 VS Code 中的源码断点及 MCP 管理标记，方便代理避免删除人工断点。 */
  function breakpointsList() {
    const all = api && Array.isArray(api.breakpoints) ? api.breakpoints : [];
    const breakpoints = all.slice(0, 100).map((bp) => {
      const location = bp.location || bp;
      const uri = location && location.uri;
      const item = {
        id: bp.id == null ? null : bp.id,
        file: clipText(uri && uri.fsPath ? uri.fsPath : '', 300).text,
        line: location && location.range ? location.range.start.line + 1 : null,
        managedByMcp: managedBreakpoints.some((entry) => entry.breakpoint === bp || (bp.id != null && entry.id === bp.id))
      };
      const column = location && location.range ? location.range.start.character + 1 : 1;
      if (column > 1) item.column = column;
      if (bp.enabled === false) item.enabled = false;
      if (bp.condition) item.condition = clipText(bp.condition, 160).text;
      if (bp.hitCondition) item.hitCondition = clipText(bp.hitCondition, 80).text;
      if (bp.logMessage) item.logMessage = clipText(bp.logMessage, 240).text;
      return item;
    });
    return { schema: 1, breakpoints, omitted: Math.max(0, all.length - breakpoints.length) };
  }

  /** 批量校验并添加产品仓源码断点，只把本次 MCP 创建的对象登记为可移除。 */
  function breakpointsSet(args, root) {
    if (!api || typeof api.addBreakpoints !== 'function' || typeof host.SourceBreakpoint !== 'function') throw new Error('当前编辑器不支持添加源码断点');
    const input = Array.isArray(args.breakpoints) ? args.breakpoints : [];
    if (!input.length || input.length > 50) throw new Error('breakpoints 必须包含 1 到 50 项');
    const prepared = input.map((item) => {
      if (!item || !item.file || !Number.isInteger(item.line) || item.line < 1) throw new Error('每个断点都需要 file 和正整数 line');
      const absolute = resolveProjectFile(root, item.file);
      const position = new host.Position(item.line - 1, Math.max(0, (Number(item.column) || 1) - 1));
      const location = typeof host.Location === 'function' ? new host.Location(host.Uri.file(absolute), position) : { uri: host.Uri.file(absolute), range: { start: position, end: position } };
      const breakpoint = new host.SourceBreakpoint(location, item.enabled !== false, item.condition || undefined, item.hitCondition || undefined, item.logMessage || undefined);
      return { breakpoint, file: absolute, line: item.line, column: Number(item.column) || 1 };
    });
    api.addBreakpoints(prepared.map((item) => item.breakpoint));
    for (const item of prepared) {
      item.id = item.breakpoint.id == null ? null : item.breakpoint.id;
      managedBreakpoints.push(item);
    }
    return { schema: 1, added: prepared.map((item) => ({ id: item.id, file: item.file, line: item.line, column: item.column })) };
  }

  /** 移除单个由 MCP 创建的断点，按 id 或文件行号精确定位。 */
  function breakpointsRemove(args, root) {
    if (!api || typeof api.removeBreakpoints !== 'function') throw new Error('当前编辑器不支持移除断点');
    const id = Number.isInteger(args.id) ? args.id : null;
    const file = args.file ? resolveProjectFile(root, args.file) : '';
    const line = Number.isInteger(args.line) ? args.line : null;
    if (id == null && (!file || !line)) throw new Error('请提供 id，或同时提供 file 和 line');
    const index = managedBreakpoints.findIndex((entry) => id != null ? (entry.id === id || entry.breakpoint.id === id) : (entry.file === file && entry.line === line && (!Number.isInteger(args.column) || entry.column === args.column)));
    if (index < 0) throw new Error('没有找到由本 MCP 管理的对应断点');
    const entry = managedBreakpoints.splice(index, 1)[0];
    api.removeBreakpoints([entry.breakpoint]);
    return { schema: 1, removed: { id: entry.id, file: entry.file, line: entry.line, column: entry.column } };
  }

  /** 清除全部或指定文件的 MCP 断点，保留用户手动设置的源码断点。 */
  function breakpointsClear(args, root) {
    if (!api || typeof api.removeBreakpoints !== 'function') throw new Error('当前编辑器不支持移除断点');
    const file = args && args.file ? resolveProjectFile(root, args.file) : '';
    const removed = [];
    const kept = [];
    for (const entry of managedBreakpoints) {
      if (!file || entry.file === file) removed.push(entry);
      else kept.push(entry);
    }
    if (removed.length) api.removeBreakpoints(removed.map((entry) => entry.breakpoint));
    managedBreakpoints.splice(0, managedBreakpoints.length, ...kept);
    return { schema: 1, removed: removed.length };
  }

  /** 执行一个调试 MCP 工具并返回结构化结果，扩展宿主线程异步调用。 */
  async function invoke(name, args) {
    const input = args && typeof args === 'object' ? args : {};
    if (name === 'yt_debug_status') return status();
    if (name === 'yt_debug_control') {
      if (input.action === 'prepare') return prepareDebug(input);
      if (input.action === 'start') return startDebug(input);
      if (input.action === 'stop') return stopDebug(input);
      if (input.action === 'pause') return pause(input);
      if (input.action === 'resume') return resume(input);
      if (input.action === 'step') return step(input);
      if (input.action === 'restart') return restart(input);
      throw new Error('未知 debug control action: ' + input.action);
    }
    if (name === 'yt_debug_inspect') {
      if (input.action === 'threads') return threads(input);
      if (input.action === 'stack') return stack(input);
      if (input.action === 'scopes') return scopes(input);
      if (input.action === 'variables') return variables(input);
      if (input.action === 'registers') return registers(input);
      if (input.action === 'evaluate') return evaluate(input);
      if (input.action === 'read_memory') return readMemory(input);
      if (input.action === 'breakpoints') return breakpointsList();
      throw new Error('未知 debug inspect action: ' + input.action);
    }
    if (name === 'yt_debug_breakpoints') {
      if (input.action === 'set') return breakpointsSet(input, currentRoot());
      if (input.action === 'remove') return breakpointsRemove(input, currentRoot());
      if (input.action === 'clear') return breakpointsClear(input, currentRoot());
      throw new Error('未知 debug breakpoints action: ' + input.action);
    }
    if (name === 'yt_debug_write') {
      if (input.action === 'variable') return writeVariable(input);
      if (input.action === 'memory') return writeMemory(input);
      if (input.action === 'register') return writeRegister(input);
      throw new Error('未知 debug write action: ' + input.action);
    }
    throw new Error('未知调试工具 ' + name);
  }

  /** 返回当前是否存在任何原生调试会话，供构建和烧录入口做冲突保护。 */
  function hasActiveSession() {
    return !!activeSession();
  }

  /** 释放控制器注册的监听和 MCP 调试资源，扩展停用时调用。 */
  function dispose() {
    if (!api) return;
    for (const session of Array.from(managed.values())) {
      try { api.stopDebugging(session); } catch (_) { /* 会话已经消失 */ }
    }
    releaseLease();
    for (const disposable of disposables) {
      try { disposable.dispose(); } catch (_) { /* 监听已经释放 */ }
    }
    disposables = [];
  }

  return { install, invoke, hasActiveSession, dispose, activeLeaseRoot: () => activeLeaseRoot };
}

module.exports = { DEBUG_TOOLS, createDebugController, expressionIsSafe, parseAddress, parseMemoryRanges, parseHexBytes, parseRegisterLiteral };
