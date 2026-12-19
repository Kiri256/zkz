'use strict';

const vscode = require('vscode');
const ifdefFold = require('./ifdef_fold');
const loadShared = require('./load_shared');
const { resolveKeilLayout } = require('./compile_commands');

const PREFIX = 'zkz-code';
// 左侧状态栏，数字越大越靠左。clangd 扩展自己是 10，后面依次 code、keil、native。
const CODE_PRIORITY = 9;

function command(name) {
  return PREFIX + '.' + name;
}

function codeMenu() {
  let switchItem = { label: '切换机型', command: 'switchFlavor' };
  try {
    const root = loadShared('pair').resolvePair().root;
    const current = resolveKeilLayout(root).flavor;
    const next = current === 'h750' ? 'f429' : 'h750';
    switchItem = {
      label: '切换到 ' + (next === 'h750' ? 'H750' : 'F429'),
      command: 'switchFlavor',
      args: [{ flavor: next }]
    };
  } catch (_) { /* 没有工程时保留泛化入口 */ }
  const items = [
    { label: ifdefFold.foldToggleLabel(), command: 'toggleIfdefFolds' },
    { label: '刷新折叠', command: 'refreshIfdefFolds' },
    { label: '恢复 CMSIS Include（仅工作区）', command: 'restoreCmsisInclude' },
    { label: '刷新 compile_commands', command: 'refreshCompileCommands' },
    { label: '重启 clangd', command: 'restartClangd' },
    { label: '清空 index 目录', command: 'invalidateMacroImpactIndex' },
    switchItem
  ];
  return items;
}

let state = null;

function paintCode() {
  if (!state || !state.item) return;
  const item = state.item;
  const parts = [state.macroText || '$(symbol-misc) zkz-code'];
  const fold = ifdefFold.foldBadge ? ifdefFold.foldBadge() : null;
  if (fold && fold.text) parts.push(fold.text);
  if (state.ccTrack && state.ccStale) parts.push('$(warning) clangd');
  item.text = parts.join('  ');
  const tips = [];
  if (state.macroTip) tips.push(state.macroTip);
  if (fold && fold.tip) tips.push(fold.tip);
  if (state.ccTrack) {
    tips.push(state.ccTip || (state.ccStale ? 'compile_commands 未跟上当前分支' : 'compile_commands 可用'));
  }
  tips.push('点击选择命令');
  item.tooltip = tips.join('\n');
  item.backgroundColor = state.ccTrack && state.ccStale
    ? new vscode.ThemeColor('statusBarItem.warningBackground')
    : undefined;
  item.command = command('showCommandMenu');
  item.show();
}

function showCommandMenu(hooks) {
  return async () => {
    let items = codeMenu();
    if (hooks && hooks.macroItems) {
      try { items = items.concat(hooks.macroItems() || []); } catch (_) { /* 宏表读失败时仍显示命令 */ }
    }
    const pick = await vscode.window.showQuickPick(items, {
      title: 'zkz-code',
      placeHolder: '选择要执行的命令'
    });
    if (!pick) return;
    try {
      if (pick.command) {
        await vscode.commands.executeCommand(command(pick.command), ...(pick.args || []));
        return;
      }
      if (hooks && hooks.openMacro) await hooks.openMacro(pick);
    } catch (e) {
      void loadShared('notice').showFailure(String(e && e.message ? e.message : e));
    }
  };
}

function create(context, hooks) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, CODE_PRIORITY);
  item.name = 'zkz Code';
  item.command = command('showCommandMenu');
  state = {
    item: item,
    macroText: '$(symbol-misc) zkz-code',
    macroTip: '',
    ccTrack: false,
    ccStale: false,
    ccTip: ''
  };
  context.subscriptions.push(
    item,
    vscode.commands.registerCommand(command('showCommandMenu'), showCommandMenu(hooks))
  );
  ifdefFold.onFoldStatus(paintCode);
  return {
    alive: () => !!state,
    setMacro: (text, tip) => {
      if (!state) return;
      state.macroText = text;
      state.macroTip = tip;
      paintCode();
    },
    setCc: (track, stale, tip) => {
      if (!state) return;
      state.ccTrack = !!track;
      state.ccStale = !!stale;
      state.ccTip = tip || '';
      paintCode();
    },
    dispose: () => { state = null; }
  };
}

module.exports = { create };
