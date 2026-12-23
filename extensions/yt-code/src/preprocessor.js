'use strict';

const { evalPpExprResult, directiveOfLine } = require('./pp_expr');

/** 判断对象自身是否含有指定键。 */
function hasOwn(obj, name) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, name);
}

/** 判断宏是否已由扫描过程确定存在或已取消定义。 */
function isKnownMacro(name, known) {
  return !!(name && known && known.has(name));
}

/** 取出预处理表达式引用的宏名，不把 defined 和字符常量算进去。 */
function macroNamesInExpr(expr) {
  let e = String(expr || '');
  e = e.replace(/\/\*.*?\*\//g, ' ');
  e = e.replace(/\/\/.*$/, '').trim();
  e = e.replace(/'(?:\\.|[^'\\])*'/g, ' ');
  const names = [];
  const seen = new Set();
  const re = /[A-Za-z_]\w*/g;
  let m;
  while ((m = re.exec(e)) !== null) {
    if (m[0] === 'defined' || seen.has(m[0])) continue;
    seen.add(m[0]);
    names.push(m[0]);
  }
  return names;
}

/** 表达式中出现宏表没有决定的名字时返回真。 */
function ppExprHasUnknown(expr, known) {
  const names = macroNamesInExpr(expr);
  for (let i = 0; i < names.length; i++) {
    if (!isKnownMacro(names[i], known)) return true;
  }
  return false;
}

/** 祖先条件中，已知为假优先于未知。 */
function framesState(frames) {
  let unknown = false;
  let dead = false;
  for (const f of frames || []) {
    if (f.unknown) unknown = true;
    else if (!f.active) dead = true;
  }
  if (dead) return { live: false, unknown: false, dead: true };
  if (unknown) return { live: false, unknown: true, dead: false };
  return { live: true, unknown: false, dead: false };
}

/** 生成一个宏引用，区分已定义、确定未定义和未知。 */
function makeRef(name, env, known, origins) {
  if (!known.has(name)) return { name: name, defined: null, value: null, source: null };
  const defined = hasOwn(env, name);
  return {
    name: name,
    defined: defined,
    value: defined ? String(env[name] == null ? '' : env[name]) : null,
    source: defined && origins[name] ? origins[name] : null
  };
}

/** 为一组宏名生成引用快照。 */
function makeRefs(names, env, known, origins) {
  return (names || []).map((name) => makeRef(name, env, known, origins));
}

/** 合并当前和先前条件造成的未知宏，保留首次出现的项。 */
function uncertainRefs(refs, previous) {
  const out = (previous || []).map((r) => Object.assign({}, r));
  const seen = new Set(out.map((r) => r.name));
  for (let i = 0; i < (refs || []).length; i++) {
    if (refs[i].defined !== null || seen.has(refs[i].name)) continue;
    seen.add(refs[i].name);
    out.push(Object.assign({}, refs[i]));
  }
  return out;
}

/** 把内部条件帧转换成给 Agent 的稳定结果。 */
function armView(frame) {
  return {
    group: frame.groupId,
    kind: frame.kind,
    directiveLine: frame.dirLine + 1,
    startLine: frame.dirLine + 1,
    endLine: frame.endLine + 1,
    condition: frame.expression,
    state: frame.active ? 'true' : (frame.unknown ? 'unknown' : 'false'),
    conditionState: frame.conditionState,
    reason: frame.reason,
    macros: frame.refs || [],
    uncertainFrom: frame.uncertainRefs || []
  };
}

/**
 * 扫描整份源码，输出每个条件分支的范围和判定依据。行号从 0 开始。
 * @param {string} text
 * @param {Object<string,string>} macros
 * @param {{ sources?: Object<string,object> }} [opts]
 */
