'use strict';

const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const { stateFile, loadRootMap, saveRootMap } = require('./agent_store');
const mcpMetrics = loadShared('mcp_metrics');

const CACHE_FILES = [
  { name: 'impact-cache.json', label: 'impact-cache', keep: 8 },
  { name: 'impact-baseline.json', label: 'impact-baseline', keep: 32 },
  { name: 'check-cpp-baseline.json', label: 'check-cpp-baseline', keep: 64 },
  { name: 'clangd-unit-cache.json', label: 'clangd-unit-cache', keep: 256 }
];
/** 返回文件大小和修改时间，缺失时返回零值。扩展宿主和测试线程调用。 */
function fileStat(file) {
  try {
    const st = fs.statSync(file);
    return { bytes: st.size, updatedAt: st.mtime.toISOString() };
  } catch (_) { return { bytes: 0, updatedAt: null }; }
}

/** 返回各缓存、后台任务和 MCP 指标的状态。扩展宿主和测试线程调用。 */
function cacheStatus(root) {
  const caches = [];
  let totalBytes = 0;
  for (const spec of CACHE_FILES) {
    const file = stateFile(root, spec.name);
    const stat = fileStat(file);
    const entries = loadRootMap(root, spec.name).size;
    caches.push({ name: spec.label, entries: entries, bytes: stat.bytes, updatedAt: stat.updatedAt, file: file });
    totalBytes += stat.bytes;
  }
  const jobsDir = path.join(path.resolve(root), '.zkz', 'run', 'jobs');
  const jobResultsDir = path.join(path.resolve(root), '.zkz', 'run', 'job-results');
  let jobFiles = 0;
  let jobBytes = 0;
  try {
    for (const name of fs.readdirSync(jobsDir).filter((item) => item.endsWith('.json'))) {
      const stat = fileStat(path.join(jobsDir, name));
      jobFiles += 1;
      jobBytes += stat.bytes;
    }
  } catch (_) { /* 没有任务目录 */ }
  let jobResultFiles = 0;
  let jobResultBytes = 0;
  try {
    for (const name of fs.readdirSync(jobResultsDir).filter((item) => item.endsWith('.json'))) {
      const stat = fileStat(path.join(jobResultsDir, name));
      jobResultFiles += 1;
      jobResultBytes += stat.bytes;
    }
  } catch (_) { /* 没有完整结果目录 */ }
  totalBytes += jobBytes + jobResultBytes;
  const metrics = mcpMetrics.read(root);
  const tools = {};
  const extensions = {};
  for (const name of Object.keys(metrics.tools)) {
    const item = metrics.tools[name];
    tools[name] = Object.assign({}, item, {
      averageMs: item.calls ? Math.round(item.totalMs / item.calls) : 0,
      averageBytes: item.calls ? Math.round(item.totalBytes / item.calls) : 0,
      hitRate: item.calls ? Number((item.cacheHits / item.calls).toFixed(3)) : 0,
      successRate: item.calls ? Number((item.ok / item.calls).toFixed(3)) : 0
    });
    const extension = item.extension || 'unknown';
    const group = extensions[extension] || { tools: 0, calls: 0, errors: 0 };
    group.tools += 1;
    group.calls += item.calls;
    group.errors += item.errors;
    extensions[extension] = group;
  }
  return {
    schema: 1, readOnly: true, root: path.resolve(root), totalBytes: totalBytes,
    caches: caches,
    jobs: { files: jobFiles, bytes: jobBytes, resultFiles: jobResultFiles, resultBytes: jobResultBytes },
    metrics: { file: mcpMetrics.file(root), tools: tools, extensions: extensions }
  };
}

/** 按数量裁剪缓存并清理过期任务，返回每项保留和删除数量。扩展宿主和测试线程调用。 */
function pruneCaches(root, args) {
  const opts = args || {};
  const keepDefault = opts.keep != null ? Math.max(1, Math.min(1024, Number(opts.keep) || 1)) : 0;
  const result = { schema: 1, pruned: true, caches: [], jobsRemoved: 0 };
  for (const spec of CACHE_FILES) {
    const map = loadRootMap(root, spec.name);
    let keep = keepDefault || spec.keep;
    if (spec.label === 'clangd-unit-cache' && opts.keepUnits != null) keep = Number(opts.keepUnits) || spec.keep;
    if (spec.label.includes('baseline') && opts.keepBaselines != null) keep = Number(opts.keepBaselines) || spec.keep;
    keep = Math.max(1, Math.min(1024, keep));
    const before = map.size;
    while (map.size > keep) map.delete(map.keys().next().value);
    if (map.size !== before) saveRootMap(root, spec.name, map);
    result.caches.push({ name: spec.label, before: before, after: map.size, removed: before - map.size });
  }
  try {
    const jobs = loadShared('agent_jobs');
    if (jobs && typeof jobs.pruneJobFiles === 'function') result.jobsRemoved = jobs.pruneJobFiles(root);
  } catch (_) { /* 任务模块不可用时只裁缓存 */ }
  return result;
}

module.exports = { cacheStatus, pruneCaches };
