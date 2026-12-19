'use strict';

/** 解析 git diff -U0 的新文件改动行，返回一基行号集合。扩展宿主和测试线程调用。 */
function parseDiffChangedLines(diffText, lineCount) {
  const lines = new Set();
  for (const line of String(diffText || '').split(/\r?\n/)) {
    const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!match) continue;
    const start = Number(match[3]);
    const count = match[4] == null ? 1 : Number(match[4]);
    if (count > 0) {
      for (let i = 0; i < count; i++) lines.add(start + i);
    } else {
      const fallback = Math.max(1, Math.min(Number(lineCount) || start, start || 1));
      lines.add(fallback);
    }
  }
  return Array.from(lines).sort((a, b) => a - b);
}

/** 递归展开 DocumentSymbol，返回全部函数和方法。扩展宿主和测试线程调用。 */
function flattenFunctions(items, out) {
  const result = out || [];
  for (const item of items || []) {
    if (item && (item.kind === 6 || item.kind === 12)) result.push(item);
    if (item && Array.isArray(item.children)) flattenFunctions(item.children, result);
  }
  return result;
}

/** 找出范围覆盖任一改动行的函数，返回匹配函数和对应改动行。扩展宿主和测试线程调用。 */
function functionsForChangedLines(symbols, changedLines) {
  const lines = Array.isArray(changedLines) ? changedLines : [];
  const functions = flattenFunctions(symbols, []);
  const out = [];
  for (const fn of functions) {
    const matched = lines.filter((line) => line >= fn.line && line <= fn.endLine);
    if (matched.length) out.push({ symbol: fn, changedLines: matched });
  }
  return out;
}

/** 合并引用和调用层次里的文件，返回受影响的唯一文件列表。扩展宿主和测试线程调用。 */
function affectedFiles(references, incoming, outgoing) {
  const files = new Set();
  for (const item of (references || []).concat(incoming || [], outgoing || [])) {
    if (item && item.file) files.add(String(item.file));
  }
  return Array.from(files).sort();
}

module.exports = { parseDiffChangedLines, flattenFunctions, functionsForChangedLines, affectedFiles };
