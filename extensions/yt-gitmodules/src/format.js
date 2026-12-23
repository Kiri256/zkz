'use strict';

/** 把提交号缩成八位，便于状态文本阅读；纯格式化函数。 */
function shortCommit(value) {
  return value ? String(value).slice(0, 8) : '无';
}

/** 生成一个组件的人类可读状态块，返回多行文本。 */
function formatComponent(component) {
  const lines = [];
  const repo = component.repository;
  lines.push('[' + component.name + ']');
  if (!component.directoryExists || !component.initialized) {
    lines.push('  子模块: 缺少或尚未初始化');
    lines.push('  产品仓已提交: ' + shortCommit(component.gitlink.committed));
    lines.push('  产品仓已暂存: ' + shortCommit(component.gitlink.staged));
    return lines;
  }
  lines.push('  当前提交: ' + repo.shortCommit + (repo.subject ? ' ' + repo.subject : ''));
  lines.push('  当前分支: ' + (repo.branch ? repo.branch.name + (repo.branch.matchesPrefix ? '' : '（规则不匹配）') : 'detached HEAD'));
  lines.push('  当前标签: ' + (repo.tags.atHead.length ? repo.tags.atHead.join(', ') : '无'));
  lines.push('  产品仓已提交: ' + shortCommit(component.gitlink.committed));
  lines.push('  产品仓已暂存: ' + shortCommit(component.gitlink.staged) + (component.relation.pendingPin ? '（待提交）' : ''));
  lines.push('  子模块实际: ' + shortCommit(component.relation.actual) + (component.relation.expectedMatches ? '（与固定值一致）' : '（与固定值不一致）'));
  lines.push('  远程关系: ' + (repo.upstream
    ? repo.upstream + '，领先 ' + repo.ahead + '，落后 ' + repo.behind
    : (repo.branch ? '无上游，未推送 ' + repo.unpushed : 'detached HEAD')));
  lines.push('  工作区: 未提交 ' + repo.changes.tracked + '，未跟踪 ' + repo.changes.untracked);
  return lines;
}

/** 生成完整状态命令文本，返回产品仓和全部子模块摘要。 */
function formatStatus(status) {
  const lines = ['产品仓: ' + status.productRoot, '组件映射: ' + status.mappingSource, '远端核验: 未执行（仅本地）'];
  for (const component of status.components) lines.push('', ...formatComponent(component));
  return lines.join('\n');
}

/** 生成环境检查文本，返回按严重程度排列的问题列表。 */
function formatEnvironment(report) {
  const lines = [
    '产品仓: ' + report.productRoot,
    '检查模式: ' + report.mode,
    '远端核验: 未执行（仅本地）',
    '检查结果: ' + report.counts.error + ' 错误，' + report.counts.warning + ' 警告，' + report.counts.info + ' 提示'
  ];
  if (!report.issues.length) lines.push('', '未发现问题。');
  for (const issue of report.issues) {
    lines.push('[' + issue.severity.toUpperCase() + '] ' + issue.component + ': ' + issue.message);
  }
  return lines.join('\n');
}

module.exports = { shortCommit, formatComponent, formatStatus, formatEnvironment };
