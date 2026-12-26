'use strict';
/**
 * yt_version.h 有效宏解析（纯 JS）。扩展内不再 spawn python。
 */
const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const { evalPpExpr, evalPpExprResult, takeDirective } = require('./pp_expr');

function vscodeApi() {
  try { return require('vscode'); } catch (_) { return null; }
}

function loadMacroKeys() {
  const fallback = [
    'MACHINE_VALUE', 'SCREEN_800_480', 'MALL_DOUBLE', 'MALL_MULTI',
    'MALL_EXPAND_AXIS', 'MALL_EXPAND_IO', 'CUSTOMER_SET', 'GROUP_MACHINE',
    'MLS_BLOW_SUCTION', 'MLS_610'
  ];
  try {
    const keys = require('./lists').loadWorkspaceLists().macroKeys;
    if (Array.isArray(keys) && keys.length) return keys.map(String);
  } catch (_) { /* ignore */ }
  return fallback;
}

function isTrackedMacro(name) {
  return loadMacroKeys().includes(name)
    || name.startsWith('MALL_')
    || name.startsWith('MLS_')
    || name.startsWith('MDJ_')
    || name.startsWith('MHX_');
}

const YT_VERSION_RELS = [
  path.join('core', 'core_common', 'yt_version.h'),
  path.join('User', 'common', 'yt_version.h'),
  path.join('core', 'yt_version.h')
];

const YT_VERSION_SEARCH_SKIP = new Set([
  '.git', '.yt', '.cache', '.vscode', '.cursor', '.codex', 'node_modules',
  'Libraries', 'RL-ARM', 'emWin', 'FreeRTOS', 'Modbus_zlg', 'FPU_DSP',
  'Flash', 'Obj', 'Listings', 'DebugConfig', 'Debug', 'Release'
].map((name) => name.toLowerCase()));
const YT_VERSION_SEARCH_DEPTH = 16;
const YT_VERSION_SEARCH_DIR_LIMIT = 5000;
const gYtVersionPathCache = new Map();

/** 递归搜索当前工程中的 yt_version.h，返回按路径深度和名称排序的候选文件。动态发现调用。 */
function searchYtVersionFiles(root) {
  if (!root) return [];
  const base = path.resolve(root);
  const found = [];
  const visited = new Set();
  let directoryCount = 0;
  const walk = (dir, depth, knownReal) => {
    if (depth > YT_VERSION_SEARCH_DEPTH || directoryCount >= YT_VERSION_SEARCH_DIR_LIMIT) return;
    let real = knownReal;
    if (!real) {
      try { real = fs.realpathSync(dir); } catch (_) { return; }
    }
    real = process.platform === 'win32' ? real.toLowerCase() : real;
    if (visited.has(real)) return;
    visited.add(real);
    directoryCount += 1;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(abs);
          isDir = stat.isDirectory();
          if (!isDir && stat.isFile() && entry.name.toLowerCase() === 'yt_version.h') found.push(abs);
        } catch (_) { continue; }
      } else if (entry.isFile() && entry.name.toLowerCase() === 'yt_version.h') {
        found.push(abs);
        continue;
      }
      if (!isDir || YT_VERSION_SEARCH_SKIP.has(entry.name.toLowerCase())) continue;
      walk(abs, depth + 1, '');
    }
  };
  walk(base, 0, '');
  return Array.from(new Set(found)).sort((left, right) => {
    const a = path.relative(base, left);
    const b = path.relative(base, right);
    const depthDiff = a.split(path.sep).length - b.split(path.sep).length;
    return depthDiff || a.localeCompare(b);
  });
}

function ytVersionCandidates(root) {
  if (!root) return [];
  const key = path.resolve(root);
  const cached = gYtVersionPathCache.get(key);
  if (cached && fs.existsSync(cached)) return [cached];
  const out = [];
  for (let i = 0; i < YT_VERSION_RELS.length; i++) {
    const p = path.join(root, YT_VERSION_RELS[i]);
    if (fs.existsSync(p)) out.push(p);
  }
  return out.length ? out : searchYtVersionFiles(root);
}

