'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEBUG_TOOLS, createDebugController, expressionIsSafe, parseAddress, parseMemoryRanges, parseHexBytes, parseRegisterLiteral } = require('../src/debug_mcp');
const { KEIL_TOOLS } = require('../src/extension');

/** 创建可驱动 Cortex-Debug 事件和 DAP 请求的假宿主，测试调试 MCP 控制器。 */
function createHost(root) {
  let startListener = null;
  let terminateListener = null;
  let breakpointListener = null;
  let trackerFactory = null;
  let tracker = null;
  let active = null;
  let nextBreakpointId = 1;
  const breakpoints = [];
  const requests = [];
  const memory = Buffer.from([0x12, 0x34, 0, 0, 0, 0, 0, 0]);
  const session = {
    id: 'debug-1', name: '调试', type: 'cortex-debug',
    configuration: { name: '调试', type: 'cortex-debug', request: 'attach', servertype: 'jlink' },
    async customRequest(command, args) {
      requests.push({ command, args: args || {} });
      if (command === 'threads') return { threads: [{ id: 1, name: 'main' }] };
      if (command === 'stackTrace') return { stackFrames: [{ id: 10, name: 'main', line: 12, column: 1, instructionPointerReference: '0x08000100', presentationHint: 'normal', source: { path: 'C:/product/User/main.c', name: 'main.c', extra: 'omit' } }], totalFrames: 1 };
      if (command === 'scopes') return { scopes: [{ name: 'Locals', variablesReference: 11, expensive: false }] };
      if (command === 'variables') {
        return { variables: args.variablesReference === 12
          ? [{ name: 'blob', value: 'x'.repeat(600), type: 'char[]', variablesReference: 0 }]
          : [{ name: 'value', value: '7', variablesReference: 0 }] };
      }
      if (command === 'setVariable') return { value: args.value, type: 'int', variablesReference: 0 };
      if (command === 'evaluate') {
        const assigned = / = (.+)$/.exec(args.expression);
        return { result: assigned ? assigned[1] : (args.expression === '$pc' ? '0x08000000' : (args.expression === 'blob_value' ? 'y'.repeat(2000) : '42')), type: 'int', variablesReference: 0 };
      }
      if (command === 'readMemory') {
        const offset = parseInt(args.memoryReference, 16) - 0x20000000;
        return { address: args.memoryReference, data: memory.slice(offset, offset + args.count).toString('base64'), unreadableBytes: 0 };
      }
      if (command === 'writeMemory') {
        const offset = parseInt(args.memoryReference, 16) - 0x20000000;
        Buffer.from(args.data, 'base64').copy(memory, offset);
        return {};
      }
      if (command === 'continue') setTimeout(() => tracker.onDidSendMessage({ type: 'event', event: 'continued', body: { threadId: 1 } }), 10);
      if (command === 'pause' || command === 'next' || command === 'restart') setTimeout(() => tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: command === 'pause' ? 'pause' : 'step', threadId: 1, allThreadsStopped: true } }), 10);
      return {};
    }
  };
  class Position { constructor(line, character) { this.line = line; this.character = character; } }
  class Location { constructor(uri, position) { this.uri = uri; this.range = { start: position, end: position }; } }
  class SourceBreakpoint {
    constructor(location, enabled, condition, hitCondition, logMessage) {
      this.location = location; this.enabled = enabled; this.condition = condition;
      this.hitCondition = hitCondition; this.logMessage = logMessage; this.id = 0;
    }
  }
  const host = {
    debug: {
      get activeDebugSession() { return active; },
      get breakpoints() { return breakpoints; },
      setActive(value) { active = value; },
      onDidStartDebugSession(fn) { startListener = fn; return { dispose() { startListener = null; } }; },
      onDidTerminateDebugSession(fn) { terminateListener = fn; return { dispose() { terminateListener = null; } }; },
      onDidChangeBreakpoints(fn) { breakpointListener = fn; return { dispose() { breakpointListener = null; } }; },
      registerDebugAdapterTrackerFactory(type, factory) { trackerFactory = factory; return { dispose() { trackerFactory = null; } }; },
      async startDebugging() {
        active = session;
        startListener(session);
        tracker = trackerFactory.createDebugAdapterTracker(session);
        setTimeout(() => tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: 'entry', threadId: 1, allThreadsStopped: true } }), 10);
        return true;
      },
      async stopDebugging(value) { active = null; terminateListener(value); },
      addBreakpoints(items) {
        for (const item of items) { item.id = nextBreakpointId++; breakpoints.push(item); }
        if (breakpointListener) breakpointListener({ added: items, removed: [], changed: [] });
      },
      removeBreakpoints(items) {
        for (const item of items) { const index = breakpoints.indexOf(item); if (index >= 0) breakpoints.splice(index, 1); }
        if (breakpointListener) breakpointListener({ added: [], removed: items, changed: [] });
      }
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: root } }] },
    commands: { executeCommand: async () => null },
    Uri: { file: (fsPath) => ({ fsPath }) },
    Position, Location, SourceBreakpoint
  };
  return { host, session, breakpoints, requests, memory, Position, Location, SourceBreakpoint };
}

