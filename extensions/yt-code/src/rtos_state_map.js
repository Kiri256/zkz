'use strict';

const fs = require('fs');
const path = require('path');
const { collectProjectFiles } = require('./macro_condition_scan');
const { bufferToText } = require('./encoding');
const { explainPreprocessor } = require('./preprocessor');

const CONTROL_WORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'do', 'return', 'sizeof', 'typeof',
  'ifdef', 'ifndef', 'elif', 'define', 'undef'
]);
const TYPE_WORDS = new Set([
  'auto', 'char', 'const', 'double', 'enum', 'extern', 'float', 'inline', 'int', 'long',
  'register', 'short', 'signed', 'static', 'struct', 'typedef', 'union', 'unsigned', 'void',
  'volatile', 'u8', 'u16', 'u32', 's8', 's16', 's32', 'bool', 'BOOL', 'TRUE', 'FALSE'
]);
const STATE_NAME_RE = /(flag|state|status|head|tail|queue|pending|request|result|ready|busy|start|run|active|index|count|handle|buffer|command|event|lock|mutex)/i;
const ISR_NAME_RE = /_(?:IRQ)?Handler$/;
const SYSTEM_HANDLERS = new Set([
  'NMI_Handler', 'HardFault_Handler', 'MemManage_Handler', 'BusFault_Handler',
  'UsageFault_Handler', 'DebugMon_Handler', 'SVC_Handler', 'PendSV_Handler', 'SysTick_Handler'
]);
const BLOCKING_APIS = [
  'vTaskDelay', 'vTaskDelayUntil', 'xTaskDelayUntil', 'vTaskSuspend', 'vTaskResume', 'vTaskDelete',
  'xQueueReceive', 'xQueuePeek', 'xQueueSend', 'xQueueSendToBack', 'xQueueSendToFront',
  'xQueueReceiveFromISR', 'xSemaphoreTake', 'xSemaphoreTakeRecursive', 'xSemaphoreGive',
  'xSemaphoreGiveRecursive', 'xTaskNotifyWait', 'ulTaskNotifyTake', 'xEventGroupWaitBits',
  'xEventGroupSetBits', 'taskENTER_CRITICAL', 'portENTER_CRITICAL', 'vTaskSuspendAll'
];
const BLOCKING_RE = new RegExp('\\b(' + BLOCKING_APIS.join('|') + ')\\s*\\(', 'g');

/** 把规范路径转成用于 Windows 大小写兼容比较的键。 */
function fileKey(file) {
  const resolved = path.resolve(String(file || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 返回中断入口分类：系统异常或外设中断。 */
function handlerKind(name) {
  return SYSTEM_HANDLERS.has(name) ? 'system' : 'peripheral';
}

/** 整理设置里的忽略状态列表，返回名称、原因和原始顺序。 */
function ignoredStateEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ name: item.trim(), reason: 'settings' });
    } else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
      out.push({ name: item.name.trim(), reason: String(item.reason || 'settings') });
    }
  }
  return out;
}

/** 按当前宏环境把确定未激活的预处理行替换为空格，保留行号和字符位置。 */
function filterInactiveLines(text, macros) {
  if (!macros) return text;
  const lines = String(text || '').split('\n');
  if (!lines.length) return '';
  const explained = explainPreprocessor(text, macros, {
    startLine: 1,
    endLine: lines.length
  });
  for (const segment of explained.segments) {
    if (segment.state !== 'inactive') continue;
    for (let line = segment.startLine; line <= segment.endLine; line++) {
      if (lines[line - 1] != null) lines[line - 1] = ' '.repeat(lines[line - 1].length);
    }
  }
  return lines.join('\n');
}

/** 找到源码每一行的起始位置，用于把字符偏移换算成一基行号。 */
function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 用二分查找把字符偏移换算成一基行号。 */
function lineAt(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= index) low = mid;
    else high = mid;
  }
  return low + 1;
}