function findYtVersion(root) {
  const all = ytVersionCandidates(root);
  if (all.length) {
    gYtVersionPathCache.set(path.resolve(root), all[0]);
    if (gYtVersionPathCache.size > 16) gYtVersionPathCache.delete(gYtVersionPathCache.keys().next().value);
    return all[0];
  }
  const key = path.resolve(root);
  const cached = gYtVersionPathCache.get(key);
  if (cached && fs.existsSync(cached)) return cached;
  gYtVersionPathCache.delete(key);
  return null;
}

function isYtVersionPath(root, fsPath) {
  if (!root || !fsPath) return false;
  const rel = path.relative(root, fsPath);
  if (!rel || rel.startsWith('..')) return false;
  return path.basename(rel).toLowerCase() === 'yt_version.h';
}

function findClangdConfig(root) {
  if (!root) return null;
  const p = path.join(root, '.clangd');
  return fs.existsSync(p) ? p : null;
}

/** 按出现顺序取出 CompileFlags.Add 的 -D/-U，不依赖 YAML 库。 */
function parseClangdCompileOps(text) {
  const ops = [];
  let inCompile = false;
  let inAdd = false;
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    if (/^\s*---\s*$/.test(raw)) {
      inCompile = false;
      inAdd = false;
      continue;
    }
    if (/^CompileFlags\s*:/.test(raw)) {
      inCompile = true;
      inAdd = false;
      continue;
    }
    if (!inCompile) continue;
    if (/^\S/.test(raw)) {
      inCompile = false;
      inAdd = false;
      continue;
    }
    if (/^\s+Add\s*:/.test(raw)) {
      inAdd = true;
      continue;
    }
    if (/^\s+\w[\w]*\s*:/.test(raw) && !/^\s+-\s/.test(raw)) {
      inAdd = false;
      continue;
    }
    if (!inAdd) continue;
    const m = raw.match(/^\s+-\s+(.+)$/);
    if (!m) continue;
    const flag = stripYamlFlag(m[1].trim());
    if (!flag) continue;
    if (flag.startsWith('-D')) {
      const body = flag.slice(2);
      if (!body) continue;
      const eq = body.indexOf('=');
      ops.push({ kind: 'define', name: eq < 0 ? body : body.slice(0, eq), value: eq < 0 ? '' : body.slice(eq + 1) });
    } else if (flag.startsWith('-U')) {
      const name = flag.slice(2).trim();
      if (name) ops.push({ kind: 'undefine', name: name, value: null });
    }
  }
  return ops;
}

/**
 * CompileFlags.Add 里的 -D/-U 最终值。
 * @param {string} text
 * @returns {Object<string,string>}
 */
function parseClangdCompileDefines(text) {
  /** @type {Object<string,string>} */
  const macros = {};
  const ops = parseClangdCompileOps(text);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind === 'define') macros[ops[i].name] = ops[i].value;
    else delete macros[ops[i].name];
  }
  return macros;
}

/** 去掉 YAML 行尾注释和一层引号。`#` 只有在引号外且前面是空白时才算注释。 */
function stripYamlFlag(flag) {
  let out = '';
  let q = '';
  for (let i = 0; i < flag.length; i++) {
    const c = flag[i];
    if (q) {
      out += c;
      if (c === q) q = '';
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      out += c;
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(flag[i - 1]))) break;
    out += c;
  }
  out = out.trim();
  if ((out.startsWith('"') && out.endsWith('"')) || (out.startsWith("'") && out.endsWith("'"))) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function findOpenDoc(filePath) {
  try {
    const vscode = vscodeApi();
    if (!vscode || !vscode.workspace || !filePath) return null;
    const want = path.resolve(filePath);
    const active = vscode.window && vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
    if (active && active.uri && active.uri.scheme === 'file' && path.resolve(active.uri.fsPath) === want) return active;
    const docs = vscode.workspace.textDocuments || [];
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i];
      if (d.uri && d.uri.scheme === 'file' && path.resolve(d.uri.fsPath) === want) return d;
    }
  } catch (_) { /* ignore */ }
  return null;
}

