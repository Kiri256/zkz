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
  try { versions = fs.readdirSync(dir).filter((name) => /^yt\.yt-native-/.test(name)).sort(); } catch (_) { return 'git'; }
  for (let i = versions.length - 1; i >= 0; i--) {
    const candidate = path.join(dir, versions[i], 'bin', 'git.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'git';
}

const gitPath = process.env.YT_GIT_PATH || latestNativeGit();
const clangdPath = process.env.YT_CLANGD_PATH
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
      const code = require('../yt-code/src/agent_tools');
      if (name === 'yt-code.agentContext') return code.getCodeContextTool(args || {});
      if (name === 'yt-code.agentImpact') return await code.checkImpactTool(args || {});
      if (name === 'yt-code.agentMacroImpact') return code.macroImpactTool(args || {});
      if (name === 'yt-code.agentSymbolImpact') return await code.symbolImpactTool(args || {});
      if (name === 'yt-code.agentCheckCpp') return await code.verifyCppTool(args || {});
      if (name === 'yt-keil.agentStatus') return JSON.parse(await require('../yt-keil/src/extension').keilStatusText(args || {}));
      if (name === 'yt-keil.agentDiagnostics') return require('../yt-keil/src/extension').agentBuildDiagnostics();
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
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'yt-e2e', version: '1' } }
    });
    if (init.status !== 200 || !init.json || !init.json.result || init.json.result.serverInfo.name !== 'yt') {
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
  const codeTools = require('../yt-code/src/agent_tools');
  const keil = require('../yt-keil/src/extension');
  const native = require('../yt-native/src/agent_audit');
  const nativeExt = require('../yt-native/src/extension');
  const results = [];
  results.push(await exercise('yt-code', 'yt_code_context', {},
    [{ name: 'yt_code_context', description: '代码上下文', inputSchema: { type: 'object', properties: {} } }],
    async (name, args) => JSON.stringify(codeTools.getCodeContextTool(args || {}))));
  results.push(await exercise('yt-keil', 'yt_keil_status', { includeFlash: false },
    [{ name: 'yt_keil_status', description: 'Keil 状态', inputSchema: { type: 'object', properties: {} } }],
    async (name, args) => keil.keilStatusText(args || {})));
  results.push(await exercise('yt-native', 'yt_native_status', {},
    [{ name: 'yt_native_status', description: 'native 状态', inputSchema: { type: 'object', properties: {} } }],
    async () => JSON.stringify(await native.nativeStatus(root))));
  results.push(await exercise('yt-code', 'yt_config_analysis',
    { action: 'macro-impact', macro: 'MALL_DOUBLE', value: '1', modules: ['core_motion'], maxBranches: 10 },
    [{ name: 'yt_config_analysis', description: '配置分析', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(codeTools.configAnalysisTool(args || {}))));
  results.push(await exercise('yt-code', 'yt_symbol_context',
    { file: 'core/core_motion/yt_motioncommon.c', line: 513, column: 5, actions: ['definition', 'references'] },
    [{ name: 'yt_symbol_context', description: '符号导航', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(await codeTools.symbolContextTool(args || {}))));
  results.push(await exercise('yt-keil', 'yt_build_plan', { maxHeaders: 1 },
    [{ name: 'yt_build_plan', description: '构建计划', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(await keil.buildPlanTool(args || {}))));
  results.push(await exercise('yt-native', 'yt_preflight', {},
    [{ name: 'yt_preflight', description: '统一预检', inputSchema: { type: 'object' } }],
    async () => JSON.stringify(await nativeExt.preflightTool())));
  results.push(await exercise('yt-native', 'yt_native_check_files',
    { file: 'core/core_common/yt_task.c', detail: 'summary' },
    [{ name: 'yt_native_check_files', description: '文件编码安全检查', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(args.file
      ? native.fileStatus(root, args.file)
      : native.checkFiles(root, args.files, { detail: args.detail }))));
  results.push(await exercise('yt-native', 'yt_native_check_files',
    { files: ['core/core_common/yt_task.c'], detail: 'summary' },
    [{ name: 'yt_native_check_files', description: '批量编码模拟', inputSchema: { type: 'object' } }],
    async (name, args) => JSON.stringify(native.checkFiles(root, args.files, { detail: args.detail }))));
  console.log(JSON.stringify({ workspace: root, results: results }, null, 2));
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
