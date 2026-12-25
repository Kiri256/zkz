'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { findProjectRoot } = require('./project_root');
const jsonc = require('./jsonc');
const { record: recordPerf, startTimer, elapsedMs } = require('./perf');
const mcpMetrics = require('./mcp_metrics');
const workspaceModel = require('./workspace_model');
const workspaceEvents = require('./workspace_events');

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id: id, result: result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id, error: { code: code, message: message } };
}

function knownTool(tools, name) {
  const list = tools || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].name === name) return true;
  }
  return false;
}

/** 判断结果是否已带完整工作区元数据，返回是否可跳过重复快照补全；扩展宿主 MCP 桥调用。 */
function hasWorkspaceMetadata(value, full) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.workspaceRevision !== 'string' || !value.workspaceRevision) return false;
  if (typeof value.generatedAt !== 'string' || !value.generatedAt) return false;
  if (typeof value.cached !== 'boolean' || typeof value.partial !== 'boolean') return false;
  if (!full) return true;
  return ['gitRevision', 'encodingRevision', 'codeRevision', 'buildRevision']
    .every((key) => typeof value[key] === 'string');
}

/** 给返回对象中的失败结果补稳定错误码，已有业务错误码时保持不变。扩展宿主调用。 */
function stableErrorText(value) {
  const text = String(value == null ? '' : value);
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { return text; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
  const nested = parsed.error && typeof parsed.error === 'object' ? parsed.error.code : '';
  let code = parsed.errorCode || nested;
  if (!code && (parsed.error || parsed.success === false)) {
    code = workspaceModel.errorCode(parsed.error instanceof Error ? parsed.error : new Error(String(parsed.error || '操作失败')));
  }
  if (!code || parsed.errorCode === code) return text;
  parsed.errorCode = code;
  return JSON.stringify(parsed);
}

// 收窄 MCP 参数，写入性能日志时保留能区分调用路径的字段。
function timingArgs(args) {
  const source = args && typeof args === 'object' ? args : {};
  const out = {};
  for (const key of ['action', 'detail', 'background', 'compiler', 'includeFlash', 'force', 'flavor', 'target']) {
    const value = source[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = typeof value === 'string' ? value.slice(0, 120) : value;
    }
  }
  return out;
}

/** 提取 MCP 返回中的业务结果字段，返回可写入性能日志的小对象；扩展宿主调用。 */
function resultEventFields(text, wrappedCached, returned) {
  let parsed = null;
  try { parsed = JSON.parse(String(text == null ? '' : text)); } catch (_) { /* 非 JSON 结果只保留传输指标 */ }
  const out = {};
  const carried = returned && returned.metrics && typeof returned.metrics === 'object' ? returned.metrics : {};
  const sources = [carried, parsed && parsed.outcome, parsed, parsed && parsed.cache, parsed && parsed.result]
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  const pick = (key) => {
    for (const source of sources) {
      if (Object.prototype.hasOwnProperty.call(source, key)) return source[key];
    }
    return undefined;
  };
  for (const key of ['status', 'reason', 'state', 'forceReason', 'jobId', 'cacheKind']) {
    const value = pick(key);
    if (typeof value === 'string' && value) out[key] = value.slice(0, 160);
  }
  if (!out.cacheKind && parsed && parsed.cache && typeof parsed.cache.kind === 'string' && parsed.cache.kind) {
    out.cacheKind = parsed.cache.kind.slice(0, 160);
  }
  for (const key of ['success', 'verified', 'skipped', 'force', 'forceBypassedReuse', 'forceWouldBypassReuse', 'forceReasonMissing', 'background']) {
    const value = pick(key);
    if (typeof value === 'boolean') out[key] = value;
  }
  for (const key of ['exitCode', 'itemCount']) {
    const value = pick(key);
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  const succeeded = pick('success');
  if (typeof succeeded !== 'boolean') {
    const verified = pick('verified');
    const ok = pick('ok');
    if (typeof verified === 'boolean') out.success = verified;
    else if (typeof ok === 'boolean') out.success = ok;
  }
  const pagination = parsed && parsed.pagination && typeof parsed.pagination === 'object' ? parsed.pagination : null;
  if (pagination) {
    out.paginated = true;
    out.hasMore = pagination.complete === false || !!pagination.nextCursor;
  }
  if (parsed && parsed.batch === true) out.batch = true;
  if (parsed && Array.isArray(parsed.files)) out.itemCount = parsed.files.length;
  if (!out.cacheKind && wrappedCached) out.cacheKind = 'legacy-cache';
  if (!out.cacheKind && pick('cacheHit') === true) out.cacheKind = 'generated-cache';
  return out;
}

// 处理一条 MCP JSON-RPC。tools 是本服务的工具。invoke 执行并返回文本。serverName 用于表明扩展身份。observe 接收每次调用的耗时和返回大小。通知返回 202。扩展宿主调用。
async function handleMcp(msg, tools, invoke, serverName, observe) {
  if (!msg || msg.jsonrpc !== '2.0' || !msg.method) {
    return { status: 400, body: rpcError(null, -32600, 'invalid request') };
  }
  if (msg.id === undefined || msg.id === null) return { status: 202, body: null };
  if (msg.method === 'initialize') {
    const ver = (msg.params && msg.params.protocolVersion) || '2024-11-05';
    return {
      status: 200,
      body: rpcResult(msg.id, {
        protocolVersion: ver,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName || 'yt', version: '0.0.41' }
      })
    };
  }
  if (msg.method === 'ping') return { status: 200, body: rpcResult(msg.id, {}) };
  if (msg.method === 'tools/list') return { status: 200, body: rpcResult(msg.id, { tools: tools || [] }) };
  if (msg.method === 'tools/call') {
    const name = msg.params && msg.params.name;
    if (!knownTool(tools, name)) {
      return {
        status: 200,
        body: rpcResult(msg.id, {
          content: [{ type: 'text', text: '未知工具 ' + name }],
          isError: true
        })
      };
    }
    const started = startTimer();
    try {
      const returned = await invoke(name, (msg.params && msg.params.arguments) || {});
      const wrapped = !!(returned && returned.ytMcpResult === true);
      const text = stableErrorText(wrapped ? returned.text : returned);
      if (typeof observe === 'function') {
        try {
          const requestArgs = msg.params && msg.params.arguments;
          const legacySignal = !!(wrapped && (returned.cached || returned.legacyCached));
          const outcome = resultEventFields(text, legacySignal, returned);
          const fullCacheHit = outcome.cacheKind === 'full-hit';
          observe(Object.assign({
            extension: String(serverName || ''), tool: String(name || ''),
            ms: elapsedMs(started), bytes: Buffer.byteLength(String(text == null ? '' : text), 'utf8'), ok: true,
            cached: fullCacheHit,
            legacyCached: legacySignal && !fullCacheHit,
            cacheKind: wrapped && returned.cacheKind ? String(returned.cacheKind) : ''
          }, timingArgs(requestArgs), outcome));
        } catch (_) { /* 计时失败不影响 MCP 返回 */ }
      }
      return {
        status: 200,
        body: rpcResult(msg.id, {
          content: [{ type: 'text', text: String(text == null ? '' : text) }],
          isError: false
        })
      };
    } catch (e) {
      if (typeof observe === 'function') {
        try {
          observe(Object.assign({
            extension: String(serverName || ''), tool: String(name || ''),
            ms: elapsedMs(started), bytes: 0, ok: false,
            error: String(e && e.message ? e.message : e).slice(0, 200),
            success: false, status: 'error', reason: workspaceModel.errorCode(e)
          }, timingArgs(msg.params && msg.params.arguments)));
        } catch (_) { /* 计时失败不影响 MCP 返回 */ }
      }
      return {
        status: 200,
        body: rpcResult(msg.id, {
          content: [{ type: 'text', text: String(e && e.message ? e.message : e) }],
          structuredContent: {
            error: {
              code: workspaceModel.errorCode(e),
              message: String(e && e.message ? e.message : e)
            }
          },
          isError: true
        })
      };
    }
  }
  return { status: 200, body: rpcError(msg.id, -32601, 'method not found') };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (buf) => {
      size += buf.length;
      if (size > 1024 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body, sessionId) {
  const headers = { 'Mcp-Session-Id': sessionId };
  if (!body) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const raw = JSON.stringify(body);
  headers['Content-Type'] = 'application/json';
  headers['Content-Length'] = Buffer.byteLength(raw);
  res.writeHead(status, headers);
  res.end(raw);
}

const MCP_PORT = {
  'yt-native': 47100,
  'yt-keil': 47642,
  'yt-code': 48100,
  'yt-gitmodules': 49100
};
const MCP_SPAN = 32;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 把当前窗口的工作区路径收成端口种子。没有文件夹时返回空串。扩展宿主调用。
function workspaceSeed(vscode) {
  const folders = vscode && vscode.workspace && vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) return '';
  const paths = [];
  for (let i = 0; i < folders.length; i++) {
    const folder = folders[i];
    const folderPath = folder && folder.uri && folder.uri.fsPath;
    if (folderPath) paths.push(String(folderPath).replace(/\\/g, '/').toLowerCase());
  }
  if (!paths.length) return '';
  paths.sort();
  return paths.join('\n');
}

// 给出这个窗口要试的端口。无工作区用固定端口；有工作区按路径错开，并留出被占用时的后续端口。扩展宿主调用。
function portCandidates(name, seed) {
  const base = MCP_PORT[name];
  if (!base) return [];
  if (!seed) return [base];
  let hash = 0;
  const text = name + '\n' + seed;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 33) + text.charCodeAt(i)) >>> 0;
  const start = hash % MCP_SPAN;
  const list = [];
  for (let i = 0; i < MCP_SPAN; i++) list.push(base + 1 + ((start + i) % MCP_SPAN));
  return list;
}

