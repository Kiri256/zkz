'use strict';

const jobs = require('./agent_jobs');

/** 生成单个扩展使用的后台任务工具定义；返回给 MCP 服务注册。 */
function toolDefinition(name, description) {
  return {
    name: name,
    description: description,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'cancel', 'list'] },
        jobId: { type: 'string', description: 'status 和 cancel 必填；后台任务启动工具返回的任务号' },
        detail: { type: 'string', enum: ['summary', 'full'], description: 'status 默认 summary；full 返回完整任务结果' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 最多返回多少项，默认 20' }
      },
      required: ['action']
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
  };
}

/** 按扩展归属执行后台任务 status、cancel 或 list，并压缩默认结果。 */
function jobAction(args, rootOverride, options) {
  const opts = options || {};
  const extension = String(opts.extension || '');
  const toolName = String(opts.toolName || 'yt_job');
  if (!extension) throw new Error('后台任务工具必须指定扩展名');
  const action = String(args && args.action || '').trim();
  const detail = String(args && args.detail || 'summary');
  const root = rootOverride || '';
  if (action === 'status') {
    const id = args && args.jobId != null ? String(args.jobId) : '';
    if (!id) throw new Error('status 需要 jobId');
    const raw = jobs.jobStatus(root, id, extension);
    if (!raw) return { schema: 1, action: action, jobId: id, status: 'missing' };
    if (detail === 'full') return raw;
    const out = Object.assign({}, raw);
    if (Object.prototype.hasOwnProperty.call(out, 'result')) {
      out.resultSummary = jobs.compactJobResult(raw.result);
      out.resultOmitted = true;
      delete out.result;
      out.next = { tool: toolName, args: { action: 'status', jobId: id, detail: 'full' } };
    }
    if (out.error) out.error = String(out.error).slice(0, 500);
    return out;
  }
  if (action === 'cancel') {
    const id = args && args.jobId != null ? String(args.jobId) : '';
    if (!id) throw new Error('cancel 需要 jobId');
    const raw = jobs.cancelJob(root, id, extension);
    if (!raw) return { schema: 1, action: action, jobId: id, status: 'missing' };
    const out = Object.assign({}, raw);
    if (Object.prototype.hasOwnProperty.call(out, 'result')) {
      out.resultSummary = jobs.compactJobResult(raw.result);
      out.resultOmitted = true;
      delete out.result;
    }
    if (out.error) out.error = String(out.error).slice(0, 500);
    return out;
  }
  if (action === 'list') {
    const raw = jobs.listJobs(root, args && args.limit, extension);
    const list = raw.map((job) => ({
      jobId: job.jobId, kind: job.kind, extension: job.extension, status: job.status,
      phase: job.phase, cancelRequested: job.cancelRequested, updatedAt: job.updatedAt,
      elapsedMs: job.elapsedMs, progress: job.progress && typeof job.progress === 'object' ? job.progress : null
    }));
    return { schema: 1, action: action, jobs: list };
  }
  throw new Error('未知 job action: ' + action);
}

module.exports = { toolDefinition, jobAction };
