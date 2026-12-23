'use strict';

const fs = require('fs');
const path = require('path');
const { stateFile, writeJsonAtomic } = require('./agent_store');

const REPORT_ID_RE = /^rpt-[A-Za-z0-9-]+$/;
const MAX_REPORTS = 20;

/** 返回工程报告目录路径。扩展宿主和测试线程调用。 */
function reportsDir(root) {
  return stateFile(root, 'reports');
}

/** 生成新的报告号，返回可用于文件名和 MCP 参数的安全字符串。 */
function newReportId() {
  return 'rpt-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
}

/** 校验报告号，拒绝路径片段和空值。扩展宿主和测试线程调用。 */
function validateReportId(id) {
  const text = String(id || '');
  if (!REPORT_ID_RE.test(text)) throw new Error('非法报告号: ' + text);
  return text;
}

/** 返回报告文件路径和相对工程根路径。 */
function reportLocation(root, id) {
  const dir = reportsDir(root);
  const file = path.join(dir, validateReportId(id) + '.json');
  return {
    file: file,
    relative: path.relative(path.resolve(root), file).replace(/\\/g, '/')
  };
}

/** 裁剪旧报告，只保留最近指定数量的 rpt 报告。扩展宿主和测试线程调用。 */
function pruneReports(root, keep) {
  const dir = reportsDir(root);
  const limit = Math.max(1, Number(keep) || MAX_REPORTS);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => /^rpt-[A-Za-z0-9-]+\.json$/.test(name)); }
  catch (_) { return 0; }
  const items = names.map((name) => {
    const file = path.join(dir, name);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch (_) { /* ignore */ }
    return { file: file, mtime: mtime };
  }).sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  for (let i = limit; i < items.length; i++) {
    try { fs.unlinkSync(items[i].file); removed += 1; } catch (_) { /* ignore */ }
  }
  return removed;
}

/** 保存完整工具结果报告，返回报告号、大小和路径。扩展宿主和测试线程调用。 */
function saveReport(root, tool, value, options) {
  const opts = options || {};
  const baseRoot = path.resolve(root);
  const id = opts.id ? validateReportId(opts.id) : newReportId();
  const location = reportLocation(baseRoot, id);
  const raw = JSON.stringify(value);
  const bytes = Buffer.byteLength(raw || '', 'utf8');
  const record = {
    schema: 1,
    id: id,
    tool: String(tool || 'unknown'),
    createdAt: new Date().toISOString(),
    bytes: bytes,
    value: value
  };
  fs.mkdirSync(reportsDir(baseRoot), { recursive: true });
  writeJsonAtomic(location.file, record);
  pruneReports(baseRoot, opts.keep || MAX_REPORTS);
  return {
    id: id,
    tool: record.tool,
    createdAt: record.createdAt,
    bytes: bytes,
    path: location.relative
  };
}

/** 读取完整报告记录，报告缺失或 JSON 损坏时抛出错误。扩展宿主和测试线程调用。 */
function readReport(root, id) {
  const location = reportLocation(root, id);
  let record;
  try { record = JSON.parse(fs.readFileSync(location.file, 'utf8')); }
  catch (e) {
    if (e && e.code === 'ENOENT') throw new Error('报告不存在: ' + id);
    throw new Error('报告无法解析: ' + id);
  }
  if (!record || record.schema !== 1 || record.id !== id ||
    !Object.prototype.hasOwnProperty.call(record, 'value')) {
    throw new Error('报告格式不合法: ' + id);
  }
  record.path = location.relative;
  return record;
}

/** 列出最近报告摘要，不返回报告正文。扩展宿主和测试线程调用。 */
function listReports(root, options) {
  const opts = options || {};
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 10));
  const dir = reportsDir(root);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => /^rpt-[A-Za-z0-9-]+\.json$/.test(name)); }
  catch (_) { return []; }
  const out = [];
  for (const name of names) {
    const id = name.slice(0, -5);
    try {
      const record = readReport(root, id);
      out.push({
        id: record.id,
        tool: record.tool,
        createdAt: record.createdAt,
        bytes: record.bytes,
        path: record.path
      });
    } catch (_) { /* 损坏报告不在列表中暴露 */ }
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return out.slice(0, limit);
}

/** 沿点分隔路径读取报告字段，路径不合法时抛出错误。 */
function navigateSection(value, section) {
  const parts = String(section || '').split('.').filter(Boolean);
  if (!parts.length) throw new Error('缺少 section');
  let current = value;
  for (const part of parts) {
    if (!current || typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, part)) {
      throw new Error('报告字段不存在: ' + section);
    }
    current = current[part];
  }
  return current;
}

/** 返回报告顶层字段索引，说明数组长度和对象键数。 */
function reportSections(value) {
  const out = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const name of Object.keys(value)) {
    if (name === 'schema' || name === 'readOnly') continue;
    const item = value[name];
    if (Array.isArray(item)) {
      out.push({ name: name, type: 'array', count: item.length });
    } else if (item && typeof item === 'object') {
      out.push({ name: name, type: 'object', count: Object.keys(item).length });
    }
  }
  return out;
}

/** 读取报告索引或指定数组字段的分页内容。扩展宿主和测试线程调用。 */
function readReportSlice(root, args) {
  const input = args || {};
  const record = readReport(root, input.reportId);
  if (!input.section) {
    return {
      schema: 1,
      report: {
        id: record.id,
        tool: record.tool,
        createdAt: record.createdAt,
        bytes: record.bytes,
        path: record.path
      },
      sections: reportSections(record.value)
    };
  }
  const target = navigateSection(record.value, input.section);
  const offset = Math.max(0, Number(input.offset) || 0);
  const limit = Math.max(1, Math.min(200, Number(input.limit) || 20));
  if (Array.isArray(target)) {
    const items = target.slice(offset, offset + limit);
    return {
      schema: 1,
      reportId: record.id,
      section: input.section,
      offset: offset,
      limit: limit,
      total: target.length,
      returned: items.length,
      hasMore: offset + items.length < target.length,
      items: items
    };
  }
  if (typeof target === 'string') {
    const chars = Math.max(1, Math.min(20000, Number(input.limit) || 4000));
    const slice = target.slice(offset, offset + chars);
    return {
      schema: 1,
      reportId: record.id,
      section: input.section,
      offset: offset,
      returnedChars: slice.length,
      totalChars: target.length,
      hasMore: offset + slice.length < target.length,
      value: slice
    };
  }
  if (target && typeof target === 'object') {
    return {
      schema: 1,
      reportId: record.id,
      section: input.section,
      type: 'object',
      keys: Object.keys(target),
      value: target
    };
  }
  return {
    schema: 1,
    reportId: record.id,
    section: input.section,
    value: target
  };
}

module.exports = {
  reportsDir,
  newReportId,
  validateReportId,
  saveReport,
  readReport,
  listReports,
  readReportSlice,
  reportSections,
  pruneReports
};
