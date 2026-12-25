'use strict';

const fs = require('fs');
const path = require('path');
const { buildStatus } = require('./status');
const { checkEnvironment } = require('./environment');
const { prepareDevelopment, startDevelopment, resumeDevelopment, pinVersion } = require('./actions');
const loadShared = require('./load_shared');
const workspaceModel = loadShared('workspace_model');

/** 生成默认状态摘要，隐藏分支全集和逐文件改动；detail=full 保留原完整状态。 */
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

const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'yt_gitmodules_status',
    description: '只读返回产品仓全部子模块状态。默认返回固定值、实际提交、分支、脏状态和规则的摘要；detail=full 返回完整分支、标签和逐文件改动。',
    inputSchema: {
      type: 'object',
      properties: { detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回完整状态' } },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  }),
  Object.freeze({
    name: 'yt_gitmodules_check',
    description: '只读检查子模块环境。delivery 模式严格检查固定值，development 模式把开发提交与产品仓固定值的差异降为提示。只检查本地 Git，不获取远程。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['development', 'delivery'], description: '检查模式，默认 delivery' }
      },
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  }),
  Object.freeze({
    name: 'yt_gitmodules_start_development',
    description: '为指定子模块获取 origin 并建立新的本地开发分支。必须明确给出符合组件规则的新分支名和远端分支或标签基础版本；不设置上游，不提交，不推送。工作区不干净时直接拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        component: { type: 'string', description: '子模块在 .gitmodules 中的完整相对路径，例如 process_screw' },
        base: { type: 'string', description: '已存在于 origin 且符合组件规则的分支名、origin/<分支> 或标签名' },
        branch: { type: 'string', description: '新的本地开发分支名；配置了规则时必须符合组件规则' }
      },
      required: ['component', 'base', 'branch'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  }),
  Object.freeze({
    name: 'yt_gitmodules_pin_version',
    description: '获取并核对 origin 后，把指定子模块切换到明确选择的远端标签或提交，并只暂存产品仓对应 gitlink。工作区不干净时直接拒绝；不自动选最新、不提交、不推送、不移动标签。',
    inputSchema: {
      type: 'object',
      properties: {
        component: { type: 'string', description: '子模块在 .gitmodules 中的完整相对路径，例如 process_screw' },
        targetType: { type: 'string', enum: ['tag', 'commit'], description: 'tag 必须符合组件标签规则；commit 必须是 origin 分支或已核对标签可到达的提交' },
        target: { type: 'string', description: '远端标签名或完整、唯一的提交号' }
      },
      required: ['component', 'targetType', 'target'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
  }),
  Object.freeze({
    name: 'yt_gitmodules_resume_branch',
    description: '在子模块工作区干净时切回已有本地开发分支，用于从固定版本的 detached HEAD 恢复开发。不获取、不推送、不修改上游。',
    inputSchema: {
      type: 'object',
      properties: {
        component: { type: 'string', description: '子模块在 .gitmodules 中的完整相对路径' },
        branch: { type: 'string', description: '已存在且符合组件分支规则的本地分支名' }
      },
      required: ['component', 'branch'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
  })
]);

/** 把结构化结果序列化为 MCP 文本内容；扩展宿主和测试线程调用。 */
function textResult(value) {
  return JSON.stringify(value);
}

/** 产品仓没有组件配置文件时返回 MCP 跳过结果，否则返回 null；扩展宿主工具入口调用。 */
function toolSkip(repoRoot) {
  const root = path.resolve(repoRoot);
  if (fs.existsSync(path.join(root, '.gitmodules')) || fs.existsSync(path.join(root, '.yt-gitmodules.json'))) return null;
  return {
    schema: 1,
    skipped: true,
    reason: 'gitmodules-unconfigured',
    message: '当前产品仓没有 .gitmodules 或 .yt-gitmodules.json，已跳过'
  };
}

/** 执行一个子模块 MCP 工具，返回紧凑 JSON 文本；扩展宿主线程异步调用。 */
async function invokeMcpTool(name, args, repoRoot) {
  const input = args && typeof args === 'object' ? args : {};
  if (!repoRoot) throw new Error('未找到产品仓');
  const skipped = toolSkip(repoRoot);
  if (skipped) return textResult(skipped);
  if (name === 'yt_gitmodules_status') {
    const status = await workspaceModel.cachedWorkspaceResult(repoRoot, 'yt_gitmodules_status', input, async (snapshot) => {
      const full = await buildStatus(repoRoot, snapshot);
      return statusView({ schema: 1, readOnly: true, ...full }, input.detail);
    }, { full: String(input.detail || '') === 'full' });
    return textResult(status);
  }
  if (name === 'yt_gitmodules_check') {
    const report = await workspaceModel.cachedWorkspaceResult(repoRoot, 'yt_gitmodules_check', input, async (snapshot) => {
      const status = await buildStatus(repoRoot, snapshot);
      return checkEnvironment(repoRoot, status, { mode: String(input.mode || 'delivery') });
    }, { full: false });
    return textResult({ schema: 1, readOnly: true, ...report });
  }
  if (name === 'yt_gitmodules_start_development') {
    const component = String(input.component || '').trim();
    const base = String(input.base || '').trim();
    const branch = String(input.branch || '').trim();
    if (!component || !base || !branch) throw new Error('开始开发需要 component、base 和 branch');
    const prepared = await prepareDevelopment(repoRoot, component);
    const result = await startDevelopment({
      repoRoot, componentName: component, prepared, baseRef: base, branchName: branch
    });
    return textResult({ schema: 1, ...result });
  }
  if (name === 'yt_gitmodules_pin_version') {
    const component = String(input.component || '').trim();
    const type = String(input.targetType || '').trim();
    const target = String(input.target || '').trim();
    if (!component || !target || (type !== 'tag' && type !== 'commit')) {
      throw new Error('固定版本需要 component、targetType=tag|commit 和 target');
    }
    const result = await pinVersion({
      repoRoot, componentName: component, target: { type, value: target }
    });
    return textResult({ schema: 1, ...result });
  }
  if (name === 'yt_gitmodules_resume_branch') {
    const component = String(input.component || '').trim();
    const branch = String(input.branch || '').trim();
    if (!component || !branch) throw new Error('恢复开发分支需要 component 和 branch');
    const result = await resumeDevelopment({ repoRoot, componentName: component, branchName: branch });
    return textResult({ schema: 1, ...result });
  }
  throw new Error('未知工具 ' + name);
}

module.exports = { MCP_TOOLS, invokeMcpTool, toolSkip };
