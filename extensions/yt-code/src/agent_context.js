'use strict';

/** 校验 detail 参数，返回 summary 或 full；省略时使用给定默认值。扩展宿主和测试线程调用。 */
function detailArg(args, fallback) {
  const value = args && args.detail != null ? String(args.detail).trim().toLowerCase() : '';
  if (!value) return fallback;
  if (value !== 'summary' && value !== 'full') throw new Error('detail 只能是 summary 或 full');
  return value;
}

/** 读取并去重 macroNames 过滤条件，未提供时返回 null。扩展宿主和测试线程调用。 */
function macroNamesArg(args) {
  if (!args || args.macroNames == null) return null;
  if (!Array.isArray(args.macroNames)) throw new Error('macroNames 必须是字符串数组');
  const out = [];
  const seen = new Set();
  for (let i = 0; i < args.macroNames.length; i++) {
    const name = String(args.macroNames[i] || '').trim();
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 把宏来源中的数组按宏名过滤，返回新对象而不改原上下文。扩展宿主和测试线程调用。 */
function filterMacroSources(sources, wanted) {
  const out = {};
  for (const category of Object.keys(sources || {})) {
    const value = sources[category];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      out[category] = value;
      continue;
    }
    const next = {};
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (Array.isArray(item)) {
        next[key] = item.filter((entry) => entry && wanted.has(String(entry.name || '')));
      } else if (item && typeof item === 'object') {
        const map = {};
        for (const name of Object.keys(item)) if (wanted.has(name)) map[name] = item[name];
        next[key] = map;
      } else {
        next[key] = item;
      }
    }
    out[category] = next;
  }
  return out;
}

/** 生成代码上下文摘要或完整结果，可按宏名过滤并带入默认关键宏，返回保持 revision 的副本。扩展宿主和测试线程调用。 */
function codeContextView(context, args, opts) {
  const detail = detailArg(args, 'summary');
  const explicit = macroNamesArg(args);
  const defaults = detail === 'summary' && !explicit && opts && Array.isArray(opts.defaultMacroNames)
    ? macroNamesArg({ macroNames: opts.defaultMacroNames })
    : null;
  const names = explicit || (defaults && defaults.length ? defaults : null);
  if (detail === 'full' && !explicit) return context;
  const source = context.macros || {};
  const macros = {
    scope: source.scope || '',
    ready: !!source.ready,
    key: source.key || '',
    file: source.file || '',
    count: Number(source.count) || 0
  };
  if (names) {
    const wanted = new Set(names);
    const values = {};
    const origins = {};
    const missing = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (source.values && Object.prototype.hasOwnProperty.call(source.values, name)) {
        values[name] = source.values[name];
        origins[name] = source.sources && source.sources[name]
          ? source.sources[name]
          : { kind: 'unknown', file: '', line: null };
      } else {
        missing.push(name);
      }
    }
    macros.selectedMacros = names.filter((name) => !missing.includes(name));
    macros.missingMacros = missing;
    macros.values = values;
    macros.sources = origins;
    macros.defaulted = !explicit;
    macros.omitted = Math.max(0, macros.count - macros.selectedMacros.length);
  } else {
    macros.omitted = macros.count;
  }
  return Object.assign({}, context, { detail: detail, macros: macros });
}

/** 汇总编译标志中的规模和定义列表，返回不含大量 include 路径的紧凑对象。扩展宿主和测试线程调用。 */
function compactFlags(flags) {
  const value = flags || {};
  return {
    includeCount: Array.isArray(value.includes) ? value.includes.length : 0,
    preincludes: Array.isArray(value.preincludes) ? value.preincludes.slice() : [],
    defines: Array.isArray(value.defines) ? value.defines.slice() : [],
    undefines: Array.isArray(value.undefines) ? value.undefines.slice() : [],
    standard: Array.isArray(value.standard) ? value.standard.slice() : [],
    unsupportedCount: Array.isArray(value.unsupported) ? value.unsupported.length : 0,
    ignoredCount: Array.isArray(value.ignored) ? value.ignored.length : 0
  };
}

