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
        maxDiagnostics: { type: 'integer', minimum: 1, maximum: 500, description: 'status 且 detail=full 时限制任务结果中的诊断条数' },
        logLines: { type: 'integer', minimum: 0, maximum: 1000, description: 'status 且 detail=full 时限制 logTail 保留的末尾行数，0 表示不返回日志' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 最多返回多少项，默认 20' }
      },
      required: ['action']
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
  };
}

/** 按调用参数压缩后台任务完整结果，返回保留计数和截断标记的视图。任务查询调用。 */
function limitJobDetail(raw, args) {
  const input = args || {};
  if (!raw || !raw.result || typeof raw.result !== 'object' || Array.isArray(raw.result)) return raw;
  const result = Object.assign({}, raw.result);
  let truncated = false;
  if (input.maxDiagnostics != null && Array.isArray(result.diagnostics)) {
    const limit = Math.max(1, Math.min(500, Number(input.maxDiagnostics) || 1));
    result.diagnosticsTruncated = result.diagnostics.length > limit;
    result.diagnosticsTotal = result.diagnostics.length;
    if (result.diagnostics.length > limit) {
      result.diagnostics = result.diagnostics.slice(0, limit);
      truncated = true;
    }
  }
  if (input.logLines != null && Array.isArray(result.logTail)) {
    const limit = Math.max(0, Math.min(1000, Number(input.logLines) || 0));
    result.logTailTruncated = result.logTail.length > limit;
    result.logTailTotal = result.logTail.length;
    if (result.logTail.length > limit) {
      result.logTail = limit ? result.logTail.slice(-limit) : [];
      truncated = true;
    }
  }
  if (!truncated) return raw;
  return Object.assign({}, raw, { result: result, detailLimited: true });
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
    if (detail === 'full') return limitJobDetail(raw, args);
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