// 在 127.0.0.1 上听端口。第一个端口会短等，给同一窗口重载让端口；仍被占就换下一个。返回 url 和 server。扩展宿主调用。
function startAgentMcp(tools, invoke, ports, serverName, observe) {
  const sessionId = crypto.randomBytes(12).toString('hex');
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      sendJson(res, 200, null, sessionId);
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, null, sessionId);
      return;
    }
    readBody(req).then((raw) => {
      let msg;
      try { msg = JSON.parse(raw || '{}'); }
      catch (_) {
        sendJson(res, 400, rpcError(null, -32700, 'parse error'), sessionId);
        return null;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        sendJson(res, 400, rpcError(null, -32600, 'invalid request'), sessionId);
        return null;
      }
      return handleMcp(msg, tools, invoke, serverName, observe).then((out) => sendJson(res, out.status, out.body, sessionId));
    }).catch((e) => {
      sendJson(res, 400, rpcError(null, -32700, String(e && e.message ? e.message : e)), sessionId);
    });
  });
  const list = Array.isArray(ports) ? ports.slice() : [ports || 0];
  let index = 0;
  let attempt = 0;
  function listen() {
    const listenPort = list[index] || 0;
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('error', onError);
        server.removeAllListeners('listening');
        reject(err);
      };
      server.once('error', onError);
      server.listen(listenPort, '127.0.0.1', () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve({
          server: server,
          url: 'http://127.0.0.1:' + addr.port + '/mcp'
        });
      });
    }).catch((err) => {
      if (!err || err.code !== 'EADDRINUSE') throw err;
      const retries = index === 0 && listenPort ? 8 : 0;
      if (attempt < retries) {
        attempt += 1;
        return wait(40).then(listen);
      }
      attempt = 0;
      index += 1;
      if (index >= list.length) throw err;
      return listen();
    });
  }
  return listen();
}

