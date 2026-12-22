'use strict';

const { saveReport, reportSections } = require('./report_store');

const DEFAULT_THRESHOLD = 50000;
const DEFAULT_MAX_ITEMS = 10;
const SKIP_OR_RESPONSE_TOOLS = new Set(['zkz_report_get', 'zkz_context_brief', 'zkz_cache_status']);
const CONFIG_ANALYSIS_KINDS = Object.freeze({
  'macro-impact': 'zkz_macro_impact',
  'branch-matrix': 'zkz_branch_matrix',
  'feature-atlas': 'zkz_feature_atlas',
  'sandbox': 'zkz_config_sandbox',
  'rtos-state-map': 'zkz_rtos_state_map'
});

/** 把统一配置分析入口映射成对应的紧凑结果类型。 */
function resultKind(tool, args) {
  if (tool !== 'zkz_config_analysis') return tool;
  return CONFIG_ANALYSIS_KINDS[String(args && args.action || '')] || tool;
}

/** 把数组限制到指定长度，返回原数组、空数组或提前截取的副本。 */
function take(value, limit) {
  if (!Array.isArray(value)) return value;
  return value.slice(0, Math.max(0, limit));
}

/** 生成通用紧凑预览：截短顶层数组和长字符串，保留 summary 等标量。 */
function compactGeneric(value, maxItems) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return {
      total: value.length,
      items: value.slice(0, maxItems),
      omitted: Math.max(0, value.length - maxItems)
    };
  }
  const out = {};
  for (const name of Object.keys(value)) {
    const item = value[name];
    if (Array.isArray(item)) {
      out[name] = item.slice(0, maxItems);
      if (item.length > maxItems) out[name + 'Omitted'] = item.length - maxItems;
    } else if (typeof item === 'string' && item.length > 1000) {
      out[name] = item.slice(0, 1000) + '…';
    } else if (item && typeof item === 'object') {
      out[name] = item;
    } else {
      out[name] = item;
    }
  }
  return out;
}

/** 压缩分支矩阵预览，保留文件摘要和前几段区间，完整逐行内容留在报告。 */
function compactBranchMatrix(value, maxItems) {
  const out = Object.assign({}, value);
  const files = Array.isArray(value.files) ? value.files : [];
  out.files = files.slice(0, Math.min(8, maxItems)).map((file) => {
    const copy = Object.assign({}, file);
    if (Array.isArray(copy.ranges)) {
      copy.ranges = copy.ranges.slice(0, 8);
      if (file.ranges.length > copy.ranges.length) copy.rangesOmitted = file.ranges.length - copy.ranges.length;
    }
    delete copy.lines;
    return copy;
  });
  if (files.length > out.files.length) out.filesOmitted = files.length - out.files.length;
  return out;
}

/** 压缩功能地图预览，保留汇总、任务和每个文件的少量代表性分支。 */
function compactFeatureAtlas(value, maxItems) {
  const out = Object.assign({}, value);
  const files = Array.isArray(value.files) ? value.files : [];
  out.files = files.slice(0, Math.min(8, maxItems)).map((file) => {
    const copy = Object.assign({}, file);
    if (Array.isArray(copy.branches)) {
      copy.branches = copy.branches.slice(0, 3);
      if (file.branches.length > copy.branches.length) copy.branchesOmitted = file.branches.length - copy.branches.length;
    }
    if (Array.isArray(copy.exclusiveBranches)) {
      copy.exclusiveBranches = copy.exclusiveBranches.slice(0, 5);
      if (file.exclusiveBranches.length > copy.exclusiveBranches.length) {
        copy.exclusiveBranchesOmitted = file.exclusiveBranches.length - copy.exclusiveBranches.length;
      }
    }
    return copy;
  });
  if (files.length > out.files.length) out.filesOmitted = files.length - out.files.length;
  if (Array.isArray(value.tasks) && value.tasks.length > 20) {
    out.tasks = value.tasks.slice(0, 20);
    out.tasksOmitted = value.tasks.length - 20;
  }
  return out;
}

