'use strict';

const fs = require('fs');
const path = require('path');

const memoryJobs = new Map();
const cancelHandlers = new Map();
const JOB_FILE_LIMIT = 100;
const JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const JOB_RESULT_DIR_NAME = 'job-results';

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
  return path.join(path.resolve(String(root)), '.yt', 'run', 'jobs');
}

/** 返回单个任务文件路径。扩展宿主和测试线程调用。 */
function jobFile(root, jobId) {
  const dir = jobDir(root);
  return dir ? path.join(dir, String(jobId) + '.json') : '';
}

/** 返回工程后台任务完整结果目录。扩展宿主和测试线程调用。 */
function jobResultDir(root) {
  if (!root) return '';
  return path.join(path.dirname(jobDir(root)), JOB_RESULT_DIR_NAME);
}

/** 返回单个后台任务完整结果文件路径。扩展宿主和测试线程调用。 */
function jobResultFile(root, jobId) {
  const dir = jobResultDir(root);
  return dir ? path.join(dir, String(jobId) + '.json') : '';
}

/** 从任务对象生成写入任务的索引记录，完整结果已经分层保存时不再重复写入。 */
function jobDiskRecord(job) {
  const record = Object.assign({}, job);
  if (job.resultStored) delete record.result;
  return record;
}

/** 原子写入任务 JSON，失败时忽略持久化但保留内存状态。扩展宿主和测试线程调用。 */
function writeJobFile(root, job) {
  const file = jobFile(root, job.id);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(jobDiskRecord(job), null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
  } catch (_) { /* 持久化失败不影响任务 */ }
}

/** 把任务完整结果单独写入结果目录，失败返回 false，让任务文件保守保留结果。扩展宿主和测试线程调用。 */
function writeJobResultFile(root, jobId, result) {
  const file = jobResultFile(root, jobId);
  if (!file || result === undefined) return false;
  try {
    const body = JSON.stringify(result);
    if (body === undefined) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, body + '\n', 'utf8');
    fs.renameSync(temp, file);
    return true;
  } catch (_) { return false; }
}