const MCP_CURSOR = {
  dir: '.cursor',
  key: 'mcpServers',
  entry: function (url, cur) { return Object.assign({}, cur || {}, { url: url }); },
  same: function (cur, url) { return !!(cur && cur.url === url); },
  extra: function (cur) {
    const out = Object.assign({}, cur || {});
    delete out.url;
    return out;
  }
};
const MCP_VSCODE = {
  dir: '.vscode',
  key: 'servers',
  entry: function (url, cur) { return Object.assign({}, cur || {}, { type: 'http', url: url }); },
  same: function (cur, url) { return !!(cur && cur.type === 'http' && cur.url === url); },
  extra: function (cur) {
    const out = Object.assign({}, cur || {});
    delete out.type;
    delete out.url;
    return out;
  }
};

// 当前编辑器要写的工作区 MCP 文件。有 cursor 命名空间时写 .cursor，否则写 .vscode。扩展宿主调用。
function mcpTarget(vscode) {
  return vscode && vscode.cursor ? MCP_CURSOR : MCP_VSCODE;
}

// 当前窗口里的工程根。没有 Keil 工程时返回空数组。扩展宿主调用。
function workspaceProjectRoots(vscode) {
  const folders = vscode && vscode.workspace && vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) return [];
  const paths = [];
  for (let i = 0; i < folders.length; i++) {
    const folderPath = folders[i] && folders[i].uri && folders[i].uri.fsPath;
    if (folderPath) paths.push(folderPath);
  }
  const root = findProjectRoot(paths, '');
  return root ? [root] : [];
}

