'use strict';

const path = require('path');
const { spawn } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');

class LspMessageReader {
  /** 建立按 Content-Length 分帧的增量读取器。 */
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  /** 加入一段 stdout，返回其中已经完整的 LSP 消息。 */
  push(chunk) {
    if (!chunk || !chunk.length) return [];
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    const messages = [];
    for (; ;) {
      const match = /\r?\n\r?\n/.exec(this.buffer.toString('latin1', 0, Math.min(this.buffer.length, 4096)));
      if (!match) break;
      const header = this.buffer.slice(0, match.index).toString('latin1');
      const lengthMatch = /(?:^|\r?\n)content-length\s*:\s*(\d+)/i.exec(header);
      if (!lengthMatch) {
        this.buffer = this.buffer.slice(match.index + match[0].length);
        throw new Error('clangd LSP 响应缺少 Content-Length');
      }
      const length = Number(lengthMatch[1]);
      const bodyStart = match.index + match[0].length;
      if (this.buffer.length < bodyStart + length) break;
      const body = this.buffer.slice(bodyStart, bodyStart + length).toString('utf8');
      this.buffer = this.buffer.slice(bodyStart + length);
      let message;
      try { message = JSON.parse(body); }
      catch (e) { throw new Error('clangd LSP 消息不是 JSON: ' + String(e && e.message ? e.message : e)); }
      messages.push(message);
    }
    return messages;
  }
}

/** 给子进程写入一条带 Content-Length 的 LSP 消息。 */
function writeMessage(child, message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii');
  child.stdin.write(Buffer.concat([header, body]));
}

/** 比较两个 file URI 是否指向同一个本地文件。 */
function sameDocumentUri(a, b) {
  try {
    const left = process.platform === 'win32'
      ? path.resolve(fileURLToPath(a)).toLowerCase()
      : path.resolve(fileURLToPath(a));
    const right = process.platform === 'win32'
      ? path.resolve(fileURLToPath(b)).toLowerCase()
      : path.resolve(fileURLToPath(b));
    return left === right;
  } catch (_) {
    return String(a) === String(b);
  }
}

/** 判断错误是否来自 clangd 初始化、通知等待或请求超时，返回布尔值。 */
function isClangdTimeout(error) {
  return /^clangd (?:初始化未在 .* 内完成|未在 .* 内返回|.+请求超时)/.test(
    String(error && error.message ? error.message : error || '')
  );
}

/** 把统一会话的退出错误还原成调用方原有的阶段说明，返回错误对象。 */
function clangdExitError(error, purpose) {
  const match = /^clangd 会话提前退出(（.*）)$/.exec(String(error && error.message ? error.message : ''));
  return match ? Object.assign(new Error('clangd 在' + purpose + '前退出' + match[1]), error) : error;
}

/** 把关方诊断转换成行号从 1 开始、字段固定的结果。 */
function normalizeDiagnostic(diagnostic) {
  const d = diagnostic || {};
  const range = d.range || {};
  const start = range.start || {};
  const end = range.end || {};
  return {
    severity: ['unknown', 'error', 'warning', 'information', 'hint'][d.severity] || 'unknown',
    line: Number(start.line || 0) + 1,
    column: Number(start.character || 0) + 1,
    endLine: Number(end.line == null ? start.line || 0 : end.line) + 1,
    endColumn: Number(end.character == null ? start.character || 0 : end.character) + 1,
    message: String(d.message || ''),
    code: d.code == null ? null : d.code,
    source: d.source == null ? null : String(d.source)
  };
}

/** 按严重程度统计诊断数量。 */
function diagnosticSummary(diagnostics) {
  const out = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
  for (let i = 0; i < diagnostics.length; i++) {
    const key = diagnostics[i].severity === 'error' ? 'errors'
      : diagnostics[i].severity === 'warning' ? 'warnings'
        : diagnostics[i].severity === 'information' ? 'information'
          : diagnostics[i].severity === 'hint' ? 'hints' : 'unknown';
    out[key] += 1;
  }
  return out;
}