/** 遮蔽注释、字符串和预处理行，同时保留原字符位置和换行。 */
function maskCode(text, keepStrings) {
  const src = String(text || '');
  const out = new Array(src.length);
  let state = 'code';
  let escaped = false;
  let lineStart = true;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (state === 'code') {
      if (ch === '\n') {
        out[i] = ch;
        lineStart = true;
        continue;
      }
      if (lineStart && ch !== ' ' && ch !== '\t' && ch !== '\r') {
        if (ch === '#') state = 'directive';
        else lineStart = false;
      }
      if (state === 'directive') {
        out[i] = ' ';
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        state = 'line-comment';
        i += 1;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        state = 'block-comment';
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        out[i] = keepStrings ? ch : ' ';
        state = ch === '"' ? 'string' : 'char';
        escaped = false;
        continue;
      }
      out[i] = ch;
      continue;
    }
    if (state === 'directive') {
      if (ch === '\n') {
        out[i] = ch;
        state = 'code';
        lineStart = true;
      } else {
        out[i] = ' ';
      }
      continue;
    }
    if (state === 'line-comment') {
      if (ch === '\n') {
        out[i] = ch;
        state = 'code';
        lineStart = true;
      } else {
        out[i] = ' ';
      }
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && src[i + 1] === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        state = 'code';
        i += 1;
      } else {
        out[i] = ch === '\n' ? ch : ' ';
      }
      continue;
    }
    if (state === 'string' || state === 'char') {
      const close = state === 'string' ? '"' : "'";
      if (ch === '\n') {
        out[i] = ch;
        state = 'code';
        lineStart = true;
        continue;
      }
      out[i] = keepStrings ? ch : ' ';
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === close) {
        state = 'code';
      }
    }
  }
  return out.join('');
}

/** 建立每个左花括号到配对右花括号的位置表。 */
function bracePairs(masked) {
  const pairs = new Map();
  const stack = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '{') stack.push(i);
    else if (masked[i] === '}' && stack.length) pairs.set(stack.pop(), i);
  }
  return pairs;
}

/** 解析当前文件中的函数定义范围，返回名称、行列和函数体文本。 */
function parseFunctions(source) {
  const text = source.text;
  const masked = maskCode(text, false);
  const starts = buildLineStarts(text);
  const pairs = bracePairs(masked);
  const re = /([A-Za-z_]\w*)\s*\(([^;{}]*)\)\s*\{/g;
  const candidates = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    const name = m[1];
    if (CONTROL_WORDS.has(name) || TYPE_WORDS.has(name)) continue;
    const bodyStart = m.index + m[0].lastIndexOf('{');
    const bodyEnd = pairs.get(bodyStart);
    if (bodyEnd == null) continue;
    candidates.push({
      name: name,
      file: source.relative,
      absFile: source.file,
      line: lineAt(starts, m.index),
      nameIndex: m.index,
      bodyStart: bodyStart,
      bodyEnd: bodyEnd,
      body: masked.slice(bodyStart + 1, bodyEnd),
      masked: masked,
      starts: starts
    });
  }
  candidates.sort((a, b) => a.bodyStart - b.bodyStart || b.bodyEnd - a.bodyEnd);
  const out = [];
  let outerEnd = -1;
  for (const item of candidates) {
    if (item.bodyStart < outerEnd) continue;
    const before = masked.slice(0, item.nameIndex);
    const sigStart = Math.max(before.lastIndexOf(';'), before.lastIndexOf('}')) + 1;
    item.signatureStart = sigStart;
    item.isStatic = /\bstatic\b/.test(masked.slice(sigStart, item.nameIndex));
    out.push(item);
    outerEnd = item.bodyEnd;
  }
  return out;
}

/** 从 xTaskCreate 和 xTaskCreateStatic 调用中提取任务入口、名称、栈和优先级。 */
function parseTaskCreates(source) {
  const masked = maskCode(source.text, true);
  const starts = buildLineStarts(source.text);
  const re = /\bxTaskCreate(?:Static)?\s*\(\s*([A-Za-z_]\w*)\s*,\s*"([^"]*)"\s*,\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\)/g;
  const out = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    out.push({
      function: m[1],
      name: m[2],
      stack: m[3].trim(),
      priority: m[5].trim(),
      file: source.relative,
      line: lineAt(starts, m.index)
    });
  }
  return out;
}

/** 按顶层逗号拆分声明段。 */
function splitDeclarators(text) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** 从一段变量声明中提取所有非函数指针变量名。 */
function declaratorNames(declaration) {
  let text = String(declaration || '').trim();
  if (!text || /^typedef\b/.test(text) || text.includes('(')) return [];
  const close = text.lastIndexOf('}');
  if (close >= 0) text = text.slice(close + 1).trim();
  if (!text) return [];
  const out = [];
  for (const part of splitDeclarators(text)) {
    const body = part.split('=')[0].split(':')[0];
    const names = body.match(/[A-Za-z_]\w*/g) || [];
    let picked = '';
    for (let i = names.length - 1; i >= 0; i--) {
      if (!TYPE_WORDS.has(names[i])) {
        picked = names[i];
        break;
      }
    }
    if (picked) out.push(picked);
  }
  return out;
}

