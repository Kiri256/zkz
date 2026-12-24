'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');

function argument(name) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 ? process.argv[index + 1] : '';
}

const packageRoot = path.resolve(argument('extension-root') || '');
const packageName = argument('name');
const workspace = path.resolve(argument('workspace'));
if (!packageRoot || !packageName || !workspace) throw new Error('缺少 extension-root、name 或 workspace');

const folder = { uri: { fsPath: workspace, scheme: 'file' } };
function configuration(name) {
  return {
    get(key, fallback) {
      if (name === 'git' && key === 'path') return process.env.YT_REAL_GIT || 'git';
      if (name === 'clangd' && key === 'path') return 'clangd';
      return fallback;
    },
    inspect() { return {}; }
  };
}
const vscode = {
  workspace: {
    workspaceFolders: [folder], textDocuments: [], getWorkspaceFolder: () => folder,
    getConfiguration: configuration, onDidChangeWorkspaceFolders() { return { dispose() { } }; },
    createFileSystemWatcher() { return { dispose() { }, onDidChange() { return { dispose() { } }; } }; }
  },
  window: { activeTextEditor: null, createOutputChannel() { return { appendLine() { }, show() { }, clear() { }, dispose() { } }; } },
  commands: { registerCommand() { return { dispose() { } }; }, executeCommand: async () => undefined },
  Uri: { file: (value) => ({ fsPath: value, scheme: 'file' }) },
  Position: function (line, character) { this.line = line; this.character = character; },
  Range: function (a, b) { this.start = a; this.end = b; },
  Location: function (uri, range) { this.uri = uri; this.range = range; }
};
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscode;
  return originalLoad.apply(this, arguments);
};

function installedSources(dir) {
  const out = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.name.endsWith('.js')) out.push(absolute);
    }
  }
  walk(path.join(dir, 'src'));
  return out;
}

function toolNames(dir) {
  const names = [];
  for (const file of installedSources(dir)) {
    const text = fs.readFileSync(file, 'utf8');
    const re = /\b(?:name:\s*|tool\(\s*|toolDefinition\(\s*)['"](yt_[a-z0-9_]+)['"]/g;
    let match;
    while ((match = re.exec(text))) if (names.indexOf(match[1]) < 0) names.push(match[1]);
  }
  return names;
}

function rpc(url, payload) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let value = null;
        try { value = JSON.parse(raw); } catch (_) { /* 返回原文供诊断 */ }
        resolve({ status: res.statusCode, raw: raw, json: value });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function representativeInvoker() {
  if (packageName === 'yt-native') {
    const ext = require(path.join(packageRoot, 'src', 'extension'));
    return { tool: 'yt_native_status', args: { detail: 'summary' }, invoke: (name, args) => ext.invokeAgentTool(name, args) };
  }
  if (packageName === 'yt-code') {
    const ext = require(path.join(packageRoot, 'src', 'extension'));
    return { tool: 'yt_code_context', args: { detail: 'summary' }, invoke: (name, args) => ext.invokeAgentTool(name, args) };
  }
  if (packageName === 'yt-keil') {
    const ext = require(path.join(packageRoot, 'src', 'extension'));
    return { tool: 'yt_keil_status', args: { detail: 'summary', includeFlash: false }, invoke: (name, args) => ext.invokeAgentTool(name, args) };
  }
  if (packageName === 'yt-gitmodules') {
    const mcp = require(path.join(packageRoot, 'src', 'mcp'));
    return { tool: 'yt_gitmodules_status', args: { detail: 'summary' }, invoke: (name, args) => mcp.invokeMcpTool(name, args, workspace) };
  }
  throw new Error('未知扩展: ' + packageName);
}

async function main() {
  const packagedMcp = path.join(packageRoot, 'src', 'shared', 'agent_mcp.js');
  const mcp = fs.existsSync(packagedMcp)
    ? require(packagedMcp)
    : require(path.join(packageRoot, 'src', 'load_shared'))('agent_mcp');
  const entry = await representativeInvoker();
  const names = toolNames(packageRoot);
  const tools = names.map((name) => ({
    name: name, description: name,
    inputSchema: { type: 'object', properties: { detail: { type: 'string' }, includeFlash: { type: 'boolean' } } }
  }));
  const session = await mcp.startAgentMcp(tools, async (name, args) => entry.invoke(name, args), [0], packageName);
  try {
    const init = await rpc(session.url, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'yt-delivery', version: '1' } }
    });
    if (init.status !== 200 || !init.json || !init.json.result) throw new Error('MCP initialize 失败: ' + init.raw);
    const listed = await rpc(session.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listedNames = listed.json && listed.json.result && listed.json.result.tools.map((item) => item.name) || [];
    if (listedNames.length !== new Set(listedNames).size) throw new Error('tools/list 存在重复工具名');
    const called = await rpc(session.url, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: entry.tool, arguments: entry.args }
    });
    const result = called.json && called.json.result;
    if (called.status !== 200 || !result || result.isError) throw new Error('代表性只读调用失败: ' + called.raw);
    const payload = JSON.parse(result.content[0].text);
    const withWorkspaceMetadata = packageName === 'yt-native' || packageName === 'yt-gitmodules';
    if (withWorkspaceMetadata) {
      if (!payload.workspaceRevision || !payload.generatedAt || typeof payload.cached !== 'boolean' || typeof payload.partial !== 'boolean') {
        throw new Error('代表性结果缺少统一状态字段');
      }
    } else if (payload.workspaceRevision || payload.generatedAt || Object.prototype.hasOwnProperty.call(payload, 'partial')) {
      throw new Error(packageName + ' 的代表性结果不应附加 Git 工作区元数据');
    }
    const bad = await mcp.handleMcp({
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: entry.tool, arguments: {} }
    }, tools, async () => { throw Object.assign(new Error('交付检查错误'), { code: 'YT_DELIVERY_PROBE' }); }, packageName);
    if (!bad.body || !bad.body.result || bad.body.result.structuredContent.error.code !== 'YT_DELIVERY_PROBE') {
      throw new Error('MCP 错误响应缺少稳定错误码');
    }
    return { tool: entry.tool, tools: listedNames, workspaceMetadata: withWorkspaceMetadata,
      workspaceRevision: payload.workspaceRevision || null,
      cached: payload.cached === true, partial: payload.partial === true,
      errorCode: bad.body.result.structuredContent.error.code };
  } finally {
    try { session.server.close(); } catch (_) { /* 已关闭 */ }
  }
}

main().then((result) => console.log(JSON.stringify(result))).catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