/** 读取分层保存的完整任务结果，返回是否成功找到，允许结果本身为 null。扩展宿主和测试线程调用。 */
function readJobResultFile(root, jobId) {
  const file = jobResultFile(root, jobId);
  if (!file) return { found: false, value: undefined };
  try { return { found: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch (_) { return { found: false, value: undefined }; }
}

/** 删除单个任务的完整结果文件。扩展宿主和测试线程调用。 */
function removeJobResultFile(root, jobId) {
  const file = jobResultFile(root, jobId);
  if (!file) return false;
  try { fs.unlinkSync(file); return true; } catch (_) { return false; }
}

/** 判断任务记录里的拥有者进程是否仍存活。扩展宿主和测试线程调用。 */
function ownerAlive(pid) {
  const value = Number(pid);
  if (!value) return false;
  try { process.kill(value, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

/** 从内存或任务文件读取任务，并把失去拥有者的 running 任务标记为 interrupted。扩展宿主和测试线程调用。 */
function readJob(root, jobId, extension) {
  const id = String(jobId || '');
  let job = memoryJobs.get(id) || null;
  if (!job && root) {
    try { job = JSON.parse(fs.readFileSync(jobFile(root, id), 'utf8')); } catch (_) { job = null; }
  }
  if (!job || typeof job !== 'object') return null;
  if (extension && job.extension !== extension) return null;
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

/** 压缩任务结果，只保留大小、类型、状态字段和受限摘要。扩展宿主和测试线程调用。 */
function compactJobResult(value) {
  if (value == null) return null;
  if (typeof value !== 'object') return String(value).slice(0, 512);
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch (_) { bytes = 0; }
  const out = { bytes: bytes, type: Array.isArray(value) ? 'array' : 'object' };
  if (Array.isArray(value)) {
    out.items = value.length;
    return out;
  }
  out.fields = Object.keys(value).slice(0, 12);
  for (const key of ['state', 'status', 'success', 'ok', 'verified', 'revision']) {
    const item = value[key];
    if (typeof item === 'string') out[key] = item.slice(0, 120);
    else if (typeof item === 'number' || typeof item === 'boolean') out[key] = item;
  }
  for (const key of ['summary', 'coverage', 'counts']) {
    const item = value[key];
    if (item && typeof item === 'object' && JSON.stringify(item).length <= 800) out[key] = item;
  }
  return out;
}

/** 从后台任务结果提取业务结果摘要，返回不含大数组的小对象。扩展宿主调用。 */
function resultOutcome(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of ['status', 'reason', 'state', 'forceReason', 'file', 'error']) {
    if (value[key] != null && value[key] !== '') out[key] = String(value[key]).slice(0, 160);
  }
  for (const key of ['success', 'verified', 'skipped', 'force', 'forceReasonMissing', 'forceBypassedReuse', 'forceWouldBypassReuse']) {
    if (typeof value[key] === 'boolean') out[key] = value[key];
  }
  for (const key of ['exitCode', 'total', 'verifiedCount', 'failedCount']) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}

/** 生成后台任务返回值，完成时附带完整结果或读取分层保存的结果。扩展宿主和测试线程调用。 */
function jobView(job, includeResult, root) {
  const out = {
    schema: 1, jobId: job.id, kind: job.kind, extension: job.extension || '',
    status: job.status, phase: job.phase || '', progress: job.progress || null,
    cancelRequested: !!job.cancelRequested,
    startedAt: job.startedAt, updatedAt: job.updatedAt, finishedAt: job.finishedAt || null,
    elapsedMs: Number.isFinite(job.elapsedMs) ? job.elapsedMs : Math.max(0, Date.now() - Number(job.startMs || Date.now()))
  };
  if (job.outcome) out.outcome = job.outcome;
  if (includeResult && job.status === 'complete') {
    if (Object.prototype.hasOwnProperty.call(job, 'result')) {
      out.result = job.result;
    } else if (job.resultStored && root) {
      const loaded = readJobResultFile(root, job.id);
      if (loaded.found) out.result = loaded.value;
    }
    if (!Object.prototype.hasOwnProperty.call(out, 'result') && job.resultSummary) out.resultSummary = job.resultSummary;
  }
  if (includeResult && (job.status === 'error' || job.status === 'cancelled' || job.status === 'interrupted')) out.error = job.error;
  return out;
}

/** 清理超过时间或数量上限的已结束任务文件。扩展宿主和测试线程调用。 */
function pruneJobFiles(root) {
  const dir = jobDir(root);
  if (!dir) return 0;
  let files = [];
  try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch (_) { files = []; }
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
      removeJobResultFile(root, name.slice(0, -5));
    } else kept.push({ file: file, job: job, at: finished || Number(job.startMs) || 0 });
  }
  kept.sort((a, b) => b.at - a.at);
  for (let i = JOB_FILE_LIMIT; i < kept.length; i++) {
    if (kept[i].job.status === 'running') continue;
    try { fs.unlinkSync(kept[i].file); removed += 1; } catch (_) { /* ignore */ }
    removeJobResultFile(root, path.basename(kept[i].file, '.json'));
  }
  const active = new Set(kept.map((item) => path.basename(item.file, '.json')));
  let resultNames = [];
  try { resultNames = fs.readdirSync(jobResultDir(root)).filter((name) => name.endsWith('.json')); } catch (_) { resultNames = []; }
  for (const name of resultNames) {
    if (!active.has(name.slice(0, -5))) removeJobResultFile(root, name.slice(0, -5));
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
        err.code = 'YT_JOB_CANCELLED';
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
  const scheduleWork = typeof setImmediate === 'function' ? setImmediate : (fn) => setTimeout(fn, 0);
  scheduleWork(() => Promise.resolve().then(() => work(update, control)).then((result) => {
    finished = true;
    if (pollTimer) clearInterval(pollTimer);
    cancelHandlers.delete(id);
    job.status = job.cancelRequested ? 'cancelled' : 'complete';
    job.phase = job.status;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.elapsedMs = Date.now() - job.startMs;
    if (job.status === 'cancelled') {
      job.error = '任务已取消';
      job.outcome = { success: false, status: 'cancelled', reason: 'cancelled' };
    }
    else {
      job.result = result;
      job.resultSummary = compactJobResult(result);
      job.outcome = resultOutcome(result);
      job.resultStored = !!root && writeJobResultFile(root, id, result);
      if (job.resultStored) job.resultFile = 'job-results/' + id + '.json';
    }
    persist(true);
    pruneMemoryJobs();
    pruneJobFiles(root);
  }, (error) => {
    finished = true;
    if (pollTimer) clearInterval(pollTimer);
    cancelHandlers.delete(id);
    const cancelled = !!error && error.code === 'YT_JOB_CANCELLED';
    job.status = cancelled ? 'cancelled' : 'error';
    job.phase = job.status;
    job.updatedAt = new Date().toISOString();
    job.finishedAt = job.updatedAt;
    job.elapsedMs = Date.now() - job.startMs;
    job.error = String(error && error.message ? error.message : error);
    job.outcome = { success: false, status: job.status, reason: cancelled ? 'cancelled' : 'error' };
    persist(true);
    pruneMemoryJobs();
    pruneJobFiles(root);
  }));
  return jobView(job, false, root);
}

/** 查询后台任务状态，完成时返回结果；支持 (jobId) 或 (root, jobId)。扩展宿主和测试线程调用。 */
function jobStatus(rootOrId, maybeId, extension) {
  const root = maybeId !== undefined ? rootOrId : '';
  const id = String(maybeId !== undefined ? maybeId : rootOrId || '');
  const job = readJob(root, id, extension);
  return job ? jobView(job, true, root) : null;
}

/** 请求取消后台任务，返回最新任务状态；未知任务返回 null。扩展宿主和测试线程调用。 */
function cancelJob(root, jobId, extension) {
  const job = readJob(root, jobId, extension);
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
  return jobView(job, true, root);
}

/** 列出工程中的后台任务，按更新时间倒序。扩展宿主和测试线程调用。 */
function listJobs(root, limit, extension) {
  const dir = jobDir(root);
  const max = Math.max(1, Math.min(JOB_FILE_LIMIT, Number(limit) || 20));
  if (!dir) return [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch (_) { return []; }
  const out = [];
  for (const name of names) {
    const job = readJob(root, name.slice(0, -5), extension);
    if (job) out.push(jobView(job, false, root));
  }
  out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return out.slice(0, max);
}

module.exports = {
  startJob, jobStatus, cancelJob, listJobs, pruneJobFiles,
  jobDir, jobFile, jobResultDir, jobResultFile, compactJobResult, resultOutcome
};
