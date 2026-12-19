'use strict';

const jobs = new Map();
const JOB_LIMIT = 16;

/** 生成后台任务返回值，完成时附带结果。扩展宿主和测试线程调用。 */
function jobView(job, includeResult) {
  const out = {
    schema: 1,
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    phase: job.phase || '',
    progress: job.progress || null,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    elapsedMs: Date.now() - job.startMs
  };
  if (includeResult && job.status === 'complete') out.result = job.result;
  if (includeResult && job.status === 'error') out.error = job.error;
  return out;
}

/** 清理超限的已完成旧任务。扩展宿主和测试线程调用。 */
function pruneJobs() {
  if (jobs.size <= JOB_LIMIT) return;
  for (const [id, job] of jobs) {
    if (jobs.size <= JOB_LIMIT) break;
    if (job.status !== 'running') jobs.delete(id);
  }
}

/** 启动一个后台任务并立即返回任务信息。扩展宿主和测试线程调用。 */
function startJob(kind, work) {
  const id = String(kind || 'job') + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  const job = {
    id: id,
    kind: String(kind || 'job'),
    status: 'running',
    phase: 'starting',
    progress: null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    startMs: Date.now(),
    result: null,
    error: null
  };
  jobs.set(id, job);
  const update = (progress) => {
    if (!progress || typeof progress !== 'object') return;
    job.updatedAt = new Date().toISOString();
    if (progress.phase) job.phase = String(progress.phase);
    job.progress = Object.assign({}, job.progress || {}, progress);
    delete job.progress.phase;
  };
  Promise.resolve()
    .then(() => work(update))
    .then((result) => {
      job.status = 'complete';
      job.phase = 'complete';
      job.updatedAt = new Date().toISOString();
      job.result = result;
      pruneJobs();
    }, (error) => {
      job.status = 'error';
      job.phase = 'error';
      job.updatedAt = new Date().toISOString();
      job.error = String(error && error.message ? error.message : error);
      pruneJobs();
    });
  return jobView(job, false);
}

/** 查询后台任务状态，完成时返回结果；未知任务返回 null。扩展宿主和测试线程调用。 */
function jobStatus(jobId) {
  const job = jobs.get(String(jobId || ''));
  return job ? jobView(job, true) : null;
}

/** 返回当前任务数量，供测试确认清理逻辑。扩展宿主和测试线程调用。 */
function jobCount() {
  return jobs.size;
}

module.exports = { startJob, jobStatus, jobCount };