function fileStatKey(filePath) {
  try {
    const st = fs.statSync(filePath);
    return filePath + '|' + st.mtimeMs + '|' + st.size;
  } catch (_) {
    return filePath + '|missing';
  }
}

function getClangdText(filePath) {
  const doc = findOpenDoc(filePath);
  if (doc) return doc.getText();
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return '';
  }
}

/**
 * 全量宏表：.clangd -D 先入，再走 yt_version.h。保留表达式宏，不过白名单。
 * @param {string} text
 * @param {Object<string,string>} [initialMacros]
 * @returns {{ macros: Object<string,string>, locs: Object<string,number> }}
 */
function parseFullMacroTable(text, initialMacros) {
  /** @type {Object<string,string>} */
  const macros = Object.assign({}, initialMacros || {});
  /** @type {Object<string,number>} */
  const locs = {};
  /** @type {{ active: boolean, seenTrue: boolean }[]} */
  const stack = [];
  const effectiveActive = () => stack.every((f) => f.active);

  const lines = String(text || '').split(/\r?\n/);
  const comment = { inBlock: false };
  let li = 0;
  while (li < lines.length) {
    let line = lines[li];
    const startLi = li;
    while (/\\\s*$/.test(line) && li + 1 < lines.length) {
      li += 1;
      line = line.replace(/\\\s*$/, '') + lines[li];
    }
    const body = takeDirective(line, comment).body;
    if (!body) {
      li += 1;
      continue;
    }

    if (/^if\b/.test(body) && !/^ifdef\b/.test(body) && !/^ifndef\b/.test(body)) {
      const expr = body.replace(/^if\b/, '').trim();
      const parent = effectiveActive();
      if (!parent) {
        stack.push({ active: false, seenTrue: false, bad: false });
      } else {
        const r = evalPpExprResult(expr, macros);
        // 解析失败不能当成假，否则 #else 会吃进不该生效的宏
        stack.push(r.ok
          ? { active: r.value, seenTrue: r.value, bad: false }
          : { active: false, seenTrue: false, bad: true });
      }
      li += 1;
      continue;
    }
    if (/^ifdef\b/.test(body)) {
      const name = body.replace(/^ifdef\b/, '').trim().split(/\s+/)[0];
      const parent = effectiveActive();
      const val = parent && (name in macros);
      stack.push({ active: !!val, seenTrue: !!val, bad: false });
      li += 1;
      continue;
    }
    if (/^ifndef\b/.test(body)) {
      const name = body.replace(/^ifndef\b/, '').trim().split(/\s+/)[0];
      const parent = effectiveActive();
      const val = parent && !(name in macros);
      stack.push({ active: !!val, seenTrue: !!val, bad: false });
      li += 1;
      continue;
    }
    if (/^elif\b/.test(body)) {
      if (stack.length) {
        const top = stack[stack.length - 1];
        const parent = stack.slice(0, -1).every((f) => f.active);
        if (!parent || top.seenTrue || top.bad) {
          top.active = false;
        } else {
          const expr = body.replace(/^elif\b/, '').trim();
          const r = evalPpExprResult(expr, macros);
          if (!r.ok) {
            top.active = false;
            top.bad = true;
          } else {
            top.active = r.value;
            if (r.value) top.seenTrue = true;
          }
        }
      }
      li += 1;
      continue;
    }
    if (/^else\b/.test(body)) {
      if (stack.length) {
        const top = stack[stack.length - 1];
        const parent = stack.slice(0, -1).every((f) => f.active);
        top.active = parent && !top.seenTrue && !top.bad;
        if (top.active) top.seenTrue = true;
      }
      li += 1;
      continue;
    }
    if (/^endif\b/.test(body)) {
      if (stack.length) stack.pop();
      li += 1;
      continue;
    }
    if (!effectiveActive()) {
      li += 1;
      continue;
    }
    if (/^undef\b/.test(body)) {
      const name = body.replace(/^undef\b/, '').trim().split(/\s+/)[0];
      if (name) {
        delete macros[name];
        delete locs[name];
      }
      li += 1;
      continue;
    }
    // function-like: #define FOO(x) ...
    if (/^define\s+[A-Za-z_]\w*\(/.test(body)) {
      li += 1;
      continue;
    }
    const dm = body.match(/^define\s+([A-Za-z_]\w*)(?:\s+(.*))?$/);
    if (!dm) {
      li += 1;
      continue;
    }
    const name = dm[1];
    let val = (dm[2] || '').trim();
    val = val.replace(/\/\*.*?\*\//g, ' ');
    val = val.replace(/\/\/.*$/, '').trim();
    if (val.startsWith('//')) val = '';
    macros[name] = val;
    locs[name] = startLi + 1;
    li += 1;
  }
  return { macros, locs };
}

function macroTextHash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h) ^ text.charCodeAt(i);
  return 'h:' + (h >>> 0) + ':' + text.length;
}

