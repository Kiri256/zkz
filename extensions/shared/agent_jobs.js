'use strict';

const fs = require('fs');
const path = require('path');

const memoryJobs = new Map();
const cancelHandlers = new Map();
const JOB_FILE_LIMIT = 100;
const JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 清理超量内存中的已结束任务，避免扩展宿主长期运行积累旧对象。扩展宿主和测试线程调用。 */
function pruneMemoryJobs() {
  if (memoryJobs.size <= 16) return;
  for (const [id, job] of memoryJobs) {
    if (memoryJobs.size <= 16) break;
    if (job.status !== 'running') memoryJobs.delete(id);
  }
}

/** 返回工程后台任务目录。扩展宿主和测试线程调用。 */
function jobDir(root) {
  if (!root) return '';
  return path.join(path.resolve(String(root)), '.zkz', 'run', 'jobs');
}

/** 返回单个任务文件路径。扩展宿主和测试线程调用。 */
function jobFile(root, jobId) {
  const dir = jobDir(root);
  return dir ? path.join(dir, String(jobId) + '.json') : '';
}

/** 原子写入任务 JSON，失败时忽略持久化但保留内存状态。扩展宿主和测试线程调用。 */
function writeJobFile(root, job) {
  const file = jobFile(root, job.id);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(job, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
  } catch (_) { /* 持久化失败不影响任务 */ }
}

