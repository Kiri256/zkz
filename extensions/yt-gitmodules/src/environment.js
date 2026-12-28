'use strict';

const { buildStatus } = require('./status');
const { matchesBranch, matchesTag, hasBranchRule, hasTagRule } = require('./config');

/** 添加一条带组件、类型和严重程度的环境问题；检查层调用。 */
function addIssue(issues, component, severity, code, message) {
  issues.push({ component: component.name, path: component.path, severity, code, message });
}

/** 检查单个组件并生成错误、警告和提示，只根据指定模式和本地信息判断。 */
function checkComponent(status, allComponents, issues, mode) {
  const component = status;
  const repo = status.repository;
  if (!status.gitlink.committed && !status.gitlink.staged) {
    if (!status.required) return;
    addIssue(issues, component, 'error', 'missing-gitlink', '产品仓缺少 ' + status.path + ' 的 gitlink');
  }
  if (!status.directoryExists || !status.initialized) {
    addIssue(issues, component, 'error', 'missing-submodule', '子模块缺少或尚未初始化: ' + status.path);
    return;
  }
  if (status.relation.pendingPin) {
    addIssue(issues, component, 'warning', 'pending-pin', '产品仓已暂存新的 gitlink，尚未提交');
  }
  if (status.expectedPin && status.relation.actual && !status.relation.expectedMatches) {
    addIssue(issues, component, mode === 'development' ? 'info' : 'error', 'pin-mismatch',
      (mode === 'development' ? '开发中子模块实际提交 ' : '子模块实际提交 ') + status.relation.actual.slice(0, 8) +
      (mode === 'development' ? ' 暂时不同于产品仓固定提交 ' : ' 与产品仓固定提交 ') + status.expectedPin.slice(0, 8) +
      (mode === 'development' ? '，交付前需要固定' : ' 不一致'));
  }
  if (repo.changes.tracked) {
    addIssue(issues, component, 'warning', 'dirty', '子模块有 ' + repo.changes.tracked + ' 项未提交修改');
  }
  if (repo.changes.untracked) {
    addIssue(issues, component, 'warning', 'untracked', '子模块有 ' + repo.changes.untracked + ' 个未跟踪文件');
  }
  if (repo.branch && !repo.branch.matchesPrefix) {
    addIssue(issues, component, 'error', 'wrong-branch',
      '当前分支 ' + repo.branch.name + ' 不符合组件分支规则 ' + (status.branchPattern || status.branchPrefix));
  }
  if (repo.branch && repo.unpushed > 0) {
    addIssue(issues, component, 'warning', 'unpushed', '当前分支有 ' + repo.unpushed + ' 个未推送提交');
  }
  if (repo.branch && !repo.upstream) {
    addIssue(issues, component, 'info', 'no-upstream', '当前分支未设置上游，未推送数量按本地远程分支引用估算');
  }
  const otherBranches = allComponents.filter((item) => item.name !== status.name);
  for (const name of repo.allBranches) {
    if (matchesBranch(name, status)) continue;
    if (otherBranches.some((item) => hasBranchRule(item) && matchesBranch(name, item))) {
      addIssue(issues, component, 'error', 'foreign-branch', '本地分支 ' + name + ' 使用了其他组件的分支前缀');
    }
  }
  for (const name of repo.tags.mismatchedAtHead) {
    const foreign = otherBranches.some((item) => hasTagRule(item) && matchesTag(name, item));
    addIssue(issues, component, foreign ? 'error' : 'warning', 'wrong-tag',
      '当前提交带有不符合标签规则的标签 ' + name);
  }
  for (const name of repo.tags.allLocal) {
    if (matchesTag(name, status) || repo.tags.mismatchedAtHead.includes(name)) continue;
    if (otherBranches.some((item) => hasTagRule(item) && matchesTag(name, item))) {
      addIssue(issues, component, 'error', 'foreign-tag', '仓库中存在其他组件前缀的标签 ' + name);
    }
  }
}

/** 规范检查模式，缺省按严格交付模式检查；检查层调用。 */
function checkMode(options) {
  const mode = options && typeof options === 'object' ? String(options.mode || '') : '';
  if (!mode) return 'delivery';
  if (mode !== 'development' && mode !== 'delivery') throw new Error('检查模式必须是 development 或 delivery');
  return mode;
}

/** 汇总一个状态快照中的全部环境问题，返回无序但按组件组织的报告。 */
function inspectStatus(status, options) {
  const mode = checkMode(options);
  const issues = [];
  for (const component of status.components) checkComponent(component, status.components, issues, mode);
  for (const product of status.products || []) {
    for (const rel of product.components || []) {
      const component = status.components.find((item) => item.path === rel);
      const usable = component && component.initialized
        && (mode === 'development' || component.relation && component.relation.expectedMatches);
      if (usable) continue;
      issues.push({
        component: product.name,
        path: rel,
        severity: 'error',
        code: 'missing-product-component',
        message: '产品 ' + product.name + ' 缺少可用组件 ' + rel
      });
    }
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) counts[issue.severity] += 1;
  return {
    generatedAt: status.generatedAt,
    productRoot: status.productRoot,
    mappingSource: status.mappingSource,
    mode,
    remoteChecked: false,
    counts,
    ok: counts.error === 0 && counts.warning === 0,
    issues
  };
}

/** 读取当前仓库状态并生成环境检查报告，不获取远程也不修改仓库。 */
async function checkEnvironment(repoRoot, existingStatus, options) {
  const status = existingStatus || await buildStatus(repoRoot);
  return inspectStatus(status, options);
}

module.exports = { checkEnvironment, inspectStatus };