/** 判断变量是否属于值得进入共享状态地图的可变状态。 */
function stateLike(name, declaration) {
  if (!name || CONTROL_WORDS.has(name) || TYPE_WORDS.has(name)) return false;
  const volatile = /\bvolatile\b/.test(declaration);
  if (volatile || /^e_/.test(name) || STATE_NAME_RE.test(name)) return true;
  return /\b(?:TaskHandle_t|QueueHandle_t|SemaphoreHandle_t)\b/.test(declaration);
}

/** 在文件顶层收集符合条件的全局变量和静态局部变量声明。 */
function collectDeclarations(source, functions) {
  const masked = maskCode(source.text, false);
  const starts = buildLineStarts(source.text);
  const chars = masked.split('');
  for (const fn of functions) {
    const end = Math.min(chars.length, fn.bodyEnd + 1);
    for (let i = fn.signatureStart; i < end; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  }
  const top = chars.join('');
  const out = [];
  let depth = 0;
  let start = 0;
  const addDeclaration = (chunk, chunkStart, scope, functionName) => {
    const declaration = String(chunk || '').trim();
    if (!declaration) return;
    if (/\bconst\b/.test(declaration) && !/\bvolatile\b/.test(declaration)) return;
    const isVolatile = /\bvolatile\b/.test(declaration);
    const isStatic = /\bstatic\b/.test(declaration);
    const isExtern = /\bextern\b/.test(declaration);
    for (const name of declaratorNames(declaration)) {
      if (!stateLike(name, declaration)) continue;
      const localIndex = chunk.indexOf(name);
      out.push({
        name: name,
        file: source.relative,
        line: lineAt(starts, chunkStart + Math.max(0, localIndex)),
        volatile: isVolatile,
        static: isStatic,
        extern: isExtern,
        scope: scope,
        function: functionName || null,
        declaration: declaration.replace(/\s+/g, ' ').slice(0, 240)
      });
    }
  };
  for (let i = 0; i < top.length; i++) {
    const ch = top[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      addDeclaration(top.slice(start, i), start, 'file', null);
      start = i + 1;
    }
  }
  for (const fn of functions) {
    const re = /\bstatic\b([^;]+);/g;
    let m;
    while ((m = re.exec(fn.body)) !== null) {
      addDeclaration('static ' + m[1], fn.bodyStart + 1 + m.index, 'block', fn.name);
    }
  }
  return out;
}

/** 收集函数体内直接调用的已知工程函数名。 */
function calledNames(body, knownNames) {
  const out = new Set();
  const re = /([A-Za-z_]\w*)\s*\(/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    if (!CONTROL_WORDS.has(m[1]) && knownNames.has(m[1])) out.add(m[1]);
  }
  return out;
}

/** 返回函数内成对的临界区、中断屏蔽和互斥量覆盖区间。 */
function collectGuards(body) {
  const guardNames = [
    'taskENTER_CRITICAL', 'taskEXIT_CRITICAL', 'portENTER_CRITICAL', 'portEXIT_CRITICAL',
    'DISABLE_INT', 'ENABLE_INT', '__disable_irq', '__enable_irq',
    'vTaskSuspendAll', 'xTaskResumeAll',
    'xSemaphoreTakeRecursive', 'xSemaphoreGiveRecursive',
    'xSemaphoreTake', 'xSemaphoreGive'
  ];
  const re = new RegExp('\\b(' + guardNames.join('|') + ')\\s*\\(([^)]*)\\)', 'g');
  const interrupts = {
    taskENTER_CRITICAL: ['taskEXIT_CRITICAL', 'interrupt', 'interrupt:critical', 'critical:taskENTER_CRITICAL'],
    portENTER_CRITICAL: ['portEXIT_CRITICAL', 'interrupt', 'interrupt:critical', 'critical:portENTER_CRITICAL'],
    DISABLE_INT: ['ENABLE_INT', 'interrupt', 'interrupt:critical', 'critical:DISABLE_INT'],
    __disable_irq: ['__enable_irq', 'interrupt', 'interrupt:irq', '__disable_irq'],
    vTaskSuspendAll: ['xTaskResumeAll', 'scheduler', 'scheduler:vTaskSuspendAll', 'scheduler:vTaskSuspendAll']
  };
  const mutexTakes = new Set(['xSemaphoreTake', 'xSemaphoreTakeRecursive']);
  const mutexGives = new Set(['xSemaphoreGive', 'xSemaphoreGiveRecursive']);
  const stack = [];
  const intervals = [];
  let m;
  while ((m = re.exec(body)) !== null) {
    const name = m[1];
    if (interrupts[name]) {
      const spec = interrupts[name];
      stack.push({
        close: spec[0], kind: spec[1], key: spec[2], label: spec[3],
        start: m.index, unmatched: true
      });
      continue;
    }
    if (mutexTakes.has(name) || mutexGives.has(name)) {
      const target = String(m[2] || '').split(',')[0].trim();
      if (!/^[A-Za-z_]\w*$/.test(target)) continue;
      if (mutexTakes.has(name)) {
        stack.push({
          close: null, kind: 'mutex', key: 'mutex:' + target, label: 'mutex:' + target,
          start: m.index, unmatched: true
        });
        continue;
      }
      for (let i = stack.length - 1; i >= 0; i--) {
        const open = stack[i];
        if (open.kind === 'mutex' && open.key === 'mutex:' + target) {
          stack.splice(i, 1);
          intervals.push({
            start: open.start,
            end: m.index + m[0].length,
            kind: open.kind,
            key: open.key,
            label: open.label,
            unmatched: false
          });
          break;
        }
      }
      continue;
    }
    for (let i = stack.length - 1; i >= 0; i--) {
      const open = stack[i];
      if (open.close === name) {
        stack.splice(i, 1);
        intervals.push({
          start: open.start,
          end: m.index + m[0].length,
          kind: open.kind,
          key: open.key,
          label: open.label,
          unmatched: false
        });
        break;
      }
    }
  }
  for (const open of stack) {
    intervals.push({
      start: open.start,
      end: body.length,
      kind: open.kind,
      key: open.key,
      label: open.label,
      unmatched: true
    });
  }
  return intervals.sort((a, b) => a.start - b.start);
}

/** 返回覆盖指定函数体偏移的保护区列表。 */
function guardsAt(intervals, position) {
  return intervals.filter((item) => item.start <= position && position < item.end);
}

/** 根据标识符前后的语法线索判断一次访问是读取、写入还是读写。 */
function classifyAccess(body, start, end) {
  const before = body.slice(Math.max(0, start - 8), start);
  if (/(?:\+\+|--)\s*$/.test(before)) return 'readwrite';
  let i = end;
  while (i < body.length) {
    const rest = body.slice(i);
    const member = rest.match(/^\s*(?:->|\.)\s*[A-Za-z_]\w*/);
    if (member) {
      i += member[0].length;
      continue;
    }
    const index = rest.match(/^\s*\[[^\]]*\]/);
    if (index) {
      i += index[0].length;
      continue;
    }
    break;
  }
  const after = body.slice(i, i + 16);
  if (/^\s*(?:\+\+|--)/.test(after)) return 'readwrite';
  const assign = after.match(/^\s*([+\-*/%&|^]?=)(?!=)/);
  if (!assign) return 'read';
  return assign[1] === '=' ? 'write' : 'readwrite';
}