/** 判断任务记录里的拥有者进程是否仍存活。扩展宿主和测试线程调用。 */
function ownerAlive(pid) {
  const value = Number(pid);
  if (!value) return false;
  try { process.kill(value, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

/** 从内存或任务文件读取任务，并把失去拥有者的 running 任务标记为 interrupted。扩展宿主和测试线程调用。 */
function readJob(root, jobId) {
  const id = String(jobId || '');
  let job = memoryJobs.get(id) || null;
  if (!job && root) {
    try { job = JSON.parse(fs.readFileSync(jobFile(root, id), 'utf8')); } catch (_) { job = null; }
  }
  if (!job || typeof job !== 'object') return null;
  if (job.status === 'running' && job.ownerPid && !ownerAlive(job.ownerPid)) {
    job.status = 'interrupted';
    job.phase = 'interrupted';
    job.error = '任务进程在完成前退出';
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    if (root) writeJobFile(root, job);
  }
  return job;
}

/** 生成后台任务返回值，完成时附带结果。扩展宿主和测试线程调用。 */
function jobView(job, includeResult) {
  const out = {
    schema: 1, jobId: job.id, kind: job.kind, extension: job.extension || '',
    status: job.status, phase: job.phase || '', progress: job.progress || null,
    cancelRequested: !!job.cancelRequested,
    startedAt: job.startedAt, updatedAt: job.updatedAt, finishedAt: job.finishedAt || null,
    elapsedMs: Number.isFinite(job.elapsedMs) ? job.elapsedMs : Math.max(0, Date.now() - Number(job.startMs || Date.now()))
  };
  if (includeResult && job.status === 'complete') out.result = job.result;
  if (includeResult && (job.status === 'error' || job.status === 'cancelled' || job.status === 'interrupted')) out.error = job.error;
  return out;
}

/** 清理超过时间或数量上限的已结束任务文件。扩展宿主和测试线程调用。 */
function pruneJobFiles(root) {
  const dir = jobDir(root);
  if (!dir) return 0;
  let files = [];
  try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch (_) { return 0; }
  const now = Date.now();
  const kept = [];
  let removed = 0;
  for (const name of files) {
    const file = path.join(dir, name);
    let job = null;
    try { job = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { job = null; }
    const finished = job && job.finishedAt ? Date.parse(job.finishedAt) : 0;
    if (!job || (job.status !== 'running' && finished && now - finished > JOB_MAX_AGE_MS)) {
      try { fs.unlinkSync(file); removed += 1; } catch (_) { /* ignore */ }
    } else kept.push({ file: file, job: job, at: finished || Number(job.startMs) || 0 });
  }
  kept.sort((a, b) => b.at - a.at);
  for (let i = JOB_FILE_LIMIT; i < kept.length; i++) {
    if (kept[i].job.status === 'running') continue;
    try { fs.unlinkSync(kept[i].file); removed += 1; } catch (_) { /* ignore */ }
  }
  return removed;
}

/** 启动后台任务并立即返回任务信息；work 接收 update 和 control，可选择持久化到工程。扩展宿主和测试线程调用。 */
function startJob(kind, work, options) {
  const opts = options || {};
  const root = opts.root ? path.resolve(String(opts.root)) : '';
  const id = String(opts.extension || kind || 'job') + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  const job = {
    id: id, kind: String(kind || 'job'), extension: String(opts.extension || ''),
    status: 'running', phase: 'starting', progress: null, cancelRequested: false,
    startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finishedAt: null,
    startMs: Date.now(), elapsedMs: 0, ownerPid: process.pid,
    result: null, error: null
  };
  memoryJobs.set(id, job);
  const listeners = new Set();
  cancelHandlers.set(id, listeners);
  let lastWrite = 0;
  let finished = false;
  let pollTimer = null;
  const persist = (force) => {
    job.elapsedMs = Date.now() - job.startMs;
    if (!root) return;
    const now = Date.now();
    if (!force && now - lastWrite < 200) return;
    lastWrite = now;
    writeJobFile(root, job);
  };
  const checkCancelFile = () => {
    if (finished || !root) return false;
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(jobFile(root, id), 'utf8')); } catch (_) { disk = null; }
    if (disk && disk.cancelRequested && !job.cancelRequested) {
      job.cancelRequested = true;
      for (const listener of listeners) {
        try { listener(); } catch (_) { /* ignore */ }
      }
    }
    return !!job.cancelRequested;
  };
  const control = {
    isCancelRequested: checkCancelFile,
    throwIfCancelled() {
      if (checkCancelFile()) {
        const err = new Error('任务已取消');
        err.code = 'ZKZ_JOB_CANCELLED';
        throw err;
      }
    },
    onCancel(listener) {
      if (typeof listener !== 'function') return { dispose() { } };
      listeners.add(listener);
      if (checkCancelFile()) listener();
      return { dispose() { listeners.delete(listener); } };
    }
  };
  const update = (progress) => {
    if (!progress || typeof progress !== 'object' || finished) return;
    const phaseChanged = progress.phase && String(progress.phase) !== job.phase;
    job.updatedAt = new Date().toISOString();
    if (progress.phase) job.phase = String(progress.phase);
    job.progress = Object.assign({}, job.progress || {}, progress);
    delete job.progress.phase;
    persist(!!phaseChanged);
  };
  persist(true);
  if (root) pollTimer = setInterval(checkCancelFile, 250);
  if (pollTimer && pollTimer.unref) pollTimer.unref();
  Promise.resolve().then(() => work(update, control)).then((result) => {
    finished = true;
    if (pollTimer) clearInterval(pollTimer);
    cancelHandlers.delete(id);
    job.status = job.cancelRequested ? 'cancelled' : 'complete';
    job.phase = job.status;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.elapsedMs = Date.now() - job.startMs;
    if (job.status === 'cancelled') job.error = '任务已取消';
    else job.result = result;
    persist(true);
    pruneMemoryJobs();
    pruneJobFiles(root);
  }, (error) => {
    finished = true;
    if (pollTimer) clearInterval(pollTimer);
    cancelHandlers.delete(id);
    const cancelled = !!error && error.code === 'ZKZ_JOB_CANCELLED';
    job.status = cancelled ? 'cancelled' : 'error';
    job.phase = job.status;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.elapsedMs = Date.now() - job.startMs;
    job.error = String(error && error.message ? error.message : error);
    persist(true);
    pruneMemoryJobs();
    pruneJobFiles(root);
  });
  return jobView(job, false);
}

/** 查询后台任务状态，完成时返回结果；支持 (jobId) 或 (root, jobId)。扩展宿主和测试线程调用。 */
function jobStatus(rootOrId, maybeId) {
  const root = maybeId !== undefined ? rootOrId : '';
  const id = String(maybeId !== undefined ? maybeId : rootOrId || '');
  const job = readJob(root, id);
  return job ? jobView(job, true) : null;
}

/** 请求取消后台任务，返回最新任务状态；未知任务返回 null。扩展宿主和测试线程调用。 */
function cancelJob(root, jobId) {
  const job = readJob(root, jobId);
  if (!job) return null;
  if (job.status === 'running') {
    job.cancelRequested = true;
    job.updatedAt = new Date().toISOString();
    if (root) writeJobFile(root, job);
    const listeners = cancelHandlers.get(job.id);
    if (listeners) {
      for (const listener of listeners) {
        try { listener(); } catch (_) { /* ignore */ }
      }
    }
  }
  return jobView(job, true);
}

/** 列出工程中的后台任务，按更新时间倒序。扩展宿主和测试线程调用。 */
function listJobs(root, limit) {
  const dir = jobDir(root);
  const max = Math.max(1, Math.min(JOB_FILE_LIMIT, Number(limit) || 20));
  if (!dir) return [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch (_) { return []; }
  const out = [];
  for (const name of names) {
    const job = readJob(root, name.slice(0, -5));
    if (job) out.push(jobView(job, false));
  }
  out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return out.slice(0, max);
}

/** 返回当前进程内的任务数量，供测试确认内存管理逻辑。扩展宿主和测试线程调用。 */
function jobCount() {
  return memoryJobs.size;
}

module.exports = { startJob, jobStatus, cancelJob, listJobs, jobCount, jobDir, jobFile, pruneJobFiles };
