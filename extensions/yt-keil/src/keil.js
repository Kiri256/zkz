'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const loadShared = require('./load_shared');
const { record: recordPerf, startTimer, elapsedMs } = loadShared('perf');
const { resolvePair } = loadShared('pair');
const { resolveKeilLayout } = require('./keil_layout');
const { isNativeInstalled } = loadShared('native_installed');
const { acquireProjectOperation } = loadShared('project_operation');
const {
  getJLinkFlashTool, jlinkGdbServerPath, invokeJLinkHexFlash,
  assertF429HexSkipsBoot, assertH750HexQspiOnly
} = require('./keil_flash');
const buildState = require('./build_state');

let iconv = null;
try { iconv = require('iconv-lite'); } catch (_) { iconv = null; }

function normalizeEmitText(msg) {
  const s = String(msg == null ? '' : msg);
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function decodeGbk(buf) {
  if (!buf || !buf.length) return '';
  if (iconv) {
    try { return iconv.decode(buf, 'gbk'); } catch (_) { /* fall */ }
  }
  return buf.toString('latin1');
}

function getUv4Path(root) {
  const cfg = require('./keil_config');
  const p = String(cfg.get(root, 'uv4Path', '') || '').trim().replace(/^["']|["']$/g, '');
  if (p && fs.existsSync(p)) return path.resolve(p);
  throw new Error('找不到 Keil UV4.exe，请在 .yt/settings.jsonc 设置 keil.uv4Path。');
}

/** 读取构建超时，未配置时为 10 分钟。 */
function buildTimeoutMs(root) {
  const n = Number(require('./keil_config').getNumber(root, 'buildTimeoutMs', 600000));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 600000;
}

/** 返回实际编译对应的输入快照；扩展宿主在编烧树同步完成后选用此基线。 */
function selectBuildInputSnapshot(native, beforeSync, afterSync) {
  return native && afterSync ? afterSync : beforeSync;
}

function resolveTarget(layout) {
  if (layout.flavor === 'h750') return layout.defaultTarget || 'H750_N';
  return layout.defaultTarget || '';
}

function keilNativeRootOf(projectDir) {
  const parts = path.resolve(projectDir).split(path.sep);
  const lower = parts.map((p) => p.toLowerCase());
  for (let i = 0; i < parts.length - 1; i++) {
    if (lower[i] === '.yt' && lower[i + 1] === 'keil-native') {
      return {
        workspace: parts.slice(0, i).join(path.sep),
        kn: parts.slice(0, i + 2).join(path.sep)
      };
    }
  }
  return null;
}

function stripKeilNative(text, projectDir) {
  const loc = keilNativeRootOf(projectDir);
  if (!loc || !text) return text;
  const pattern = loc.kn.split(/[\\/]/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]');
  return String(text).replace(new RegExp(pattern, 'gi'), loc.workspace);
}

function isAbsoluteLogPath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.charAt(0) === '\\' || p.charAt(0) === '/';
}

// 把日志里的 .\ 和 ..\ 换成绝对路径。目录名可以带括号。返回替换后的文本。扩展宿主调用。
function absLogText(text, projectDir) {
  if (!text || !projectDir) return text;
  let out = String(text).replace(/^(\s*)(.+)\((\d+)\):\s*(error|warning)\b(.*)$/gim, (m, indent, rel, line, severity, rest) => {
    const trimmed = String(rel || '').trim();
    if (!trimmed || isAbsoluteLogPath(trimmed)) return m;
    let abs = trimmed;
    try { abs = path.resolve(projectDir, trimmed); } catch (_) { return m; }
    return indent + abs + '(' + line + '): ' + severity + rest;
  });
  out = out.replace(/(?:\.\.[\\/]|\.[\\/])[^\s"'\r\n]+\.[A-Za-z0-9]+/g, (rel) => {
    try { return path.resolve(projectDir, rel); } catch (_) { return rel; }
  });
  return stripKeilNative(out, projectDir);
}

function throwIfCancelled(token) {
  if (token && token.isCancellationRequested) throw new Error('\u5df2\u53d6\u6d88');
}

function quietCancel() {
  const err = new Error('\u5df2\u53d6\u6d88');
  err.ytQuiet = true;
  throw err;
}

function report(progress, message) {
  if (progress && typeof progress.report === 'function') progress.report({ message: message });
}

// 编译通知要显示的阶段名。native 开启时先同步再编译。返回标题数组。扩展宿主调用。
function buildPhaseTitles(mode, nativeOn) {
  const compile = mode === 'rebuild' ? 'Keil 重新编译' : 'Keil 编译';
  return nativeOn ? ['同步编烧树', compile] : [compile];
}

// 单独弹一段通知。取消时停掉这次编译。返回该阶段的结果。扩展宿主调用。
function withPhase(title, token, cancel, fn) {
  const progressApi = vscode.window && vscode.window.withProgress;
  if (typeof progressApi !== 'function') return Promise.resolve(fn(null));
  return progressApi.call(vscode.window, {
    location: vscode.ProgressLocation.Notification,
    title: title,
    cancellable: true
  }, (progress, uiToken) => {
    let sub = null;
    if (uiToken && typeof uiToken.onCancellationRequested === 'function') {
      sub = uiToken.onCancellationRequested(() => { if (typeof cancel === 'function') cancel(); });
    }
    return Promise.resolve(fn(progress)).finally(() => {
      if (sub && typeof sub.dispose === 'function') sub.dispose();
    });
  });
}

/** 烧录前确认并显式停止当前调试会话，等待会话终止后再继续。扩展宿主线程调用。 */
async function confirmDebugDisconnect() {
  const session = vscode.debug && vscode.debug.activeDebugSession;
  if (!session) return;
  const pick = await vscode.window.showWarningMessage(
    '烧录会断开当前调试，继续？',
    '继续烧录',
    '稍后'
  );
  if (pick !== '继续烧录') quietCancel();
  await vscode.debug.stopDebugging(session);
  for (let i = 0; i < 100; i += 1) {
    if (vscode.debug.activeDebugSession !== session) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('停止当前调试会话超时，未开始烧录');
}

/** 把 GBK 缓冲切成完整字节和末尾半个汉字。编译日志分段解码时调用。扩展宿主线程调用。 */
function takeCompleteGbk(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  let i = 0;
  while (i < data.length) {
    const b = data[i];
    if (b >= 0x81 && b <= 0xFE) {
      if (i + 1 >= data.length) return { done: data.slice(0, i), rest: data.slice(i) };
      i += 2;
    } else {
      i += 1;
    }
  }
  return { done: data, rest: Buffer.alloc(0) };
}

// 本机是否装了 yt-native 的同步命令。返回是否可调用。扩展宿主调用。
async function nativeSyncCommandReady() {
  try {
    if (!vscode.commands || typeof vscode.commands.getCommands !== 'function') return false;
    const cmds = await vscode.commands.getCommands(true);
    return Array.isArray(cmds) && cmds.indexOf('yt-native.syncKeilTree') >= 0;
  } catch (_) {
    return false;
  }
}

async function prepareBuildTree(pair, emit, operationToken) {
  if (!isNativeInstalled(pair.root)) {
    emit('yt-native off; build true source');
    return { native: false };
  }
  if (!(await nativeSyncCommandReady())) {
    throw new Error('过滤器已启用，但未安装 yt-native，无法同步编烧树');
  }
  emit('yt-native: sync keil-native from worktree');
  emit('yt-native.syncKeilTree');
  await vscode.commands.executeCommand('yt-native.syncKeilTree', { operationToken: operationToken });
  return { native: true, nativeRoot: path.join(pair.root, '.yt', 'keil-native') };
}

function resolveBuildLayout(root, native) {
  // 布局在 extensions/shared/keil_layout.js。这里只在已解析结果上叠 keil-native 前缀。
  const layout = resolveKeilLayout(root);
  if (!native) return Object.assign({ buildRoot: root }, layout);
  const buildRoot = path.join(root, '.yt', 'keil-native');
  const relDir = path.relative(root, layout.projectDir);
  const relFile = path.relative(root, layout.projectFile);
  return Object.assign({}, layout, {
    buildRoot: buildRoot,
    projectDir: path.join(buildRoot, relDir),
    projectFile: path.join(buildRoot, relFile)
  });
}

function copyBuildArtifacts(root, layout, emit) {
  const kn = path.join(root, '.yt', 'keil-native');
  for (const rel of [layout.relAxf, layout.relHex]) {
    const src = path.join(kn, rel);
    const dst = path.join(root, rel);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (emit) emit('  artifact -> ' + rel);
  }
}

function spawnUv4(keilExe, args, logFile, projectDir, token, emit, timeoutMs) {
  return new Promise((resolve, reject) => {
    try { if (fs.existsSync(logFile)) fs.unlinkSync(logFile); } catch (_) { /* ignore */ }
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, Buffer.alloc(0));
    const child = spawn(keilExe, args, { windowsHide: true });
    let pos = 0;
    let stopped = false;
    let cancelled = false;
    let timedOut = false;
    let pending = Buffer.alloc(0);
    const readTail = (final) => {
      try {
        const st = fs.statSync(logFile);
        let buf = Buffer.alloc(0);
        if (st.size > pos) {
          const fd = fs.openSync(logFile, 'r');
          buf = Buffer.alloc(st.size - pos);
          fs.readSync(fd, buf, 0, buf.length, pos);
          fs.closeSync(fd);
          pos = st.size;
        } else if (!final || !pending.length) return;
        const merged = pending.length ? Buffer.concat([pending, buf]) : buf;
        const split = final ? { done: merged, rest: Buffer.alloc(0) } : takeCompleteGbk(merged);
        pending = split.rest;
        if (!split.done.length) return;
        const chunk = absLogText(decodeGbk(split.done), projectDir);
        if (chunk) emit(normalizeEmitText(chunk).replace(/\n$/, ''));
      } catch (_) { /* log still locked by UV4 */ }
    };
    const timer = setInterval(() => readTail(false), 500);
    const cancel = () => {
      if (stopped) return;
      cancelled = true;
      try { child.kill(); } catch (_) { /* ignore */ }
    };
    const timerLimit = Number(timeoutMs) > 0 ? setTimeout(() => {
      if (stopped) return;
      timedOut = true;
      cancelled = true;
      try { child.kill(); } catch (_) { /* 仍按超时返回 */ }
      const err = new Error('Keil 编译超过 ' + Math.floor(Number(timeoutMs) / 1000) + ' 秒，已终止');
      err.code = 'YT_BUILD_TIMEOUT';
      settle(function () { reject(err); });
    }, Math.floor(Number(timeoutMs))) : null;
    if (token) {
      if (token.isCancellationRequested) cancel();
      else token.onCancellationRequested(cancel);
    }
    const settle = (fn) => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (timerLimit) clearTimeout(timerLimit);
      fn();
    };
    child.on('error', (e) => {
      settle(() => reject(e));
    });
    child.on('close', (code) => {
      settle(() => {
        readTail(true);
        if (timedOut) {
          const err = new Error('Keil 编译超过 ' + Math.floor(Number(timeoutMs) / 1000) + ' 秒，已终止');
          err.code = 'YT_BUILD_TIMEOUT';
          reject(err);
          return;
        }
        if (cancelled || (token && token.isCancellationRequested)) {
          reject(new Error('\u5df2\u53d6\u6d88'));
          return;
        }
        resolve(code == null ? 1 : code);
      });
    });
  });
}

/** 按 UV4 退出码给出编译成败，末尾原样再列报错和警告，便于从终端跳到源文件。扩展宿主线程调用。 */
function summarizeBuild(logFile, projectDir, keilCode, emit) {
  let hasErrors = false;
  let hasWarnings = false;
  const errorLines = [];
  const warningLines = [];
  if (fs.existsSync(logFile)) {
    const content = absLogText(decodeGbk(fs.readFileSync(logFile)), projectDir);
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const diag = line.match(/\((\d+)\):\s*(error|warning)\b/i);
      if (!diag) continue;
      if (/^error$/i.test(diag[2])) {
        hasErrors = true;
        errorLines.push(line);
      } else {
        hasWarnings = true;
        warningLines.push(line);
      }
    }
  }
  if (errorLines.length || warningLines.length) {
    emit('---------- 编译摘要 ----------');
    errorLines.forEach((l) => emit(l));
    warningLines.forEach((l) => emit(l));
    emit('------------------------------');
  }
  let exitCode = 0;
  if (keilCode === 2 || keilCode === 3) exitCode = 1;
  else if ((keilCode == null || keilCode > 3) && hasErrors) exitCode = 1;
  if (keilCode === 0) emit(' 编译成功（无警告）');
  else if (keilCode === 1) emit(' 编译成功（有警告）');
  else if (keilCode === 2) emit(' 编译失败（有错误）');
  else if (keilCode === 3) emit(' 编译失败（致命错误）');
  else if (hasErrors) emit(' 编译失败（日志里有错误）');
  else if (hasWarnings) emit(' 编译成功（有警告）');
  else emit(' 编译结束，退出码 ' + keilCode);
  return exitCode;
}