function getYtVersionText(filePath) {
  const doc = findOpenDoc(filePath);
  if (doc) return doc.getText();
  // 按内容探测编码，避免当 UTF-8 读坏 GBK 文件
  const { bufferToText } = require('./encoding');
  return bufferToText(fs.readFileSync(filePath));
}

function inferWorkspaceRoot(filePath) {
  const { findProjectRoot } = loadShared('project_root');
  try {
    const vscode = vscodeApi();
    const folders = (vscode && vscode.workspace && vscode.workspace.workspaceFolders) || [];
    if (folders.length) {
      const found = findProjectRoot(folders.map(function (f) { return f.uri.fsPath; }), filePath || '');
      if (found) return found;
    }
  } catch (_) { /* ignore */ }
  if (!filePath) return '';
  return findProjectRoot([filePath], filePath);
}

/**
 * 宏表唯一 root：与 native、keil 同一套认根。单槽缓存只在换根时换表。
 */
function resolveMacroRoot(filePath) {
  try {
    const pair = loadShared('pair').resolvePair(filePath || '');
    if (pair && pair.root) return pair.root;
  } catch (_) { /* 未打开工作区时再按文件向上找 */ }
  return inferWorkspaceRoot(filePath || '');
}

let gClangdCache = { key: '', macros: {} };

function clangdCacheKey(workspaceRoot) {
  const cfg = findClangdConfig(workspaceRoot);
  if (!cfg) return '';
  const doc = findOpenDoc(cfg);
  if (doc) return cfg + '|doc|' + doc.version;
  return fileStatKey(cfg);
}

function loadClangdLayer(workspaceRoot) {
  const key = clangdCacheKey(workspaceRoot);
  if (!key) return { macros: {}, stamp: '' };
  if (gClangdCache.key === key) return { macros: gClangdCache.macros, stamp: key };
  const cfg = findClangdConfig(workspaceRoot);
  const text = getClangdText(cfg);
  const macros = parseClangdCompileDefines(text);
  gClangdCache = { key: key, macros: macros };
  return { macros: macros, stamp: key };
}

function isMacroEnvReady(macros) {
  if (!macros || typeof macros !== 'object') return false;
  if (!('MACHINE_VALUE' in macros)) return false;
  return ('MLS' in macros) || ('MDJ' in macros) || ('MHX' in macros);
}

function emptyMacroTable() {
  return { key: '', macros: {}, locs: {}, origins: {}, ready: false, filePath: '' };
}

/** 单槽缓存。调用方共用 resolveMacroRoot 后，root 不再来回变、缓存不再抖动。
 * @type {{ key: string, macros: Object<string,string>, locs: Object<string,number>, ready: boolean, filePath: string }}
 */
let gTableCache = emptyMacroTable();

function invalidateMacroTable() {
  gTableCache = emptyMacroTable();
  gClangdCache = { key: '', macros: {} };
  gYtVersionPathCache.clear();
}

/**
 * 唯一宏表：.clangd -D + yt_version.h 全量。徽章与折叠共用。
 * @param {{ workspaceRoot?: string, text?: string, filePath?: string }} [opts]
 */
