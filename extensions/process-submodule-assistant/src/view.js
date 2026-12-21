'use strict';

const vscode = require('vscode');
const { shortCommit } = require('./format');

/** 构造只读状态树节点，并附带用于菜单动作的组件名称。 */
function detailItem(label, description, icon) {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.description = description || '';
  item.iconPath = new vscode.ThemeIcon(icon || 'circle-small');
  item.contextValue = 'processSubmodule.detail';
  return item;
}

/** 根据工作区状态生成简洁描述，供组件树根节点显示。 */
function componentDescription(component) {
  if (!component.initialized) return '缺少或未初始化';
  const repo = component.repository;
  if (repo.branch) return repo.branch.name + ' · ' + repo.shortCommit;
  if (repo.tags.matchingAtHead.length) return 'detached · ' + repo.tags.matchingAtHead[0];
  return 'detached · ' + repo.shortCommit;
}

/** 根据环境报告决定根节点图标，错误优先于警告。 */
function componentIcon(component, issues) {
  const own = issues.filter((item) => item.component === component.name);
  if (own.some((item) => item.severity === 'error')) return 'error';
  if (own.some((item) => item.severity === 'warning')) return 'warning';
  return 'repo';
}

/** 构造一个工艺组件的根节点，包含状态摘要和菜单上下文。 */
function componentItem(component, issues) {
  const item = new vscode.TreeItem(component.name, vscode.TreeItemCollapsibleState.Collapsed);
  item.id = 'processSubmodule:' + component.name;
  item.description = componentDescription(component);
  item.iconPath = new vscode.ThemeIcon(componentIcon(component, issues));
  item.contextValue = 'processSubmodule.component';
  item.componentName = component.name;
  const problemLines = issues.filter((entry) => entry.component === component.name).map((entry) => '- ' + entry.message);
  item.tooltip = new vscode.MarkdownString('**' + component.name + '**\n\n路径：`' + component.path + '`' + (problemLines.length ? '\n\n' + problemLines.join('\n') : ''));
  return item;
}

/** 生成一个组件下的状态明细节点，保持只读并指向对应仓库事实。 */
function componentChildren(component) {
  const items = [];
  if (!component.initialized) {
    items.push(detailItem('产品仓已提交 gitlink', shortCommit(component.gitlink.committed), 'git-commit'));
    items.push(detailItem('产品仓已暂存 gitlink', shortCommit(component.gitlink.staged), 'git-commit'));
    items.push(detailItem('子模块', '缺少或尚未初始化', 'warning'));
    return items;
  }
  const repo = component.repository;
  items.push(detailItem('当前提交', repo.shortCommit + (repo.subject ? ' · ' + repo.subject : ''), 'git-commit'));
  items.push(detailItem('当前分支', repo.branch ? repo.branch.name + (repo.branch.matchesPrefix ? '' : ' · 前缀不匹配') : 'detached HEAD', repo.branch && !repo.branch.matchesPrefix ? 'warning' : 'git-branch'));
  items.push(detailItem('当前标签', repo.tags.atHead.length ? repo.tags.atHead.join(', ') + (repo.tags.mismatchedAtHead.length ? ' · 前缀不匹配' : '') : '无', repo.tags.mismatchedAtHead.length ? 'warning' : 'tag'));
  items.push(detailItem('产品仓已提交 gitlink', shortCommit(component.gitlink.committed), 'pin'));
  items.push(detailItem('产品仓已暂存 gitlink', shortCommit(component.gitlink.staged) + (component.relation.pendingPin ? ' · 待提交' : ''), 'pin'));
  items.push(detailItem('与固定值一致', component.relation.expectedMatches ? '是' : '否', component.relation.expectedMatches ? 'pass' : 'error'));
  const remoteText = repo.upstream
    ? repo.upstream + ' · 领先 ' + repo.ahead + '，落后 ' + repo.behind
    : (repo.branch ? '未设置上游 · 未推送 ' + repo.unpushed : 'detached HEAD');
  items.push(detailItem('远程关系', remoteText, repo.upstream ? 'cloud' : 'circle-small'));
  items.push(detailItem('工作区', '未提交 ' + repo.changes.tracked + ' · 未跟踪 ' + repo.changes.untracked, repo.changes.total ? 'warning' : 'pass'));
  return items;
}

/** 把产品仓快照、检查报告和错误保存在状态树中，不持有 Git 操作状态。 */
class StatusTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.status = null;
    this.report = null;
    this.error = '';
  }

  /** 替换当前快照并通知 VS Code 重新读取状态树。 */
  setSnapshot(status, report, error) {
    this.status = status || null;
    this.report = report || null;
    this.error = error ? String(error) : '';
    this._onDidChangeTreeData.fire(undefined);
  }

  /** 返回状态树节点，供 VS Code 原生 TreeView 渲染；扩展宿主线程调用。 */
  getTreeItem(element) {
    return element;
  }

  /** 返回状态树子节点；组件节点展开为当前提交、固定值和检查结果。 */
  getChildren(element) {
    if (!element) {
      if (this.error) {
        const item = new vscode.TreeItem('无法读取产品仓', vscode.TreeItemCollapsibleState.None);
        item.description = this.error;
        item.contextValue = 'processSubmodule.message';
        return [item];
      }
      if (!this.status) return [];
      const issues = this.report ? this.report.issues : [];
      return this.status.components.map((component) => componentItem(component, issues));
    }
    if (element.componentName && this.status) {
      const component = this.status.components.find((item) => item.name === element.componentName);
      return component ? componentChildren(component) : [];
    }
    return [];
  }

  /** 结束事件发射器，供扩展停用时释放资源。 */
  dispose() {
    this._onDidChangeTreeData.dispose();
  }
}

module.exports = { StatusTreeProvider };