/** 压缩配置沙盘预览，保留各项计数和前几条代表变化。 */
function compactConfigSandbox(value, maxItems) {
  const briefItems = Math.min(maxItems, 5);
  const out = Object.assign({}, value);
  const delta = value.delta || {};
  const tasks = delta.tasks || {};
  const units = delta.targetUnits || {};
  const branches = delta.branches || {};
  const risks = delta.risks || {};
  out.delta = {
    macros: take(delta.macros, briefItems),
    tasks: {
      addedCount: tasks.added ? tasks.added.length : 0,
      removedCount: tasks.removed ? tasks.removed.length : 0,
      commonCount: tasks.common ? tasks.common.length : 0,
      added: take(tasks.added, briefItems),
      removed: take(tasks.removed, briefItems),
      common: take(tasks.common, briefItems)
    },
    targetUnits: Object.assign({}, units, {
      addedUnits: take(units.addedUnits, briefItems),
      removedUnits: take(units.removedUnits, briefItems)
    }),
    branches: {
      activatedCount: branches.activatedCount,
      deactivatedCount: branches.deactivatedCount,
      otherChangedCount: branches.otherChangedCount,
      byModule: branches.byModule,
      activated: take(branches.activated, briefItems),
      deactivated: take(branches.deactivated, briefItems),
      changed: take(branches.changed, briefItems),
      truncated: branches.truncated
    },
    risks: risks.skipped ? { skipped: true } : {
      beforeSummary: risks.beforeSummary,
      afterSummary: risks.afterSummary,
      addedCount: risks.addedCount,
      resolvedCount: risks.resolvedCount,
      changedCount: risks.changedCount,
      added: take(risks.added, briefItems),
      resolved: take(risks.resolved, briefItems),
      changed: take(risks.changed, briefItems),
      truncated: risks.truncated
    }
  };
  return out;
}

/** 压缩状态地图预览，保留汇总、任务、少量状态及其代表访问点。 */
function compactRtosStateMap(value, maxItems) {
  const out = Object.assign({}, value);
  const states = Array.isArray(value.states) ? value.states : [];
  const stateLimit = Math.min(maxItems, 8);
  out.states = states.slice(0, stateLimit).map((state) => {
    const copy = Object.assign({}, state);
    copy.declarations = take(state.declarations, 1);
    copy.accesses = take(state.accesses, 2);
    return copy;
  });
  if (states.length > out.states.length) out.statesOmitted = states.length - out.states.length;
  if (Array.isArray(value.risks)) {
    out.risks = value.risks.slice(0, 12);
    if (value.risks.length > out.risks.length) out.risksOmitted = value.risks.length - out.risks.length;
  }
  if (Array.isArray(value.tasks)) out.tasks = value.tasks.slice(0, 12);
  if (Array.isArray(value.isrs)) {
    out.isrs = value.isrs.map((item) => ({ name: item.name, kind: item.kind }));
  }
  return out;
}

/** 按工具类型生成紧凑预览，未知工具使用通用截短规则。 */
function compactResult(tool, value, options) {
  const maxItems = Math.max(1, Number(options && options.maxItems) || DEFAULT_MAX_ITEMS);
  const kind = resultKind(tool, options && options.arguments);
  if (kind === 'zkz_branch_matrix' || kind === 'zkz_macro_impact') {
    return compactGeneric(compactBranchMatrix(value, maxItems), maxItems);
  }
  if (kind === 'zkz_feature_atlas') return compactFeatureAtlas(value, maxItems);
  if (kind === 'zkz_config_sandbox') return compactConfigSandbox(value, maxItems);
  if (kind === 'zkz_rtos_state_map') return compactRtosStateMap(value, maxItems);
  return compactGeneric(value, maxItems);
}

/** 判断结果是否超过阈值，超限或 saveReport=true 时落盘并返回压缩信封。 */
function maybeCompressResult(root, tool, value, args, options) {
  const opts = options || {};
  const rawText = JSON.stringify(value);
  if (SKIP_OR_RESPONSE_TOOLS.has(tool)) {
    return { compressed: false, text: rawText, rawBytes: Buffer.byteLength(rawText || '', 'utf8') };
  }
  const threshold = Math.max(1000, Number(opts.threshold) || DEFAULT_THRESHOLD);
  const forced = !!(args && args.saveReport === true);
  if (!forced && String(rawText || '').length <= threshold) {
    return { compressed: false, text: rawText, rawBytes: Buffer.byteLength(rawText || '', 'utf8') };
  }
  const meta = saveReport(root, tool, value, { keep: opts.keep || 20 });
  const preview = compactResult(tool, value, Object.assign({}, opts, { arguments: args }));
  const envelope = Object.assign({
    schema: 1,
    compressed: true,
    report: Object.assign({}, meta, { sections: reportSections(value) }),
    reportHint: '完整结果已落盘；使用 zkz_report_get 按 section、offset、limit 读取。'
  }, preview);
  const text = JSON.stringify(envelope);
  return {
    compressed: true,
    text: text,
    rawBytes: Buffer.byteLength(rawText || '', 'utf8'),
    returnedBytes: Buffer.byteLength(text || '', 'utf8'),
    report: meta
  };
}

module.exports = {
  maybeCompressResult,
  compactResult,
  compactGeneric,
  compactBranchMatrix,
  compactFeatureAtlas,
  compactConfigSandbox,
  compactRtosStateMap
};