/** 复制用户 clangd 参数，并固定编译数据库目录和关闭后台索引。 */
function cleanArgs(args, root) {
  const out = [];
  const source = Array.isArray(args) ? args : [];
  for (let i = 0; i < source.length; i++) {
    const value = String(source[i] || '');
    if (!value) continue;
    if (value === '--background-index' || value.startsWith('--background-index=')) continue;
    if (value === '--compile-commands-dir' || value.startsWith('--compile-commands-dir=')) {
      if (value === '--compile-commands-dir') i += 1;
      continue;
    }
    out.push(value);
  }
  out.push('--background-index=0');
  out.push('--compile-commands-dir=' + path.resolve(root));
  return out;
}

/**
 * 启动一个独立的 clangd，用当前字节打开文件并生成 LSP 诊断。
 * 只接受这次 didOpen(version=1) 对应的诊断，并明确区分 clean、errors 与 timeout。
 */
async function runClangdCheck(options) {
  const opts = options || {};
  const root = path.resolve(opts.root);
  const file = path.resolve(opts.file);
  const text = String(opts.text == null ? '' : opts.text);
  const timeoutMs = Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || 45000));
  const args = cleanArgs(opts.clangdArgs, root);
  const uri = pathToFileURL(file).href;
  const languageId = /\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(file) ? 'cpp' : 'c';
  const changes = compilationDatabaseChanges(opts);
  const deadline = Date.now() + timeoutMs;
  const session = new ClangdCheckSession(opts, root, args, changes, '');
  const timeoutResult = () => ({
    state: 'timeout', confirmed: false, diagnostics: [], summary: diagnosticSummary([]),
    stderr: session.stderr.slice(-8000),
    message: 'clangd 未在 ' + timeoutMs + 'ms 内返回当前版本诊断',
    command: opts.command || 'clangd', args: args, file: file
  });
  try {
    await session.ready;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return timeoutResult();
    const response = session.waitNotification('textDocument/publishDiagnostics', (params) =>
      sameDocumentUri(uri, params.uri) && (params.version == null || Number(params.version) === 1), remaining);
    response.catch(() => { /* didOpen 失败时由 finally 关闭会话 */ });
    try {
      session.notify('textDocument/didOpen', {
        textDocument: { uri: uri, languageId: languageId, version: 1, text: text }
      });
    } catch (error) { session.stop(); throw error; }
    const params = await response;
    const diagnostics = (params.diagnostics || []).map(normalizeDiagnostic);
    const summary = diagnosticSummary(diagnostics);
    const version = params.version;
    return {
      state: summary.errors ? 'errors' : 'clean',
      confirmed: version != null && Number(version) === 1,
      version: version == null ? null : Number(version),
      diagnostics: diagnostics,
      summary: summary,
      stderr: session.stderr.slice(-4000),
      message: summary.errors ? 'clangd 返回了错误诊断' : 'clangd 已完成当前版本检查',
      command: opts.command || 'clangd', args: args, file: file
    };
  } catch (error) {
    if (isClangdTimeout(error)) return timeoutResult();
    throw clangdExitError(error, '返回当前版本诊断');
  } finally {
    session.stop();
  }
}

const reusableClangdSessions = new Map();
const spawnSessionIds = new WeakMap();
let nextSpawnSessionId = 1;
const CLANGD_SESSION_LIMIT = 4;
const CLANGD_SESSION_IDLE_MS = 60000;

/** 返回函数实现的稳定会话标识，便于测试注入和避免不同函数误复用。 */
function spawnSessionId(fn) {
  if (!fn) return 0;
  if (!spawnSessionIds.has(fn)) spawnSessionIds.set(fn, nextSpawnSessionId++);
  return spawnSessionIds.get(fn);
}

/** 把单文件编译参数转换成 clangd 初始化选项，供独立会话生成稳定缓存键。 */
function compilationDatabaseChanges(options) {
  const changes = {};
  for (const entry of (Array.isArray(options.compileCommands) ? options.compileCommands : [])) {
    if (!entry || !entry.file || !entry.directory || !Array.isArray(entry.arguments)) continue;
    changes[path.resolve(entry.file)] = {
      workingDirectory: path.resolve(entry.directory),
      compilationCommand: entry.arguments.map(String)
    };
  }
  return changes;
}

