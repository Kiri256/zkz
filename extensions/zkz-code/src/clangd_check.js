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
function runClangdCheck(options) {
  const opts = options || {};
  const root = path.resolve(opts.root);
  const file = path.resolve(opts.file);
  const text = String(opts.text == null ? '' : opts.text);
  const timeoutMs = Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || 45000));
  const spawnImpl = opts.spawnImpl || spawn;
  const args = cleanArgs(opts.clangdArgs, root);
  const uri = pathToFileURL(file).href;
  const languageId = /\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(file) ? 'cpp' : 'c';
  const compilationDatabaseChanges = {};
  const suppliedCommands = Array.isArray(opts.compileCommands) ? opts.compileCommands : [];
  for (let i = 0; i < suppliedCommands.length; i++) {
    const entry = suppliedCommands[i];
    if (!entry || !entry.file || !entry.directory || !Array.isArray(entry.arguments)) continue;
    compilationDatabaseChanges[path.resolve(entry.file)] = {
      workingDirectory: path.resolve(entry.directory),
      compilationCommand: entry.arguments.map(String)
    };
  }

  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(opts.command || 'clangd', args, {
        cwd: root,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) {
      reject(e);
      return;
    }
    let settled = false;
    let didOpenSent = false;
    let stderr = '';
    const reader = new LspMessageReader();
    if (child.stdin && child.stdin.on) child.stdin.on('error', () => { /* 进程提前退出由 exit/error 统一处理 */ });
    const timer = setTimeout(() => {
      finish({
        state: 'timeout',
        confirmed: false,
        diagnostics: [],
        summary: diagnosticSummary([]),
        stderr: stderr.slice(-8000),
        message: 'clangd 未在 ' + timeoutMs + 'ms 内返回当前版本诊断'
      }, null);
    }, timeoutMs);

    function stop() {
      if (timer) clearTimeout(timer);
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch (_) { /* ignore */ }
      try { if (child && !child.killed) child.kill(); } catch (_) { /* ignore */ }
    }

    function finish(result, error) {
      if (settled) return;
      settled = true;
      stop();
      if (error) reject(error);
      else resolve(result);
    }

    function send(message) {
      try { writeMessage(child, message); }
      catch (e) { finish(null, e); }
    }

    function onMessage(message) {
      if (!message || typeof message !== 'object') return;
      if (message.id != null && message.method) {
        let result = null;
        if (message.method === 'workspace/configuration') {
          const items = (message.params && message.params.items) || [];
          result = items.map(() => null);
        }
        send({ jsonrpc: '2.0', id: message.id, result: result });
        return;
      }
      if (message.id === 1 && message.method == null) {
        if (message.error) {
          finish(null, new Error('clangd 初始化失败: ' + (message.error.message || JSON.stringify(message.error))));
          return;
        }
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        didOpenSent = true;
        send({
          jsonrpc: '2.0', method: 'textDocument/didOpen',
          params: { textDocument: { uri: uri, languageId: languageId, version: 1, text: text } }
        });
        return;
      }
      if (message.method === 'textDocument/publishDiagnostics' && message.params) {
        if (!sameDocumentUri(uri, message.params.uri)) return;
        const version = message.params.version;
        if (version == null || (didOpenSent && Number(version) === 1)) {
          const diagnostics = (message.params.diagnostics || []).map(normalizeDiagnostic);
          const summary = diagnosticSummary(diagnostics);
          finish({
            state: summary.errors ? 'errors' : 'clean',
            confirmed: version != null && Number(version) === 1,
            version: version == null ? null : Number(version),
            diagnostics: diagnostics,
            summary: summary,
            stderr: stderr.slice(-4000),
            message: summary.errors ? 'clangd 返回了错误诊断' : 'clangd 已完成当前版本检查'
          }, null);
        }
      }
    }

    child.on('error', (e) => {
      const err = new Error('无法启动 clangd（' + (opts.command || 'clangd') + '）: ' + String(e && e.message ? e.message : e));
      err.code = e && e.code;
      finish(null, err);
    });
    child.on('exit', (code, signal) => {
      if (!settled) {
        finish(null, new Error('clangd 在返回当前版本诊断前退出（code=' + code + ', signal=' + (signal || '') + '）'));
      }
    });
    child.stdout.on('data', (chunk) => {
      try {
        const messages = reader.push(chunk);
        for (let i = 0; i < messages.length; i++) onMessage(messages[i]);
      } catch (e) {
        finish(null, e);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += Buffer.from(chunk).toString('utf8');
      if (stderr.length > 32000) stderr = stderr.slice(-16000);
    });

    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        processId: process.pid,
        rootUri: pathToFileURL(root).href,
        capabilities: {
          textDocument: { publishDiagnostics: { versionSupport: true, relatedInformation: false } }
        },
        initializationOptions: {
          clangdFileStatus: false,
          compilationDatabasePath: root,
          fallbackFlags: Array.isArray(opts.fallbackFlags) ? opts.fallbackFlags : [],
          compilationDatabaseChanges: Object.keys(compilationDatabaseChanges).length ? compilationDatabaseChanges : undefined
        }
      }
    });
  }).then((result) => Object.assign(result, {
    command: opts.command || 'clangd',
    args: args,
    file: file
  }));
}

