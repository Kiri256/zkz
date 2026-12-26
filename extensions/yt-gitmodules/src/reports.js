'use strict';

const { checkEnvironment } = require('./environment');

/** 生成 MCP 状态摘要，隐藏分支全集和逐文件改动；detail=full 保留完整状态。入口层调用。 */
function statusView(status, detail) {
  if (String(detail || 'summary').toLowerCase() === 'full') return status;
  return {
    schema: status.schema,
    readOnly: true,
    generatedAt: status.generatedAt,
    workspaceRevision: status.workspaceRevision,
    cached: !!status.cached,
    partial: !!status.partial,
    productRoot: status.productRoot,
    remoteChecked: status.remoteChecked,
    mappingSource: status.mappingSource,
    mappingFile: status.mappingFile,
    mappingFiles: status.mappingFiles || [],
    discoveredCount: status.discoveredCount || 0,
    overrides: status.overrides || [],
    added: status.added || [],
    products: status.products || [],
    components: status.components.map((item) => ({
      name: item.name,
      path: item.path,
      required: item.required,
      initialized: item.initialized,
      gitlink: item.gitlink,
      expectedPin: item.expectedPin,
      actual: item.relation && item.relation.actual || null,
      expectedMatches: !!(item.relation && item.relation.expectedMatches),
      pendingPin: !!(item.relation && item.relation.pendingPin),
      branch: item.repository && item.repository.branch && item.repository.branch.name || null,
      upstream: item.repository && item.repository.upstream || null,
      unpushed: item.repository && item.repository.unpushed,
      changes: item.repository && item.repository.changes ? {
        total: item.repository.changes.total,
        tracked: item.repository.changes.tracked,
        untracked: item.repository.changes.untracked
      } : null,
      branchPrefix: item.branchPrefix,
      tagPrefix: item.tagPrefix,
      branchPattern: item.branchPattern,
      tagPattern: item.tagPattern
    }))
  };
}

/** 使用已有或新建的子模块状态执行环境检查，返回统一报告。CLI、MCP 和扩展命令调用。 */
async function checkFromStatus(repoRoot, status, args) {
  const input = args || {};
  const current = status || await require('./status').buildStatus(repoRoot);
  return checkEnvironment(repoRoot, current, { mode: String(input.mode || 'delivery') });
}

module.exports = { statusView, checkFromStatus };