/** 生成可复用 clangd 会话键；配置、根目录或启动方式变化时不复用。 */
function clangdSessionKey(options, root, args, changes) {
  const normalizedChanges = Object.keys(changes).sort().map((key) => [key, changes[key]]);
  return JSON.stringify([
    process.platform, root, options.command || 'clangd', args,
    Array.isArray(options.fallbackFlags) ? options.fallbackFlags : [], options.sessionRevision || '',
    options.sessionLane == null ? '' : options.sessionLane,
    spawnSessionId(options.spawnImpl), normalizedChanges
  ]);
}

/** 管理一个只读 clangd 诊断会话；请求串行执行，超时或退出后整会话作废。 */
class ClangdCheckSession {
  constructor(options, root, args, changes, key, capabilities) {
    this.key = key;
    this.root = root;
    this.command = options.command || 'clangd';
    this.args = args;
    this.changes = changes;
    this.fallbackFlags = Array.isArray(options.fallbackFlags) ? options.fallbackFlags : [];
    this.initCapabilities = capabilities || {
      textDocument: { publishDiagnostics: { versionSupport: true, relatedInformation: false } }
    };
    this.nextId = 2;
    this.spawnImpl = options.spawnImpl || spawn;
    this.initTimeoutMs = Math.min(120000, Math.max(1000, Number(options.timeoutMs) || 45000));
    this.child = null;
    this.reader = new LspMessageReader();
    this.stderr = '';
    this.pendingRequests = new Map();
    this.waiters = new Set();
    this.notificationListeners = new Set();
    this.closed = false;
    this.version = 0;
    this.checks = 0;
    this.queue = Promise.resolve();
    this.active = 0;
    this.idleTimer = null;
    this.startTimer = null;
    this.startReject = null;
    this.ready = this.start();
    this.ready.catch(() => { /* 调用方通过 enqueue 收到错误 */ });
  }