function analyzePreprocessor(text, macros, opts) {
  const env = Object.assign({}, macros || {});
  const known = new Set(Object.keys(env));
  const origins = Object.assign({}, (opts && opts.sources) || {});
  const stack = [];
  const out = [];
  let nextGroup = 1;

  const closeArm = (endLineExclusive) => {
    if (!stack.length) return;
    const top = stack[stack.length - 1];
    const end = endLineExclusive - 1;
    if (end >= top.dirLine) {
      top.endLine = end;
      out.push(Object.assign({}, top, {
        startLine: top.dirLine,
        refs: (top.refs || []).map((r) => Object.assign({}, r))
      }));
    }
  };

  const exprMeta = (expr) => {
    const names = macroNamesInExpr(expr);
    const refs = makeRefs(names, env, known, origins);
    if (ppExprHasUnknown(expr, known)) {
      return { unknown: true, value: false, unsupported: false, names: names, refs: refs };
    }
    const result = evalPpExprResult(expr, env);
    if (!result.ok) {
      return { unknown: true, value: false, unsupported: true, names: names, refs: refs };
    }
    return { unknown: false, value: !!result.value, unsupported: false, names: names, refs: refs };
  };

  const pushCond = (startLi, kind, meta, expression) => {
    const parent = framesState(stack);
    const groupId = nextGroup++;
    if (parent.dead) {
      stack.push({
        groupId: groupId, active: false, unknown: false, seenTrue: false, seenUnknown: false,
        dirLine: startLi, kind: kind, expression: expression, refs: meta.refs,
        uncertainRefs: [],
        conditionState: 'not-evaluated', reason: 'parent-inactive'
      });
      return;
    }
    if (meta.unknown) {
      stack.push({
        groupId: groupId, active: false, unknown: true, seenTrue: false, seenUnknown: true,
        dirLine: startLi, kind: kind, expression: expression, refs: meta.refs,
        uncertainRefs: uncertainRefs(meta.refs, []),
        conditionState: meta.unsupported ? 'unsupported' : 'unknown',
        reason: meta.unsupported ? 'condition-unsupported' : 'condition-unknown'
      });
      return;
    }
    if (parent.unknown) {
      stack.push({
        groupId: groupId, active: false, unknown: !!meta.value,
        seenTrue: !!meta.value, seenUnknown: !!meta.value,
        dirLine: startLi, kind: kind, expression: expression, refs: meta.refs,
        uncertainRefs: [],
        conditionState: meta.value ? 'true' : 'false',
        reason: meta.value ? 'parent-unknown' : 'condition-false'
      });
      return;
    }
    stack.push({
      groupId: groupId, active: !!meta.value, unknown: false,
      seenTrue: !!meta.value, seenUnknown: false,
      dirLine: startLi, kind: kind, expression: expression, refs: meta.refs,
      uncertainRefs: [],
      conditionState: meta.value ? 'true' : 'false',
      reason: meta.value ? 'condition-true' : 'condition-false'
    });
  };

  const replaceArm = (top, startLi, kind, expression, meta, active, unknown, reason) => {
    top.dirLine = startLi;
    top.kind = kind;
    top.expression = expression;
    top.refs = meta.refs;
    top.active = active;
    top.unknown = unknown;
    top.conditionState = expression == null ? (active ? 'true' : (unknown ? 'unknown' : 'false'))
      : (meta.unknown ? (meta.unsupported ? 'unsupported' : 'unknown') : (meta.value ? 'true' : 'false'));
    top.reason = reason;
  };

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
    const body = directiveOfLine(line, comment);
    if (!body) {
      li += 1;
      continue;
    }

    if (/^if\b/.test(body) && !/^ifdef\b/.test(body) && !/^ifndef\b/.test(body)) {
      const expr = body.replace(/^if\b/, '').trim();
      pushCond(startLi, 'if', exprMeta(expr), expr);
      li += 1;
      continue;
    }
    if (/^ifdef\b/.test(body)) {
      const name = body.replace(/^ifdef\b/, '').trim().split(/\s+/)[0];
      const seen = isKnownMacro(name, known);
      const meta = {
        unknown: !seen, value: seen && hasOwn(env, name), unsupported: false,
        names: [name], refs: makeRefs([name], env, known, origins)
      };
      pushCond(startLi, 'ifdef', meta, 'defined(' + name + ')');
      li += 1;
      continue;
    }
    if (/^ifndef\b/.test(body)) {
      const name = body.replace(/^ifndef\b/, '').trim().split(/\s+/)[0];
      const seen = isKnownMacro(name, known);
      const meta = {
        unknown: !seen, value: seen && !hasOwn(env, name), unsupported: false,
        names: [name], refs: makeRefs([name], env, known, origins)
      };
      pushCond(startLi, 'ifndef', meta, '!defined(' + name + ')');
      li += 1;
      continue;
    }
    if (/^elif\b/.test(body)) {
      closeArm(startLi);
      if (stack.length) {
        const top = stack[stack.length - 1];
        const parent = framesState(stack.slice(0, -1));
        const expr = body.replace(/^elif\b/, '').trim();
        const meta = exprMeta(expr);
        const priorSelected = top.seenTrue && !top.seenUnknown && !parent.unknown;
        if (parent.dead) {
          replaceArm(top, startLi, 'elif', expr, meta, false, false, 'parent-inactive');
          top.uncertainRefs = [];
          top.conditionState = 'not-evaluated';
        } else if (priorSelected) {
          replaceArm(top, startLi, 'elif', expr, meta, false, false, 'prior-branch-selected');
          top.uncertainRefs = [];
          top.conditionState = 'not-evaluated';
        } else if (meta.unknown) {
          top.seenUnknown = true;
          top.uncertainRefs = uncertainRefs(meta.refs, top.uncertainRefs);
          replaceArm(top, startLi, 'elif', expr, meta, false, true,
            meta.unsupported ? 'condition-unsupported' : 'condition-unknown');
        } else if (!meta.value) {
          top.uncertainRefs = [];
          replaceArm(top, startLi, 'elif', expr, meta, false, false, 'condition-false');
        } else if (parent.unknown || top.seenUnknown) {
          top.seenUnknown = true;
          replaceArm(top, startLi, 'elif', expr, meta, false, true,
            parent.unknown ? 'parent-unknown' : 'prior-condition-unknown');
        } else {
          top.seenTrue = true;
          top.uncertainRefs = [];
          replaceArm(top, startLi, 'elif', expr, meta, true, false, 'condition-true');
        }
      }
      li += 1;
      continue;
    }
    if (/^else\b/.test(body)) {
      closeArm(startLi);
      if (stack.length) {
        const top = stack[stack.length - 1];
        const parent = framesState(stack.slice(0, -1));
        const meta = { unknown: false, value: false, unsupported: false, names: [], refs: [] };
        if (parent.dead) {
          replaceArm(top, startLi, 'else', null, meta, false, false, 'parent-inactive');
          top.uncertainRefs = [];
          top.conditionState = 'not-evaluated';
        } else if (top.seenTrue && !top.seenUnknown && !parent.unknown) {
          replaceArm(top, startLi, 'else', null, meta, false, false, 'prior-branch-selected');
          top.uncertainRefs = [];
        } else if (parent.unknown || top.seenUnknown) {
          top.seenUnknown = true;
          replaceArm(top, startLi, 'else', null, meta, false, true,
            parent.unknown ? 'parent-unknown' : 'prior-condition-unknown');
        } else {
          top.seenTrue = true;
          top.uncertainRefs = [];
          replaceArm(top, startLi, 'else', null, meta, true, false, 'else-selected');
        }
      }
      li += 1;
      continue;
    }
    if (/^endif\b/.test(body)) {
      closeArm(startLi);
      if (stack.length) stack.pop();
      li += 1;
      continue;
    }

    const state = framesState(stack);
    const def = body.match(/^define\s+([A-Za-z_]\w*)(\()?/);
    if (def && (state.live || state.unknown)) {
      const name = def[1];
      if (state.unknown) {
        delete env[name];
        known.delete(name);
        delete origins[name];
      } else if (!def[2]) {
        let val = body.replace(/^define\s+[A-Za-z_]\w*/, '').trim();
        val = val.replace(/\/\*.*?\*\//g, ' ').replace(/\/\/.*$/, '').trim();
        env[name] = val;
        known.add(name);
        origins[name] = { kind: 'source', file: (opts && opts.filePath) || '', line: startLi + 1 };
      }
    }
    if ((state.live || state.unknown) && /^undef\b/.test(body)) {
      const name = body.replace(/^undef\b/, '').trim().split(/\s+/)[0];
      if (name) {
        delete env[name];
        delete origins[name];
        if (state.unknown) known.delete(name);
        else known.add(name);
      }
    }
    li += 1;
  }
  while (stack.length) {
    closeArm(lines.length);
    stack.pop();
  }
  return { branchCount: out.length, branches: out };
}

/** 折叠只用范围与真假，保持原来的输出形状。 */
/** 返回折叠需要的分支范围、真假和额外判定原因。 */
function collectPpBranches(text, macros) {
  return analyzePreprocessor(text, macros).branches.map((b) => ({
    startLine: b.dirLine,
    endLine: b.endLine,
    active: !!b.active,
    unknown: !!b.unknown,
    kind: b.kind,
    group: b.groupId,
    condition: b.expression,
    conditionState: b.conditionState,
    reason: b.reason,
    macros: b.refs
  }));
}

/** 找出覆盖指定零基行的全部条件分支，并按嵌套顺序排列。 */
function framesAtLine(branches, line0) {
  return branches.filter((b) => b.startLine <= line0 && line0 <= b.endLine)
    .sort((a, b) => a.groupId - b.groupId);
}

/** 计算一行的最终状态、条件帧和真正影响未知状态的宏。 */
function inspectLine(branches, line0) {
  const frames = framesAtLine(branches, line0).map(armView);
  let dead = false;
  let unknown = false;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].state === 'false') dead = true;
    else if (frames[i].state === 'unknown') unknown = true;
  }
  const state = dead ? 'inactive' : (unknown ? 'unknown' : 'active');
  const unknownMacros = [];
  const seen = new Set();
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].state !== 'unknown') continue;
    const refs = (frames[i].macros || []).concat(frames[i].uncertainFrom || []);
    for (let j = 0; j < refs.length; j++) {
      if (refs[j].defined === null && !seen.has(refs[j].name)) {
        seen.add(refs[j].name);
        unknownMacros.push(refs[j].name);
      }
    }
  }
  return { state: state, frames: frames, unknownMacros: unknownMacros };
}