function loadMacroTable(opts) {
  opts = opts || {};
  const root = opts.workspaceRoot || resolveMacroRoot(opts.filePath || '');
  const ver = opts.filePath || (root ? findYtVersion(root) : null);
  if (!ver && opts.text == null) {
    gTableCache = emptyMacroTable();
    return gTableCache;
  }
  const clangdKey = clangdCacheKey(root);
  let text = null;
  let textKey;
  if (opts.text != null) {
    text = String(opts.text);
    textKey = 'text:' + macroTextHash(text);
  } else if (ver) {
    const doc = findOpenDoc(ver);
    textKey = doc ? ('doc:' + doc.version) : ('disk:' + fileStatKey(ver));
  } else {
    textKey = 'none';
  }
  const key = (ver || '') + '|' + textKey + '|' + clangdKey;
  if (gTableCache.key === key && gTableCache.ready) return gTableCache;
  if (text == null) text = ver ? getYtVersionText(ver) : '';
  const clangd = loadClangdLayer(root);
  const parsed = parseFullMacroTable(text, clangd.macros);
  const ready = isMacroEnvReady(parsed.macros);
  const clangdFile = findClangdConfig(root) || '';
  const origins = {};
  const names = Object.keys(parsed.macros);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (Object.prototype.hasOwnProperty.call(parsed.locs, name)) {
      origins[name] = { kind: 'yt_version', file: ver || '', line: parsed.locs[name] };
    } else if (Object.prototype.hasOwnProperty.call(clangd.macros, name)) {
      origins[name] = { kind: 'clangd', file: clangdFile, line: null };
    } else {
      origins[name] = { kind: 'initial', file: '', line: null };
    }
  }
  gTableCache = {
    key,
    macros: parsed.macros,
    locs: parsed.locs,
    origins: origins,
    ready,
    filePath: ver || ''
  };
  return gTableCache;
}

/**
 * 用指定编译参数作为初始宏，再应用 .clangd 和 yt_version.h；不写全局单槽缓存。
 * 用于虚拟机和目标分析。
 */
function loadVariantMacroTable(opts) {
  const options = opts || {};
  const root = options.workspaceRoot || resolveMacroRoot(options.filePath || '');
  const ver = root ? findYtVersion(root) : null;
  const text = options.text != null ? String(options.text) : (ver ? getYtVersionText(ver) : '');
  const clangdFile = root ? findClangdConfig(root) || '' : '';
  const ops = clangdFile ? parseClangdCompileOps(getClangdText(clangdFile)) : [];
  const macros = Object.assign({}, options.initialMacros || {});
  const origins = {};
  const initialOrigins = options.initialSources || {};
  for (const name of Object.keys(initialOrigins)) {
    if (Object.prototype.hasOwnProperty.call(macros, name)) origins[name] = Object.assign({}, initialOrigins[name]);
  }
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind === 'define') {
      macros[op.name] = op.value;
      origins[op.name] = { kind: 'clangd', file: clangdFile, line: null };
    } else {
      delete macros[op.name];
      delete origins[op.name];
    }
  }
  const parsed = parseFullMacroTable(text, macros);
  const finalOrigins = {};
  const names = Object.keys(parsed.macros);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (Object.prototype.hasOwnProperty.call(parsed.locs, name)) {
      finalOrigins[name] = { kind: 'yt_version', file: ver || '', line: parsed.locs[name] };
    } else if (origins[name]) {
      finalOrigins[name] = origins[name];
    } else {
      finalOrigins[name] = { kind: 'unknown', file: '', line: null };
    }
  }
  return {
    key: 'variant|' + macroTextHash(JSON.stringify(options.initialMacros || {})) + '|' + macroTextHash(text) +
      '|' + macroTextHash(JSON.stringify(ops)) + '|' + clangdFile,
    macros: parsed.macros,
    locs: parsed.locs,
    origins: finalOrigins,
    clangdOps: ops,
    clangdFile: clangdFile,
    ready: isMacroEnvReady(parsed.macros),
    filePath: ver || ''
  };
}