  start() {
    return new Promise((resolve, reject) => {
      this.startReject = reject;
      try {
        this.child = this.spawnImpl(this.command, this.args, {
          cwd: this.root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        this.closed = true;
        reject(error);
        return;
      }
      const child = this.child;
      if (child.stdin && child.stdin.on) child.stdin.on('error', () => { /* 由 exit/error 统一处理 */ });
      child.on('error', (error) => {
        const wrapped = new Error('无法启动 clangd（' + this.command + '）: ' + String(error && error.message ? error.message : error));
        wrapped.code = error && error.code;
        this.fail(wrapped);
      });
      child.on('exit', (code, signal) => {
        if (!this.closed) this.fail(new Error('clangd 会话提前退出（code=' + code + ', signal=' + (signal || '') + '）'));
      });
      child.stdout.on('data', (chunk) => {
        try {
          for (const message of this.reader.push(chunk)) this.onMessage(message, resolve);
        } catch (error) { this.fail(error); }
      });
      child.stderr.on('data', (chunk) => {
        this.stderr += Buffer.from(chunk).toString('utf8');
        if (this.stderr.length > 32000) this.stderr = this.stderr.slice(-16000);
      });
      this.startTimer = setTimeout(() => {
        this.fail(new Error('clangd 初始化未在 ' + this.initTimeoutMs + 'ms 内完成'));
      }, this.initTimeoutMs);
      try {
        this.send({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: {
            processId: process.pid, rootUri: pathToFileURL(this.root).href,
            capabilities: this.initCapabilities,
            initializationOptions: {
              clangdFileStatus: false, compilationDatabasePath: this.root,
              fallbackFlags: this.fallbackFlags, compilationDatabaseChanges: Object.keys(this.changes).length ? this.changes : undefined
            }
          }
        });
      } catch (error) { this.fail(error); }
    });
  }

  send(message) {
    if (this.closed || !this.child || !this.child.stdin) throw new Error('clangd 会话已结束');
    writeMessage(this.child, message);
  }

  /** 发送 LSP 请求，按 JSON-RPC id 等待响应；超时后拒绝但不主动结束进程。会话调用。 */
  request(method, params, timeoutMs) {
    const id = this.nextId++;
    const timeout = Math.max(1, Number(timeoutMs) || 5000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error('clangd ' + method + ' 请求超时（' + timeout + 'ms）'));
      }, timeout);
      this.pendingRequests.set(id, { resolve, reject, timer });
      try { this.send({ jsonrpc: '2.0', id, method, params: params || {} }); }
      catch (error) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(error);
      }
    });
  }

  /** 发送 LSP 通知，不等待响应。会话调用。 */
  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params: params || {} });
  }

  /** 注册所有 LSP 通知的监听器，返回释放函数。会话调用。 */
  onNotification(listener) {
    if (typeof listener !== 'function') return { dispose() { } };
    this.notificationListeners.add(listener);
    return { dispose: () => this.notificationListeners.delete(listener) };
  }

  /** 等待满足条件的 LSP 通知，超时返回拒绝的 Promise。会话调用。 */
  waitNotification(method, predicate, timeoutMs, onTimeout, label) {
    const timeout = Math.max(1, Number(timeoutMs) || 5000);
    let waiter;
    return new Promise((resolve, reject) => {
      waiter = { method, predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        const error = new Error('clangd 未在 ' + timeout + 'ms 内返回 ' + (label || method));
        if (typeof onTimeout === 'function') onTimeout(error);
        reject(error);
      }, timeout);
      waiter.cleanup = () => {
        if (waiter.timer) clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
      };
      waiter.resolve = (value) => { waiter.cleanup(); resolve(value); };
      waiter.reject = (error) => { waiter.cleanup(); reject(error); };
      this.waiters.add(waiter);
    });
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (reusableClangdSessions.get(this.key) === this) reusableClangdSessions.delete(this.key);
    const startReject = this.startReject;
    this.startReject = null;
    if (startReject) startReject(error);
    for (const item of this.pendingRequests.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pendingRequests.clear();
    for (const waiter of Array.from(this.waiters)) waiter.reject(error);
    this.waiters.clear();
    this.notificationListeners.clear();
    try { if (this.child && this.child.stdin && !this.child.stdin.destroyed) this.child.stdin.end(); } catch (_) { /* ignore */ }
    try { if (this.child && !this.child.killed) this.child.kill(); } catch (_) { /* ignore */ }
  }

  stop() {
    this.closed = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (reusableClangdSessions.get(this.key) === this) reusableClangdSessions.delete(this.key);
    const startReject = this.startReject;
    this.startReject = null;
    if (startReject) startReject(new Error('clangd 会话已关闭'));
    const closed = new Error('clangd 会话已关闭');
    for (const item of this.pendingRequests.values()) { clearTimeout(item.timer); item.reject(closed); }
    this.pendingRequests.clear();
    for (const waiter of Array.from(this.waiters)) waiter.reject(closed);
    this.waiters.clear();
    this.notificationListeners.clear();
    try { if (this.child && this.child.stdin && !this.child.stdin.destroyed) this.child.stdin.end(); } catch (_) { /* ignore */ }
    try { if (this.child && !this.child.killed) this.child.kill(); } catch (_) { /* ignore */ }
  }

  onMessage(message, resolveReady) {
    if (!message || typeof message !== 'object') return;
    if (message.id != null && message.method) {
      let result = null;
      if (message.method === 'workspace/configuration') {
        const items = (message.params && message.params.items) || [];
        result = items.map(() => null);
      }
      try { this.send({ jsonrpc: '2.0', id: message.id, result: result }); } catch (error) { this.fail(error); }
      return;
    }
    if (message.id === 1 && message.method == null) {
      if (message.error) {
        this.fail(new Error('clangd 初始化失败: ' + (message.error.message || JSON.stringify(message.error))));
        return;
      }
      try {
        this.send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        if (this.startTimer) clearTimeout(this.startTimer);
        this.startTimer = null;
        this.startReject = null;
        resolveReady();
      } catch (error) { this.fail(error); }
      return;
    }
    if (message.id != null && message.method == null && this.pendingRequests.has(message.id)) {
      const item = this.pendingRequests.get(message.id);
      this.pendingRequests.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error('clangd 请求失败: ' + (message.error.message || JSON.stringify(message.error))));
      else item.resolve(message.result);
      return;
    }
    if (message.method && message.id == null) {
      for (const listener of Array.from(this.notificationListeners)) {
        try { listener(message); } catch (_) { /* 通知监听器失败不结束会话 */ }
      }
      for (const waiter of Array.from(this.waiters)) {
        if (waiter.method !== message.method) continue;
        let matched = false;
        try { matched = !waiter.predicate || !!waiter.predicate(message.params || {}); }
        catch (_) { matched = false; }
        if (matched) waiter.resolve(message.params || {});
      }
    }
  }

  scheduleIdle() {
    if (this.closed || this.active) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), CLANGD_SESSION_IDLE_MS);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  check(options) {
    this.active += 1;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.checks += 1;
    const file = path.resolve(options.file);
    const uri = pathToFileURL(file).href;
    const languageId = /\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(file) ? 'cpp' : 'c';
    const timeoutMs = Math.min(120000, Math.max(1000, Number(options.timeoutMs) || 45000));
    const version = ++this.version;
    const task = this.queue.then(async () => {
      await this.ready;
      if (this.closed) throw new Error('clangd 会话已结束');
      const response = this.waitNotification(
        'textDocument/publishDiagnostics',
        (params) => sameDocumentUri(uri, params.uri) && params.version != null && Number(params.version) === version,
        timeoutMs,
        (error) => this.fail(error),
        '当前版本诊断'
      );
      response.catch(() => { /* didOpen 失败时由当前检查的 rejected 状态收尾 */ });
      try {
        this.notify('textDocument/didOpen', {
          textDocument: { uri: uri, languageId: languageId, version: version, text: String(options.text == null ? '' : options.text) }
        });
      } catch (error) { this.fail(error); throw error; }
      const params = await response;
      const diagnostics = (params.diagnostics || []).map(normalizeDiagnostic);
      const summary = diagnosticSummary(diagnostics);
      return {
        state: summary.errors ? 'errors' : 'clean', confirmed: true,
        version: version, diagnostics: diagnostics, summary: summary,
        stderr: this.stderr.slice(-4000),
        message: summary.errors ? 'clangd 返回了错误诊断' : 'clangd 已完成当前版本检查'
      };
    }).finally(() => {
      if (!this.closed) {
        try { this.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: uri } } }); }
        catch (_) { /* 会话已由退出事件清理 */ }
      }
    });
    this.queue = task.catch(() => { /* 后续请求继续按会话状态处理 */ });
    return task.then((result) => Object.assign(result, {
      command: this.command, args: this.args, file: file,
      reusedSession: this.checks > 1, sessionChecks: this.checks
    })).finally(() => {
      this.active -= 1;
      this.scheduleIdle();
    });
  }
}

