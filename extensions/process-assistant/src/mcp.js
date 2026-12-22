'use strict';

const { buildStatus } = require('./status');
const { checkEnvironment } = require('./environment');
const { prepareDevelopment, startDevelopment, pinVersion } = require('./actions');
const { configReport } = require('./config');

const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'process_submodule_status',
    description: '只读返回产品仓工艺子模块状态，区分产品仓已提交 gitlink、已暂存 gitlink、子模块实际提交、分支标签和工作区改动。只读取本地 Git 信息，不获取远程。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  }),
  Object.freeze({
    name: 'process_submodule_check',
    description: '只读检查工艺子模块环境，报告缺少 gitlink 或子模块、固定值不一致、待提交 gitlink、脏工作区、未推送提交、错误工艺分支和错误前缀标签。不获取远程。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  }),
  Object.freeze({
    name: 'process_submodule_config',
    description: '只读返回组件映射来源、.gitmodules 约定发现数量、产品清单覆盖项、追加项和最终组件列表。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
  }),
  Object.freeze({
    name: 'process_submodule_start_development',
    description: '为指定工艺获取 origin 并建立新的本地开发分支。必须明确给出符合工艺前缀的新分支名和远端分支或标签基础版本；不设置工艺上游，不提交，不推送。工作区不干净时直接拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        component: { type: 'string', description: '工艺名称，例如 screw、dispense 或 weld' },
        base: { type: 'string', description: '已存在于 origin 的工艺分支名、origin/<分支> 或工艺标签名' },
        branch: { type: 'string', description: '新的本地开发分支名，必须以对应工艺分支前缀开头' }
      },
      required: ['component', 'base', 'branch'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
  }),
  Object.freeze({
    name: 'process_submodule_pin_version',
    description: '获取并核对 origin 后，把指定工艺子模块切换到明确选择的远端标签或提交，并只暂存产品仓对应 gitlink。工作区不干净时直接拒绝；不自动选最新、不提交、不推送、不移动标签。',
    inputSchema: {
      type: 'object',
      properties: {
        component: { type: 'string', description: '工艺名称，例如 screw、dispense 或 weld' },
        targetType: { type: 'string', enum: ['tag', 'commit'], description: 'tag 使用工艺标签前缀；commit 必须是 origin 分支或已核对标签可到达的提交' },
        target: { type: 'string', description: '远端标签名或完整、唯一的提交号' }
      },
      required: ['component', 'targetType', 'target'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
  })
]);

/** 把结构化结果序列化为 MCP 文本内容；扩展宿主和测试线程调用。 */
function textResult(value) {
  return JSON.stringify(value);
}

/** 执行一个工艺子模块 MCP 工具，返回紧凑 JSON 文本；扩展宿主线程异步调用。 */
async function invokeMcpTool(name, args, repoRoot) {
  const input = args && typeof args === 'object' ? args : {};
  if (!repoRoot) throw new Error('未找到产品仓');
  if (name === 'process_submodule_status') {
    const status = await buildStatus(repoRoot);
    return textResult({ schema: 1, readOnly: true, ...status });
  }
  if (name === 'process_submodule_check') {
    const report = await checkEnvironment(repoRoot);
    return textResult({ schema: 1, readOnly: true, ...report });
  }
  if (name === 'process_submodule_config') return textResult(configReport(repoRoot));
  if (name === 'process_submodule_start_development') {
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
  if (name === 'process_submodule_pin_version') {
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
  throw new Error('未知工具 ' + name);
}

module.exports = { MCP_TOOLS, invokeMcpTool };