function readMcpConfig(file, key) {
  const empty = {};
  empty[key] = {};
  if (!fs.existsSync(file)) return empty;
  const text = fs.readFileSync(file, 'utf8');
  if (!String(text).trim()) return empty;
  const errors = [];
  const obj = jsonc.parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error('mcp.json 无法解析');
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error('mcp.json 无法解析');
    err.code = 'YT_MCP_JSON';
    throw err;
  }
  if (!obj[key] || typeof obj[key] !== 'object' || Array.isArray(obj[key])) obj[key] = {};
  return obj;
}

function writeMcpConfig(file, obj, key) {
  if (!Object.keys(obj[key] || {}).length) delete obj[key];
  if (!Object.keys(obj).length) {
    try { fs.unlinkSync(file); } catch (_) { /* 已经没有 */ }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify(obj, null, 2) + '\n';
  let prev = '';
  try { prev = fs.readFileSync(file, 'utf8'); } catch (_) { prev = ''; }
  if (prev === body) return;
  fs.writeFileSync(file, body);
}

function acquireMcpLock(lockDir) {
  const start = Date.now();
  for (; ;) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 5000) {
          fs.rmdirSync(lockDir);
          continue;
        }
      } catch (_) { /* 锁刚好被拿走 */ }
      if (Date.now() - start > 2000) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

// 把本扩展写进工作区 MCP 配置，或在 url 为空时删掉这一项。别的服务器留着。解析失败不改文件。返回是否处理过。扩展宿主调用。
function setWorkspaceMcp(root, name, url, target, savedExtra) {
  if (!root || !name || !target) return false;
  const file = path.join(root, target.dir, 'mcp.json');
  const lockDir = file + '.lock';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  acquireMcpLock(lockDir);
  try {
    let obj;
    try { obj = readMcpConfig(file, target.key); }
    catch (_) { return false; }
    const bucket = obj[target.key];
    if (url) {
      const curExtra = target.extra(bucket[name]);
      const extra = Object.assign({}, savedExtra || {}, curExtra);
      if (target.same(bucket[name], url) && JSON.stringify(curExtra) === JSON.stringify(extra)) return true;
      bucket[name] = target.entry(url, Object.assign({}, extra, bucket[name] || {}));
    } else if (!bucket[name]) {
      return true;
    } else {
      delete bucket[name];
    }
    writeMcpConfig(file, obj, target.key);
    return true;
  } finally {
    try { fs.rmdirSync(lockDir); } catch (_) { /* 已经放开 */ }
  }
}

/** 读取当前 mcp.json 中同一服务的额外字段，不修改文件。 */
function readWorkspaceMcpExtra(root, name, target) {
  if (!root || !name || !target) return {};
  const file = path.join(root, target.dir, 'mcp.json');
  try {
    const obj = readMcpConfig(file, target.key);
    return target.extra(obj[target.key] && obj[target.key][name]);
  } catch (_) { return {}; }
}