/** 取得相同工程和参数的可复用诊断会话，超过上限时关闭最旧会话。 */
function reusableClangdSession(options, root, args, changes, key) {
  let session = reusableClangdSessions.get(key);
  if (session && !session.closed) {
    reusableClangdSessions.delete(key);
    reusableClangdSessions.set(key, session);
    return session;
  }
  while (reusableClangdSessions.size >= CLANGD_SESSION_LIMIT) {
    const oldest = reusableClangdSessions.values().next().value;
    if (!oldest) break;
    oldest.stop();
  }
  session = new ClangdCheckSession(options, root, args, changes, key);
  reusableClangdSessions.set(key, session);
  return session;
}

/** 用持久 clangd 会话检查单个文件，适合同配置连续校验。扩展宿主调用。 */
function runClangdCheckReusable(options) {
  const opts = options || {};
  const root = path.resolve(opts.root);
  const args = cleanArgs(opts.clangdArgs, root);
  const changes = compilationDatabaseChanges(opts);
  const key = clangdSessionKey(opts, root, args, changes);
  return reusableClangdSession(opts, root, args, changes, key).check(opts);
}

/** 关闭全部可复用 clangd 会话；扩展停用或测试结束时调用。 */
function closeClangdSessions() {
  for (const session of Array.from(reusableClangdSessions.values())) session.stop();
  reusableClangdSessions.clear();
}

/**
 * 在一个独立 clangd 进程中同时打开多个文件，等每个文件自己的 version=1 诊断。
 * 用于头文件改动后批量检查受影响的翻译单元。
 */