/** 把声明的变量合并成按名称索引的共享状态记录。 */
function buildStates(declarations) {
  const states = new Map();
  for (const item of declarations) {
    let key = 'global:' + item.name;
    let linkage = 'external';
    if (item.scope === 'block') {
      key = 'block:' + item.file + ':' + item.function + ':' + item.name;
      linkage = 'block-static';
    } else if (item.static) {
      key = 'static:' + item.file + ':' + item.name;
      linkage = 'static';
    }
    if (!states.has(key)) {
      states.set(key, {
        id: key,
        name: item.name,
        linkage: linkage,
        volatile: !!item.volatile,
        declarations: []
      });
    }
    const state = states.get(key);
    state.volatile = state.volatile || !!item.volatile;
    if (!state.declarations.some((d) => d.file === item.file && d.line === item.line)) {
      state.declarations.push({
        file: item.file,
        line: item.line,
        scope: item.scope,
        function: item.function,
        static: !!item.static,
        volatile: !!item.volatile,
        declaration: item.declaration
      });
    }
  }
  return states;
}

/** 按函数调用图计算每个函数可能到达的任务和中断上下文。 */
function assignOwners(functions, tasks, stateConfig) {
  const byName = new Map();
  const externalByName = new Map();
  const staticByFile = new Map();
  for (let i = 0; i < functions.length; i++) {
    const name = functions[i].name;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(i);
    if (functions[i].isStatic) {
      const key = functions[i].file + '\0' + name;
      if (!staticByFile.has(key)) staticByFile.set(key, []);
      staticByFile.get(key).push(i);
    } else {
      if (!externalByName.has(name)) externalByName.set(name, []);
      externalByName.get(name).push(i);
    }
  }
  const resolve = (name, file) => {
    const local = staticByFile.get(file + '\0' + name);
    if (local && local.length) return local;
    const external = externalByName.get(name);
    if (external && external.length) return external;
    const all = byName.get(name) || [];
    return all.length === 1 ? all : [];
  };
  const known = new Set(byName.keys());
  const outgoing = functions.map((fn) => {
    const names = calledNames(fn.body, known);
    const ids = [];
    for (const name of names) for (const id of resolve(name, fn.file)) ids.push(id);
    return ids;
  });
  const owners = functions.map(() => ({ tasks: new Set(), isrs: new Set() }));
  const walk = (roots, field, label) => {
    const queue = roots.slice();
    const seen = new Set();
    while (queue.length) {
      const id = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      owners[id][field].add(label);
      for (const next of outgoing[id] || []) queue.push(next);
    }
  };
  const unresolvedTasks = [];
  for (const task of tasks) {
    const ids = resolve(task.function, task.file);
    if (!ids.length) unresolvedTasks.push(task.name + ':' + task.function);
    walk(ids, 'tasks', task.name);
  }
  const isrRoots = [];
  for (let i = 0; i < functions.length; i++) {
    if (!ISR_NAME_RE.test(functions[i].name)) continue;
    isrRoots.push(i);
    walk([i], 'isrs', functions[i].name);
  }
  const callbacks = stateConfig && stateConfig.callbackOwners;
  const unresolvedCallbacks = [];
  const addCallbacks = (spec, field) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return;
    for (const owner of Object.keys(spec)) {
      const names = Array.isArray(spec[owner]) ? spec[owner] : [];
      for (const name of names) {
        const ids = byName.get(String(name || '')) || [];
        if (ids.length) walk(ids, field, String(owner));
        else unresolvedCallbacks.push(field + ':' + owner + ':' + name);
      }
    }
  };
  addCallbacks(callbacks && callbacks.tasks, 'tasks');
  addCallbacks(callbacks && callbacks.isrs, 'isrs');
  return {
    byName: byName,
    outgoing: outgoing,
    owners: owners,
    unresolvedTasks: unresolvedTasks,
    unresolvedCallbacks: unresolvedCallbacks,
    isrRoots: isrRoots
  };
}