const CODEX_MCP_BEGIN = '# >>> yt mcp ';
const CODEX_MCP_END = '# <<< yt mcp ';

// 删除指定服务的 yt 托管块；标记不配对时返回 null，调用方不冒险改用户配置。扩展宿主调用。
function stripCodexMcpBlock(text, name) {
  const begin = CODEX_MCP_BEGIN + name;
  const end = CODEX_MCP_END + name;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  let inside = false;
  let beginCount = 0;
  let endCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === begin) {
      beginCount++;
      inside = true;
      continue;
    }
    if (line === end) {
      endCount++;
      inside = false;
      continue;
    }
    if (!inside) kept.push(lines[i]);
  }
  if (inside || beginCount !== endCount || beginCount > 1) return null;
  return { text: kept.join('\n'), changed: beginCount > 0 };
}

// 把当前服务的 HTTP 地址同步到项目 .codex/config.toml；保留其他配置和同名手写表。扩展宿主调用。
function setCodexMcp(root, name, url) {
  if (!root || !name) return false;
  const file = path.join(root, '.codex', 'config.toml');
  if (!url && !fs.existsSync(file)) return true;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockDir = file + '.lock';
  acquireMcpLock(lockDir);
  try {
    const exists = fs.existsSync(file);
    const old = exists ? fs.readFileSync(file, 'utf8') : '';
    const eol = old.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    const stripped = stripCodexMcpBlock(old, name);
    if (!stripped) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tableRe = new RegExp('^[ \\t]*\\[mcp_servers\\.' + escaped + '\\][ \\t]*(?:#.*)?$', 'm');
    const unmanaged = tableRe.test(stripped.text);
    if (unmanaged && !stripped.changed) return false;
    let base = stripped.text.replace(/[ \t\r\n]+$/, '');
    let next = '';
    if (url && !unmanaged) {
      const block = [
        CODEX_MCP_BEGIN + name,
        '[mcp_servers.' + name + ']',
        'url = ' + JSON.stringify(String(url)),
        CODEX_MCP_END + name
      ].join('\n');
      next = (base ? base + '\n\n' : '') + block + '\n';
    } else if (base) {
      next = base + '\n';
    }
    if (!next) {
      if (exists) fs.unlinkSync(file);
      return !unmanaged;
    }
    const body = next.replace(/\n/g, eol);
    if (!exists || body !== old) fs.writeFileSync(file, body, 'utf8');
    return !unmanaged;
  } finally {
    try { fs.rmdirSync(lockDir); } catch (_) { /* 已经放开 */ }
  }
}

