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
    description: '读取当前机型，以及这次编译会不会先同步编烧树。不改文件，不编译，不烧录。',
    inputSchema: { type: 'object', properties: {} }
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
    description: '按当前机型增量编译。过滤器开着且装了 zkz-native 时会先同步编烧树。不烧录。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'zkz_rebuild',
    description: '按当前机型重新编译。过滤器开着且装了 zkz-native 时会先同步编烧树。不烧录。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'zkz_flash',
    description: '烧录当前机型已编译的应用 hex。F429 只烧应用区，不整片擦除。调试还开着时会先询问是否断开。',
    inputSchema: { type: 'object', properties: {} }
  }
];

// 把内部机型写成 F429 或 H750。返回显示名。扩展宿主调用。
function flavorMark(flavor) {
  return flavor === 'h750' ? 'H750' : 'F429';
}

// 读出这次编译会走真源还是先同步编烧树。返回给代理的一行。扩展宿主调用。
async function keilStatusText() {
  const pair = loadShared('pair').resolvePair();
  const flavor = require('./keil_layout').resolveKeilLayout(pair.root).flavor;
  const mark = flavorMark(flavor);
  if (!loadShared('native_installed').isNativeInstalled(pair.root)) return '机型 ' + mark + '，编译真源';
  if (!(await require('./keil').nativeSyncCommandReady())) {
    return '机型 ' + mark + '，过滤器已启用，但未安装 zkz-native，编译前无法同步编烧树';
  }
  return '机型 ' + mark + '，编译前会同步编烧树';
}

// 把机型改成参数指定的 F429 或 H750。返回切换后的机型。扩展宿主调用。
function switchToFlavor(args) {
  const raw = args && args.flavor;
  const want = String(raw || '').trim().toLowerCase();
  if (want !== 'f429' && want !== 'h750') throw new Error('机型只能是 F429 或 H750');
  const root = loadShared('pair').resolvePair().root;
  const flavor = loadShared('zkz_settings').selectFlavor(root, want);
  require('./status_bar').refresh();
  const mark = flavorMark(flavor);
  void loadShared('notice').showNotice('已切换到 ' + mark);
  return '机型 ' + mark;
}

// 执行编译、重新编译或烧录。失败时抛出日志和退出码。扩展宿主调用。
async function runAgentKeil(action) {
  const lines = [];
  const code = await require('./keil').runKeilAction(action, {
    log: (msg) => { if (msg) lines.push(String(msg)); },
    token: {
      isCancellationRequested: false,
      onCancellationRequested() { return { dispose() { } }; }
    },
    cancel() { },
    progress: null
  });
  const text = lines.join('\n');
  if (code) throw new Error((text ? text + '\n' : '') + '退出码 ' + code);
  return text || (action === 'flash' ? '烧录完成' : '编译完成');
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
async function invokeAgentTool(name, args) {
  if (name === 'zkz_keil_status') return keilStatusText();
  if (name === 'zkz_switch_flavor') return switchToFlavor(args);
  if (name === 'zkz_build') return runAgentKeil('build');
  if (name === 'zkz_rebuild') return runAgentKeil('rebuild');
  if (name === 'zkz_flash') return runAgentKeil('flash');
  throw new Error('未知工具 ' + name);
}

function activate(context) {
  statusBar.create(context, setPaired);
  ensureSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(ensureSettings));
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

module.exports = { activate, deactivate };
