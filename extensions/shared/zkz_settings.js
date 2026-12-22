'use strict';

const fs = require('fs');
const path = require('path');
const jsonc = require('./jsonc');

const DEFAULTS = {
  flavor: 'f429',
  native: {
    enabled: false,
    local: false,
    glob: '*.c,*.h',
    paths: [
      '.claude',
      '.codex',
      '.cursor',
      '.vscode/settings.json',
      'ai_dialog',
      'AGENTS.md',
      'CLAUDE.md'
    ]
  },
  keil: {
    uv4Path: 'D:/ruanjian/keil/UV4/UV4.exe',
    armccPath: '',
    gdbPath: 'D:/ruanjian/arm-gnu-toolchain/bin/arm-none-eabi-gdb.exe',
    packRoot: 'D:/ruanjian/Keil/Packs/Keil',
    speedKHz: 6000,
    debugSpeedKHz: 4000,
    buildTimeoutMs: 600000,
    debugWrites: {
      enabled: false,
      memoryRanges: []
    },
    patchGlobalJLinkDevices: false,
    h750: {
      jlinkPath: 'C:/Program Files (x86)/SEGGER/JLink/JLink.exe',
      jlinkGdbServerPath: 'C:/Program Files (x86)/SEGGER/JLink/JLinkGDBServerCL.exe',
      flmPath: 'D:/ruanjian/keil/ARM/Flash/STM32H750_W25Q32.FLM',
      device: 'STM32H750IB',
      svdFile: 'D:/ruanjian/Keil/Packs/Keil/STM32H7xx_DFP/3.1.0/CMSIS/SVD/STM32H750.svd',
      target: 'H750_N',
      qspiBase: '0x90000000',
      qspiSize: '0x00400000'
    },
    f429: {
      jlinkPath: 'C:/Program Files (x86)/SEGGER/JLink/JLink.exe',
      jlinkGdbServerPath: 'C:/Program Files (x86)/SEGGER/JLink/JLinkGDBServerCL.exe',
      device: 'STM32F429BI',
      svdFile: 'D:/ruanjian/Keil/Packs/Keil/STM32F4xx_DFP/2.14.0/CMSIS/SVD/STM32F429x.svd',
      target: 'Flash'
    }
  },
  code: {
    ifdefFold: {
      enabled: false,
      minLines: 2
    }
  },
  lists: {
    libraryDirNames: [
      'Libraries',
      'FreeRTOS',
      'Modbus_zlg',
      'FPU_DSP',
      'RL-ARM',
      'emWin',
      'fatfs',
      'USB'
    ],
    fffdSkipTop: [
      'libraries',
      'freertos',
      'emwin',
      'modbus_zlg',
      'fpu_dsp',
      'rl-arm',
      'fpga_motion',
      'project',
      '.git',
      'node_modules'
    ],
    fffdTextExtensions: [
      '.c',
      '.h',
      '.cpp',
      '.hpp',
      '.cc',
      '.hh',
      '.cxx',
      '.md',
      '.json',
      '.txt'
    ],
    scanTops: [
      'core',
      'application',
      'driver',
      'User',
      'emWin'
    ],
    macroKeys: [
      'MACHINE_VALUE',
      'SCREEN_800_480',
      'MALL_DOUBLE',
      'MALL_MULTI',
      'MALL_EXPAND_AXIS',
      'MALL_EXPAND_IO',
      'CUSTOMER_SET',
      'GROUP_MACHINE',
      'MLS_610',
      'MLS_510',
      'MALL_SCREEN',
      'SCREEN_MODEL'
    ]
  }
};