/**
 * 在一个独立 clangd 进程中同时打开多个文件，等每个文件自己的 version=1 诊断。
 * 用于头文件改动后批量检查受影响的翻译单元。
 */
function runClangdChecks(options) {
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
  if (!docs.length) return Promise.resolve({ state: 'complete', confirmed: true, results: [] });
  const timeoutMs = Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || 45000));
  const spawnImpl = opts.spawnImpl || spawn;
  const args = cleanArgs(opts.clangdArgs, root);
  const compilationDatabaseChanges = {};
  for (const entry of (opts.compileCommands || [])) {
    if (!entry || !entry.file || !entry.directory || !Array.isArray(entry.arguments)) continue;
    compilationDatabaseChanges[path.resolve(entry.file)] = {
      workingDirectory: path.resolve(entry.directory),
      compilationCommand: entry.arguments.map(String)
    };
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(opts.command || 'clangd', args, {
        cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) { reject(e); return; }
    let settled = false;
    let stderr = '';
    const extraResults = {};
  let receivedCount = 0;
    const reader = new LspMessageReader();
    if (child.stdin && child.stdin.on) child.stdin.on('error', () => { /* exit/error 处理 */ });
    const timer = setTimeout(() => {
      finish({
        state: 'timeout', confirmed: false, stderr: stderr.slice(-8000),
        extras: Object.keys(extraResults).map((key) => extraResults[key]),
        results: docs.map((doc) => doc.result || {
          file: doc.file, state: 'timeout', confirmed: false, diagnostics: [],
          summary: diagnosticSummary([]), message: 'clangd 未返回当前版本诊断'
        })
      }, null);
    }, timeoutMs);

    function stop() {
      if (timer) clearTimeout(timer);
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch (_) { /* ignore */ }
      try { if (child && !child.killed) child.kill(); } catch (_) { /* ignore */ }
    }

    function finish(result, error) {
      if (settled) return;
      settled = true;
      stop();
      if (error) reject(error); else resolve(result);
    }

    function send(message) {
      try { writeMessage(child, message); } catch (e) { finish(null, e); }
    }

    function allReceived() {
      for (let i = 0; i < docs.length; i++) if (!docs[i].result) return false;
      return true;
    }

    function onMessage(message) {
      if (!message || typeof message !== 'object') return;
      if (message.id != null && message.method) {
        const items = message.method === 'workspace/configuration' ? ((message.params && message.params.items) || []) : [];
        send({ jsonrpc: '2.0', id: message.id, result: items.map(() => null) });
        return;
      }
      if (message.id === 1 && message.method == null) {
        if (message.error) {
          finish(null, new Error('clangd 初始化失败: ' + (message.error.message || JSON.stringify(message.error))));
          return;
        }
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        for (let i = 0; i < docs.length; i++) {
          send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: {
            textDocument: { uri: docs[i].uri, languageId: docs[i].languageId, version: 1, text: docs[i].text }
          } });
        }
        return;
      }
      if (message.method !== 'textDocument/publishDiagnostics' || !message.params) return;
      let doc = null;
      for (let i = 0; i < docs.length; i++) {
        if (sameDocumentUri(docs[i].uri, message.params.uri)) { doc = docs[i]; break; }
      }
      if (!doc) {
        for (let i = 0; i < watched.length; i++) {
          if (!sameDocumentUri(watched[i].uri, message.params.uri)) continue;
          const watchedVersion = message.params.version;
          if (watchedVersion != null && Number(watchedVersion) !== 1) return;
          const watchedDiagnostics = (message.params.diagnostics || []).map(normalizeDiagnostic);
          watched[i].result = {
            file: watched[i].file, state: diagnosticSummary(watchedDiagnostics).errors ? 'errors' : 'clean',
            confirmed: watchedVersion != null && Number(watchedVersion) === 1,
            diagnostics: watchedDiagnostics, summary: diagnosticSummary(watchedDiagnostics)
          };
          const key = process.platform === 'win32' ? path.resolve(watched[i].file).toLowerCase() : path.resolve(watched[i].file);
          extraResults[key] = watched[i].result;
          break;
        }
        return;
      }
      if (doc.result) return;
      const version = message.params.version;
      if (version != null && Number(version) !== 1) return;
      const diagnostics = (message.params.diagnostics || []).map(normalizeDiagnostic);
      const summary = diagnosticSummary(diagnostics);
      doc.result = {
        file: doc.file,
        state: summary.errors ? 'errors' : 'clean',
        confirmed: version != null && Number(version) === 1,
        version: version == null ? null : Number(version),
        diagnostics: diagnostics,
        summary: summary,
        message: summary.errors ? 'clangd 返回了错误诊断' : 'clangd 已完成当前版本检查'
      };
      receivedCount += 1;
      if (typeof opts.onProgress === 'function') {
        try { opts.onProgress({ received: receivedCount, total: docs.length, file: doc.file }); }
        catch (e) {
          if (e && e.code === 'ZKZ_JOB_CANCELLED') { finish(null, e); return; }
        }
      }
      if (allReceived()) {
        const results = docs.map((item) => item.result);
        finish({
          state: results.every((r) => r.confirmed) ? 'complete' : 'unconfirmed',
          confirmed: results.every((r) => r.confirmed),
          stderr: stderr.slice(-4000), results: results,
          extras: Object.keys(extraResults).map((key) => extraResults[key])
        }, null);
      }
    }

    child.on('error', (e) => {
      const err = new Error('无法启动 clangd（' + (opts.command || 'clangd') + '）: ' + String(e && e.message ? e.message : e));
      err.code = e && e.code;
      finish(null, err);
    });
    child.on('exit', (code, signal) => {
      if (!settled) finish(null, new Error('clangd 在返回当前版本诊断前退出（code=' + code + ', signal=' + (signal || '') + '）'));
    });
    child.stdout.on('data', (chunk) => {
      try {
        const messages = reader.push(chunk);
        for (let i = 0; i < messages.length; i++) onMessage(messages[i]);
      } catch (e) { finish(null, e); }
    });
    child.stderr.on('data', (chunk) => {
      stderr += Buffer.from(chunk).toString('utf8');
      if (stderr.length > 64000) stderr = stderr.slice(-32000);
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      processId: process.pid, rootUri: pathToFileURL(root).href,
      capabilities: { textDocument: { publishDiagnostics: { versionSupport: true, relatedInformation: false } } },
      initializationOptions: {
        clangdFileStatus: false, compilationDatabasePath: root,
        fallbackFlags: Array.isArray(opts.fallbackFlags) ? opts.fallbackFlags : [],
        compilationDatabaseChanges: Object.keys(compilationDatabaseChanges).length ? compilationDatabaseChanges : undefined
      }
    } });
  }).then((result) => Object.assign(result, {
    command: opts.command || 'clangd', args: args, files: docs.map((d) => d.file)
  }));
}