const FILE_CONTEXT_MAX_BYTES = 16000;
const FILE_CONTEXT_MIN_BYTES = 1024;
const FILE_CONTEXT_MAX_ALLOWED_BYTES = 65536;
const FILE_CONTEXT_PAGE_CACHE_LIMIT = 16;
const FILE_CONTEXT_PAGE_CACHE_TTL_MS = 60000;
const FILE_CONTEXT_PAGE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const fileContextPageCache = new Map();
const FILE_CONTEXT_SECTIONS = [
  'schema', 'readOnly', 'revision', 'file', 'configuration', 'compileCommand',
  'targetFlags', 'fileFlags', 'macroSources', 'macroConflicts', 'effectiveMacros',
  'selectedMacros', 'missingMacros'
];

/** 读取完整文件上下文的分页字节数，返回 1024 到 65536 之间的整数。文件上下文分页调用。 */
function fileContextPageBytes(args) {
  if (!args || args.maxBytes == null) return FILE_CONTEXT_MAX_BYTES;
  const value = Number(args.maxBytes);
  if (!Number.isInteger(value) || value < FILE_CONTEXT_MIN_BYTES || value > FILE_CONTEXT_MAX_ALLOWED_BYTES) {
    throw new Error('maxBytes 必须是 1024 到 65536 之间的整数');
  }
  return value;
}

/** 读取完整上下文的分段名称，返回按原对象顺序排列的顶层字段。文件上下文分页调用。 */
function fileContextSectionsArg(context, args) {
  const available = Object.keys(context || {}).filter((key) => key !== 'detail');
  if (!args || args.sections == null) return available;
  const raw = Array.isArray(args.sections) ? args.sections : String(args.sections).split(',');
  const allowed = new Set(available);
  const wanted = new Set();
  for (const item of raw) {
    const name = String(item || '').trim();
    if (!name) continue;
    if (!allowed.has(name)) throw new Error('未知文件上下文分段: ' + name);
    wanted.add(name);
  }
  if (!wanted.size) throw new Error('sections 不能为空');
  return available.filter((name) => wanted.has(name));
}

/** 生成只含有效 UTF-8 字符边界的字符串分块，返回不超过目标字节数的块数组。文件上下文分页调用。 */
function splitUtf8String(value, budget) {
  const text = String(value);
  const out = [];
  let offset = 0;
  while (offset < text.length) {
    let low = 1;
    let high = text.length - offset;
    let take = 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (Buffer.byteLength(text.slice(offset, offset + mid), 'utf8') <= budget) {
        take = mid;
        low = mid + 1;
      } else high = mid - 1;
    }
    let end = offset + take;
    if (end < text.length && end > offset && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    if (end <= offset) end = offset + take;
    out.push(text.slice(offset, end));
    offset = end;
  }
  return out;
}

/** 把文件上下文按对象键或数组项打包成紧凑分段，返回不超目标字节数的数组。文件上下文分页调用。 */
function packFileContext(value, maxBytes) {
  const out = [];
  const segmentBytes = (segment) => Buffer.byteLength(JSON.stringify(segment), 'utf8');
  const add = (segPath, item, extra) => {
    const segment = Object.assign({ path: segPath, value: item }, extra || {});
    const bytes = segmentBytes(segment);
    if (typeof item === 'string' && bytes > maxBytes) {
      const parts = splitUtf8String(item, Math.max(128, maxBytes - 512));
      for (let i = 0; i < parts.length; i++) {
        out.push({ path: segPath, partial: true, part: i + 1, parts: parts.length, value: parts[i] });
      }
      return;
    }
    out.push(segment);
  };
  const walk = (item, segPath, extra) => {
    const whole = Object.assign({ path: segPath, value: item }, extra || {});
    if (segmentBytes(whole) <= maxBytes) {
      out.push(whole);
      return;
    }
    if (Array.isArray(item)) {
      if (!item.length) return add(segPath, [], extra);
      let batch = [];
      let batchStart = 0;
      const flush = (end) => {
        if (!batch.length) return;
        out.push(Object.assign({
          path: segPath, partial: true, range: [batchStart, end], value: batch
        }, extra || {}));
        batch = [];
      };
      for (let i = 0; i < item.length; i++) {
        const candidate = batch.concat([item[i]]);
        const segment = Object.assign({ path: segPath, partial: true, range: [batch.length ? batchStart : i, i + 1], value: candidate }, extra || {});
        if (segmentBytes(segment) <= maxBytes) {
          if (!batch.length) batchStart = i;
          batch = candidate;
          continue;
        }
        if (!batch.length) {
          walk(item[i], segPath.concat(String(i)), extra);
          continue;
        }
        flush(i);
        const single = Object.assign({ path: segPath, partial: true, range: [i, i + 1], value: [item[i]] }, extra || {});
        if (segmentBytes(single) <= maxBytes) {
          batchStart = i;
          batch = [item[i]];
        } else walk(item[i], segPath.concat(String(i)), extra);
      }
      flush(item.length);
      return;
    }
    if (item && typeof item === 'object') {
      const keys = Object.keys(item);
      if (!keys.length) return add(segPath, {}, extra);
      let batch = {};
      const flush = () => {
        if (!Object.keys(batch).length) return;
        out.push(Object.assign({ path: segPath, partial: true, value: batch }, extra || {}));
        batch = {};
      };
      for (const key of keys) {
        const candidate = Object.assign({}, batch, { [key]: item[key] });
        const segment = Object.assign({ path: segPath, partial: true, value: candidate }, extra || {});
        if (segmentBytes(segment) <= maxBytes) {
          batch = candidate;
          continue;
        }
        flush();
        const single = Object.assign({ path: segPath, partial: true, value: { [key]: item[key] } }, extra || {});
        if (segmentBytes(single) <= maxBytes) batch = { [key]: item[key] };
        else walk(item[key], segPath.concat(key), extra);
      }
      flush();
      return;
    }
    add(segPath, item, extra);
  };
  walk(value, []);
  return out;
}

