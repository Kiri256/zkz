'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { resolveTargetConfiguration } = require('./compile_commands');
const { buildVariantContext, compileInitialMacros } = require('./variant_context');
const { normalizeOverrides, rewriteFirstDefinitions } = require('./scenario_context');
const { bufferToText } = require('./encoding');
const { explainPreprocessor } = require('./preprocessor');

/** 规范化绝对路径，返回 Windows 下不区分大小写的比较键。 */
function pathKey(file) {
  const resolved = path.resolve(String(file || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 计算文本或缓冲区的 SHA-256，返回十六进制摘要。 */
function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 从 yt_version.h 开头找出标准 include guard，返回宏名或空串。 */
function headerGuard(text) {
  const source = String(text || '').replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\r\n]/g, ' '))
    .replace(/\/\/[^\r\n]*/g, '');
  const match = source.match(/^\s*#\s*(?:ifndef\s+([A-Za-z_]\w*)|if\s+!\s*defined\s*\(\s*([A-Za-z_]\w*)\s*\))[^\r\n]*\r?\n\s*#\s*define\s+([A-Za-z_]\w*)\b/m);
  if (!match) return '';
  const guard = match[1] || match[2];
  return guard === match[3] ? guard : '';
}

/** 探测原始版本头的编码，返回写入临时预包含头所需的编码和 BOM 信息。 */
function textEncoding(buffer) {
  const bom = !!(buffer && buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF);
  const body = bom ? buffer.slice(3) : buffer;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body);
    return { encoding: 'utf8', bom: bom };
  } catch (_) {
    return { encoding: 'gb18030', bom: false };
  }
}

