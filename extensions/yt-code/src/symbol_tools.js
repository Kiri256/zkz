'use strict';

/** ?????????????? agent_tools ?????? clangd ??? */
function createSymbolTools(deps) {
  const { activeRoot, resolveFileArg, rootForFile, lineArg, clangdSettings, C_LIKE_RE } = deps;
  const path = require('path');
  const { buildCodeContext, readSource } = require('./code_context');
  const { buildVariantContext } = require('./variant_context');
  const { compileArguments } = require('./compile_commands');
  const { runClangdNavigation } = require('./clangd_check');
  const { parseDiffChangedLines, functionsForChangedLines, affectedFiles: symbolAffectedFiles } = require('./symbol_impact');

async function symbolContextTool(args) {
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能查询 C/C++ 源文件或头文件');
  const root = rootForFile(file);
  const source = readSource(file);
  if (!source.exists) throw new Error('文件不存在: ' + file);
  const line = lineArg(args && args.line, 'line');
  const column = args && args.column != null ? lineArg(args.column, 'column') : 1;
  const lineCount = source.text.split(/\r?\n/).length;
  if (line > lineCount) throw new Error('line 超出文件行数 ' + lineCount);
  const validActions = ['definition', 'references', 'callHierarchy', 'headers'];
  let actions = args && args.actions != null ? args.actions : validActions;
  if (!Array.isArray(actions)) throw new Error('actions 必须是字符串数组');
  actions = Array.from(new Set(actions.map((item) => String(item || '').trim())))
    .filter((item) => validActions.includes(item));
  if (!actions.length) actions = validActions.slice();
  const context = buildCodeContext(root);
  const variantOpts = { flavor: args && args.flavor, target: args && args.target };
  const variant = buildVariantContext(root, file, variantOpts);
  const entry = variant.entry || {
    file: file, directory: variant.mdk,
    arguments: compileArguments(variant.targetFlags, variant.mdk)
  };
  const settings = clangdSettings(root);
  try {
    const nav = await runClangdNavigation({
      root: root, file: file, text: source.text, line: line, column: column,
      actions: actions, command: settings.command, clangdArgs: settings.args,
      fallbackFlags: settings.fallbackFlags, compileCommands: [entry],
      timeoutMs: args && args.timeoutMs
    });
    return {
      schema: 1,
      readOnly: true,
      verified: true,
      state: 'complete',
      revision: context.revision,
      file: file,
      position: { line: line, column: column },
      configuration: {
        flavor: variant.flavor, target: variant.target, project: variant.projectFile,
        virtual: variant.virtual, fileCoverage: variant.fileCoverage
      },
      actions: actions,
      results: nav.results,
      clangd: { command: nav.command, state: nav.state, confirmed: nav.confirmed }
    };
  } catch (e) {
    return {
      schema: 1, readOnly: true, verified: false, state: 'clangd-unavailable',
      revision: context.revision, file: file, position: { line: line, column: column },
      actions: actions, error: String(e && e.message ? e.message : e)
    };
  }
}

/** 解码 Git quotePath 使用的双引号和八进制路径，返回普通文件路径。 */
function unquoteGitPath(raw) {
  if (!(raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const text = raw.slice(1, -1);
  const bytes = [];
  const escapes = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '\\': 92, '"': 34 };
  for (let i = 0; i < text.length;) {
    if (text[i] !== '\\') {
      const char = String.fromCodePoint(text.codePointAt(i));
      bytes.push.apply(bytes, Buffer.from(char, 'utf8'));
      i += char.length;
      continue;
    }
    const next = text[i + 1] || '';
    const octal = next >= '0' && next <= '7' ? text.slice(i + 1).match(/^[0-7]{1,3}/)[0] : '';
    if (octal) {
      bytes.push(parseInt(octal, 8));
      i += 1 + octal.length;
    } else {
      bytes.push(Object.prototype.hasOwnProperty.call(escapes, next) ? escapes[next] : next.charCodeAt(0));
      i += next ? 2 : 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** 从调用方提供的统一 diff 提取改动文件和新文件行号，不执行 Git。 */
function unifiedDiffChanges(root, diffText, maxFiles) {
  const out = [];
  const blocks = String(diffText || '').split(/(?=^diff --git )/m).filter((item) => item.trim());
  for (const block of blocks) {
    const plus = block.match(/^\+\+\+\s+(.+)$/m);
    if (!plus) continue;
    let raw = plus[1].trim().split('\t')[0];
    raw = unquoteGitPath(raw);
    if (raw === '/dev/null') continue;
    raw = raw.replace(/^b\//, '').replace(/\\/g, '/');
    const abs = path.resolve(root, raw);
    const rel = path.relative(path.resolve(root), abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel) || !C_LIKE_RE.test(rel)) continue;
    const source = readSource(abs);
    if (!source.exists) continue;
    const lines = parseDiffChangedLines(block, source.text.split(/\r?\n/).length);
    if (lines.length) out.push({ file: abs, relative: rel, lines: lines });
    if (out.length >= maxFiles) break;
  }
  return out;
}

/** 把显式 changes 参数整理成文件绝对路径和去重行号，返回矩阵输入。 */
function explicitBranchChanges(root, changes) {
  const out = [];
  for (const item of changes || []) {
    if (!item || !item.file) throw new Error('changes 每项都需要 file');
    const abs = path.resolve(root, String(item.file));
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) throw new Error('文件不在当前工程内: ' + item.file);
    const source = readSource(abs);
    if (!source.exists) throw new Error('文件不存在: ' + item.file);
    const lineCount = source.text.split(/\r?\n/).length;
    const lines = [];
    for (const value of item.lines || []) {
      const line = Number(value);
      if (!Number.isInteger(line) || line < 1 || line > lineCount) {
        throw new Error('非法行号 ' + value + ': ' + item.file);
      }
      lines.push(line);
    }
    for (const range of item.ranges || []) {
      const start = Number(range && range.startLine);
      const end = Number(range && range.endLine);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lineCount) {
        throw new Error('非法行范围: ' + item.file);
      }
      for (let line = start; line <= end; line++) lines.push(line);
    }
    if (!lines.length && !(item.lines && item.lines.length) && !(item.ranges && item.ranges.length)) {
      for (let line = 1; line <= lineCount; line++) lines.push(line);
    }
    out.push({ file: abs, relative: rel, lines: Array.from(new Set(lines)).sort((a, b) => a - b) });
  }
  return out;
}

/** 取得调用方提供的改动集，优先 changes，其次统一 diff；不读取 Git 工作区。 */
function explicitImpactChanges(root, args, limit) {
  const input = args || {};
  const maxFiles = Math.max(1, Math.min(100, Number(limit) || 6));
  if (Array.isArray(input.changes) && input.changes.length) {
    return explicitBranchChanges(root, input.changes).slice(0, maxFiles);
  }
  if (typeof input.diff === 'string' && input.diff.trim()) {
    return unifiedDiffChanges(root, input.diff, maxFiles);
  }
  throw new Error('changes 或 diff 不能为空；yt-code 不读取 Git 工作区');
}

/** 根据显式改动行定位变化函数，并用 clangd 查询引用、调用者和受影响文件。扩展宿主调用。 */
async function symbolImpactTool(args) {
  const root = activeRoot();
  const opts = { flavor: args && args.flavor, target: args && args.target };
  const maxFiles = Math.max(1, Math.min(20, Number(args && args.maxFiles) || 6));
  const maxFunctions = Math.max(1, Math.min(32, Number(args && args.maxFunctions) || 8));
  const changed = explicitImpactChanges(root, args, maxFiles);
  const settings = clangdSettings(root);
  const functions = [];
  const errors = [];
  let truncated = false;
  for (const fileInfo of changed) {
    let variant;
    try { variant = buildVariantContext(root, fileInfo.file, opts); }
    catch (e) { errors.push({ file: fileInfo.relative, error: String(e && e.message ? e.message : e) }); continue; }
    const entry = variant.entry || {
      file: fileInfo.file, directory: variant.mdk,
      arguments: compileArguments(variant.targetFlags, variant.mdk)
    };
    let symbolsNav;
    try {
      symbolsNav = await runClangdNavigation({
        root: root, file: fileInfo.file, text: readSource(fileInfo.file).text,
        line: 1, column: 1, actions: ['symbols'], command: settings.command,
        clangdArgs: settings.args, fallbackFlags: settings.fallbackFlags,
        compileCommands: [entry], timeoutMs: args && args.timeoutMs
      });
    } catch (e) {
      errors.push({ file: fileInfo.relative, error: String(e && e.message ? e.message : e) });
      continue;
    }
    const matched = functionsForChangedLines(
      symbolsNav.results && symbolsNav.results.symbols && symbolsNav.results.symbols.items || [],
      fileInfo.lines
    );
    if (functions.length + matched.length > maxFunctions) truncated = true;
    for (const item of matched.slice(0, Math.max(0, maxFunctions - functions.length))) {
      try {
        const nav = await runClangdNavigation({
          root: root, file: fileInfo.file, text: readSource(fileInfo.file).text,
          line: item.symbol.selectionLine || item.symbol.line,
          column: item.symbol.selectionColumn || item.symbol.column,
          actions: ['definition', 'references', 'callHierarchy'], command: settings.command,
          clangdArgs: settings.args, fallbackFlags: settings.fallbackFlags,
          compileCommands: [entry], timeoutMs: args && args.timeoutMs
        });
        const result = nav.results || {};
        const references = (result.references && result.references.items || []).map((ref) => Object.assign({}, ref, {
          file: displayRelative(root, ref.file)
        }));
        const hierarchy = result.callHierarchy || {};
        const incoming = (hierarchy.incoming || []).map((call) => Object.assign({}, call, {
          file: displayRelative(root, call.file)
        }));
        const outgoing = (hierarchy.outgoing || []).map((call) => Object.assign({}, call, {
          file: displayRelative(root, call.file)
        }));
        functions.push({
          file: fileInfo.relative, name: item.symbol.name, kind: item.symbol.kind,
          line: item.symbol.line, column: item.symbol.column, changedLines: item.changedLines,
          references: { count: references.length, items: references.slice(0, 100), truncated: references.length > 100 },
          callers: { incoming: incoming.slice(0, 100), outgoing: outgoing.slice(0, 100) },
          affectedFiles: symbolAffectedFiles(references, incoming, outgoing)
        });
      } catch (e) {
        errors.push({ file: fileInfo.relative, function: item.symbol.name,
          error: String(e && e.message ? e.message : e) });
      }
    }
  }
  const affected = new Set();
  for (const fn of functions) for (const file of fn.affectedFiles) affected.add(file);
  return {
    schema: 1,
    readOnly: true,
    root: root,
    changedFiles: changed.map((item) => ({ file: item.relative, changedLines: item.lines.length })),
    functions: functions,
    summary: {
      changedFiles: changed.length,
      functions: functions.length,
      affectedFiles: affected.size,
      errors: errors.length
    },
    affectedFiles: Array.from(affected).sort(),
    truncated: truncated,
    errors: errors
  };
}

/** 把绝对路径转成工程内相对路径，返回展示用文本。扩展宿主调用。 */
function displayRelative(root, file) {
  const abs = path.resolve(String(file || ''));
  const rel = path.relative(path.resolve(root), abs).replace(/\\/g, '/');
  return rel && !rel.startsWith('../') ? rel : String(file || '').replace(/\\/g, '/');
}

/** 模拟修改一个 yt_version 宏，扫描条件分支变化并返回影响文件和行。扩展宿主调用。 */

  return { symbolContextTool, unifiedDiffChanges, explicitImpactChanges, symbolImpactTool, displayRelative };
}

module.exports = { createSymbolTools };