async function runClangdChecks(options) {
  const opts = options || {};
  const root = path.resolve(opts.root);
  const docs = (Array.isArray(opts.documents) ? opts.documents : []).map((doc) => ({
    file: path.resolve(doc.file),
    text: String(doc.text == null ? '' : doc.text),
    uri: pathToFileURL(path.resolve(doc.file)).href,
    languageId: /\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(doc.file) ? 'cpp' : 'c',
    result: null
  }));
  const watched = (Array.isArray(opts.watchFiles) ? opts.watchFiles : []).map((file) => ({
    file: path.resolve(file), uri: pathToFileURL(path.resolve(file)).href, result: null
  }));
  if (!docs.length) return { state: 'complete', confirmed: true, results: [] };
  const timeoutMs = Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || 45000));
  const args = cleanArgs(opts.clangdArgs, root);
  const changes = compilationDatabaseChanges(opts);
  const deadline = Date.now() + timeoutMs;
  const session = new ClangdCheckSession(opts, root, args, changes, '');
  const extraResults = {};
  let receivedCount = 0;
  const watchListener = session.onNotification((message) => {
    if (message.method !== 'textDocument/publishDiagnostics' || !message.params) return;
    for (const item of watched) {
      if (!sameDocumentUri(item.uri, message.params.uri)) continue;
      const version = message.params.version;
      if (version != null && Number(version) !== 1) return;
      const diagnostics = (message.params.diagnostics || []).map(normalizeDiagnostic);
      item.result = {
        file: item.file, state: diagnosticSummary(diagnostics).errors ? 'errors' : 'clean',
        confirmed: version != null && Number(version) === 1,
        diagnostics: diagnostics, summary: diagnosticSummary(diagnostics)
      };
      const key = process.platform === 'win32' ? path.resolve(item.file).toLowerCase() : path.resolve(item.file);
      extraResults[key] = item.result;
      return;
    }
  });
  const timeoutResult = () => ({
    state: 'timeout', confirmed: false, stderr: session.stderr.slice(-8000),
    extras: Object.keys(extraResults).map((key) => extraResults[key]),
    results: docs.map((doc) => doc.result || {
      file: doc.file, state: 'timeout', confirmed: false, diagnostics: [],
      summary: diagnosticSummary([]), message: 'clangd 未返回当前版本诊断'
    }),
    command: opts.command || 'clangd', args: args, files: docs.map((doc) => doc.file)
  });
  try {
    await session.ready;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return timeoutResult();
    const pending = docs.map((doc) => session.waitNotification(
      'textDocument/publishDiagnostics',
      (params) => sameDocumentUri(doc.uri, params.uri) && (params.version == null || Number(params.version) === 1),
      remaining
    ).then((params) => {
      if (doc.result) return doc.result;
      const version = params.version;
      const diagnostics = (params.diagnostics || []).map(normalizeDiagnostic);
      const summary = diagnosticSummary(diagnostics);
      doc.result = {
        file: doc.file, state: summary.errors ? 'errors' : 'clean',
        confirmed: version != null && Number(version) === 1,
        version: version == null ? null : Number(version),
        diagnostics: diagnostics, summary: summary,
        message: summary.errors ? 'clangd 返回了错误诊断' : 'clangd 已完成当前版本检查'
      };
      receivedCount += 1;
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress({ received: receivedCount, total: docs.length, file: doc.file }); }
        catch (error) { if (error && error.code === 'YT_JOB_CANCELLED') throw error; }
      }
      return doc.result;
    }));
    pending.forEach((item) => item.catch(() => { /* didOpen 失败时由 finally 关闭会话 */ }));
    try {
      for (const doc of docs) session.notify('textDocument/didOpen', {
        textDocument: { uri: doc.uri, languageId: doc.languageId, version: 1, text: doc.text }
      });
    } catch (error) { session.stop(); throw error; }
    const results = await Promise.all(pending);
    return {
      state: results.every((item) => item.confirmed) ? 'complete' : 'unconfirmed',
      confirmed: results.every((item) => item.confirmed),
      stderr: session.stderr.slice(-4000), results: results,
      extras: Object.keys(extraResults).map((key) => extraResults[key]),
      command: opts.command || 'clangd', args: args, files: docs.map((doc) => doc.file)
    };
  } catch (error) {
    if (isClangdTimeout(error)) return timeoutResult();
    throw clangdExitError(error, '返回当前版本诊断');
  } finally {
    watchListener.dispose();
    session.stop();
  }
}

function uriToFile(uri) {
  try { return fileURLToPath(String(uri || '')); } catch (_) { return String(uri || ''); }
}