/**
 * 一次解析整份源码，返回指定一基行号各自的 active / inactive / unknown 状态。
 * 扩展宿主和测试线程都调用。
 */
function preprocessorLineStates(text, macros, lineNumbers, opts) {
  const analysis = analyzePreprocessor(text, macros, opts);
  const list = Array.isArray(lineNumbers) ? lineNumbers : [];
  return list.map((line) => inspectLine(analysis.branches, Math.max(0, Number(line || 1) - 1)).state);
}

/** 解释请求范围内每一行的条件状态，并把相同状态合并成连续段。 */
function explainPreprocessor(text, macros, opts) {
  const options = opts || {};
  const analysis = analyzePreprocessor(text, macros, options);
  const lineCount = String(text || '').split(/\r?\n/).length;
  const start = Math.max(1, Math.min(lineCount, Number(options.startLine) || 1));
  const end = Math.max(start, Math.min(lineCount, Number(options.endLine) || start));
  const segments = [];
  let current = null;
  for (let line = start; line <= end; line++) {
    const result = inspectLine(analysis.branches, line - 1);
    const key = JSON.stringify(result);
    if (current && current.key === key) {
      current.segment.endLine = line;
      continue;
    }
    current = {
      key: key,
      segment: {
        startLine: line,
        endLine: line,
        state: result.state,
        frames: result.frames,
        unknownMacros: result.unknownMacros
      }
    };
    segments.push(current.segment);
  }
  const states = new Set(segments.map((s) => s.state));
  return {
    range: { startLine: start, endLine: end },
    state: states.size === 1 ? segments[0].state : 'mixed',
    segments: segments
  };
}

module.exports = {
  macroNamesInExpr,
  ppExprHasUnknown,
  collectPpBranches,
  analyzePreprocessor,
  explainPreprocessor,
  preprocessorLineStates
};