/** 把 Keil 日志中的编译错误和警告解析成文件、行号、代码和消息；相同项只留一次。 */
function parseBuildDiagnostics(text, projectDir) {
  const out = [];
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/);
  const used = new Set();
  const phaseOf = (code, message) => {
    if (/^L/i.test(code || '') || /output\.axf|scatter|\.sct\b/i.test(message || '')) return 'link';
    if (/^A/i.test(code || '')) return 'assemble';
    if (/^(?:#|C)/i.test(code || '')) return 'compile';
    return 'build';
  };
  const add = (item) => {
    item.phase = phaseOf(item.code, item.message);
    const key = [item.file.toLowerCase(), item.line, item.severity, item.code || '', item.message].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(.*?)\((\d+)\):\s*(fatal error|error|warning)\b\s*:?\s*(.*)$/i);
    if (!m) continue;
    const rawFile = m[1].trim().replace(/^[ "']+|[ "']+$/g, '');
    if (!rawFile) continue;
    const file = path.isAbsolute(rawFile) ? path.normalize(rawFile) : path.resolve(projectDir || '.', rawFile);
    let rest = m[4].trim();
    let code = null;
    const coded = rest.match(/^(#[A-Za-z0-9_.-]+|[A-Z]+[-_]?\d+)\s*:\s*(.*)$/);
    if (coded) { code = coded[1]; rest = coded[2].trim(); }
    const severity = /^fatal/i.test(m[3]) ? 'error' : m[3].toLowerCase();
    const item = {
      file: file, line: Number(m[2]), severity: severity,
      fatal: /^fatal/i.test(m[3]), code: code, message: rest || m[4].trim()
    };
    used.add(i);
    add(item);
  }
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const m = lines[i].match(/^"?(.+?)"?,?\s+line\s+(\d+):\s*(fatal error|error|warning)\s*:\s*(?:((?:#[A-Za-z0-9_.-]+|[A-Z]+[-_]?\d+[A-Z]?))\s*:\s*)?(.*)$/i);
    if (!m) continue;
    const rawFile = m[1].trim();
    if (!rawFile) continue;
    used.add(i);
    add({
      file: path.isAbsolute(rawFile) ? path.normalize(rawFile) : path.resolve(projectDir || '.', rawFile),
      line: Number(m[2]), severity: /^fatal/i.test(m[3]) ? 'error' : m[3].toLowerCase(),
      fatal: /^fatal/i.test(m[3]), code: m[4] || null, message: (m[5] || '').trim()
    });
  }
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const m = lines[i].match(/^(?:(.+?):\s*)?(fatal error|error|warning):\s*(?:([A-Za-z]+\d+[A-Za-z]?)\s*:\s*)?(.*)$/i);
    if (!m) continue;
    const rawFile = String(m[1] || '').trim().replace(/^[ "']+|[ "']+$/g, '');
    const file = rawFile
      ? (path.isAbsolute(rawFile) ? path.normalize(rawFile) : path.resolve(projectDir || '.', rawFile))
      : '';
    add({
      file: file, line: 0, severity: /^fatal/i.test(m[2]) ? 'error' : m[2].toLowerCase(),
      fatal: /^fatal/i.test(m[2]), code: m[3] || null, message: (m[4] || '').trim()
    });
  }
  return out;
}

/** 读取 UV4 日志并按真实源路径解码。 */
function readBuildLog(logFile, projectDir) {
  try { return absLogText(decodeGbk(fs.readFileSync(logFile)), projectDir); }
  catch (_) { return ''; }
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** 把源路径映射写到仓库 .yt/gdb_source_map.gdb。扩展宿主线程调用。 */
function writeGdbMapFiles(root, mapText) {
  writeText(path.join(root, '.yt', 'gdb_source_map.gdb'), mapText);
}

function copyDebugAxfLocal(root, emit) {
  const layout = resolveKeilLayout(root);
  const src = path.join(root, layout.relAxf);
  if (!fs.existsSync(src)) return false;
  const dst = path.join(root, '.yt', 'output.axf');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) {
    try { if (fs.lstatSync(dst).isSymbolicLink()) fs.unlinkSync(dst); } catch (_) { /* ignore */ }
  }
  fs.copyFileSync(src, dst);
  if (emit) emit('  axf -> .yt/output.axf');
  return true;
}

async function publishDebugArtifacts(root, emit) {
  const copied = copyDebugAxfLocal(root, emit);
  if (!copied) {
    const stub = '# yt-keil: gdb map skipped (no output.axf)\n';
    writeGdbMapFiles(root, stub);
    emit('  gdb map skipped; debug continues without substitute-path');
    return;
  }

  const rootFwd = root.replace(/\\/g, '/');
  const rootLow = rootFwd.charAt(0).toLowerCase() + rootFwd.slice(1);
  const knFwd = (rootFwd + '/.yt/keil-native').replace(/\/+/g, '/');
  const knLow = knFwd.charAt(0).toLowerCase() + knFwd.slice(1);
  const nativeOn = isNativeInstalled(root);
  const mapText = nativeOn ? [
    '# Auto-generated by yt-keil (keil-native)',
    'set substitute-path "' + knFwd + '" "' + rootFwd + '"',
    'set substitute-path "' + knLow + '" "' + rootLow + '"',
    'directory "' + rootFwd + '"',
    'directory "' + rootFwd + '/User"',
    'directory "' + rootFwd + '/core"',
    ''
  ].join('\n') : [
    '# Auto-generated by yt-keil (native filter off; no keil-native map)',
    'directory "' + rootFwd + '"',
    'directory "' + rootFwd + '/User"',
    'directory "' + rootFwd + '/core"',
    ''
  ].join('\n');
  writeGdbMapFiles(root, mapText);
  if (nativeOn) emit('  gdb map keil-native -> true source');
  else emit('  gdb map true source only (native filter off)');
}

/** 汇总诊断数量。 */
function diagnosticCounts(diagnostics) {
  let errors = 0;
  let warnings = 0;
  for (const item of diagnostics || []) {
    if (item.severity === 'error') errors += 1;
    else if (item.severity === 'warning') warnings += 1;
  }
  return { errors: errors, warnings: warnings };
}

/** 根据构建状态给出下一次建议动作。 */
function buildRecommendation(mode, status, diagnostics) {
  if (status === 'success') return 'none';
  if (status === 'inputs-changed') return 'build';
  if (mode === 'build' && (!diagnostics || !diagnostics.length ||
    diagnostics.some((d) => /missing target|project.*out of date|target.*not found|未能打开工程/i.test(d.message || '')))) return 'rebuild';
  return 'build';
}

async function runBuild(pair, mode, token, emit, cancel, options) {
  throwIfCancelled(token);
  const nativeOn = isNativeInstalled(pair.root);
  const titles = buildPhaseTitles(mode, nativeOn);
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const buildStarted = startTimer();
  const timings = {};
  let mark = startTimer();
  const initialLayout = resolveKeilLayout(pair.root);
  const previous = buildState.readBuildState(pair.root);
  const baseline = previous && previous.status === 'running'
    ? (previous.baselineDiagnostics || []) : (previous && previous.result && previous.result.diagnostics || []);
  const supplied = options && options.inputSnapshot;
  const suppliedAt = options && Number(options.inputSnapshotAt) || 0;
  const suppliedProject = supplied ? String(supplied.projectFile || '').toLowerCase() : '';
  const currentProject = path.resolve(initialLayout.projectFile).toLowerCase();
  const reuseSupplied = !!supplied && suppliedAt > 0 && Date.now() - suppliedAt <= 2000
    && supplied.flavor === initialLayout.flavor && supplied.target === initialLayout.defaultTarget
    && !!supplied.nativeOn === !!nativeOn && suppliedProject === currentProject;
  const before = reuseSupplied ? supplied : buildState.inputSnapshot(pair.root, {
    layout: initialLayout, flavor: initialLayout.flavor, target: initialLayout.defaultTarget, nativeOn: nativeOn
  });
  timings.snapshotReused = reuseSupplied;
  timings.beforeSnapshotMs = elapsedMs(mark);
  mark = startTimer();
  const sincePrevious = previous && previous.input
    ? buildState.compareSnapshots(previous.input, before)
    : { same: false, reasons: ['no-previous-input'], changedFiles: [] };
  const preBuild = {
    same: !!sincePrevious.same,
    reasons: sincePrevious.reasons || [],
    changedCount: Array.isArray(sincePrevious.changedFiles) ? sincePrevious.changedFiles.length : 0,
    changedFiles: Array.isArray(sincePrevious.changedFiles) ? sincePrevious.changedFiles.slice(0, 100) : [],
    truncated: Array.isArray(sincePrevious.changedFiles) && sincePrevious.changedFiles.length > 100
  };
  timings.preBuildCompareMs = elapsedMs(mark);
  mark = startTimer();
  const currentArtifacts = buildState.artifactSnapshot(pair.root, initialLayout);
  timings.artifactCheckMs = elapsedMs(mark);
  const artifactChanged = !previous || !previous.artifacts
    || !buildState.compareArtifacts(previous.artifacts, currentArtifacts).same;
  const reuseReason = buildState.buildReuseReason({
    action: mode, force: !!(options && options.force), busy: false, state: previous,
    inputChanged: !preBuild.same, artifactsChanged: artifactChanged, currentArtifacts: currentArtifacts
  });
  if (reuseReason) {
    const totalMs = elapsedMs(buildStarted);
    emit('无需编译：输入和产物均未变化');
    recordPerf(pair.root, 'yt-keil.buildReuse', {
      ms: totalMs, action: mode, reason: reuseReason, flavor: initialLayout.flavor,
      target: initialLayout.defaultTarget, timings: Object.assign({}, timings)
    });
    return 0;
  }
  let finalized = false;
  const writeFailure = (error, timedOut) => {
    if (finalized) return;
    finalized = true;
    const finishedAt = new Date().toISOString();
    const state = {
      version: 1, updatedAt: finishedAt, status: timedOut ? 'timeout' : 'error', action: mode,
      flavor: initialLayout.flavor, target: initialLayout.defaultTarget,
      projectFile: initialLayout.projectFile, nativeOn: nativeOn,
      startedAt: startedAt, finishedAt: finishedAt, durationMs: Date.now() - startMs, pid: process.pid,
      timings: Object.assign({}, timings),
      preBuild: preBuild,
      input: before, baselineDiagnostics: baseline,
      error: String(error && error.message ? error.message : error),
      result: { exitCode: timedOut ? 124 : 1, diagnostics: [], summary: { errors: timedOut ? 1 : 0, warnings: 0 } },
      artifacts: null
    };
    buildState.writeBuildState(pair.root, state);
    buildState.recordBuildHistory(pair.root, state);
    recordPerf(pair.root, 'yt-keil.build', {
      ms: state.durationMs, action: mode, status: state.status, success: false, exitCode: state.result.exitCode,
      flavor: initialLayout.flavor, target: initialLayout.defaultTarget, timings: Object.assign({}, timings)
    });
  };
  buildState.writeBuildState(pair.root, {
    version: 1, updatedAt: startedAt, status: 'running', action: mode,
    flavor: initialLayout.flavor, target: initialLayout.defaultTarget,
    projectFile: initialLayout.projectFile, nativeOn: nativeOn,
    startedAt: startedAt, pid: process.pid, input: before, baselineDiagnostics: baseline
  });
  let prep = { native: false };
  let compiledInput = before;
  try {
    mark = startTimer();
    try {
      if (nativeOn) {
        await withPhase(titles[0], token, cancel, async () => {
          throwIfCancelled(token);
          prep = await prepareBuildTree(pair, emit, options && options.operationToken);
        });
      } else {
        prep = await prepareBuildTree(pair, emit, options && options.operationToken);
      }
    } finally {
      timings.prepareMs = elapsedMs(mark);
    }
    throwIfCancelled(token);
    mark = startTimer();
    const afterPrepare = buildState.inputSnapshot(pair.root, {
      layout: initialLayout, flavor: initialLayout.flavor, target: initialLayout.defaultTarget, nativeOn: nativeOn
    });
    compiledInput = selectBuildInputSnapshot(!!(prep && prep.native), before, afterPrepare);
    timings.postPrepareSnapshotMs = elapsedMs(mark);
    return await withPhase(titles[titles.length - 1], token, cancel, async (progress) => {
      const layout = resolveBuildLayout(pair.root, !!(prep && prep.native));
      if (!fs.existsSync(layout.projectFile)) throw new Error('找不到 Keil 工程：' + layout.projectFile);
      const keilExe = getUv4Path(pair.root);
      const target = resolveTarget(layout);
      const logFile = path.join(layout.projectDir, 'build_output.txt');
      const flag = mode === 'rebuild' ? '-r' : '-b';
      const args = [flag, layout.projectFile];
      if (target) args.push('-t', target);
      args.push('-j0', '-o', logFile);
      emit('============================================');
      emit(' ' + (mode === 'rebuild' ? '重新编译' : '编译') + (target ? ('  目标: ' + target) : '  （Keil 当前目标）'));
      emit(' 工程: ' + pair.root);
      if (prep && prep.native) emit(' 编烧树: ' + layout.buildRoot);
      emit(' UV4: ' + keilExe);
      emit('============================================');
      emit('');
      let keilCode;
      mark = startTimer();
      try {
        keilCode = await spawnUv4(keilExe, args, logFile, layout.projectDir, token, emit,
          (options && options.timeoutMs) || buildTimeoutMs(pair.root));
      } catch (e) {
        timings.uv4Ms = elapsedMs(mark);
        writeFailure(e, e && e.code === 'YT_BUILD_TIMEOUT');
        throw e;
      }
      timings.uv4Ms = elapsedMs(mark);
      emit('');
      emit('============================================');
      mark = startTimer();
      const exitCode = summarizeBuild(logFile, layout.projectDir, keilCode, emit);
      if (!exitCode && prep && prep.native) copyBuildArtifacts(pair.root, layout, emit);
      const trueLayout = resolveKeilLayout(pair.root);
      const after = buildState.inputSnapshot(pair.root, {
        layout: trueLayout, flavor: trueLayout.flavor, target: trueLayout.defaultTarget, nativeOn: nativeOn
      });
      const inputCompare = buildState.compareSnapshots(compiledInput, after);
      const logText = readBuildLog(logFile, layout.projectDir);
      const diagnostics = parseBuildDiagnostics(logText, layout.projectDir);
      const activity = buildState.summarizeBuildActivity(logText);
      const delta = buildState.compareDiagnostics(baseline, diagnostics);
      const artifacts = buildState.artifactSnapshot(pair.root, trueLayout);
      const status = exitCode ? 'failed' : (inputCompare.same ? 'success' : 'inputs-changed');
      const counts = diagnosticCounts(diagnostics);
      timings.analyzeMs = elapsedMs(mark);
      const finishedAt = new Date().toISOString();
      const state = {
        version: 1, updatedAt: finishedAt, status: status, action: mode,
        flavor: trueLayout.flavor, target: trueLayout.defaultTarget,
        projectFile: trueLayout.projectFile, nativeOn: nativeOn,
        startedAt: startedAt, finishedAt: finishedAt, durationMs: Date.now() - startMs, pid: process.pid,
        timings: Object.assign({}, timings),
        preBuild: preBuild,
        input: compiledInput, baselineDiagnostics: baseline,
        result: {
          exitCode: exitCode, diagnostics: diagnostics, summary: counts,
          deltaSummary: delta.summary, delta: delta, verified: inputCompare.same,
          inputChanges: inputCompare.changedFiles.slice(0, 100), inputReasons: inputCompare.reasons,
          activity: activity
        },
        artifacts: artifacts,
        recommendedAction: buildRecommendation(mode, status, diagnostics)
      };
      buildState.writeBuildState(pair.root, state);
      buildState.recordBuildHistory(pair.root, state);
      finalized = true;
      recordPerf(pair.root, 'yt-keil.build', {
        ms: state.durationMs, action: mode, status: status, success: status === 'success', exitCode: exitCode,
        flavor: trueLayout.flavor, target: trueLayout.defaultTarget,
        inputUnchanged: !!inputCompare.same, diagnostics: counts.errors + counts.warnings,
        timings: Object.assign({}, timings)
      });
      emit(' 构建输入: ' + (inputCompare.same ? '未变化' : ('已变化 ' + inputCompare.changedFiles.length + ' 项')));
      emit(' 诊断增量: 新增 ' + delta.summary.new + '，原有 ' + delta.summary.preexisting + '，消失 ' + delta.summary.resolved);
      emit(' 编译结束: ' + new Date().toISOString().replace('T', ' ').slice(0, 19));
      return exitCode;
    });
  } catch (e) {
    writeFailure(e, e && e.code === 'YT_BUILD_TIMEOUT');
    throw e;
  }
}

/** 烧录前核对构建记录、输入变化、HEX/AXF 和地址范围，返回预检结果。 */
function flashPreflight(root, layout, tool) {
  const pre = buildState.buildPreflight(root, layout, isNativeInstalled(root));
  if (layout.flavor === 'f429') assertF429HexSkipsBoot(path.join(root, layout.relHex), () => { });
  else if (layout.flavor === 'h750') assertH750HexQspiOnly(path.join(root, layout.relHex), () => { }, tool);
  return pre;
}

/** 用 J-Link 烧录当前 hex。调试还开着时先问是否断开，不确认机型。扩展宿主线程调用。 */
async function performFlash(pair, token, emit, progress, confirmDebug, allowStale) {
  throwIfCancelled(token);
  const layout = resolveKeilLayout(pair.root);
  const hexPath = path.join(pair.root, layout.relHex);
  if (!fs.existsSync(hexPath)) throw new Error('还没有 hex，请先编译：' + hexPath);
  const tool = getJLinkFlashTool(pair.root, layout.flavor);
  const preflight = flashPreflight(pair.root, layout, tool);
  if (!preflight.fresh) {
    let scope = null;
    try {
      const value = await vscode.commands.executeCommand('yt-code.agentTargetInputs', {
        flavor: layout.flavor, target: layout.defaultTarget
      });
      if (value && value.available !== false && value.root && Array.isArray(value.files)) scope = value;
    } catch (_) { /* 缺少 yt-code 时保留保守的旧产物判断 */ }
    const decision = buildState.classifyBuildChanges(preflight, scope);
    if (!decision.required) {
      preflight.fresh = true;
      preflight.reasons = decision.reasons;
    }
  }
  if (!preflight.fresh && !allowStale) {
    throw new Error('HEX 不是当前源码和配置对应的成功构建产物，已拒绝烧录：' + preflight.reasons.join(', ') +
      '。请先编译；确实要烧录旧产物时显式允许 allowStale。');
  }
  if (!preflight.fresh) emit(' 警告: 烧录旧产物，来源校验未通过: ' + preflight.reasons.join(', '));
  if (confirmDebug) await confirmDebugDisconnect();
  report(progress, '烧录中');
  const logFile = path.join(pair.root, '.yt', 'jlink_flash', 'flash_output.txt');
  emit('============================================');
  emit(' 烧录  机型: ' + layout.flavor);
  emit(' 工程: ' + pair.root);
  emit(' HEX: ' + hexPath);
  if (layout.flavor === 'f429') {
    emit(' 应用在 0x0800C000，不会整片擦除；boot 为 0x08000000-0x0800BFFF');
  }
  if (layout.flavor === 'h750') {
    emit(' 应用在 0x90000000 QSPI W25Q32，不擦除；boot 仍在 0x08000000');
  }
  emit('============================================');
  emit('');
  const result = await invokeJLinkHexFlash({
    tool,
    hexPath,
    root: pair.root,
    logFile,
    log: emit,
    token,
    progress
  });
  emit('');
  emit('============================================');
  if (!result.failed) {
    emit(' 烧录成功');
    return 0;
  }
  emit(' 烧录失败（退出码 ' + result.exitCode + '）');
  return 1;
}

async function runPrepare(pair, emit) {
  emit('准备调试');
  const { folderForRoot } = loadShared('project_root');
  const opened = folderForRoot(
    (vscode.workspace.workspaceFolders || []).map(function (f) { return f.uri.fsPath; }),
    pair.root
  );
  emit('  已打开: ' + opened);
  emit('  真源: ' + pair.root);
  await publishDebugArtifacts(pair.root, emit);
  emit('完成');
  return 0;
}

async function runKeilAction(action, opts) {
  const emit = opts && opts.log ? opts.log : function () { };
  const token = opts && opts.token;
  const progress = opts && opts.progress;
  const cancel = opts && opts.cancel;
  const pair = resolvePair();
  if ((action === 'flash' || action === 'buildFlashPrepare') && vscode.debug && vscode.debug.activeDebugSession) {
    if (opts && opts.refuseActiveDebug) throw new Error('调试会话正在运行；请先停止调试再烧录');
    await confirmDebugDisconnect();
  }
  const waitTimeout = opts && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : buildTimeoutMs(pair.root);
  const lease = await acquireProjectOperation(pair.root, {
    purpose: 'yt-keil:' + action, timeoutMs: waitTimeout,
    token: opts && opts.operationToken
  });
  const runtimeOpts = Object.assign({}, opts || {}, { operationToken: lease.token });
  try {
    if (action === 'build') return await runBuild(pair, 'build', token, emit, cancel, runtimeOpts);
    if (action === 'rebuild') return await runBuild(pair, 'rebuild', token, emit, cancel, runtimeOpts);
    if (action === 'flash') return await performFlash(pair, token, emit, progress, true, runtimeOpts.allowStale);
    if (action === 'prepare') return await runPrepare(pair, emit);
    if (action === 'buildFlashPrepare') {
      const b = await runBuild(pair, 'build', token, emit, cancel, runtimeOpts);
      if (b) return b;
      const f = await withPhase('烧录', token, cancel, (phase) => performFlash(pair, token, emit, phase, true));
      if (f) return f;
      return withPhase('准备调试', token, cancel, () => runPrepare(pair, emit));
    }
    throw new Error('未知的 Keil 动作：' + action);
  } finally {
    lease.release();
  }
}

function currentJlinkGdbServerPath() {
  const root = resolvePair().root;
  return jlinkGdbServerPath(root, resolveKeilLayout(root).flavor);
}

function currentGdbPath() {
  return require('./keil_launch').findGdb(resolvePair().root);
}

function currentDebugConfigValue(kind) {
  const root = resolvePair().root;
  const flavor = resolveKeilLayout(root).flavor;
  if (kind === 'device') {
    const cfg = require('./keil_config');
    return String(cfg.get(root, flavor === 'h750' ? 'h750.device' : 'f429.device', flavor === 'h750' ? 'STM32H750IB' : 'STM32F429BI'));
  }
  const launch = require('./keil_launch');
  const value = launch.findSvd(root, flavor);
  if (!value) throw new Error('找不到 ' + flavor + ' 的 SVD，请设置 keil.' + flavor + '.svdFile 或 keil.packRoot');
  return value;
}

function currentDebugSpeed() {
  const root = resolvePair().root;
  return String(require('./keil_config').getNumber(root, 'debugSpeedKHz', 4000));
}

function activate(context) {
  const tasks = () => require('./keil_tasks');
  const safe = (fn) => async () => {
    try { await fn(); }
    catch (e) {
      if (e && e.ytQuiet) return;
      void loadShared('notice').showFailure(String(e && e.message ? e.message : e));
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('yt-keil.keilBuild', safe(() => tasks().runTask('build'))),
    vscode.commands.registerCommand('yt-keil.keilRebuild', safe(() => tasks().runTask('rebuild'))),
    vscode.commands.registerCommand('yt-keil.keilFlash', safe(() => tasks().runTask('flash'))),
    vscode.commands.registerCommand('yt-keil.prepareCortexDebug', safe(() => tasks().runTask('prepare'))),
    vscode.commands.registerCommand('yt-keil.switchFlavor', safe(async () => {
      const root = resolvePair().root;
      const lease = await acquireProjectOperation(root, {
        purpose: 'yt-keil:switch-flavor', timeoutMs: buildTimeoutMs(root)
      });
      try {
        const flavor = loadShared('yt_settings').switchFlavor(root);
        require('./status_bar').refresh();
        const mark = flavor === 'h750' ? 'H750' : 'F429';
        void loadShared('notice').showNotice('已切换到 ' + mark);
      } finally {
        lease.release();
      }
    })),
    vscode.commands.registerCommand('yt-keil.configureLaunch', safe(async () => {
      const info = require('./keil_launch').writeLaunchJson(resolvePair().root);
      const svd = info.svdFile || 'SVD 未找到';
      void loadShared('notice').showNotice(
        '已写入 .vscode/launch.json（' + info.flavor + '，' + info.device + '，' + svd + '）'
      );
    })),
    vscode.commands.registerCommand('yt-keil.resolveLayout', () => {
      try {
        return resolveKeilLayout(resolvePair().root);
      } catch (_) {
        return null;
      }
    }),
    vscode.commands.registerCommand('yt-keil.jlinkGdbServerPath', () => currentJlinkGdbServerPath()),
    vscode.commands.registerCommand('yt-keil.gdbPath', () => currentGdbPath()),
    vscode.commands.registerCommand('yt-keil.device', () => currentDebugConfigValue('device')),
    vscode.commands.registerCommand('yt-keil.svdFile', () => currentDebugConfigValue('svdFile')),
    vscode.commands.registerCommand('yt-keil.debugSpeed', () => currentDebugSpeed())
  );
}

module.exports = {
  activate, runKeilAction, summarizeBuild, parseBuildDiagnostics, flashPreflight,
  normalizeEmitText, takeCompleteGbk, buildPhaseTitles, nativeSyncCommandReady, prepareBuildTree,
  selectBuildInputSnapshot
};
