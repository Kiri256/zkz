'use strict';

const fs = require('fs');
const path = require('path');
const { stateFile } = require('./agent_store');

const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 500;
const MAX_GIT_FILES = 20;
const MAX_SCENARIOS = 12;
const MAX_REPORTS = 8;
const MAX_BRIEF_FILES = 10;

/** 规范化一条交接说明，压缩空白并限制单条长度。 */
function cleanNote(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
}

/** 根据工程状态、可选说明和最近报告生成紧凑 Markdown 交接摘要。 */
function buildContextMarkdown(input) {
  const data = input || {};
  const project = data.project || {};
  const gitFiles = Array.isArray(data.gitChanges) ? data.gitChanges : [];
  const scenarios = Array.isArray(data.scenarios) ? data.scenarios : [];
  const notes = (Array.isArray(data.notes) ? data.notes : [])
    .map(cleanNote).filter(Boolean).slice(0, MAX_NOTES);
  const reports = Array.isArray(data.reports) ? data.reports : [];
  const lines = [];
  lines.push('# Codex 交接摘要');
  lines.push('');
  lines.push('- 生成时间：' + (data.generatedAt || new Date().toISOString()));
  lines.push('- 工程根目录：' + (data.root || ''));
  lines.push('');
  lines.push('## 工程状态');
  lines.push('');
  lines.push('- 分支：' + (project.branch || 'unknown'));
  lines.push('- 机型 / Target：' + (project.flavor || 'unknown') + ' / ' + (project.target || 'unknown'));
  lines.push('- compile_commands：' + (project.compileCurrent ? 'current' : 'stale') +
    '，' + (Number(project.entries) || 0) + ' 项');
  lines.push('');
  lines.push('## Git 改动');
  lines.push('');
  if (!gitFiles.length) lines.push('- Git 工作区无 C/C++ 改动。');
  else {
    for (const item of gitFiles.slice(0, MAX_GIT_FILES)) {
      const count = Array.isArray(item.lines) ? item.lines.length : (Number(item.changedLines) || 0);
      lines.push('- ' + item.relative + '：' + count + ' 行');
    }
    if (gitFiles.length > MAX_GIT_FILES) lines.push('- 其余 ' + (gitFiles.length - MAX_GIT_FILES) + ' 个文件省略。');
  }
  lines.push('');
  lines.push('## 配置场景');
  lines.push('');
  if (!scenarios.length) lines.push('- 未配置 code.branchMatrix.scenarios，默认只分析当前配置。');
  else {
    for (const item of scenarios.slice(0, MAX_SCENARIOS)) {
      const overrides = item.overrides && Object.keys(item.overrides).length ?
        '，覆盖 ' + JSON.stringify(item.overrides) : '';
      lines.push('- ' + (item.name || 'unnamed') + '：' +
        (item.flavor || project.flavor || 'current') + ' / ' +
        (item.target || project.target || 'default') + overrides);
    }
  }
  lines.push('');
  lines.push('## 关键上下文');
  lines.push('');
  if (!notes.length) lines.push('- 未提供手工说明。');
  else for (const note of notes) lines.push('- ' + note);
  if (reports.length) {
    lines.push('');
    lines.push('## 最近报告');
    lines.push('');
    for (const report of reports.slice(0, MAX_REPORTS)) {
      lines.push('- ' + report.id + ' ' + report.tool + '，' +
        (Number(report.bytes) || 0) + ' 字节，' + report.path);
    }
  }
  lines.push('');
  lines.push('继续任务时优先读取本摘要和指定报告，不携带完整工具 JSON。');
  return lines.join('\n') + '\n';
}

/** 裁剪旧会话交接摘要，保留最近指定数量。 */
function pruneContextBriefs(root, keep) {
  const dir = stateFile(root, 'reports');
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => /^context-brief-[0-9]+\.md$/.test(name)); }
  catch (_) { return 0; }
  const items = names.map((name) => {
    const file = path.join(dir, name);
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch (_) { /* ignore */ }
    return { file: file, mtime: mtime };
  }).sort((a, b) => b.mtime - a.mtime);
  let removed = 0;
  for (let i = keep; i < items.length; i++) {
    try { fs.unlinkSync(items[i].file); removed += 1; } catch (_) { /* ignore */ }
  }
  return removed;
}

/** 把交接摘要写入工程报告目录，返回相对路径和字节数。 */
function saveContextBrief(root, markdown) {
  const baseRoot = path.resolve(root);
  const dir = stateFile(baseRoot, 'reports');
  fs.mkdirSync(dir, { recursive: true });
  let timestamp = Date.now();
  let file = path.join(dir, 'context-brief-' + timestamp + '.md');
  while (fs.existsSync(file)) {
    timestamp += 1;
    file = path.join(dir, 'context-brief-' + timestamp + '.md');
  }
  fs.writeFileSync(file, markdown, 'utf8');
  pruneContextBriefs(baseRoot, MAX_BRIEF_FILES);
  return {
    path: path.relative(baseRoot, file).replace(/\\/g, '/'),
    bytes: Buffer.byteLength(markdown, 'utf8')
  };
}

module.exports = {
  buildContextMarkdown,
  saveContextBrief,
  pruneContextBriefs,
  cleanNote
};
