'use strict';

const crypto = require('crypto');

/** 递归按键名排序，保证同内容得到同一序列化结果。 */
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  const keys = Object.keys(value).sort();
  for (let i = 0; i < keys.length; i++) out[keys[i]] = stableValue(value[keys[i]]);
  return out;
}

/** 把对象序列化成稳定的 JSON 文本。 */
function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

/** 为分析上下文生成带用途前缀的不透明版本令牌，避免被误认为 Git 提交。 */
function contextRevision(kind, value) {
  const scope = kind === 'file' ? 'file' : 'configuration';
  const digest = crypto.createHash('sha1').update(stableStringify(value), 'utf8').digest('hex');
  return 'yt-context-v1:' + scope + ':' + digest;
}

/** 描述分析上下文版本令牌的来源和覆盖范围。 */
function revisionInfo(kind) {
  const file = kind === 'file';
  return {
    kind: file ? 'file-analysis-context' : 'configuration-context',
    format: 'yt-context-v1',
    algorithm: 'sha1',
    sourceControl: false,
    includesEditableSource: file,
    opaque: true
  };
}

/** 为没有调用编译器的静态结果生成统一的未验证状态。 */
function unverifiedCompileVerification(scope) {
  const name = String(scope || 'static-analysis');
  let message = '该结果来自静态配置或源码分析，没有调用 ARMCC、clangd 或执行构建链接，不能据此判断是否可编译。';
  if (name === 'context') {
    message = '该结果只读取工程上下文，没有调用编译器，不能据此判断是否可编译。';
  } else if (name === 'file-context') {
    message = '该结果只整理编译参数和宏，没有调用编译器，不能据此判断是否可编译。';
  } else if (name === 'preprocessor') {
    message = '条件编译解释没有经过真实预处理、编译和链接，不能据此判断是否可编译。';
  } else if (name === 'config-sandbox') {
    message = '配置沙盘只比较宏、分支、任务和风险候选，没有调用编译器，不能据此判断是否可编译。';
  }
  return {
    status: 'unverified',
    verified: false,
    authoritative: false,
    compilerInvoked: false,
    reason: name + '-without-compiler',
    message: message,
    nextStep: '需要源码诊断时调用 yt_check_cpp；最终构建结论以对应 Keil 产品配置的实际构建为准。'
  };
}

/** 提取编译数据库当前状态，供静态分析结果同时标明快照是否过期。 */
function compileCommandsSummary(info) {
  const value = info || {};
  const status = value.status || (!value.exists ? 'missing' : (value.current ? 'current' : 'stale'));
  return {
    status: status,
    current: !!value.current,
    reasons: Array.isArray(value.reasons) ? value.reasons.slice() : []
  };
}

module.exports = {
  stableStringify,
  contextRevision,
  revisionInfo,
  unverifiedCompileVerification,
  compileCommandsSummary
};