function settingsFile(root) {
  return path.join(root, '.zkz', 'settings.jsonc');
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

const settingsCache = new Map();
const SETTINGS_CACHE_LIMIT = 8;

// 按 JSONC 读设置。注释和尾逗号保留在值里，不参与结果。解析失败返回 null。扩展宿主调用。
function parseSettingsText(text) {
  const errors = [];
  let obj;
  try {
    obj = jsonc.parse(String(text || ''), errors, { allowTrailingComma: true });
  } catch (_) {
    return null;
  }
  if (errors.length) return null;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  return obj;
}

function jsonEqual(a, b) {
  return stableJson(a) === stableJson(b);
}

function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

// 同名键取最后一个，和解析结果一致。返回值节点；没有则 null。扩展宿主调用。
function findLastNode(root, parts) {
  let node = root;
  for (let s = 0; s < parts.length; s++) {
    const segment = parts[s];
    if (!node || node.type !== 'object' || !Array.isArray(node.children)) return null;
    let found = null;
    for (let i = 0; i < node.children.length; i++) {
      const prop = node.children[i];
      if (!prop || !Array.isArray(prop.children) || prop.children.length < 2) continue;
      if (prop.children[0] && prop.children[0].value === segment) found = prop.children[1];
    }
    if (!found) return null;
    node = found;
  }
  return node;
}

function valueAt(obj, parts) {
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

// 只改这一项。已有同名键时改最后一个，这样读到的值和写进去的一致。返回新文本。扩展宿主调用。
function setPath(text, parts, value) {
  const options = {
    formattingOptions: {
      insertSpaces: true,
      tabSize: 2,
      eol: text.indexOf('\r\n') >= 0 ? '\r\n' : '\n'
    }
  };
  let out = jsonc.applyEdits(text, jsonc.modify(text, parts, value, options));
  const errors = [];
  const parsed = jsonc.parse(out, errors, { allowTrailingComma: true });
  if (!errors.length && jsonEqual(valueAt(parsed, parts), value)) return out;
  const node = findLastNode(jsonc.parseTree(out, []), parts);
  if (!node) return out;
  return jsonc.applyEdits(out, [{
    offset: node.offset,
    length: node.length,
    content: JSON.stringify(value)
  }]);
}

// 缺的键补上，变了的值改掉。文件里多出来的键不动。返回新文本。扩展宿主调用。
function applyChanges(text, prev, next) {
  const changes = [];
  collectChanges(prev, next, [], changes);
  let out = text;
  for (let i = 0; i < changes.length; i++) out = setPath(out, changes[i].path, changes[i].value);
  return out;
}

function collectChanges(prev, next, parts, changes) {
  const nextObj = next && typeof next === 'object' && !Array.isArray(next);
  const prevObj = prev && typeof prev === 'object' && !Array.isArray(prev);
  if (nextObj) {
    if (!prevObj) {
      changes.push({ path: parts, value: next });
      return;
    }
    const keys = Object.keys(next);
    for (let i = 0; i < keys.length; i++) {
      collectChanges(prev[keys[i]], next[keys[i]], parts.concat(keys[i]), changes);
    }
    return;
  }
  if (!jsonEqual(prev, next)) changes.push({ path: parts, value: next });
}

function readState(root) {
  if (!root) return { obj: {}, broken: false };
  const file = settingsFile(root);
  try {
    const st = fs.statSync(file);
    const stamp = st.mtimeMs + '|' + st.ctimeMs + '|' + st.size;
    const hit = settingsCache.get(file);
    if (hit && hit.stamp === stamp) return hit;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = parseSettingsText(raw);
    const state = {
      stamp: stamp,
      obj: parsed || {},
      broken: !parsed,
      raw: raw
    };
    settingsCache.delete(file);
    settingsCache.set(file, state);
    if (settingsCache.size > SETTINGS_CACHE_LIMIT) settingsCache.delete(settingsCache.keys().next().value);
    return state;
  } catch (_) {
    settingsCache.delete(file);
    return { obj: {}, broken: false, raw: '' };
  }
}

function readSettings(root) {
  return readState(root).obj;
}

function load(root) {
  // Callers may modify the returned object before writing it back.
  return clone(readSettings(root));
}

// 把设置原文整段换上去。无返回值。扩展宿主调用。
function writeTextFile(file, text) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (_) { /* replace via rename */ }
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
  }
}

function write(root, obj) {
  const file = settingsFile(root);
  const prev = readState(root);
  settingsCache.delete(file);
  if (prev.broken) return;
  if (prev.raw && jsonEqual(prev.obj, obj)) return;
  const text = prev.raw ? applyChanges(prev.raw, prev.obj, obj) : JSON.stringify(obj, null, 2) + '\n';
  if (text === prev.raw) return;
  writeTextFile(file, text);
}

function advanceJsoncState(line, state) {
  const s = String(line || '');
  let i = 0;
  while (i < s.length) {
    const ch = s.charAt(i);
    if (state.inBlock) {
      if (ch === '*' && s.charAt(i + 1) === '/') {
        state.inBlock = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state.inStr) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') state.inStr = false;
      i += 1;
      continue;
    }
    if (ch === '"') { state.inStr = true; i += 1; continue; }
    if (ch === '/' && s.charAt(i + 1) === '/') return;
    if (ch === '/' && s.charAt(i + 1) === '*') { state.inBlock = true; i += 2; continue; }
    if (ch === '{') state.depth += 1;
    else if (ch === '}') state.depth -= 1;
    i += 1;
  }
}

function splitKeptLines(text) {
  const raw = String(text || '');
  const nl = raw.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  return { lines: raw.split(/\r?\n/), nl: nl };
}

function flavorLines(text) {
  const split = splitKeptLines(text);
  const lines = split.lines;
  const state = { depth: 0, inStr: false, inBlock: false };
  const hits = [];
  for (let n = 0; n < lines.length; n++) {
    const startDepth = state.depth;
    if (!state.inStr && !state.inBlock && startDepth === 1) {
      const m = lines[n].match(/^(\s*)(\/\/\s*)?"flavor"\s*:\s*"(f429|h750)"\s*,?\s*(?:\/\/.*)?$/);
      if (m) hits.push({ index: n, commented: !!m[2], value: m[3] });
    }
    advanceJsoncState(lines[n], state);
  }
  return { lines: lines, hits: hits, nl: split.nl };
}

function commentFlavorLine(line) {
  return String(line).replace(/^(\s*)/, '$1// ');
}

function uncommentFlavorLine(line) {
  return String(line).replace(/^(\s*)\/\/\s?/, '$1');
}