/** 把 LSP URI 转成本地文件路径，非 file URI 原样返回。扩展宿主和测试线程调用。 */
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
function runClangdNavigation(options) {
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
  const spawnImpl = opts.spawnImpl || spawn;
  const args = cleanArgs(opts.clangdArgs, root);
  const compilationDatabaseChanges = {};
  for (const entry of (Array.isArray(opts.compileCommands) ? opts.compileCommands : [])) {
    if (!entry || !entry.file || !entry.directory || !Array.isArray(entry.arguments)) continue;
    compilationDatabaseChanges[path.resolve(entry.file)] = {
      workingDirectory: path.resolve(entry.directory),
      compilationCommand: entry.arguments.map(String)
    };
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(opts.command || 'clangd', args, {
        cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (e) { reject(e); return; }
    let settled = false;
    let nextId = 2;
    let stderr = '';
    const pending = new Map();
    const reader = new LspMessageReader();
    if (child.stdin && child.stdin.on) child.stdin.on('error', () => { /* exit/error 统一处理 */ });
    const timer = setTimeout(() => finish(null, new Error('clangd 导航请求超时（' + timeoutMs + 'ms）')), timeoutMs);

    function stop() {
      if (timer) clearTimeout(timer);
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch (_) { /* ignore */ }
      try { if (child && !child.killed) child.kill(); } catch (_) { /* ignore */ }
    }

    function finish(result, error) {
      if (settled) return;
      settled = true;
      stop();
      for (const item of pending.values()) item.reject(new Error('clangd 会话已结束'));
      pending.clear();
      if (error) reject(error); else resolve(Object.assign(result, {
        command: opts.command || 'clangd', file: file, actions: actions
      }));
    }

    function send(message) {
      try { writeMessage(child, message); }
      catch (e) { finish(null, e); }
    }

    function request(method, params) {
      const id = nextId++;
      return new Promise((resolveRequest, rejectRequest) => {
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
        send({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
      });
    }

    function limitList(list, limit, mapper) {
      const source = Array.isArray(list) ? list : (list == null ? [] : [list]);
      return {
        items: source.slice(0, limit).map(mapper).filter(Boolean),
        truncated: source.length > limit,
        total: source.length
      };
    }

    async function queries() {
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
      return results;
    }

    function onMessage(message) {
      if (!message || typeof message !== 'object') return;
      if (message.id != null && message.method) {
        let result = null;
        if (message.method === 'workspace/configuration') {
          const items = (message.params && message.params.items) || [];
          result = items.map(() => null);
        }
        send({ jsonrpc: '2.0', id: message.id, result: result });
        return;
      }
      if (message.id === 1 && message.method == null) {
        if (message.error) {
          finish(null, new Error('clangd 初始化失败: ' + (message.error.message || JSON.stringify(message.error))));
          return;
        }
        send({ jsonrpc: '2.0', method: 'initialized', params: {} });
        send({
          jsonrpc: '2.0', method: 'textDocument/didOpen',
          params: { textDocument: { uri: uri, languageId: languageId, version: 1, text: text } }
        });
        queries().then((results) => finish({
          schema: 1, readOnly: true, state: 'complete', confirmed: true,
          results: results, stderr: stderr.slice(-4000)
        }, null), (e) => finish(null, e));
        return;
      }
      if (message.id != null && pending.has(message.id)) {
        const item = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) item.reject(new Error('clangd 导航失败: ' + (message.error.message || JSON.stringify(message.error))));
        else item.resolve(message.result);
      }
    }

    child.on('error', (e) => {
      const err = new Error('无法启动 clangd（' + (opts.command || 'clangd') + '）: ' + String(e && e.message ? e.message : e));
      err.code = e && e.code;
      finish(null, err);
    });
    child.on('exit', (code, signal) => {
      if (!settled) finish(null, new Error('clangd 在导航查询完成前退出（code=' + code + ', signal=' + (signal || '') + '）'));
    });
    child.stdout.on('data', (chunk) => {
      try {
        const messages = reader.push(chunk);
        for (const message of messages) onMessage(message);
      } catch (e) { finish(null, e); }
    });
    child.stderr.on('data', (chunk) => {
      stderr += Buffer.from(chunk).toString('utf8');
      if (stderr.length > 32000) stderr = stderr.slice(-16000);
    });
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        processId: process.pid, rootUri: pathToFileURL(root).href,
        capabilities: {
          textDocument: {
            definition: { linkSupport: true }, references: {}, documentLink: {}, callHierarchy: {}
          }
        },
        initializationOptions: {
          clangdFileStatus: false, compilationDatabasePath: root,
          fallbackFlags: Array.isArray(opts.fallbackFlags) ? opts.fallbackFlags : [],
          compilationDatabaseChanges: Object.keys(compilationDatabaseChanges).length ? compilationDatabaseChanges : undefined
        }
      }
    });
  });
}

module.exports = {
  LspMessageReader,
  normalizeDiagnostic,
  diagnosticSummary,
  cleanArgs,
  runClangdCheck,
  runClangdChecks,
  runClangdNavigation,
  normalizeLocation,
  normalizeCallHierarchyItem,
  normalizeDocumentSymbol
};
