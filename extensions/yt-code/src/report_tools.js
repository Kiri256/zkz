'use strict';

/** ????????????? agent_tools ????????????? */
function createReportTools(deps) {
  const { activeRoot, explicitImpactChanges } = deps;
  const loadShared = require('./load_shared');
  const { buildCodeContext } = require('./code_context');
  const { readReportSlice, listReports, readReport } = require('./report_store');
  const { buildContextMarkdown, saveContextBrief } = require('./context_brief');

function reportGetTool(args) {
  return readReportSlice(activeRoot(), args || {});
}

/** 生成并保存紧凑的会话交接摘要，返回路径和小结果。扩展宿主调用。 */
function contextBriefTool(args) {
  const input = args || {};
  const root = activeRoot();
  const context = buildCodeContext(root);
  const changed = Array.isArray(input.changes) || typeof input.diff === 'string'
    ? explicitImpactChanges(root, input, 20).map((item) => ({ relative: item.relative, lines: item.lines }))
    : [];
  let settings = {};
  try { settings = loadShared('yt_settings').load(root) || {}; } catch (_) { settings = {}; }
  const scenarios = settings.code && settings.code.branchMatrix &&
    Array.isArray(settings.code.branchMatrix.scenarios) ?
    settings.code.branchMatrix.scenarios : [];
  const recent = listReports(root, { limit: 8 });
  let reports = recent;
  if (Array.isArray(input.reportIds) && input.reportIds.length) {
    reports = input.reportIds.slice(0, 20).map((id) => {
      const record = readReport(root, id);
      return {
        id: record.id,
        tool: record.tool,
        createdAt: record.createdAt,
        bytes: record.bytes,
        path: record.path
      };
    });
  }
  const generatedAt = new Date().toISOString();
  const markdown = buildContextMarkdown({
    root: root,
    generatedAt: generatedAt,
    project: {
      flavor: context.configuration.flavor,
      target: context.configuration.target,
      compileCurrent: context.compileCommands.current,
      entries: context.compileCommands.entries
    },
    changes: changed,
    scenarios: scenarios,
    notes: Array.isArray(input.notes) ? input.notes : [],
    reports: reports
  });
  const saved = saveContextBrief(root, markdown);
  const result = {
    schema: 1,
    root: root,
    saved: true,
    path: saved.path,
    bytes: saved.bytes,
    generatedAt: generatedAt,
    summary: {
      notes: Array.isArray(input.notes) ? input.notes.length : 0,
      changes: changed.length,
      scenarios: scenarios.length,
      reports: reports.length
    }
  };
  if (input.includeMarkdown !== false) result.markdown = markdown;
  return result;
}

/** 生成 FreeRTOS 任务、中断、共享状态访问和保护区间静态地图。扩展宿主调用。 */

  return { reportGetTool, contextBriefTool };
}

module.exports = { createReportTools };