// 在顶层 flavor 的有效行和注释行之间对调。返回新文本和切换后的机型。扩展宿主调用。
function switchFlavorText(text) {
  const scanned = flavorLines(text);
  const lines = scanned.lines;
  const hits = scanned.hits;
  const nl = scanned.nl;
  const live = hits.filter((h) => !h.commented);
  const current = live.length ? live[live.length - 1].value : 'f429';
  const next = current === 'h750' ? 'f429' : 'h750';
  const commentedNext = hits.filter((h) => h.commented && h.value === next);
  if (commentedNext.length) {
    live.forEach((h) => { lines[h.index] = commentFlavorLine(lines[h.index]); });
    const back = commentedNext[commentedNext.length - 1];
    lines[back.index] = uncommentFlavorLine(lines[back.index]);
    return { text: lines.join(nl), flavor: next };
  }
  if (live.length) {
    const last = live[live.length - 1];
    live.forEach((h) => { lines[h.index] = commentFlavorLine(lines[h.index]); });
    lines.splice(last.index + 1, 0, '  "flavor": "' + next + '",');
    return { text: lines.join(nl), flavor: next };
  }
  const open = lines.findIndex((line) => line.indexOf('{') >= 0);
  if (open < 0) return { text: String(text || ''), flavor: current };
  lines.splice(open + 1, 0, '  "flavor": "' + next + '",');
  return { text: lines.join(nl), flavor: next };
}

// 把顶层机型改成 f429 或 h750。已经是目标时不改文件。返回当前机型。解析失败时抛错且不改文件。扩展宿主调用。
function selectFlavor(root, flavor) {
  const want = String(flavor || '').trim().toLowerCase();
  if (want !== 'f429' && want !== 'h750') throw new Error('机型只能是 F429 或 H750');
  if (!root) throw new Error('no repo root');
  const prev = readState(root);
  if (prev.broken) throw new Error('settings.jsonc 无法解析，没有改写');
  const current = String((prev.obj && prev.obj.flavor) || 'f429').toLowerCase();
  if (current === want) return current;
  return switchFlavor(root);
}

// 切换顶层机型，注释行留着。返回切换后的 f429 或 h750。解析失败时抛错且不改文件。扩展宿主调用。
function switchFlavor(root) {
  if (!root) throw new Error('no repo root');
  if (readState(root).broken) throw new Error('settings.jsonc 无法解析，没有改写');
  ensure(root);
  const prev = readState(root);
  if (prev.broken) throw new Error('settings.jsonc 无法解析，没有改写');
  const switched = switchFlavorText(prev.raw || '');
  const file = settingsFile(root);
  if (switched.text !== (prev.raw || '')) {
    settingsCache.delete(file);
    writeTextFile(file, switched.text);
  }
  return switched.flavor;
}

function mergeMissing(dst, src, prefix) {
  let changed = false;
  const here = prefix || '';
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const sv = src[k];
    if (sv && typeof sv === 'object' && !Array.isArray(sv)) {
      if (!dst[k] || typeof dst[k] !== 'object' || Array.isArray(dst[k])) {
        dst[k] = {};
        changed = true;
      }
      if (mergeMissing(dst[k], sv, here ? here + '.' + k : k)) changed = true;
    } else if (!Object.prototype.hasOwnProperty.call(dst, k)) {
      // 这两项缺着时由 zkz-native 沿用当前 Git 开关。新建文件也不写上默认的关。
      if (here === 'native' && (k === 'enabled' || k === 'local')) continue;
      dst[k] = sv;
      changed = true;
    }
  }
  return changed;
}

function ensure(root) {
  if (!root) return null;
  const state = readState(root);
  // 解析失败不覆盖原文件，避免把注释或手写内容写成默认 f429。
  if (state.broken) return clone(state.obj);
  const cur = clone(state.obj);
  const next = clone(cur);
  const existed = fs.existsSync(settingsFile(root));
  const changed = mergeMissing(next, DEFAULTS, '') || !existed;
  if (changed) write(root, next);
  return next;
}

function dig(obj, key) {
  if (!obj || !key) return undefined;
  const parts = String(key).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function put(obj, key, value) {
  const parts = String(key).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function missing(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

function get(root, section, key, fallback) {
  const all = readSettings(root);
  const sec = section ? all[section] : all;
  const v = dig(sec, key);
  return missing(v) ? fallback : (typeof v === 'object' ? clone(v) : v);
}

function getNumber(root, section, key, fallback) {
  const v = get(root, section, key, fallback);
  const n = Number(v);
  return isFinite(n) ? n : fallback;
}

function set(root, section, key, value) {
  if (!root) throw new Error('no repo root');
  if (readState(root).broken) throw new Error('settings.jsonc 无法解析，没有改写');
  const obj = ensure(root) || {};
  if (section) {
    if (!obj[section] || typeof obj[section] !== 'object' || Array.isArray(obj[section])) obj[section] = {};
    put(obj[section], key, value);
  } else {
    put(obj, key, value);
  }
  write(root, obj);
  return value;
}

module.exports = {
  DEFAULTS,
  settingsFile,
  load,
  ensure,
  get,
  getNumber,
  set,
  switchFlavor,
  switchFlavorText,
  selectFlavor
};
