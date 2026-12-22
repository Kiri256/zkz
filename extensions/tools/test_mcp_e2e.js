'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const Module = require('module');

const root = path.resolve(process.argv[2] || 'E:/work/b_01_1');
if (!fs.existsSync(root)) {
  console.error('工作区不存在: ' + root);
  process.exit(2);
}

function latestNativeGit() {
  const dir = path.join(os.homedir(), '.vscode', 'extensions');
  let versions = [];
  try { versions = fs.readdirSync(dir).filter((name) => /^zkz\.zkz-native-/.test(name)).sort(); } catch (_) { return 'git'; }
  for (let i = versions.length - 1; i >= 0; i--) {
    const candidate = path.join(dir, versions[i], 'bin', 'git.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'git';
}

const gitPath = process.env.ZKZ_GIT_PATH || latestNativeGit();
const clangdPath = process.env.ZKZ_CLANGD_PATH
  || (fs.existsSync('D:/ruanjian/clangd/bin/clangd.exe') ? 'D:/ruanjian/clangd/bin/clangd.exe' : 'clangd');
const folder = { uri: { fsPath: root, scheme: 'file' } };
const vscode = {
  workspace: {
    workspaceFolders: [folder], textDocuments: [],
    getWorkspaceFolder: () => folder,
    getConfiguration: (name) => ({
      get: (key, fallback) => {
        if (name === 'git' && key === 'path') return gitPath;
        if (name === 'clangd' && key === 'path') return clangdPath;
        return fallback;
      }
    })
  },
  window: { activeTextEditor: null },
  commands: {
    getCommands: async () => [],
    executeCommand: async (name, args) => {
      const code = require('../zkz-code/src/agent_tools');
      if (name === 'zkz-code.agentContext') return code.getCodeContextTool(args || {});
      if (name === 'zkz-code.agentImpact') return await code.checkImpactTool(args || {});
      if (name === 'zkz-code.agentMacroImpact') return code.macroImpactTool(args || {});
      if (name === 'zkz-code.agentSymbolImpact') return await code.symbolImpactTool(args || {});
      if (name === 'zkz-code.agentCheckCpp') return await code.verifyCppTool(args || {});
      if (name === 'zkz-keil.agentStatus') return JSON.parse(await require('../zkz-keil/src/extension').keilStatusText(args || {}));
      if (name === 'zkz-keil.agentDiagnostics') return require('../zkz-keil/src/extension').agentBuildDiagnostics();
      return undefined;
    }
  },
  Uri: { file: (value) => ({ fsPath: value, scheme: 'file' }) }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscode;
  return originalLoad.apply(this, arguments);
};

function rpc(url, payload) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Accept: 'application/json, text/event-stream' }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) { /* 保留原文供报错 */ }
        resolve({ status: res.statusCode, raw: raw, json: json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function exercise(name, toolName, args, tools, invoke) {
  const { startAgentMcp } = require('../shared/agent_mcp');
  const session = await startAgentMcp(tools, invoke, [0]);
  const started = Date.now();
  try {
    const init = await rpc(session.url, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'zkz-e2e', version: '1' } }
    });
    if (init.status !== 200 || !init.json || !init.json.result || init.json.result.serverInfo.name !== 'zkz') {
      throw new Error(name + ' initialize 失败: ' + init.raw);
    }
    const list = await rpc(session.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = list.json && list.json.result && (list.json.result.tools || []).map((item) => item.name) || [];
    if (!names.includes(toolName)) throw new Error(name + ' tools/list 缺少 ' + toolName);
    const call = await rpc(session.url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: args || {} } });
    const content = call.json && call.json.result && call.json.result.content;
    if (call.status !== 200 || !Array.isArray(content) || !content[0] || call.json.result.isError) {
      throw new Error(name + ' tools/call 失败: ' + call.raw);
    }
    const payload = JSON.parse(content[0].text);
    return { name: name, tool: toolName, status: 'ok', ms: Date.now() - started,
      bytes: content[0].text.length, schema: payload.schema || null, state: payload.state || payload.detail || null };
  } finally {
    try { session.server.close(); } catch (_) { /* ignore */ }
  }
}

async function main() {
  const codeTools = require('../zkz-code/src/agent_tools');
  const cacheAdmin = require('../zkz-code/src/cache_admin');
  const keil = require('../zkz-keil/src/extension');
  const native = require('../zkz-native/src/agent_audit');
  const nativeExt = require('../zkz-native/src/extension');
  const results = [];
  results.push(await exercise('zkz-code', 'zkz_code_context', {},
    [{ name: 'zkz_code_context', description: '代码上下文', inputSchema: { type: 'object', properties: {} } }],
    async (name, args) => JSON.stringify(codeTools.getCodeContextTool(args || {}))));
  results.push(await exercise('zkz-keil', 'zkz_keil_status', { includeFlash: false },
    [{ name: 'zkz_keil_status', description: 'Keil 状态', inputSchema: { type: 'object', properties: {} } }],
    async (name, args) => keil.keilStatusText(args || {})));
  results.push(await exercise('zkz-native', 'zkz_native_status', {},
    [{ name: 'zkz_native_status', description: 'native 状态', inputSchema: { type: 'object', properties: {} } }],
    async () => JSON.stringify(await native.nativeStatus(root))));
  results.push(await exercise('zkz-code', 'zkz_config_analysis',
    { action: 'macro-impact', macro: 'MALL_DOUBLE', value: '1', modules: ['core_motion'], maxBranches: 10 },
    [{ name: 'zkz_config_analysis', description: '配置分析', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(codeTools.configAnalysisTool(args || {}))));
  results.push(await exercise('zkz-code', 'zkz_symbol_context',
    { file: 'core/core_motion/yt_motioncommon.c', line: 513, column: 5, actions: ['definition', 'references'] },
    [{ name: 'zkz_symbol_context', description: '符号导航', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(await codeTools.symbolContextTool(args || {}))));
  results.push(await exercise('zkz-code', 'zkz_cache_status', {},
    [{ name: 'zkz_cache_status', description: '缓存状态', inputSchema: { type: 'object' } }],
    async () => JSON.stringify(cacheAdmin.cacheStatus(root))));
  results.push(await exercise('zkz-keil', 'zkz_build_plan', { maxHeaders: 1 },
    [{ name: 'zkz_build_plan', description: '构建计划', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(await keil.buildPlanTool(args || {}))));
  results.push(await exercise('zkz-native', 'zkz_preflight', {},
    [{ name: 'zkz_preflight', description: '统一预检', inputSchema: { type: 'object' } }],
    async () => JSON.stringify(await nativeExt.preflightTool())));
  results.push(await exercise('zkz-native', 'zkz_native_file_status',
    { file: 'core/core_common/yt_task.c' },
    [{ name: 'zkz_native_file_status', description: '文件安全状态', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(native.fileStatus(root, args.file))));
  results.push(await exercise('zkz-native', 'zkz_native_check_files',
    { files: ['core/core_common/yt_task.c'], detail: 'summary' },
    [{ name: 'zkz_native_check_files', description: '批量编码模拟', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(native.checkFiles(root, args.files, { detail: args.detail }))));
  console.log(JSON.stringify({ workspace: root, results: results }, null, 2));
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
