'use strict';

const vscode = require('vscode');
const ifdefFold = require('./ifdef_fold');
const status = require('./status');
const loadShared = require('./load_shared');
const { resolvePair } = loadShared('pair');
const { restoreCmsis } = require('./cmsis');

function activate(context) {
  status.activate(context);
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.restoreCmsisInclude', async () => {
    try {
      const root = resolvePair().root;
      const result = restoreCmsis(root);
      void loadShared('notice').showNotice(result.skipped
        ? 'CMSIS Include 已存在，未改动工作区'
        : 'CMSIS Include 已恢复到工作区（未暂存、未提交）');
      return result;
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      void loadShared('notice').showFailure(msg);
    }
  }));
  const ensureSettings = () => {
    try { loadShared('zkz_settings').ensure(resolvePair().root); } catch (_) { /* unpaired */ }
  };
  ensureSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(ensureSettings));
  ifdefFold.activate(context, { commandPrefix: 'zkz-code' });
  void vscode.commands.executeCommand('setContext', 'zkzCode.enabled', true);
  loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: 'zkz-code',
    tools: [
      {
        name: 'zkz_refresh_compile_commands',
        description: '按当前机型和工程重新生成 compile_commands.json。不编译，不烧录。',
        inputSchema: { type: 'object', properties: {} }
      }
    ],
    invoke: invokeAgentTool
  });
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name) {
  if (name !== 'zkz_refresh_compile_commands') throw new Error('未知工具 ' + name);
  await require('./status').refreshCompileCommands();
  return 'compile_commands 已刷新';
}

function deactivate() {
  try { status.deactivate(); } catch (_) { /* ignore */ }
  void vscode.commands.executeCommand('setContext', 'zkzCode.enabled', false);
}

module.exports = { activate, deactivate };