/** 把 LSP Location 或 LocationLink 转成统一位置对象，返回 null 表示无效。扩展宿主和测试线程调用。 */
function normalizeLocation(item) {
  if (!item || typeof item !== 'object') return null;
  const uri = item.targetUri || item.uri;
  const range = item.targetSelectionRange || item.targetRange || item.range || item.selectionRange;
  if (!uri || !range || !range.start) return null;
  const end = range.end || range.start;
  return {
    file: uriToFile(uri), line: Number(range.start.line || 0) + 1,
    column: Number(range.start.character || 0) + 1,
    endLine: Number(end.line == null ? range.start.line || 0 : end.line) + 1,
    endColumn: Number(end.character == null ? range.start.character || 0 : end.character) + 1
  };
}

/** 把 CallHierarchyItem 转成名称和位置对象，返回 null 表示无效。扩展宿主和测试线程调用。 */
function normalizeCallHierarchyItem(item) {
  const location = normalizeLocation(item);
  if (!item || !location) return null;
  return Object.assign({ name: String(item.name || ''), kind: item.kind == null ? null : Number(item.kind),
    detail: item.detail == null ? '' : String(item.detail) }, location);
}

/** 把调用层次条目的 fromRanges 转成一基位置数组。扩展宿主和测试线程调用。 */
function normalizeCallRanges(ranges) {
  return (Array.isArray(ranges) ? ranges : []).map((range) => ({
    line: Number(range && range.start && range.start.line || 0) + 1,
    column: Number(range && range.start && range.start.character || 0) + 1,
    endLine: Number(range && range.end && range.end.line || 0) + 1,
    endColumn: Number(range && range.end && range.end.character || 0) + 1
  }));
}

/** 把 LSP DocumentSymbol 转成带一基行列和子节点的紧凑对象。扩展宿主和测试线程调用。 */
function normalizeDocumentSymbol(item) {
  if (!item || typeof item !== 'object') return null;
  const range = item.range || item.location && item.location.range || item.selectionRange;
  const selection = item.selectionRange || range;
  if (!range || !range.start) return null;
  const end = range.end || range.start;
  const selStart = selection && selection.start || range.start;
  return {
    name: String(item.name || ''), kind: item.kind == null ? null : Number(item.kind),
    detail: item.detail == null ? '' : String(item.detail),
    line: Number(range.start.line || 0) + 1, column: Number(range.start.character || 0) + 1,
    endLine: Number(end.line == null ? range.start.line || 0 : end.line) + 1,
    endColumn: Number(end.character == null ? range.start.character || 0 : end.character) + 1,
    selectionLine: Number(selStart.line || 0) + 1,
    selectionColumn: Number(selStart.character || 0) + 1,
    children: (Array.isArray(item.children) ? item.children : []).map(normalizeDocumentSymbol).filter(Boolean)
  };
}

/**
 * 启动独立 clangd，查询定义、引用、头文件链接和调用层次。
 * 返回规范化位置结果，扩展宿主调用。
 */