// 向当前窗口的工程注册一份本扩展的 MCP。Cursor 写 .cursor/mcp.json，VS Code 写 .vscode/mcp.json。不回 401，避免被当成登录。扩展宿主调用。
function startAgentBridge(vscode, context, spec) {
  const name = spec && spec.name;
  const tools = (spec && spec.tools) || [];
  const invokeSource = spec && spec.invoke;
  const workspaceMetadata = !spec || spec.workspaceMetadata !== false;
  const roots = spec && Array.isArray(spec.roots)
    ? spec.roots.map((root) => String(root || '').trim()).filter(Boolean).map((root) => path.resolve(root))
    : workspaceProjectRoots(vscode);
  const invoke = typeof invokeSource === 'function' && roots.length ? async (name, args) => {
    const returned = await invokeSource(name, args);
    const definition = (tools || []).find((item) => item && item.name === name);
    if (definition && definition.annotations && definition.annotations.readOnlyHint === false) {
      for (const root of roots) workspaceModel.invalidateWorkspace(root, 'write:' + name);
    }
    const wrapped = !!(returned && returned.ytMcpResult === true);
    const raw = wrapped ? returned.text : returned;
    let parsed = null;
    try { parsed = JSON.parse(String(raw)); } catch (_) { /* 非 JSON 工具结果原样返回 */ }
    const full = String(args && args.detail || '').toLowerCase() === 'full';
    if (!workspaceMetadata || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || parsed.skipped === true || hasWorkspaceMetadata(parsed, full)) return returned;
    try {
      const snapshot = await workspaceModel.getWorkspaceSnapshot(roots[0]);
      const decorated = workspaceModel.attachMetadata(parsed, snapshot, {
        generatedAt: parsed.generatedAt,
        cached: wrapped ? !!returned.cached : parsed.cached === true,
        partial: parsed.partial === true,
        full: full
      });
      const value = Object.assign({ ytMcpResult: true, text: JSON.stringify(decorated), cached: decorated.cached }, wrapped ? returned : {});
      return value;
    } catch (_) {
      return returned;
    }
  } : invokeSource;
  const target = mcpTarget(vscode);
  const ports = portCandidates(name, workspaceSeed(vscode));
  if (!name || typeof invoke !== 'function' || !ports.length) return Promise.resolve();
  if (!roots.length) return Promise.resolve();
  const extraObserve = typeof spec.observe === 'function' ? spec.observe : null;
  const observe = (event) => {
    recordPerf(roots[0], 'mcp.call', event);
    mcpMetrics.record(roots[0], event);
    if (extraObserve) extraObserve(event);
  };
  const pending = startAgentMcp(tools, invoke, ports, name, observe).then(async (session) => {
    const disposers = [];
    const written = [];
    const codexWritten = [];
    for (let i = 0; i < roots.length; i++) {
      const extraKey = 'yt.mcpExtra.' + name + '.' + roots[i];
      const state = context && context.workspaceState;
      let extra = readWorkspaceMcpExtra(roots[i], name, target);
      if (!Object.keys(extra).length && state && typeof state.get === 'function') {
        const saved = state.get(extraKey, null);
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) extra = Object.assign({}, saved);
      } else if (Object.keys(extra).length && state && typeof state.update === 'function') {
        await state.update(extraKey, extra);
      }
      if (setWorkspaceMcp(roots[i], name, session.url, target, extra)) {
        written.push(roots[i]);
      }
      if (setCodexMcp(roots[i], name, session.url)) codexWritten.push(roots[i]);
    }
    if (written.length) {
      disposers.push(() => {
        for (let i = 0; i < written.length; i++) {
          const state = context && context.workspaceState;
          if (state && typeof state.update === 'function') {
            const extra = readWorkspaceMcpExtra(written[i], name, target);
            if (Object.keys(extra).length) {
              void state.update('yt.mcpExtra.' + name + '.' + written[i], extra);
            }
          }
          try { setWorkspaceMcp(written[i], name, '', target); } catch (_) { /* 文件已被拿走 */ }
        }
      });
    }
    if (codexWritten.length) {
      disposers.push(() => {
        for (let i = 0; i < codexWritten.length; i++) {
          try { setCodexMcp(codexWritten[i], name, ''); } catch (_) { /* 文件已被拿走 */ }
        }
      });
    }
    disposers.push(workspaceEvents.startWorkspaceEvents(vscode, roots[0]));
    if (!disposers.length) {
      try { session.server.close(); } catch (_) { /* ignore */ }
      return session;
    }
    const subscriptions = context && context.subscriptions;
    if (!subscriptions || typeof subscriptions.push !== 'function') {
      for (let i = 0; i < disposers.length; i++) disposers[i]();
      try { session.server.close(); } catch (_) { /* ignore */ }
      return session;
    }
    subscriptions.push({
      dispose() {
        for (let i = 0; i < disposers.length; i++) disposers[i]();
        try { session.server.close(); } catch (_) { /* ignore */ }
      }
    });
    return session;
  });
  pending.catch(() => { /* 端口打不开时代理仍可用状态栏 */ });
  return pending;
}

module.exports = {
  handleMcp, startAgentMcp, startAgentBridge, hasWorkspaceMetadata, resultEventFields,
  portCandidates, workspaceSeed, setCodexMcp
};