/** 编码文件上下文分页游标，返回带文件、修订和分段校验的字符串。文件上下文分页调用。 */
function fileContextCursor(context, sections, offset, maxBytes, names, request) {
  return Buffer.from(JSON.stringify({
    v: 3, o: offset, f: context.file || '', r: context.revision || '', s: sections, m: maxBytes,
    n: names || [], a: request || {}
  }), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** 解码并核对文件上下文分页游标，返回起始段序号。文件上下文分页调用。 */
function fileContextCursorOffset(context, sections, cursor, maxBytes, names, request) {
  if (!cursor) return 0;
  try {
    const text = Buffer.from(String(cursor).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const value = JSON.parse(text);
    if (!value || value.v !== 3 || !Number.isInteger(value.o) || value.o < 0
      || value.f !== (context.file || '') || value.r !== (context.revision || '')
      || JSON.stringify(value.s) !== JSON.stringify(sections) || value.m !== maxBytes
      || JSON.stringify(value.n || []) !== JSON.stringify(names || [])
      || JSON.stringify(value.a || {}) !== JSON.stringify(request || {})) throw new Error('stale');
    return value.o;
  } catch (_) {
    throw new Error('cursor 无效或文件上下文已变化，请从第一页重新请求');
  }
}

/** 解码文件上下文游标，返回校验过版本的原始字段；分页缓存调用。 */
function decodeFileContextCursor(cursor) {
  try {
    const text = Buffer.from(String(cursor).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const value = JSON.parse(text);
    if (!value || value.v !== 3 || !Number.isInteger(value.o) || value.o < 0
      || typeof value.f !== 'string' || typeof value.r !== 'string'
      || !Array.isArray(value.s) || !Number.isInteger(value.m)
      || !Array.isArray(value.n) || !value.a || typeof value.a !== 'object' || Array.isArray(value.a)) throw new Error('bad');
    return value;
  } catch (_) {
    throw new Error('cursor 无效或文件上下文已变化，请从第一页重新请求');
  }
}

/** 生成缓存键，返回文件、修订、分段和页大小对应的稳定标识。分页缓存调用。 */
function fileContextPageCacheKey(file, revision, sections, maxBytes, names, request) {
  return JSON.stringify([file || '', revision || '', sections || [], maxBytes, names || [], request || {}]);
}

/** 从已打包段生成指定页，返回带下一页游标的响应。分页缓存调用。 */
function fileContextPageFromEntry(entry, start, cursor, cacheKind) {
  if (start > entry.segments.length) throw new Error('cursor 超出文件上下文范围');
  const page = [];
  let used = 0;
  let end = start;
  while (end < entry.segments.length) {
    const size = Buffer.byteLength(JSON.stringify(entry.segments[end]), 'utf8') + (page.length ? 1 : 0);
    if (page.length && used + size > entry.maxBytes) break;
    page.push(entry.segments[end]);
    used += size;
    end += 1;
  }
  const complete = end >= entry.segments.length;
  const nextCursor = complete ? null : fileContextCursor({
    file: entry.file, revision: entry.revision
  }, entry.sections, end, entry.maxBytes, entry.names, entry.request);
  return {
    schema: entry.schema, readOnly: true, revision: entry.revision, file: entry.file,
    detail: 'full', sections: entry.sections, cacheKind: cacheKind,
    pagination: {
      complete: complete, cursor: cursor || null, nextCursor: nextCursor,
      startSegment: start, endSegment: end, returnedSegments: page.length, totalSegments: entry.segments.length,
      returnedBytes: used, totalBytes: entry.totalBytes, maxBytes: entry.maxBytes
    },
    segments: page
  };
}

/** 保存有界文件上下文分段计划，返回是否纳入缓存。分页缓存调用。 */
function rememberFileContextPage(entry, key, now) {
  fileContextPageCache.delete(key);
  const bytes = Buffer.byteLength(JSON.stringify(entry.segments), 'utf8');
  if (bytes > FILE_CONTEXT_PAGE_CACHE_MAX_BYTES) return false;
  fileContextPageCache.set(key, { entry: entry, expiresAt: now + FILE_CONTEXT_PAGE_CACHE_TTL_MS, bytes: bytes });
  const totalBytes = () => {
    let value = 0;
    for (const item of fileContextPageCache.values()) value += item.bytes;
    return value;
  };
  while (fileContextPageCache.size > FILE_CONTEXT_PAGE_CACHE_LIMIT || totalBytes() > FILE_CONTEXT_PAGE_CACHE_MAX_BYTES) {
    fileContextPageCache.delete(fileContextPageCache.keys().next().value);
  }
  return true;
}

/** 返回分页缓存当前条目、字节计数和上限，供诊断和测试使用。分页缓存调用。 */
function fileContextPageCacheStatus() {
  let bytes = 0;
  for (const item of fileContextPageCache.values()) bytes += item.bytes;
  return { entries: fileContextPageCache.size, bytes: bytes, maxBytes: FILE_CONTEXT_PAGE_CACHE_MAX_BYTES };
}

/** 按游标读取已缓存页，缓存未命中、revision 或请求参数不匹配返回 null；文件上下文工具调用。 */
function cachedFileContextPage(cursor, expectedFile, expectedRevision, args) {
  const value = decodeFileContextCursor(cursor);
  const maxBytes = fileContextPageBytes(args);
  const sections = args && args.sections != null
    ? FILE_CONTEXT_SECTIONS.filter((name) => new Set((Array.isArray(args.sections)
      ? args.sections : String(args.sections).split(',')).map((item) => String(item || '').trim())).has(name))
    : value.s.slice();
  const names = macroNamesArg(args) || [];
  const request = {
    flavor: args && args.flavor != null ? String(args.flavor) : '',
    target: args && args.target != null ? String(args.target) : ''
  };
  const expected = String(expectedFile || '').replace(/\\/g, '/');
  const actual = String(value.f || '').replace(/\\/g, '/');
  const sameFile = process.platform === 'win32' ? expected.toLowerCase() === actual.toLowerCase() : expected === actual;
  if (!sameFile || value.r !== (expectedRevision || '')
    || JSON.stringify(value.s) !== JSON.stringify(sections) || value.m !== maxBytes
    || JSON.stringify(value.n) !== JSON.stringify(names)
    || JSON.stringify(value.a) !== JSON.stringify(request)) return null;
  const key = fileContextPageCacheKey(value.f, value.r, value.s, value.m, value.n, value.a);
  const hit = fileContextPageCache.get(key);
  const now = Date.now();
  if (!hit || hit.expiresAt <= now) {
    if (hit) fileContextPageCache.delete(key);
    return null;
  }
  fileContextPageCache.delete(key);
  fileContextPageCache.set(key, hit);
  return fileContextPageFromEntry(hit.entry, value.o, cursor, 'pagination-hit');
}

/** 对较大的完整文件上下文按段分页，返回带游标和完整计数的页面。文件上下文分页调用。 */
function paginateFileContext(context, args) {
  const maxBytes = fileContextPageBytes(args);
  const sections = fileContextSectionsArg(context, args);
  const selected = {};
  for (const name of sections) selected[name] = context[name];
  const totalBytes = Buffer.byteLength(JSON.stringify(selected), 'utf8');
  if (!args || (args.sections == null && !args.cursor && totalBytes <= maxBytes)) return context;
  const segments = packFileContext(selected, maxBytes);
  const names = macroNamesArg(args) || [];
  const request = {
    flavor: args && args.flavor != null ? String(args.flavor) : '',
    target: args && args.target != null ? String(args.target) : ''
  };
  const start = fileContextCursorOffset(context, sections, args && args.cursor, maxBytes, names, request);
  const entry = {
    schema: context.schema, revision: context.revision, file: context.file,
    sections: sections, maxBytes: maxBytes, names: names, request: request,
    totalBytes: totalBytes, segments: segments
  };
  const key = fileContextPageCacheKey(entry.file, entry.revision, sections, maxBytes, names, request);
  const remembered = rememberFileContextPage(entry, key, Date.now());
  const cacheKind = args && args.cursor
    ? (remembered ? 'pagination-regenerated' : 'pagination-uncached')
    : (remembered ? 'pagination-seeded' : 'pagination-uncached');
  return fileContextPageFromEntry(entry, start, args && args.cursor, cacheKind);
}

/**
 * 生成文件上下文摘要或完整结果；摘要默认省略完整参数和宏来源，可按宏名取回。
 * 返回新对象，扩展宿主和测试线程调用。
 */
function fileContextView(context, args) {
  const detail = detailArg(args, 'summary');
  const names = macroNamesArg(args);
  if (detail === 'full' && !names) return paginateFileContext(context, args);
  const result = Object.assign({}, context, { detail: detail });
  const wanted = names ? new Set(names) : null;
  const effective = context.effectiveMacros || { values: {}, origins: {} };
  const totalMacros = Object.keys(effective.values || {}).length;
  if (names) {
    const values = {};
    const origins = {};
    const missing = [];
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (Object.prototype.hasOwnProperty.call(effective.values || {}, name)) {
        values[name] = effective.values[name];
        origins[name] = effective.origins && effective.origins[name]
          ? effective.origins[name]
          : { kind: 'unknown', file: '', line: null };
      } else {
        missing.push(name);
      }
    }
    result.selectedMacros = names.filter((name) => !missing.includes(name));
    result.missingMacros = missing;
    result.effectiveMacros = { total: totalMacros, values: values, origins: origins };
    result.macroSources = filterMacroSources(context.macroSources, wanted);
  } else if (detail === 'summary') {
    delete result.effectiveMacros;
    delete result.macroSources;
  }
  if (names) {
    result.macroConflicts = (context.macroConflicts || []).filter((item) => wanted.has(item.name));
  }
  if (detail === 'summary') {
    const argumentsCount = context.compileCommand && Array.isArray(context.compileCommand.arguments)
      ? context.compileCommand.arguments.length : 0;
    result.compileCommand = context.compileCommand ? {
      directory: context.compileCommand.directory,
      argumentCount: argumentsCount
    } : null;
    result.targetFlags = compactFlags(context.targetFlags);
    result.fileFlags = compactFlags(context.fileFlags);
    result.summary = {
      detail: 'summary',
      effectiveMacroCount: totalMacros,
      selectedMacroCount: names ? result.selectedMacros.length : 0,
      compileArgumentCount: argumentsCount
    };
  }
  return detail === 'full' ? paginateFileContext(result, args) : result;
}

/** 汇总预处理结果里的未知宏并生成使用提示，返回未知宏和提示数组。扩展宿主和测试线程调用。 */
function preprocessorHints(explained) {
  const names = [];
  const seen = new Set();
  for (const segment of (explained && explained.segments) || []) {
    for (const name of segment.unknownMacros || []) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  const hints = names.length ? [
    '未知宏 ' + names.join('、') + ' 不在当前宏表，相关分支保持 unknown，不会按 0 处理；可核对机型或 Target，或用 file_context 查询宏来源。'
  ] : [];
  return { unknownMacros: names, hints: hints };
}

const SEVERITY_RANK = { error: 4, warning: 3, information: 2, hint: 1, unknown: 0 };

/** 返回诊断严重级别的排序数值。扩展宿主和测试线程调用。 */
function severityRank(value) {
  return Object.prototype.hasOwnProperty.call(SEVERITY_RANK, value) ? SEVERITY_RANK[value] : 0;
}

/** 统计一组诊断的各严重级别数量。扩展宿主和测试线程调用。 */
function countDiagnostics(list) {
  const out = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
  for (const item of list || []) {
    const key = item && item.severity === 'error' ? 'errors'
      : item && item.severity === 'warning' ? 'warnings'
        : item && item.severity === 'information' ? 'information'
          : item && item.severity === 'hint' ? 'hints' : 'unknown';
    out[key] += 1;
  }
  return out;
}

/** 取诊断消息第一行，返回去掉后续重复 note 的短文本。扩展宿主和测试线程调用。 */
function firstDiagnosticLine(value) {
  return String(value == null ? '' : value).split(/\r?\n/)[0].trim();
}

/** 去掉被其他诊断消息中的 note 重复表达的 information 项，返回去重后的诊断数组。扩展宿主和测试线程调用。 */
function dedupeDiagnosticNotes(diagnostics) {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  const norm = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const notes = new Set();
  for (const item of list) {
    for (const line of String(item && item.message || '').split(/\r?\n/)) {
      const m = line.match(/(?:^|:\s*)note:\s*(.+)$/i);
      if (m) notes.add(norm(m[1]));
    }
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (item && item.severity === 'information' && notes.has(norm(firstDiagnosticLine(item.message)))) continue;
    const key = [item && item.severity, item && item.line, item && item.column, item && item.code || '', norm(item && item.message)].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 按 detail、最低严重级别和数量限制整理 check_cpp 结果，返回紧凑诊断和完整计数。扩展宿主和测试线程调用。 */
function checkCppView(result, args, options) {
  const opts = options || {};
  const detail = detailArg(args, 'summary');
  const requestedMin = args && args.minSeverity != null ? String(args.minSeverity).trim().toLowerCase() : '';
  const minSeverity = requestedMin || (detail === 'summary' ? 'warning' : 'all');
  if (!['error', 'warning', 'information', 'hint', 'all'].includes(minSeverity)) {
    throw new Error('minSeverity 只能是 error、warning、information、hint 或 all');
  }
  let maxDiagnostics = args && args.maxDiagnostics != null ? Number(args.maxDiagnostics) : (detail === 'summary' ? 20 : 0);
  if (!Number.isInteger(maxDiagnostics) || (maxDiagnostics < 1 && maxDiagnostics !== 0)) {
    throw new Error('maxDiagnostics 必须是正整数');
  }
  const original = Array.isArray(result && result.diagnostics) ? result.diagnostics : [];
  const cleaned = dedupeDiagnosticNotes(original);
  const minimum = minSeverity === 'all' ? 0 : severityRank(minSeverity);
  const onlyNewKeys = opts.onlyNewKeys instanceof Set ? opts.onlyNewKeys : null;
  const filtered = cleaned.filter((item) => severityRank(item && item.severity) >= minimum
    && (!onlyNewKeys || onlyNewKeys.has(diagnosticEntryKey('file', result && result.file || '', item))));
  const selected = maxDiagnostics > 0 ? filtered.slice(0, maxDiagnostics) : filtered;
  const shown = detail === 'summary' ? selected.map(compactDiagnostic) : selected;
  return Object.assign({}, result, {
    detail: detail,
    diagnostics: shown,
    summary: countDiagnostics(cleaned),
    returnedSummary: countDiagnostics(shown),
    diagnosticsTruncated: filtered.length > shown.length,
    diagnosticsFilteredCount: filtered.length,
    duplicateNotesRemoved: original.length - cleaned.length,
    diagnosticsFilter: { minSeverity: minSeverity, maxDiagnostics: maxDiagnostics || null },
    showingOnlyNew: !!onlyNewKeys,
    delta: opts.delta || null
  });
}

/** 把绝对路径转换成工程根下的正斜杠相对路径，返回供 MCP 展示的文本。扩展宿主和测试线程调用。 */
function displayPath(root, file) {
  const path = require('path');
  const value = path.isAbsolute(String(file || '')) ? path.resolve(String(file || '')) : String(file || '');
  if (!root || !value) return String(file || '').replace(/\\/g, '/');
  const rel = path.relative(path.resolve(root), value).replace(/\\/g, '/');
  return rel || path.basename(value);
}

/** 从影响面完整结果提取用于增量的诊断键和简要条目。扩展宿主和测试线程调用。 */
function diagnosticKey(scope, file, item) {
  const norm = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return [scope, String(file || '').replace(/\\/g, '/').toLowerCase(),
    item && item.severity, item && item.code || '', norm(firstDiagnosticLine(item && item.message))].join('|');
}

/** 把一组诊断转换成稳定键和简要条目，忽略行号变化。扩展宿主和测试线程调用。 */
function diagnosticEntriesFromList(list, file, scope) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const message = firstDiagnosticLine(item && item.message);
    const key = diagnosticKey(scope, file, item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key: key, scope: scope, file: file || '', severity: item && item.severity || 'unknown',
      line: item && Number(item.line) || 0, code: item && item.code == null ? null : item.code, message: message });
  }
  return out;
}

/** 返回用于 check_cpp 过滤和增量比较的诊断稳定键。扩展宿主和测试线程调用。 */
function diagnosticEntryKey(scope, file, item) {
  return diagnosticKey(scope, file, item);
}

/** 从影响面完整结果提取用于增量的诊断键和简要条目。扩展宿主和测试线程调用。 */
function impactDiagnosticEntries(result) {
  const out = [];
  for (const unit of result && result.units || []) {
    for (const item of unit.diagnostics || []) {
      const entry = diagnosticEntriesFromList([item], unit.file, 'unit')[0];
      if (entry) out.push(entry);
    }
  }
  for (const item of result && result.headerDiagnostics || []) {
    const entry = diagnosticEntriesFromList([item], result.file || '', 'header')[0];
    if (entry) out.push(entry);
  }
  const unique = new Map();
  for (const item of out) if (!unique.has(item.key)) unique.set(item.key, item);
  return Array.from(unique.values());
}

/** 比较前后两次影响面诊断，返回新增、原有、消失数量及可按 detail 缩放的条目。扩展宿主和测试线程调用。 */
function diagnosticDeltaView(previous, current, args, root) {
  if (!Array.isArray(previous)) return { available: false, reason: 'no-baseline', current: (current || []).length };
  const detail = detailArg(args, 'summary');
  const oldMap = new Map(previous.map((item) => [item.key, item]));
  const newMap = new Map((current || []).map((item) => [item.key, item]));
  const added = (current || []).filter((item) => !oldMap.has(item.key));
  const resolved = previous.filter((item) => !newMap.has(item.key));
  const preexisting = (current || []).filter((item) => oldMap.has(item.key)).length;
  const limit = detail === 'summary' ? 10 : 0;
  const view = (item) => ({ file: displayPath(root, item.file), scope: item.scope, severity: item.severity,
    line: item.line, code: item.code, message: item.message });
  return {
    available: true,
    summary: { new: added.length, preexisting: preexisting, resolved: resolved.length, current: (current || []).length },
    new: (limit ? added.slice(0, limit) : added).map(view),
    resolved: (limit ? resolved.slice(0, limit) : resolved).map(view),
    truncated: limit > 0 && (added.length > limit || resolved.length > limit)
  };
}

/** 构造发现不完整或只发现模式下的下一次精确调用参数，返回 followup 或 null。扩展宿主和测试线程调用。 */
function makeImpactFollowup(root, file, uniqueUnits, args, state) {
  const checkDiagnostics = !(args && args.checkDiagnostics === false);
  const coverageComplete = !!(state && state.coverageComplete);
  const truncated = !!(state && state.truncated);
  const discoveryComplete = !!(state && state.discoveryComplete);
  if (checkDiagnostics && coverageComplete && !truncated) return null;
  const list = (uniqueUnits || []).slice(0, 256).map((item) => displayPath(root, item));
  const nextArgs = {
    file: displayPath(root, file),
    translationUnits: list,
    maxTranslationUnits: Math.max(1, Math.min(256, (uniqueUnits || []).length))
  };
  if (!checkDiagnostics) nextArgs.checkDiagnostics = true;
  const reason = !checkDiagnostics ? 'discovery-only'
    : (truncated ? 'truncated' : (!discoveryComplete ? 'unresolved-includes' : 'impact-incomplete'));
  const result = { reason: reason, nextArgs: nextArgs };
  if (!discoveryComplete) result.warning = '当前静态发现有未解析 include，显式列表可能仍不完整；建议先处理未解析项。';
  if ((uniqueUnits || []).length > 256) result.omittedTranslationUnits = uniqueUnits.length - 256;
  return result;
}

/** 把 compact 诊断转换成摘要字段，截断长说明但保留定位信息。扩展宿主和测试线程调用。 */
function compactDiagnostic(item) {
  return { severity: item && item.severity || 'unknown', line: item && item.line || 0,
    column: item && item.column || 0, code: item && item.code == null ? null : item.code,
    message: firstDiagnosticLine(item && item.message), source: item && item.source == null ? null : item.source };
}

/** 把影响面完整结果整理成摘要或完整视图，并附带缓存、差异和后续调用参数。扩展宿主和测试线程调用。 */
function impactView(result, args, options) {
  const detail = detailArg(args, 'summary');
  const opts = options || {};
  const root = opts.root;
  const base = Object.assign({}, result, {
    detail: detail,
    cached: !!opts.cached,
    delta: opts.delta || null,
    followup: opts.followup || null
  });
  if (detail === 'full' || result.state === 'discovery-only' && detail === 'full') return base;
  const coverageSource = result.coverage || {};
  const discovery = Object.assign({}, coverageSource.discovery || {});
  if (Array.isArray(discovery.translationUnits)) {
    discovery.translationUnitCount = discovery.translationUnits.length;
    delete discovery.translationUnits;
  }
  delete discovery.blockingUnresolved;
  if (discovery.ignoredUnresolved && Array.isArray(discovery.ignoredUnresolved.top)) {
    discovery.ignoredUnresolved = Object.assign({}, discovery.ignoredUnresolved, {
      top: discovery.ignoredUnresolved.top.slice(0, 5)
    });
  }
  if (result.state === 'discovery-only') {
    base.coverage = Object.assign({}, coverageSource, { discovery: discovery });
    base.units = (result.units || []).map((item) => ({ file: displayPath(root, item.file) }));
    return base;
  }
  const includeWarnings = !!(args && args.includeWarnings);
  const minimum = includeWarnings ? severityRank('warning') : severityRank('error');
  let unitsWithWarnings = 0;
  const actionable = [];
  for (const unit of result.units || []) {
    if ((unit.diagnostics || []).some((item) => item && item.severity === 'warning')) unitsWithWarnings += 1;
    const diagnostics = (unit.diagnostics || []).filter((item) => item && severityRank(item.severity) >= minimum);
    if (diagnostics.length) actionable.push({ unit: unit, diagnostics: diagnostics, summary: countDiagnostics(diagnostics) });
  }
  actionable.sort((a, b) => b.summary.errors - a.summary.errors || b.summary.warnings - a.summary.warnings
    || displayPath(root, a.unit.file).localeCompare(displayPath(root, b.unit.file)));
  const unitLimit = 20;
  const diagnosticsPerUnit = 5;
  const units = actionable.slice(0, unitLimit).map((item) => {
    const diagnostics = item.diagnostics.slice(0, diagnosticsPerUnit).map(compactDiagnostic);
    return { file: displayPath(root, item.unit.file), verified: !!item.unit.verified, state: item.unit.state,
      summary: item.summary, diagnostics: diagnostics,
      diagnosticsTruncated: item.diagnostics.length > diagnostics.length };
  });
  const headerActionable = (result.headerDiagnostics || [])
    .filter((item) => item && severityRank(item.severity) >= minimum);
  const headerLimit = 20;
  const headerChecks = result.headerChecks || [];
  base.coverage = Object.assign({}, coverageSource, {
    discovery: discovery,
    omittedUnits: Math.max(0, Number(coverageSource.requestedUnits || 0) - Number(coverageSource.checkedUnits || 0))
  });
  base.units = units;
  base.headerDiagnostics = headerActionable.slice(0, headerLimit).map(compactDiagnostic);
  base.headerDiagnosticsTruncated = headerActionable.length > headerLimit;
  delete base.headerChecks;
  base.headerCheckSummary = {
    variants: headerChecks.length,
    confirmed: headerChecks.filter((item) => item && item.confirmed).length,
    truncated: !!result.headerVariantsTruncated
  };
  base.summary = {
    requestedUnits: Number(coverageSource.requestedUnits || 0),
    checkedUnits: Number(coverageSource.checkedUnits || 0),
    unitsWithErrors: actionable.filter((item) => item.summary.errors > 0).length,
    unitsWithWarnings: unitsWithWarnings,
    warningDetailsIncluded: includeWarnings,
    unitDetailsIncluded: units.length,
    unitDetailsOmitted: Math.max(0, actionable.length - units.length),
    headerDiagnostics: headerActionable.length
  };
  return base;
}

module.exports = {
  detailArg,
  macroNamesArg,
  codeContextView,
  fileContextView, paginateFileContext, cachedFileContextPage, fileContextPageCacheStatus,
  preprocessorHints,
  checkCppView,
  dedupeDiagnosticNotes,
  impactDiagnosticEntries,
  diagnosticEntriesFromList,
  diagnosticEntryKey,
  diagnosticDeltaView,
  makeImpactFollowup,
  impactView
};