/** 去掉标准外层 include guard，返回仍保留全部内部条件的内容。 */
function withoutHeaderGuard(text, guard) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((line) =>
    /^\s*#\s*ifndef\s+/.test(line) && line.trim().endsWith(guard)
    || /^\s*#\s*if\s+!\s*defined\s*\(/.test(line) && line.includes(guard));
  if (start < 0) return text;
  let define = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*#\s*define\s+/.test(lines[i]) && new RegExp('\\b' + guard + '\\b').test(lines[i])) {
      define = i;
      break;
    }
  }
  if (define < 0) return text;
  let depth = 0;
  let end = -1;
  for (let i = start; i < lines.length; i++) {
    if (/^\s*#\s*(?:if|ifdef|ifndef)\b/.test(lines[i])) depth += 1;
    else if (/^\s*#\s*endif\b/.test(lines[i])) {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return text;
  const removed = new Set([start, define, end]);
  return lines.filter((_line, index) => !removed.has(index)).join('\n');
}

/** 检查版本头提前预包含是否会改变原 include 时点的条件，返回风险说明列表。 */
function preincludeRisks(text, initialMacros, guard) {
  const reasons = [];
  const body = withoutHeaderGuard(text, guard);
  const lines = String(body).split(/\r?\n/).length;
  const explained = explainPreprocessor(body, initialMacros || {}, { startLine: 1, endLine: lines });
  const unknown = new Set();
  for (const segment of explained.segments || []) {
    for (const name of segment.unknownMacros || []) {
      if (name !== guard && !/^__/.test(name) && !/^STM32[A-Za-z0-9]+xx$/i.test(name)) unknown.add(name);
    }
  }
  if (unknown.size) {
    reasons.push('yt_version.h 条件依赖预包含时尚未提供的宏: ' + Array.from(unknown).sort().join(', '));
  }
  return reasons;
}

/** 把调用方文件参数展开成当前 Target 内的 C 源文件；未传时用整个 Target。 */
function requestedFiles(config, rawFiles) {
  let values = [];
  if (typeof rawFiles === 'string') values = [rawFiles];
  else if (Array.isArray(rawFiles)) values = rawFiles;
  if (!values.length) return config.built.details.slice();
  const details = new Map(config.built.details.map((item) => [pathKey(item.file), item]));
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const file = path.resolve(config.mdk, String(value || ''));
    const key = pathKey(file);
    if (!/\.(?:c|cc|cpp)$/i.test(file)) throw new Error('真实 ARMCC 单文件校验只接受 C 源文件: ' + value);
    const detail = details.get(key);
    if (!detail) throw new Error('当前 Target 不编译这个源文件: ' + value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(detail);
  }
  return out;
}

/** 为真实 ARMCC 生成只读编译计划，返回每个源文件参数和临时版本头文本。 */
function buildArmccPlan(root, args) {
  const input = args || {};
  const unresolved = resolveTargetConfiguration(root, { flavor: input.flavor, target: input.target });
  const compiler = unresolved.compiler;
  const configuration = {
    flavor: unresolved.flavor,
    target: unresolved.target,
    projectFile: unresolved.projectFile,
    compiler: compiler
  };
  if (!compiler || compiler.family !== 'armcc5') {
    return {
      schema: 1, available: false, state: 'armcc-required', configuration: configuration,
      error: '当前 Target 不是 ARM Compiler 5 (ARMCC)，不能用 ARMCC 路径校验'
    };
  }
  const details = requestedFiles(unresolved, input.files != null ? input.files : input.file);
  if (!details.length) throw new Error('当前 Target 没有可校验的 C 源文件');
  const omittedOptions = Array.from(new Set(details.reduce((all, detail) =>
    all.concat(detail.armccOmittedOptions || []), []))).sort();
  const overrides = normalizeOverrides(input.overrides);
  const names = Object.keys(overrides);
  let version = null;
  if (names.length) {
    const variant = buildVariantContext(root, details[0].file, { flavor: input.flavor, target: input.target });
    const file = variant.table.filePath || '';
    if (!file || !fs.existsSync(file)) throw new Error('找不到 yt_version.h，不能应用内存宏覆盖');
    const buffer = fs.readFileSync(file);
    const original = bufferToText(buffer);
    const rewrite = rewriteFirstDefinitions(original, overrides);
    if (rewrite.missing.length) throw new Error('覆盖宏未在 yt_version.h 中出现: ' + rewrite.missing.join(', '));
    const guard = headerGuard(original);
    if (!guard) throw new Error('yt_version.h 没有标准 include guard，真实 ARMCC 无法安全用预包含头跳过原文件');
    const encoding = textEncoding(buffer);
    const risks = Array.from(new Set(details.reduce((all, detail) => {
      const initial = compileInitialMacros(unresolved, detail);
      return all.concat(preincludeRisks(original, initial.macros, guard));
    }, [])));
    if (risks.length && !input.allowPreincludeRisk) {
      return {
        schema: 1, available: false, state: 'preinclude-risk', configuration: configuration,
        error: '版本头提前预包含可能与原 include 时点不同；确认安全后传 allowPreincludeRisk=true',
        preinclude: { risks: risks },
        fidelity: { compiler: 'armcc5-direct', preincludeMode: 'blocked-preinclude-risk', omittedOptions: omittedOptions }
      };
    }
    version = {
      file: file,
      guard: guard,
      text: rewrite.text,
      encoding: encoding.encoding,
      bom: encoding.bom,
      applied: rewrite.applied,
      originalDigest: digest(buffer),
      overrideDigest: digest(rewrite.text),
      preincludeRisks: risks
    };
  }
  const files = details.map((detail) => ({
    file: path.resolve(detail.file),
    directory: path.resolve(unresolved.mdk),
    arguments: (detail.armccArguments || []).slice(),
    digest: digest(fs.readFileSync(detail.file))
  }));
  const plan = {
    schema: 1,
    available: true,
    readOnly: true,
    configuration: configuration,
    files: files,
    overrides: {
      requested: overrides,
      applied: version ? version.applied : {},
      header: version ? {
        file: version.file,
        guard: version.guard,
        encoding: version.encoding,
        bom: version.bom,
        text: version.text,
        originalDigest: version.originalDigest,
        overrideDigest: version.overrideDigest,
        preincludeRisks: version.preincludeRisks
      } : null
    },
    fidelity: {
      compiler: 'armcc5-direct',
      preincludeMode: version ? 'temporary-preinclude' : null,
      omittedOptions: omittedOptions
    }
  };
  plan.digest = digest(JSON.stringify(plan));
  return plan;
}

module.exports = {
  buildArmccPlan,
  headerGuard,
  withoutHeaderGuard,
  preincludeRisks,
  textEncoding
};
