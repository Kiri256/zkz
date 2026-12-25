'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const METRICS_FILE = 'mcp-metrics.json';
const LOCK_WAIT_MS = 5;
const LOCK_ATTEMPTS = 20;
const STALE_LOCK_MS = 5000;
const MAX_VARIANTS = 32;
const VARIANT_KEYS = ['action', 'detail', 'background', 'compiler', 'includeFlash', 'force'];
const MAX_OUTCOME_REASONS = 32;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** 返回工程调用统计文件路径。扩展宿主和测试线程调用。 */
function metricsFile(root) {
  return path.join(path.resolve(String(root || '')), '.yt', 'run', METRICS_FILE);
}

/** 把数值限制为非负有限数，返回规范化结果。 */
function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 规范化有限的字符串计数表，返回去重且限制数量的对象。 */
function normalizeCountMap(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const key of Object.keys(value).slice(0, MAX_OUTCOME_REASONS)) {
    const count = number(value[key]);
    if (count > 0) out[String(key).slice(0, 120)] = count;
  }
  return out;
}

/** 规范化最近一次业务结果，返回不含大文本的小对象。 */
function normalizeOutcome(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of ['at', 'status', 'reason', 'state', 'forceReason', 'jobId', 'cacheKind']) {
    if (value[key] != null && value[key] !== '') out[key] = String(value[key]).slice(0, 160);
  }
  for (const key of ['success', 'verified', 'skipped', 'force', 'forceBypassedReuse', 'forceWouldBypassReuse', 'forceReasonMissing', 'background', 'paginated', 'hasMore']) {
    if (typeof value[key] === 'boolean') out[key] = value[key];
  }
  if (Number.isFinite(Number(value.exitCode)) && value.exitCode != null) out.exitCode = Number(value.exitCode);
  return out;
}

/** 把统计记录补齐成固定字段，返回可继续累计的对象。 */
function normalizeTool(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const calls = number(source.calls);
  const errors = Math.min(calls, number(source.errors));
  const ok = Object.prototype.hasOwnProperty.call(source, 'ok')
    ? Math.max(0, number(source.ok)) : Math.max(0, calls - errors);
  const variants = {};
  if (source.variants && typeof source.variants === 'object' && !Array.isArray(source.variants)) {
    for (const key of Object.keys(source.variants).slice(0, MAX_VARIANTS + 1)) variants[key] = number(source.variants[key]);
  }
  return {
    extension: String(source.extension || ''),
    calls: calls,
    ok: ok,
    errors: errors,
    totalMs: number(source.totalMs),
    maxMs: number(source.maxMs),
    totalBytes: number(source.totalBytes),
    cacheHits: number(source.cacheHits),
    legacyCacheHits: number(source.legacyCacheHits),
    firstAt: source.firstAt || source.lastAt || null,
    lastMs: number(source.lastMs),
    lastBytes: number(source.lastBytes),
    lastAt: source.lastAt || null,
    lastError: source.lastError ? String(source.lastError).slice(0, 200) : '',
    businessCalls: number(source.businessCalls),
    businessSuccesses: number(source.businessSuccesses),
    businessFailures: number(source.businessFailures),
    skipped: number(source.skipped),
    forceCalls: number(source.forceCalls),
    forceWithoutReasonCalls: number(source.forceWithoutReasonCalls),
    forceBypassedReuse: number(source.forceBypassedReuse),
    forceWouldBypassReuse: number(source.forceWouldBypassReuse),
    backgroundCalls: number(source.backgroundCalls),
    batchCalls: number(source.batchCalls),
    batchItems: number(source.batchItems),
    paginatedCalls: number(source.paginatedCalls),
    lastOutcome: normalizeOutcome(source.lastOutcome),
    reasons: normalizeCountMap(source.reasons),
    cacheKinds: normalizeCountMap(source.cacheKinds),
    variants: variants
  };
}

/** 读取并兼容旧版调用指标，返回当前统计结构。 */
function read(root) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(metricsFile(root), 'utf8')); } catch (_) { /* 首次调用或文件损坏 */ }
  const tools = {};
  if (raw && raw.tools && typeof raw.tools === 'object' && !Array.isArray(raw.tools)) {
    for (const name of Object.keys(raw.tools)) tools[name] = normalizeTool(raw.tools[name]);
  }
  return { version: 3, tools: tools };
}

/** 记录一次明确的业务成功或失败，返回是否更新了结果字段。 */
function noteOutcome(item, event, at) {
  const outcome = {};
  if (typeof event.success === 'boolean') {
    item.businessCalls += 1;
    if (event.success) item.businessSuccesses += 1;
    else item.businessFailures += 1;
    outcome.success = event.success;
  }
  for (const key of ['verified', 'skipped', 'forceBypassedReuse', 'forceWouldBypassReuse', 'forceReasonMissing', 'background', 'paginated', 'hasMore']) {
    if (typeof event[key] === 'boolean') outcome[key] = event[key];
  }
  if (event.skipped === true) item.skipped += 1;
  if (event.legacyCached === true) item.legacyCacheHits += 1;
  if (event.force === true) item.forceCalls += 1;
  if (event.forceReasonMissing === true) item.forceWithoutReasonCalls += 1;
  if (event.forceBypassedReuse === true) item.forceBypassedReuse += 1;
  if (event.forceWouldBypassReuse === true) item.forceWouldBypassReuse += 1;
  if (event.background === true) item.backgroundCalls += 1;
  if (event.batch === true) {
    item.batchCalls += 1;
    item.batchItems += number(event.itemCount);
  }
  if (event.paginated === true) item.paginatedCalls += 1;
  if (typeof event.force === 'boolean') outcome.force = event.force;
  for (const key of ['status', 'reason', 'state', 'forceReason', 'jobId', 'cacheKind']) {
    if (typeof event[key] === 'string' && event[key]) outcome[key] = event[key].slice(0, 160);
  }
  if (Number.isFinite(Number(event.exitCode)) && event.exitCode != null) outcome.exitCode = Number(event.exitCode);
  if (event.reason) {
    const reason = String(event.reason).slice(0, 120);
    item.reasons[reason] = (item.reasons[reason] || 0) + 1;
  }
  if (event.cacheKind) {
    const kind = String(event.cacheKind).slice(0, 120);
    item.cacheKinds[kind] = (item.cacheKinds[kind] || 0) + 1;
  }
  if (Object.keys(outcome).length) {
    outcome.at = at;
    item.lastOutcome = normalizeOutcome(outcome);
  }
}

