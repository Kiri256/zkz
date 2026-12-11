'use strict';

const path = require('path');
const vscode = require('vscode');
const loadShared = require('./load_shared');
const { flavorBarText } = loadShared('keil_layout');

let refreshBar = function () { };

// 左侧状态栏，数字越大越靠左。clangd 扩展自己是 10，后面依次 code 9、keil 8、native 7。
const PRIORITY = 8;

const MENU = [
  { label: '编译', command: 'zkz-keil.keilBuild' },
  { label: '重新编译', command: 'zkz-keil.keilRebuild' },
  { label: '烧录', command: 'zkz-keil.keilFlash' },
  { label: '准备调试', command: 'zkz-keil.prepareCortexDebug' },
  { label: '配置调试', command: 'zkz-keil.configureLaunch' },
  { label: '切换机型', command: 'zkz-keil.switchFlavor' }
];

function currentFlavor() {
  try {
    const root = loadShared('pair').resolvePair().root;
    return loadShared('zkz_settings').get(root, '', 'flavor', 'f429');
  } catch (_) {
    return 'f429';
  }
}

function pairRoot() {
  try { return loadShared('pair').resolvePair().root || ''; } catch (_) { return ''; }
}

// 刷新状态栏机型。切换机型后由命令直接调用。扩展宿主调用。
function refresh() {
  refreshBar();
}

function create(context, isPaired) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, PRIORITY);
  item.name = 'zkz Keil';
  item.tooltip = '点击选择命令';
  item.command = 'zkz-keil.showCommandMenu';
  const paint = () => {
    item.text = '$(tools) ' + flavorBarText(currentFlavor());
    if (isPaired()) item.show();
    else item.hide();
  };
  refreshBar = paint;
  let watchedRoot = null;
  let watcherSubs = [];
  const disposeWatch = () => {
    watcherSubs.forEach((d) => { try { d.dispose(); } catch (_) { /* ignore */ } });
    watcherSubs = [];
  };
  // 监视当前工程的设置文件。换了工程根就改绑。扩展宿主调用。
  const bindWatch = () => {
    const root = pairRoot();
    if (root === watchedRoot) return;
    disposeWatch();
    watchedRoot = root;
    if (!root) return;
    try {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(path.join(root, '.zkz'), 'settings.jsonc')
      );
      watcherSubs.push(
        watcher,
        watcher.onDidChange(paint),
        watcher.onDidCreate(paint),
        watcher.onDidDelete(paint)
      );
    } catch (_) { /* 设置文件还没有 */ }
  };
  const followRoot = () => {
    bindWatch();
    paint();
  };
  followRoot();
  context.subscriptions.push(
    item,
    { dispose: disposeWatch },
    vscode.commands.registerCommand('zkz-keil.showCommandMenu', async () => {
      const pick = await vscode.window.showQuickPick(MENU, {
        title: 'zkz-keil',
        placeHolder: '选择要执行的命令'
      });
      if (pick) await vscode.commands.executeCommand(pick.command);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(followRoot),
    vscode.window.onDidChangeActiveTextEditor(followRoot)
  );
}

module.exports = { create, refresh };