async function runClangdNavigation(options) {
  const opts = options || {};
  const root = path.resolve(opts.root);
  const file = path.resolve(opts.file);
  const text = String(opts.text == null ? '' : opts.text);
  const actions = Array.from(new Set((Array.isArray(opts.actions) ? opts.actions : [])
    .map((item) => String(item || '').trim())
    .filter((item) => ['definition', 'references', 'callHierarchy', 'headers', 'symbols'].includes(item))));
  if (!actions.length) actions.push('definition', 'references', 'callHierarchy', 'headers');
  const uri = pathToFileURL(file).href;
  const languageId = /\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(file) ? 'cpp' : 'c';
  const position = {
    line: Math.max(0, Number(opts.line || 1) - 1),
    character: Math.max(0, Number(opts.column || 1) - 1)
  };
  const timeoutMs = Math.min(60000, Math.max(1000, Number(opts.timeoutMs) || 15000));
  const args = cleanArgs(opts.clangdArgs, root);
  const changes = compilationDatabaseChanges(opts);
  const session = new ClangdCheckSession(opts, root, args, changes, '', {
    textDocument: {
      definition: { linkSupport: true }, references: {}, documentLink: {}, callHierarchy: {}
    }
  });
  const deadline = Date.now() + timeoutMs;
  const navigationTimeout = () => new Error('clangd 导航请求超时（' + timeoutMs + 'ms）');
  const request = (method, params) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(navigationTimeout());
    return session.request(method, params, remaining);
  };
  function limitList(list, limit, mapper) {
    const source = Array.isArray(list) ? list : (list == null ? [] : [list]);
    return {
      items: source.slice(0, limit).map(mapper).filter(Boolean),
      truncated: source.length > limit,
      total: source.length
    };
  }
  try {
    await session.ready;
    session.notify('textDocument/didOpen', {
      textDocument: { uri: uri, languageId: languageId, version: 1, text: text }
    });
    const results = {};
    if (actions.includes('definition')) {
      const value = await request('textDocument/definition', { textDocument: { uri: uri }, position: position });
      const normalized = limitList(value, 50, normalizeLocation);
      results.definition = { items: normalized.items, truncated: normalized.truncated };
    }
    if (actions.includes('references')) {
      const value = await request('textDocument/references', {
        textDocument: { uri: uri }, position: position, context: { includeDeclaration: true }
      });
      const normalized = limitList(value, 100, normalizeLocation);
      results.references = { items: normalized.items, truncated: normalized.truncated, total: normalized.total };
    }
    if (actions.includes('headers')) {
      const value = await request('textDocument/documentLink', { textDocument: { uri: uri } });
      const normalized = limitList(value, 100, (item) => {
        if (!item || !item.target) return null;
        const target = normalizeLocation({ uri: item.target, range: item.range });
        return target ? { line: Number(item.range && item.range.start && item.range.start.line || 0) + 1,
          target: target.file } : null;
      });
      results.headers = { items: normalized.items, truncated: normalized.truncated, total: normalized.total };
    }
    if (actions.includes('symbols')) {
      const value = await request('textDocument/documentSymbol', { textDocument: { uri: uri } });
      const normalized = limitList(value, 500, normalizeDocumentSymbol);
      results.symbols = { items: normalized.items, truncated: normalized.truncated, total: normalized.total };
    }
    if (actions.includes('callHierarchy')) {
      const prepared = await request('textDocument/prepareCallHierarchy', {
        textDocument: { uri: uri }, position: position
      });
      const rawItems = Array.isArray(prepared) ? prepared.slice(0, 3) : (prepared ? [prepared] : []);
      const incoming = [];
      const outgoing = [];
      for (const raw of rawItems) {
        const calls = await request('callHierarchy/incomingCalls', { item: raw });
        for (const call of (Array.isArray(calls) ? calls : [])) {
          const item = normalizeCallHierarchyItem(call && call.from);
          if (item) incoming.push(Object.assign(item, { ranges: normalizeCallRanges(call.fromRanges) }));
        }
        const outgoingCalls = await request('callHierarchy/outgoingCalls', { item: raw });
        for (const call of (Array.isArray(outgoingCalls) ? outgoingCalls : [])) {
          const item = normalizeCallHierarchyItem(call && call.to);
          if (item) outgoing.push(Object.assign(item, { ranges: normalizeCallRanges(call.fromRanges) }));
        }
      }
      results.callHierarchy = {
        prepared: rawItems.map(normalizeCallHierarchyItem).filter(Boolean),
        incoming: incoming.slice(0, 100), outgoing: outgoing.slice(0, 100),
        truncated: incoming.length > 100 || outgoing.length > 100
      };
    }
    return {
      schema: 1, readOnly: true, state: 'complete', confirmed: true,
      results: results, stderr: session.stderr.slice(-4000),
      command: opts.command || 'clangd', file: file, actions: actions
    };
  } catch (error) {
    if (isClangdTimeout(error)) throw navigationTimeout();
    throw clangdExitError(error, '导航查询完成');
  } finally {
    session.stop();
  }
}

module.exports = {
  LspMessageReader,
  normalizeDiagnostic,
  diagnosticSummary,
  cleanArgs,
  runClangdCheck,
  runClangdCheckReusable,
  closeClangdSessions,
  runClangdChecks,
  runClangdNavigation,
  normalizeLocation,
  normalizeCallHierarchyItem,
  normalizeDocumentSymbol
};