/** 判断锁目录中的进程是否仍存活。 */
function pidAlive(pid) {
  const value = Number(pid);
  if (!value || value <= 0) return false;
  try { process.kill(value, 0); return true; }
  catch (error) { return !!(error && error.code === 'EPERM'); }
}

/** 短暂阻塞当前线程，让其他 MCP 进程完成指标写入。 */
function sleep(ms) {
  Atomics.wait(WAIT_BUFFER, 0, 0, ms);
}

/** 获取跨扩展的指标写锁，超时返回 null。扩展宿主的 MCP 回调调用。 */
function acquireLock(root) {
  const dir = metricsFile(root) + '.lock';
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const token = process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    let created = false;
    try {
      fs.mkdirSync(dir);
      created = true;
      fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({
        token: token, pid: process.pid, at: new Date().toISOString()
      }), 'utf8');
      return { dir: dir, token: token };
    } catch (error) {
      if (created) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 清理失败的锁 */ }
        return null;
      }
      if (!error || error.code !== 'EEXIST') return null;
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
        if (!pidAlive(owner.pid) || Date.now() - fs.statSync(dir).mtimeMs > STALE_LOCK_MS) {
          fs.rmSync(dir, { recursive: true, force: true });
          continue;
        }
      } catch (_) {
        try { if (Date.now() - fs.statSync(dir).mtimeMs > STALE_LOCK_MS) fs.rmSync(dir, { recursive: true, force: true }); }
        catch (_2) { /* 其他进程正在释放或创建锁 */ }
      }
      sleep(LOCK_WAIT_MS);
    }
  }
  return null;
}

/** 只释放当前持有者的指标锁。 */
function releaseLock(lock) {
  if (!lock) return;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lock.dir, 'owner.json'), 'utf8'));
    if (owner.token === lock.token) fs.rmSync(lock.dir, { recursive: true, force: true });
  } catch (_) { /* 锁已过期或被清理 */ }
}

/** 原子写入调用指标 JSON，返回是否成功。 */
function writeMetrics(file, value) {
  const temp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.renameSync(temp, file);
    return true;
  } catch (_) {
    try { fs.unlinkSync(temp); } catch (_2) { /* 临时文件可能未创建 */ }
    return false;
  }
}

/** 把有限调用参数整理成统计键，返回空串或 action=... 组合。 */
function variantKey(event) {
  const parts = [];
  for (const key of VARIANT_KEYS) {
    const value = event[key];
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    parts.push(key + '=' + String(value).replace(/\s+/g, ' ').slice(0, 40));
  }
  return parts.join(';');
}

/** 累加一个有限参数组合，并限制每个工具的组合数量。 */
function noteVariant(item, event) {
  const key = variantKey(event);
  if (!key) return;
  if (Object.prototype.hasOwnProperty.call(item.variants, key)) {
    item.variants[key] += 1;
    return;
  }
  if (Object.keys(item.variants).length < MAX_VARIANTS) item.variants[key] = 1;
  else item.variants.other = (item.variants.other || 0) + 1;
}

/** 记录一次 MCP 工具调用，返回是否写入成功。扩展宿主的 MCP 回调调用。 */
function record(root, event) {
  if (!root || !event || !event.tool) return false;
  let lock = null;
  try {
    lock = acquireLock(root);
    if (!lock) return false;
    const metrics = read(root);
    const name = String(event.tool);
    const item = normalizeTool(metrics.tools[name]);
    const ms = Math.round(number(event.ms) * 1000) / 1000;
    const bytes = number(event.bytes);
    const now = new Date().toISOString();
    item.extension = String(event.extension || item.extension || '').slice(0, 80);
    item.calls += 1;
    if (event.ok === false) {
      item.errors += 1;
      if (event.error) item.lastError = String(event.error).slice(0, 200);
    } else {
      item.ok += 1;
    }
    if (event.cached) item.cacheHits += 1;
    item.totalMs = Math.round((item.totalMs + ms) * 1000) / 1000;
    item.maxMs = Math.max(item.maxMs, ms);
    item.totalBytes += bytes;
    item.lastMs = ms;
    item.lastBytes = bytes;
    item.lastAt = now;
    if (!item.firstAt) item.firstAt = now;
    noteOutcome(item, event, now);
    noteVariant(item, event);
    metrics.tools[name] = item;
    return writeMetrics(metricsFile(root), metrics);
  } catch (_) {
    return false;
  } finally {
    releaseLock(lock);
  }
}

module.exports = { file: metricsFile, read, record };
