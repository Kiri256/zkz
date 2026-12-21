'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const vscode = require('vscode');
const { parseBuildDiagnostics } = require('./keil');

let iconv = null;
try { iconv = require('iconv-lite'); } catch (_) { iconv = null; }

/** 解码 ARMCC 输出，优先按 Windows 控制台的 GBK 字节还原中文。 */
function decodeOutput(buffer) {
  if (!buffer || !buffer.length) return '';
  if (iconv) {
    try { return iconv.decode(buffer, 'gbk'); } catch (_) { /* 回退到 UTF-8 */ }
  }
  return Buffer.from(buffer).toString('utf8');
}

/** 把路径规范成比较键，返回 Windows 下小写的绝对路径。 */
function pathKey(file) {
  const resolved = path.resolve(String(file || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 从配置和 UV4 安装目录查找 armcc.exe；找不到时返回空串。 */
function resolveArmccExecutable(root, options) {
  const opts = options || {};
  if (opts.executable) return path.resolve(String(opts.executable));
  const cfg = require('./keil_config');
  const configured = String(cfg.get(root, 'armccPath', '') || '').trim().replace(/^["']|["']$/g, '');
  if (configured) {
    const directory = fs.existsSync(configured) && fs.statSync(configured).isDirectory();
    const candidates = directory
      ? [path.join(configured, 'bin', 'armcc.exe'), path.join(configured, 'armcc.exe')]
      : [configured];
    for (const candidate of candidates) if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  const uv4 = String(cfg.get(root, 'uv4Path', '') || '').trim().replace(/^["']|["']$/g, '');
  if (!uv4) return '';
  const uvDir = path.dirname(path.resolve(uv4));
  const candidates = [
    path.join(uvDir, '..', 'ARM', 'ARMCC', 'bin', 'armcc.exe'),
    path.join(uvDir, '..', 'ARMCC', 'bin', 'armcc.exe'),
    path.join(uvDir, 'ARM', 'ARMCC', 'bin', 'armcc.exe'),
    path.join(uvDir, 'ARMCC', 'bin', 'armcc.exe')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  const names = process.platform === 'win32' ? ['armcc.exe'] : ['armcc'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir.replace(/^["']|["']$/g, ''), name);
      if (fs.existsSync(candidate)) return path.resolve(candidate);
    }
  }
  return '';
}

/** 返回 UV4 会补充给 ARMCC 的传统工具链 include 目录。 */
function armccBuiltinIncludeDirs(executable) {
  const armRoot = path.resolve(path.dirname(path.resolve(executable)), '..', '..');
  const candidates = [
    path.join(armRoot, 'INC'),
    path.join(armRoot, 'RV31', 'INC'),
    path.join(armRoot, 'CMSIS', 'Include')
  ];
  return candidates.filter((directory) => {
    try { return fs.statSync(directory).isDirectory(); } catch (_) { return false; }
  });
}

/** 把后台任务控制器转换成子进程使用的取消令牌。 */
function cancellationToken(control) {
  if (!control) return null;
  if (typeof control.isCancellationRequested !== 'undefined') return control;
  return {
    get isCancellationRequested() { return !!control.isCancelRequested(); },
    onCancellationRequested(listener) { return control.onCancel(listener); }
  };
}

/** 在独立进程运行一次 ARMCC；返回退出码、输出、是否超时或被取消。 */
function runCompiler(executable, args, options) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let timer = null;
    let killTimer = null;
    let cancelSubscription = null;
    const stdout = [];
    const stderr = [];
    let child;
    try {
      child = spawn(executable, args, { cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, error: error });
      return;
    }
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (cancelSubscription && typeof cancelSubscription.dispose === 'function') cancelSubscription.dispose();
      resolve(Object.assign({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), timedOut: timedOut, cancelled: cancelled }, value));
    };
    const stop = (reason) => {
      if (settled || killTimer) return;
      if (reason === 'timeout') timedOut = true;
      else cancelled = true;
      try { child.kill(); } catch (_) { /* 无法立即终止时等待 close 或兜底 */ }
      killTimer = setTimeout(() => finish({
        code: null,
        error: reason === 'timeout' ? new Error('ARMCC 编译超时') : new Error('ARMCC 编译已取消')
      }), 2000);
    };
    timer = Number(options.timeoutMs) > 0 ? setTimeout(() => {
      stop('timeout');
    }, Math.floor(Number(options.timeoutMs))) : null;
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.on('error', (error) => finish({ code: null, error: error }));
    child.on('close', (code) => finish({ code: code }));
    if (options.token) {
      const cancel = () => stop('cancel');
      if (options.token.isCancellationRequested) cancel();
      else if (typeof options.token.onCancellationRequested === 'function') {
        cancelSubscription = options.token.onCancellationRequested(cancel);
      }
    }
  });
}

/** 把内存中的版本头写入系统临时目录，按原编码保留字节含义。 */
function writeOverrideHeader(file, header) {
  let buffer;
  if (header.encoding === 'gb18030') {
    if (!iconv) throw new Error('缺少 iconv-lite，不能按原编码写临时版本头');
    buffer = iconv.encode(String(header.text || ''), 'gb18030');
  } else buffer = Buffer.from(String(header.text || ''), 'utf8');
  if (header.bom) buffer = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), buffer]);
  fs.writeFileSync(file, buffer);
}

/** 从扩展公共命令取得计划；把字符串结果转为对象，失败返回 null。 */
async function fetchPlan(args) {
  const raw = await vscode.commands.executeCommand('zkz-code.agentArmccPlan', args);
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

/** 返回数量固定的失败结果，表示没有取得可信 ARMCC 结果。 */
function failedResult(state, message, extra) {
  return Object.assign({
    schema: 1, mode: 'armcc-check', success: false, verified: false, state: state,
    writesWorkspace: false, compiler: { family: 'armcc5', name: 'ARMCC' },
    diagnostics: [], summary: { errors: 0, warnings: 0 }, error: message
  }, extra || {});
}

/**
 * 用真实 ARMCC 编译单文件和子集，可在系统临时预包含头中覆盖 yt_version 宏。
 * options 仅供测试注入计划和执行器；扩展宿主调用时不传。
 */
async function runArmccCheck(root, args, options) {
  const opts = options || {};
  const input = args || {};
  const request = {
    files: input.files != null ? input.files : input.file,
    flavor: input.flavor,
    target: input.target,
    overrides: input.overrides || {},
    allowPreincludeRisk: !!input.allowPreincludeRisk
  };
  let plan = opts.plan || null;
  try {
    if (!plan) plan = await fetchPlan(request);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    const unavailable = /agentArmccPlan|no handler|not found|不可用/i.test(message);
    return failedResult(unavailable ? 'armcc-unavailable' : 'configuration-unavailable',
      '无法取得 ARMCC 编译计划: ' + message);
  }
  if (!plan) return failedResult('armcc-unavailable', 'zkz-code 没有返回 ARMCC 编译计划');
  if (!plan.available) {
    return failedResult(plan.state || 'armcc-unavailable', plan.error || '当前配置不能使用 ARMCC', {
      configuration: plan.configuration || null, preinclude: plan.preinclude || null,
      fidelity: plan.fidelity || null
    });
  }
  const executable = opts.executable || resolveArmccExecutable(root, opts);
  if (!executable) {
    return failedResult('armcc-unavailable', '找不到 armcc.exe；请配置 keil.armccPath 或有效的 keil.uv4Path', {
      configuration: plan.configuration || null
    });
  }
  const timeoutMs = Math.max(1000, Number(input.timeoutMs) || Number(require('./keil_config').getNumber(root, 'buildTimeoutMs', 600000)) || 600000);
  const autoIncludeDirectories = armccBuiltinIncludeDirs(executable);
  const execute = opts.execute || runCompiler;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const deadline = now() + timeoutMs;
  const token = opts.token || cancellationToken(opts.control);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zkz-armcc-'));
  const headerPath = plan.overrides && plan.overrides.header
    ? path.join(temp, 'yt_version.override.h') : '';
  const outputs = [];
  let aborted = false;
  let cancelled = !!(token && token.isCancellationRequested);
  try {
    if (headerPath) writeOverrideHeader(headerPath, plan.overrides.header);
    for (let i = 0; i < plan.files.length; i++) {
      if (aborted || cancelled || (token && token.isCancellationRequested)) {
        if (token && token.isCancellationRequested) cancelled = true;
        break;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        outputs.push({ file: plan.files[i].file, exitCode: null, timedOut: true, error: null, text: '' });
        aborted = true;
        break;
      }
      const file = plan.files[i];
      const object = path.join(temp, 'unit-' + i + '.o');
      const compilerArgs = file.arguments.slice();
      for (const directory of autoIncludeDirectories) compilerArgs.push('-I' + directory);
      if (headerPath) {
        // 临时头可能相对包含同目录文件；把真实版本头目录保留在搜索路径中。
        compilerArgs.push('-I' + path.dirname(plan.overrides.header.file));
        compilerArgs.push('--preinclude=' + headerPath);
      }
      compilerArgs.push('-c', file.file, '-o', object);
      const ran = await execute(executable, compilerArgs, {
        // 所有输入路径均已转成绝对路径，临时目录可阻止编译器把列表、依赖等文件写回工程。
        cwd: temp,
        timeoutMs: remaining,
        token: token
      });
      const text = decodeOutput(ran.stdout) + (ran.stderr && ran.stderr.length ? '\n' + decodeOutput(ran.stderr) : '');
      outputs.push({ file: file.file, exitCode: ran.code, timedOut: !!ran.timedOut, cancelled: !!ran.cancelled,
        error: ran.error || null, text: text });
      if (ran.cancelled) cancelled = true;
      if (ran.timedOut || ran.error || ran.cancelled) aborted = true;
    }
  } finally {
    try { fs.rmSync(temp, { recursive: true, force: true }); } catch (_) { /* 临时目录清理失败不影响结果 */ }
  }
  if (token && token.isCancellationRequested) cancelled = true;
  const timedOut = outputs.some((item) => item.timedOut);
  const executionError = outputs.find((item) => item.error && !item.timedOut) || null;
  const allText = outputs.map((item) => item.text).filter(Boolean).join('\n');
  const overrideFile = plan.overrides && plan.overrides.header && plan.overrides.header.file || '';
  const diagnostics = parseBuildDiagnostics(allText, root).map((item) => {
    if (headerPath && pathKey(item.file) === pathKey(headerPath)) return Object.assign({}, item, { file: overrideFile });
    return item;
  });
  const summary = {
    errors: diagnostics.filter((item) => item.severity === 'error').length,
    warnings: diagnostics.filter((item) => item.severity === 'warning').length
  };
  const exitFailed = outputs.some((item) => item.exitCode !== 0);
  let stable = true;
  if (!opts.plan && opts.recheck !== false) {
    try {
      const after = await fetchPlan(request);
      stable = !!(after && after.digest === plan.digest);
    } catch (_) { stable = false; }
  }
  let state = summary.errors || exitFailed ? 'errors' : (summary.warnings ? 'warnings' : 'clean');
  let verified = true;
  let error = null;
  if (cancelled) { state = 'cancelled'; verified = false; error = 'ARMCC 编译已取消'; }
  else if (timedOut) { state = 'timeout'; verified = false; error = 'ARMCC 编译超时'; }
  else if (executionError) {
    state = executionError.error && executionError.error.code === 'ENOENT' ? 'armcc-unavailable' : 'compiler-error';
    verified = false;
    error = String(executionError.error && executionError.error.message || executionError.error);
  } else if (!stable) { state = 'source-changed'; verified = false; error = 'ARMCC 编译期间源码、配置或版本头发生变化'; }
  else if (exitFailed && !summary.errors) error = 'ARMCC 编译失败，未解析到带文件位置的诊断；请查看 logTail';
  return {
    schema: 1,
    mode: 'armcc-check',
    success: verified && !exitFailed && summary.errors === 0,
    verified: verified,
    state: state,
    writesWorkspace: false,
    configuration: plan.configuration,
    fidelity: Object.assign({}, plan.fidelity || {}, { autoIncludeDirectories: autoIncludeDirectories }),
    compiler: {
      family: plan.configuration && plan.configuration.compiler && plan.configuration.compiler.family || 'armcc5',
      name: 'ARMCC',
      executable: executable,
      version: plan.configuration && plan.configuration.compiler && plan.configuration.compiler.version || ''
    },
    files: plan.files.map((item) => item.file),
    compiled: outputs.map((item) => ({ file: item.file, exitCode: item.exitCode })),
    overrides: {
      requested: plan.overrides && plan.overrides.requested || {},
      applied: plan.overrides && plan.overrides.applied || {},
      versionHeader: overrideFile || null,
      appliedInMemory: !!headerPath
    },
    diagnostics: diagnostics,
    summary: summary,
    error: error,
    logTail: allText ? allText.split(/\r?\n/).slice(-100) : []
  };
}

module.exports = {
  resolveArmccExecutable,
  armccBuiltinIncludeDirs,
  cancellationToken,
  runCompiler,
  runArmccCheck,
  decodeOutput
};