/** 读取全部源码文本并生成任务、中断、共享状态访问和候选风险。 */
function analyzeRtosSources(sources, options) {
  const opts = options || {};
  const functions = [];
  const tasks = [];
  const declarations = [];
  for (const source of sources) {
    const parsed = parseFunctions(source);
    for (const fn of parsed) functions.push(fn);
    for (const task of parseTaskCreates(source)) tasks.push(task);
    for (const item of collectDeclarations(source, parsed)) declarations.push(item);
  }
  const states = buildStates(declarations);
  const graph = assignOwners(functions, tasks, opts.stateConfig);
  const ignoredEntries = ignoredStateEntries(opts.stateConfig && opts.stateConfig.ignoreStates);
  const ignoredByName = new Map(ignoredEntries.map((item) => [item.name, item]));
  const ignoredStates = ignoredEntries.map((item) => Object.assign({ matched: false }, item));
  for (const state of Array.from(states.values())) {
    if (!ignoredByName.has(state.name)) continue;
    states.delete(state.id);
    for (const item of ignoredStates) {
      if (item.name === state.name) item.matched = true;
    }
  }
  const accesses = new Map();
  const globalByName = new Map();
  const staticByFile = new Map();
  const staticByBlock = new Map();
  for (const state of states.values()) {
    accesses.set(state.id, []);
    if (state.linkage === 'external') {
      globalByName.set(state.name, state);
    } else if (state.linkage === 'block-static') {
      for (const declaration of state.declarations) {
        staticByBlock.set(declaration.file + '\0' + declaration.function + '\0' + state.name, state);
      }
    } else {
      for (const declaration of state.declarations) {
        staticByFile.set(declaration.file + '\0' + state.name, state);
      }
    }
  }
  const guardCache = functions.map((fn) => collectGuards(fn.body));
  for (let fi = 0; fi < functions.length; fi++) {
    const fn = functions[fi];
    const owners = graph.owners[fi];
    const guards = guardCache[fi];
    const re = /[A-Za-z_]\w*/g;
    let m;
    while ((m = re.exec(fn.body)) !== null) {
      const state = staticByBlock.get(fn.file + '\0' + fn.name + '\0' + m[0]) ||
        staticByFile.get(fn.file + '\0' + m[0]) || globalByName.get(m[0]);
      if (!state) continue;
      const prev = fn.body.slice(Math.max(0, m.index - 2), m.index);
      if (prev === '->' || (prev.length >= 1 && prev[prev.length - 1] === '.')) continue;
      const start = m.index;
      const end = start + m[0].length;
      const covering = guardsAt(guards, start).map((item) => ({
        kind: item.kind,
        key: item.key,
        label: item.label,
        unmatched: item.unmatched
      }));
      accesses.get(state.id).push({
        file: fn.file,
        function: fn.name,
        line: lineAt(fn.starts, fn.bodyStart + 1 + start),
        kind: classifyAccess(fn.body, start, end),
        owners: {
          tasks: Array.from(owners.tasks).sort(),
          isrs: Array.from(owners.isrs).sort()
        },
        guards: covering
      });
    }
  }
  const risks = [];
  for (let fi = 0; fi < functions.length; fi++) {
    const fn = functions[fi];
    const owners = graph.owners[fi];
    if (!owners.isrs.size) continue;
    BLOCKING_RE.lastIndex = 0;
    let m;
    while ((m = BLOCKING_RE.exec(fn.body)) !== null) {
      const directIsr = ISR_NAME_RE.test(fn.name);
      risks.push({
        code: 'isr-blocking-api',
        severity: directIsr ? 'high' : 'medium',
        confidence: directIsr ? 'high' : 'medium',
        state: null,
        function: fn.name,
        file: fn.file,
        line: lineAt(fn.starts, fn.bodyStart + 1 + m.index),
        api: m[1],
        isrs: Array.from(owners.isrs).sort(),
        message: '中断可达路径调用了可能阻塞或等待调度器的 FreeRTOS API: ' + m[1]
      });
    }
  }
  const stateViews = [];
  for (const state of states.values()) {
    const list = accesses.get(state.id) || [];
    const tasksSeen = new Set();
    const isrsSeen = new Set();
    for (const item of list) {
      for (const name of item.owners.tasks) tasksSeen.add(name);
      for (const name of item.owners.isrs) isrsSeen.add(name);
    }
    const taskNames = Array.from(tasksSeen).sort();
    const isrNames = Array.from(isrsSeen).sort();
    const stateRisks = [];
    if (taskNames.length && isrNames.length) {
      const unguarded = list.filter((item) => item.owners.tasks.length &&
        !item.guards.some((guard) => guard.kind === 'interrupt'));
      if (unguarded.length) {
        const isrWrites = list.some((item) => item.owners.isrs.length &&
          (item.kind === 'write' || item.kind === 'readwrite'));
        const taskWrites = list.some((item) => item.owners.tasks.length &&
          (item.kind === 'write' || item.kind === 'readwrite'));
        if (isrWrites && taskWrites && /timer/i.test(state.name)) {
          stateRisks.push({
            code: 'expected-timer-counter',
            severity: 'low',
            pattern: 'timer-counter',
            message: '中断累计、任务清零或重置的计时器模式；仅需确认没有其他任务共享同一计时器'
          });
        } else {
          stateRisks.push({
            code: 'isr-task-shared-state',
            severity: isrWrites && taskWrites ? 'high' : 'medium',
            message: isrWrites && taskWrites ?
              '任务和中断路径都会修改同一状态，任务侧存在未屏蔽中断的访问点' :
              '任务和中断路径访问同一状态，其中一方写入且任务侧存在未屏蔽中断的访问点'
          });
        }
      }
    } else if (taskNames.length >= 2 && list.some((item) =>
      (item.kind === 'write' || item.kind === 'readwrite') && item.owners.tasks.length)) {
      const taskAccesses = list.filter((item) => item.owners.tasks.length);
      const guardSets = taskAccesses.map((item) => new Set(item.guards.map((guard) => guard.key)));
      let common = guardSets.length ? new Set(guardSets[0]) : new Set();
      for (let i = 1; i < guardSets.length; i++) {
        for (const key of Array.from(common)) {
          if (!guardSets[i].has(key)) common.delete(key);
        }
      }
      const unprotected = taskAccesses.filter((item) =>
        item.owners.tasks.length && !item.guards.some((guard) => guard.kind !== 'scheduler'));
      if (!common.size && unprotected.length) {
        stateRisks.push({
          code: 'unprotected-shared-state',
          severity: state.volatile ? 'high' : 'medium',
          message: '多个任务访问并修改该状态，存在未受互斥量或临界区保护的访问点'
        });
      } else if (!common.size) {
        stateRisks.push({
          code: 'non-common-guard',
          severity: 'medium',
          message: '多个任务访问该状态，但各访问点没有共用的互斥量或临界区'
        });
      }
    }
    for (const risk of stateRisks) {
      risks.push(Object.assign({
        stateId: state.id,
        state: state.name,
        confidence: 'heuristic',
        owners: { tasks: taskNames, isrs: isrNames }
      }, risk));
    }
    const rank = stateRisks.reduce((value, risk) => Math.max(value,
      risk.severity === 'high' ? 3 : (risk.severity === 'medium' ? 2 : 1)), 0);
    stateViews.push({
      id: state.id,
      name: state.name,
      linkage: state.linkage,
      volatile: state.volatile,
      declarations: state.declarations,
      owners: { tasks: taskNames, isrs: isrNames },
      accesses: list,
      risks: stateRisks,
      _rank: rank
    });
  }
  stateViews.sort((a, b) => b._rank - a._rank || b.accesses.length - a.accesses.length ||
    a.name.localeCompare(b.name));
  return {
    functions: functions,
    tasks: tasks,
    isrs: functions.filter((fn) => ISR_NAME_RE.test(fn.name)).map((fn) => ({
      name: fn.name, kind: handlerKind(fn.name), file: fn.file, line: fn.line
    })),
    states: stateViews,
    risks: risks,
    ignoredStates: ignoredStates,
    graph: graph
  };
}