async function revealMacroInYtVersion(filePath, line1) {
  const vscode = vscodeApi();
  if (!vscode) throw new Error('vscode unavailable');
  const doc = await vscode.workspace.openTextDocument(filePath);
  const ed = await vscode.window.showTextDocument(doc, { preview: false });
  const line = Math.max(0, Math.min(doc.lineCount - 1, (line1 || 1) - 1));
  const range = doc.lineAt(line).range;
  ed.selection = new vscode.Selection(range.start, range.start);
  ed.revealRange(range, vscode.TextEditorRevealType.InCenter);
}

function macroIsShown(val) {
  if (val === '' || val == null) return true;
  const v = String(val).trim();
  if (v === '0' || v === '(0)') return false;
  return true;
}

function isCustomerShown(val) {
  if (val == null || val === '') return false;
  const v = String(val).trim();
  if (v === '0' || v === '(0)') return false;
  if (/^COMSTOM_0000$/i.test(v)) return false;
  return true;
}

function isGroupMachineShown(val) {
  if (val == null || val === '') return false;
  const v = String(val).trim();
  if (v === '0' || v === '(0)') return false;
  if (/^GROUP_MACHINE_0000$/i.test(v)) return false;
  return true;
}

function isMacroKeyShown(key, val) {
  if (key === 'CUSTOMER_SET') return isCustomerShown(val);
  if (key === 'GROUP_MACHINE') return isGroupMachineShown(val);
  return macroIsShown(val);
}

function machineLabel(macros) {
  const mv = macros.MACHINE_VALUE;
  if (mv === '0' || mv === 'MDJ') return 'MDJ';
  if (mv === '1' || mv === 'MLS') return 'MLS';
  if (mv === '2' || mv === 'MHX') return 'MHX';
  return mv != null ? String(mv) : '?';
}

function shortCustomerLabel(val) {
  const v = String(val).trim();
  if (/^COMSTOM_/i.test(v)) return v.replace(/^COMSTOM_/i, '');
  return v;
}

function shortGroupMachineLabel(val) {
  const v = String(val).trim();
  if (/^GROUP_MACHINE_/i.test(v)) return v.replace(/^GROUP_MACHINE_/i, '');
  return v;
}

function listedMacroNames(macros) {
  const src = macros || {};
  const keys = loadMacroKeys();
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    if (!isMacroKeyShown(k, src[k])) continue;
    out.push(k);
  }
  return out;
}

function formatMacroLines(macros) {
  return listedMacroNames(macros).map((k) => {
    const v = macros[k];
    return (v === '' || v == null) ? ('#define ' + k) : (k + '=' + v);
  });
}

function formatMacroBadge(macros) {
  const parts = [machineLabel(macros)];
  const listed = {};
  const names = listedMacroNames(macros);
  for (let i = 0; i < names.length; i++) listed[names[i]] = true;
  if (listed.SCREEN_800_480) parts.push('SCR=' + macros.SCREEN_800_480);
  if (listed.MALL_DOUBLE) parts.push('DBL=' + macros.MALL_DOUBLE);
  if (listed.MLS_BLOW_SUCTION) parts.push('BLOW=' + macros.MLS_BLOW_SUCTION);
  if (listed.CUSTOMER_SET) parts.push('CUST=' + shortCustomerLabel(macros.CUSTOMER_SET));
  if (listed.GROUP_MACHINE) parts.push('GRP=' + shortGroupMachineLabel(macros.GROUP_MACHINE));
  return parts.join(' | ');
}

module.exports = {
  findYtVersion,
  ytVersionCandidates,
  isYtVersionPath,
  findClangdConfig,
  resolveMacroRoot,
  parseClangdCompileDefines,
  parseClangdCompileOps,
  getClangdText,
  parseFullMacroTable,
  loadMacroTable,
  loadVariantMacroTable,
  invalidateMacroTable,
  isMacroEnvReady,
  evalPpExpr,
  getYtVersionText,
  revealMacroInYtVersion,
  isTrackedMacro,
  isMacroKeyShown,
  machineLabel,
  formatMacroLines,
  listedMacroNames,
  formatMacroBadge
};