/** 运行调试 MCP 的启动、观察、控制、安全求值、内存和断点端到端桩测试。 */
module.exports = async function runDebugMcpTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-debug-mcp-'));
  fs.mkdirSync(path.join(root, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '');
  const fake = createHost(root);
  let released = 0;
  let leaseHeld = false;
  let writeConfig = { enabled: false, memoryRanges: [] };
  let confirmResult = true;
  let confirmCount = 0;
  let readinessCalls = 0;
  const controller = createDebugController(fake.host, {
    root,
    readiness: async () => {
      readinessCalls += 1;
      return { fresh: true, reasons: [], axf: { exists: true }, hex: { exists: true } };
    },
    prepare: async () => ({ code: 0, logs: ['prepared'] }),
    acquireLease: async () => {
      leaseHeld = true;
      let done = false;
      return { release() {
        if (done) return;
        done = true;
        leaseHeld = false;
        released += 1;
      } };
    },
    debugConfiguration: () => ({ name: '调试', type: 'cortex-debug', request: 'attach' }),
    getWriteConfig: () => writeConfig,
    confirmWrite: async () => { confirmCount += 1; return confirmResult; }
  });
  const context = { subscriptions: [] };
  controller.install(context);
  try {
    assert.strictEqual(DEBUG_TOOLS.length, 5);
    assert(KEIL_TOOLS.some((item) => item.name === 'yt_debug_status'));
    assert(KEIL_TOOLS.some((item) => item.name === 'yt_flash'));
    assert(DEBUG_TOOLS.some((item) => item.name === 'yt_debug_control'));
    assert(DEBUG_TOOLS.some((item) => item.name === 'yt_debug_inspect'));
    assert(DEBUG_TOOLS.some((item) => item.name === 'yt_debug_breakpoints'));
    assert(DEBUG_TOOLS.some((item) => item.name === 'yt_debug_write'));
    assert.strictEqual(controller.hasActiveSession(), false);
    assert.strictEqual(expressionIsSafe('*value_ptr + 1'), true);
    assert.strictEqual(expressionIsSafe('*(unsigned int*)0x20000000'), false);
    assert.strictEqual(expressionIsSafe('motor_start(1)'), false);
    assert.strictEqual(expressionIsSafe('counter++'), false);
    assert.strictEqual(parseAddress('0x20000000'), 0x20000000);
    assert.deepStrictEqual(parseMemoryRanges(['0x20000000-0x200000ff'])[0].start, 0x20000000);
    assert.strictEqual(parseHexBytes('aa bb').toString('hex'), 'aabb');
    assert.strictEqual(parseRegisterLiteral('0x20000001'), '0x20000001');
    assert.throws(() => parseAddress('bad'), /地址无效/);
    let value = await controller.invoke('yt_debug_status', {});
    assert.strictEqual(value.session.active, false);
    assert.strictEqual(value.artifact.axfExists, true);
    assert.strictEqual(value.artifact.axf, undefined);
    assert.strictEqual(value.artifactCache.cached, false);
    assert.strictEqual(readinessCalls, 1);
    value = await controller.invoke('yt_debug_status', {});
    assert.strictEqual(value.artifactCache.cached, true);
    assert.strictEqual(readinessCalls, 1);
    assert.strictEqual((await controller.invoke('yt_debug_control', { action: 'prepare' })).success, true);
    assert.strictEqual(readinessCalls, 2);
    const started = await controller.invoke('yt_debug_control', { action: 'start', settleMs: 500 });
    assert.strictEqual(started.success, true);
    assert.strictEqual(started.session.ownedByMcp, true);
    assert.strictEqual(started.session.state, 'stopped');
    assert.strictEqual(controller.hasActiveSession(), true);
    assert.strictEqual(leaseHeld, false);
    assert.strictEqual(released, 1);
    value = await controller.invoke('yt_debug_status', {});
    assert.strictEqual(value.operationLockHeld, false);
    assert.strictEqual(value.artifactCache.cached, true);
    assert.strictEqual(readinessCalls, 3);
    await assert.rejects(() => controller.invoke('yt_debug_control', { action: 'start', settleMs: 500 }), /已有活动调试会话/);
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'threads' })).threads[0].id, 1);
    const stack = await controller.invoke('yt_debug_inspect', { action: 'stack', threadId: 1 });
    assert.strictEqual(stack.stackFrames[0].id, 10);
    assert.strictEqual(stack.stackFrames[0].file, 'C:/product/User/main.c');
    assert.strictEqual(stack.stackFrames[0].source, undefined);
    assert.strictEqual(stack.stackFrames[0].presentationHint, undefined);
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'scopes', frameId: 10 })).scopes[0].variablesReference, 11);
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'variables', variablesReference: 11 })).variables[0].value, '7');
    const clippedVariables = await controller.invoke('yt_debug_inspect', { action: 'variables', variablesReference: 12 });
    assert.strictEqual(clippedVariables.variables[0].valueTruncated, true);
    assert(clippedVariables.variables[0].value.length <= 513);
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'registers', names: ['pc', 'r0'] })).registers.pc.value, '0x08000000');
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'evaluate', expression: 'value + 1' })).result, '42');
    const clippedEvaluate = await controller.invoke('yt_debug_inspect', { action: 'evaluate', expression: 'blob_value' });
    assert.strictEqual(clippedEvaluate.resultTruncated, true);
    assert(clippedEvaluate.result.length <= 1025);
    await assert.rejects(() => controller.invoke('yt_debug_inspect', { action: 'evaluate', expression: 'motor_start(1)' }), /受控 debug write/);
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'read_memory', address: '0x20000000', count: 2 })).hex, '1234');
    await assert.rejects(() => controller.invoke('yt_debug_write', { action: 'register', name: 'r0', value: 1 }), /写入未启用/);
    writeConfig = { enabled: true, memoryRanges: ['0x20000000-0x2000001f'] };
    confirmResult = false;
    await assert.rejects(() => controller.invoke('yt_debug_write', { action: 'register', name: 'r0', value: 1 }), /未确认调试写入/);
    assert.strictEqual(confirmCount, 1);
    confirmResult = true;
    const beforeWrites = fake.requests.length;
    const writtenRegister = await controller.invoke('yt_debug_write', { action: 'register', name: 'r0', value: '0x20000001' });
    assert.strictEqual(writtenRegister.value, '0x20000001');
    assert(fake.requests.slice(beforeWrites).some((item) => item.command === 'evaluate' && item.args.expression === '$r0 = 0x20000001'));
    const writtenVariable = await controller.invoke('yt_debug_write', { action: 'variable', variablesReference: 11, name: 'value', value: '9' });
    assert.strictEqual(writtenVariable.value, '9');
    assert(fake.requests.some((item) => item.command === 'setVariable' && item.args.name === 'value' && item.args.value === '9'));
    const writtenMemory = await controller.invoke('yt_debug_write', { action: 'memory', address: '0x20000000', hex: 'aa bb' });
    assert.strictEqual(writtenMemory.verified, true);
    assert.strictEqual(fake.memory.slice(0, 2).toString('hex'), 'aabb');
    await assert.rejects(() => controller.invoke('yt_debug_write', { action: 'memory', address: '0x20000020', hex: '01' }), /允许范围/);
    assert.strictEqual(confirmCount, 4);
    const auditFile = path.join(root, '.yt', 'run', 'debug-writes.jsonl');
    const auditLines = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert(auditLines.some((item) => item.phase === 'confirmation' && item.approved === false));
    assert(auditLines.some((item) => item.phase === 'result' && item.operation === 'write_memory' && item.success === true));
    const manual = new fake.SourceBreakpoint(new fake.Location(fake.host.Uri.file(path.join(root, 'manual.c')), new fake.Position(0, 0)), true);
    manual.id = 100;
    fake.breakpoints.push(manual);
    assert.strictEqual((await controller.invoke('yt_debug_breakpoints', { action: 'set', breakpoints: [{ file: 'User/app.c', line: 12 }] })).added.length, 1);
    let listed = await controller.invoke('yt_debug_inspect', { action: 'breakpoints' });
    assert.strictEqual(listed.breakpoints.filter((item) => item.managedByMcp).length, 1);
    await controller.invoke('yt_debug_breakpoints', { action: 'remove', file: 'User/app.c', line: 12 });
    listed = await controller.invoke('yt_debug_inspect', { action: 'breakpoints' });
    assert.strictEqual(listed.breakpoints.some((item) => item.id === 100), true);
    await controller.invoke('yt_debug_breakpoints', { action: 'set', breakpoints: [{ file: 'User/a.c', line: 1 }, { file: 'User/a.c', line: 2 }] });
    assert.strictEqual((await controller.invoke('yt_debug_breakpoints', { action: 'clear', file: 'User/a.c' })).removed, 2);
    assert.strictEqual((await controller.invoke('yt_debug_control', { action: 'resume' })).session.state, 'running');
    assert.strictEqual((await controller.invoke('yt_debug_control', { action: 'pause' })).session.state, 'stopped');
    assert.strictEqual((await controller.invoke('yt_debug_control', { action: 'step', mode: 'over', threadId: 1 })).session.state, 'stopped');
    assert.strictEqual((await controller.invoke('yt_debug_control', { action: 'restart' })).session.state, 'stopped');
    assert.strictEqual((await controller.invoke('yt_debug_control', { action: 'stop' })).active, false);
    assert(released > 0);
    fake.host.debug.setActive({ id: 'manual', name: '手动调试', type: 'cortex-debug', configuration: {}, customRequest: async () => ({ threads: [{ id: 2 }] }) });
    assert.strictEqual((await controller.invoke('yt_debug_inspect', { action: 'threads' })).threads[0].id, 2);
    await assert.rejects(() => controller.invoke('yt_debug_control', { action: 'resume' }), /手动启动/);
    await assert.rejects(() => controller.invoke('yt_debug_control', { action: 'stop' }), /手动启动/);
    fake.host.debug.setActive(null);
  } finally {
    controller.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