/** 读取 FreeRTOSConfig.h 中与任务、中断优先级相关的配置文本。 */
function readRtosConfig(files, root) {
  const wanted = [
    'configUSE_PREEMPTION', 'configTICK_RATE_HZ', 'configMAX_PRIORITIES',
    'configLIBRARY_MAX_SYSCALL_INTERRUPT_PRIORITY', 'configMAX_SYSCALL_INTERRUPT_PRIORITY',
    'configKERNEL_INTERRUPT_PRIORITY', 'configUSE_TIME_SLICING'
  ];
  const out = [];
  for (const file of files) {
    if (path.basename(file).toLowerCase() !== 'freertosconfig.h') continue;
    let text = '';
    try { text = bufferToText(fs.readFileSync(file)); } catch (_) { continue; }
    const macros = {};
    for (const name of wanted) {
      const m = text.match(new RegExp('^\\s*#\\s*define\\s+' + name + '\\s+([^\\r\\n/]+)', 'm'));
      if (m) macros[name] = m[1].trim();
    }
    out.push({
      file: path.relative(root, file).replace(/\\/g, '/'),
      macros: macros
    });
  }
  return out;
}

/** 扫描工程源码并生成 FreeRTOS 共享状态与中断安全静态地图。 */
function buildRtosStateMap(root, options) {
  const opts = options || {};
  const baseRoot = path.resolve(root);
  const files = collectProjectFiles(baseRoot, {
    scanTops: opts.scanTops,
    libraryDirs: opts.libraryDirs,
    modules: opts.modules
  });
  const unitKeys = Array.isArray(opts.unitFiles) && opts.unitFiles.length ?
    new Set(opts.unitFiles.map(fileKey)) : null;
  const sources = [];
  const errors = [];
  for (const file of files) {
    if (unitKeys && /\.(c|cc|cpp|cxx)$/i.test(file) && !unitKeys.has(fileKey(file))) continue;
    try {
      const original = bufferToText(fs.readFileSync(file));
      sources.push({
        file: file,
        relative: path.relative(baseRoot, file).replace(/\\/g, '/'),
        text: filterInactiveLines(original, opts.macros)
      });
    } catch (e) {
      errors.push({ file: path.relative(baseRoot, file).replace(/\\/g, '/'),
        error: String(e && e.message ? e.message : e) });
    }
  }
  const analysis = analyzeRtosSources(sources, opts);
  const query = String(opts.query || '').trim().toLowerCase();
  let states = analysis.states;
  if (query) {
    states = states.filter((state) => state.name.toLowerCase().includes(query) ||
      state.accesses.some((item) => item.function.toLowerCase().includes(query) ||
        item.file.toLowerCase().includes(query)));
  }
  const detail = opts.detail === 'full' ? 'full' : 'summary';
  const maxStates = Math.max(1, Math.min(200, Number(opts.maxStates) || 40));
  const maxAccesses = detail === 'full' ? 200 : Math.max(1, Math.min(100, Number(opts.maxAccesses) || 20));
  let statesTruncated = false;
  let accessesTruncated = false;
  const views = states.slice(0, maxStates).map((state) => {
    const accessScore = (item) => item.owners.isrs.length * 100 + item.owners.tasks.length * 20 +
      (item.kind === 'write' || item.kind === 'readwrite' ? 5 : 0) -
      (item.guards.some((guard) => guard.kind === 'interrupt' || guard.kind === 'mutex') ? 2 : 0);
    const ranked = state.accesses.slice().sort((a, b) =>
      accessScore(b) - accessScore(a) || a.file.localeCompare(b.file) || a.line - b.line);
    const sliced = ranked.slice(0, maxAccesses);
    if (state.accesses.length > sliced.length) accessesTruncated = true;
    return {
      id: state.id,
      name: state.name,
      linkage: state.linkage,
      volatile: state.volatile,
      declarations: state.declarations.slice(0, detail === 'full' ? 20 : 3),
      owners: state.owners,
      accessCount: state.accesses.length,
      accesses: sliced,
      accessesTruncated: state.accesses.length > sliced.length,
      risks: state.risks
    };
  });
  if (states.length > views.length) statesTruncated = true;
  const visibleIds = new Set(views.map((item) => item.id));
  const matchedStateIds = new Set(states.map((item) => item.id));
  const matchedRisks = analysis.risks.filter((risk) => !risk.stateId || matchedStateIds.has(risk.stateId));
  const risks = matchedRisks.filter((risk) => !risk.stateId || visibleIds.has(risk.stateId))
    .sort((a, b) => {
      const rank = (risk) => risk.severity === 'high' ? 3 : (risk.severity === 'medium' ? 2 : 1);
      return rank(b) - rank(a);
    });
  const summary = {
    files: sources.length,
    functions: analysis.functions.length,
    tasks: analysis.tasks.length,
    isrs: analysis.isrs.length,
    peripheralIsrs: analysis.isrs.filter((item) => item.kind === 'peripheral').length,
    systemHandlers: analysis.isrs.filter((item) => item.kind === 'system').length,
    states: states.length,
    returnedStates: views.length,
    riskyStates: states.filter((item) => item.risks.length).length,
    risks: matchedRisks.length,
    highRisks: matchedRisks.filter((item) => item.severity === 'high').length,
    lowRisks: matchedRisks.filter((item) => item.severity === 'low').length,
    returnedRisks: risks.length,
    unresolvedTasks: analysis.graph.unresolvedTasks.length,
    unresolvedCallbacks: analysis.graph.unresolvedCallbacks.length,
    ignoredStates: analysis.ignoredStates.filter((item) => item.matched).length,
    errors: errors.length
  };
  return {
    schema: 1,
    readOnly: true,
    root: baseRoot,
    detail: detail,
    query: query || null,
    tasks: analysis.tasks,
    isrs: analysis.isrs,
    ignoredStates: analysis.ignoredStates,
    rtosConfig: readRtosConfig(files, baseRoot),
    states: views,
    risks: risks,
    summary: summary,
    truncated: statesTruncated || accessesTruncated,
    limits: { maxStates: maxStates, maxAccesses: maxAccesses },
    errors: errors,
    limitations: [
      '任务入口只识别直接 xTaskCreate 和 xTaskCreateStatic 调用。',
      '中断入口只按以 _IRQHandler 或 _Handler 结尾的函数名识别，回调式中断需人工补充核对。',
      '函数调用关系由函数体文本近似建立，不包含函数指针、宏展开和汇编。',
      '临界区和互斥量按同一函数内成对调用区间推断，风险项属于待验证候选。',
      '共享写入只识别直接赋值和自增减，指针传出后的间接写入需要人工复核。'
    ]
  };
}

module.exports = {
  filterInactiveLines,
  handlerKind,
  ignoredStateEntries,
  maskCode,
  parseFunctions,
  parseTaskCreates,
  declaratorNames,
  collectDeclarations,
  collectGuards,
  classifyAccess,
  analyzeRtosSources,
  buildRtosStateMap
};
