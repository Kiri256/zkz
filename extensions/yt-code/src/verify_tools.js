'use strict';

/** clangd?ARMCC ??? C/C++ ?????? agent_tools ???????? */
function createVerifyTools(deps) {
  const { fs, path, os, vscode, recordPerf, startTimer, elapsedMs, buildCodeContext, readSource,
    compileCommandCovers, requestCompileCommands, runClangdCheckReusable, buildVariantContext,
    variantSignature, compileArguments, resolveTargetConfiguration, checkCppView, dedupeDiagnosticNotes,
    diagnosticEntriesFromList, diagnosticDeltaView, resolveFileArg, rootForFile, briefConfig, C_LIKE_RE,
    finishCppResult } = deps;

function installCandidates() {
  const roots = [];
  const appData = process.env.APPDATA || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Roaming') : '');
  if (appData) {
    const products = ['Code', 'Cursor', 'VSCodium'];
    for (let i = 0; i < products.length; i++) {
      roots.push(path.join(appData, products[i], 'User', 'globalStorage', 'llvm-vs-code-extensions.vscode-clangd', 'install'));
    }
  }
  return roots;
}

/** 把目录名中的版本号转换成可比较的分数。 */
function versionScore(name) {
  const m = String(name || '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return -1;
  return Number(m[1]) * 1000000 + Number(m[2] || 0) * 1000 + Number(m[3] || 0);
}

/** 查找版本最高的已下载 clangd 可执行文件，找不到返回空串。 */
function findManagedClangd() {
  let best = '';
  let bestScore = -1;
  const roots = installCandidates();
  for (let i = 0; i < roots.length; i++) {
    let versions = [];
    try { versions = fs.readdirSync(roots[i]); } catch (_) { continue; }
    versions.sort((a, b) => versionScore(b) - versionScore(a));
    for (let v = 0; v < versions.length; v++) {
      const score = versionScore(versions[v]);
      if (score <= bestScore) break;
      const base = path.join(roots[i], versions[v]);
      const names = process.platform === 'win32' ? ['clangd.exe'] : ['clangd'];
      const stack = [{ dir: base, depth: 0 }];
      let found = '';
      while (stack.length) {
        const item = stack.pop();
        if (item.depth > 4) continue;
        let children = [];
        try { children = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (_) { continue; }
        for (let c = 0; c < children.length; c++) {
          const child = children[c];
          const full = path.join(item.dir, child.name);
          if (child.isDirectory()) stack.push({ dir: full, depth: item.depth + 1 });
          else if (names.indexOf(child.name.toLowerCase()) >= 0) {
            found = full;
            break;
          }
        }
        if (found) break;
      }
      if (found) {
        best = found;
        bestScore = score;
        break;
      }
    }
  }
  return best;
}

/** 读取当前工作区的 clangd 路径、参数和 fallback 标志。 */
function clangdSettings(root) {
  let config = null;
  try {
    const folder = vscode.workspace.getWorkspaceFolder && vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
    config = vscode.workspace.getConfiguration('clangd', folder ? folder.uri : null);
  } catch (_) { config = vscode.workspace.getConfiguration('clangd'); }
  const configured = String(config.get('path', 'clangd') || 'clangd').trim() || 'clangd';
  let command = configured;
  if (path.isAbsolute(configured)) {
    if (fs.existsSync(configured)) command = configured;
  } else if (configured.includes('/') || configured.includes('\\')) {
    const resolved = path.resolve(root, configured);
    if (fs.existsSync(resolved)) command = resolved;
  } else if (configured === 'clangd') {
    const managed = findManagedClangd();
    if (managed) command = managed;
  }
  return {
    command: command,
    args: Array.isArray(config.get('arguments', [])) ? config.get('arguments', []).map(String) : [],
    fallbackFlags: Array.isArray(config.get('fallbackFlags', [])) ? config.get('fallbackFlags', []).map(String) : []
  };
}

/** 生成 verified=false 的统一校验失败结果。 */
function failedVerification(state, message, extra) {
  return Object.assign({
    schema: 1,
    verified: false,
    state: state,
    message: message,
    diagnostics: [],
    summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
  }, extra || {});
}

/** 根据诊断确认状态及检查前后的源码和配置版本，决定结果能否算 verified。 */
function settleVerification(checked, sourceDigest, afterSourceDigest, checkedRevision, afterRevision, common) {
  if (!checked.confirmed) {
    return failedVerification(checked.state === 'timeout' ? 'timeout' : 'unconfirmed', checked.message, common);
  }
  if (afterSourceDigest !== sourceDigest) {
    return failedVerification('source-changed', 'clangd 检查期间文件内容发生了变化，本次诊断作废', common);
  }
  if (afterRevision !== checkedRevision) {
    return failedVerification('configuration-changed', 'clangd 检查期间工程配置、宏或编译数据库发生变化，本次诊断作废', common);
  }
  return Object.assign({}, common, {
    schema: 1,
    verified: true,
    state: checked.state,
    message: checked.message,
    diagnostics: checked.diagnostics,
    summary: checked.summary
  });
}

/** 判断参数是否包含至少一项 yt_version 宏覆盖。 */
function hasMacroOverrides(args) {
  return !!(args && args.overrides && typeof args.overrides === 'object'
    && !Array.isArray(args.overrides) && Object.keys(args.overrides).length);
}

/** 把公共命令字符串结果转成对象；不是对象时返回 null。 */
function commandObject(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) { return null; }
}

/** 记录一次 clangd 检查耗时；检查异常仍原样抛给调用方。扩展宿主调用。 */
async function timedCppClangdCheck(root, mode, options) {
  const started = startTimer();
  try {
    const checked = await runClangdCheckReusable(options);
    recordPerf(root, 'yt-code.checkCpp.clangd', {
      ms: elapsedMs(started), mode: mode, state: checked.state,
      confirmed: !!checked.confirmed, diagnostics: Array.isArray(checked.diagnostics) ? checked.diagnostics.length : 0,
      reusedSession: !!checked.reusedSession, sessionChecks: checked.sessionChecks || 0
    });
    return checked;
  } catch (error) {
    recordPerf(root, 'yt-code.checkCpp.clangd', {
      ms: elapsedMs(started), mode: mode, ok: false,
      error: String(error && error.message ? error.message : error).slice(0, 200)
    });
    throw error;
  }
}

/** 经 yt-keil 公共命令运行真实 ARMCC，并把结果补成 check_cpp 的统一结构。 */
async function verifyCppWithArmcc(root, file, args, source) {
  const started = startTimer();
  try {
    const result = await verifyCppWithArmccRequest(root, file, args, source);
    recordPerf(root, 'yt-code.checkCpp.armcc', {
      ms: elapsedMs(started), state: result.state, verified: !!result.verified,
      errors: result.summary ? Number(result.summary.errors) || 0 : 0,
      warnings: result.summary ? Number(result.summary.warnings) || 0 : 0
    });
    return result;
  } catch (error) {
    recordPerf(root, 'yt-code.checkCpp.armcc', {
      ms: elapsedMs(started), ok: false,
      error: String(error && error.message ? error.message : error).slice(0, 200)
    });
    throw error;
  }
}

/** 请求 yt-keil 执行真实 ARMCC 检查并整理返回值。扩展宿主调用。 */
async function verifyCppWithArmccRequest(root, file, args, source) {
  let revision = '';
  try { revision = buildCodeContext(root).revision; } catch (_) { /* 配置可能只存在于虚拟参数中 */ }
  const common = {
    schema: 1, revision: revision, file: file, fileDigest: source.digest,
    configurationMode: hasMacroOverrides(args) || args.flavor != null || args.target != null ? 'virtual' : 'current',
    writesWorkspace: false, compileCommandsRefreshed: false, overrides: args.overrides || {}
  };
  if (args.compiler === 'clangd' && hasMacroOverrides(args)) {
    return failedVerification('armcc-required', 'overrides 必须用真实 ARMCC 校验，不能由 clangd 结果代替', common);
  }
  let raw;
  try {
    raw = await vscode.commands.executeCommand('yt-keil.agentArmccCheck', {
      file: file, flavor: args.flavor, target: args.target,
      overrides: args.overrides || {}, timeoutMs: args.timeoutMs || 45000,
      allowPreincludeRisk: !!args.allowPreincludeRisk
    });
  } catch (error) {
    return failedVerification('armcc-unavailable', '无法调用 yt-keil 的真实 ARMCC 校验: '
      + String(error && error.message ? error.message : error), common);
  }
  const result = commandObject(raw);
  if (!result) return failedVerification('armcc-unavailable', 'yt-keil 没有返回 ARMCC 结果', common);
  if (!result.verified) {
    return failedVerification(result.state || 'armcc-unavailable', result.error || 'ARMCC 校验未确认', Object.assign({}, common, {
      configuration: result.configuration || null, compiler: result.compiler || null,
      preinclude: result.preinclude || null, fidelity: result.fidelity || null,
      diagnostics: result.diagnostics || [], summary: result.summary || { errors: 0, warnings: 0 }
    }));
  }
  const summary = Object.assign({ errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }, result.summary || {});
  const checked = Object.assign({}, common, result, {
    summary: summary,
    message: result.state === 'clean' ? '真实 ARMCC 编译通过'
      : (result.state === 'warnings' ? '真实 ARMCC 编译通过，有警告' : '真实 ARMCC 编译失败')
  });
  // ARMCC 结果不使用 clangd 基线；覆盖配置之间不会把诊断误判成新增或原有。
  return checkCppView(checked, args, {
    delta: { available: false, reason: 'compiler-verification-has-no-shared-baseline' }
  });
}

/** 刷新落后的数据库并用独立 clangd 校验文件，返回当前版本结果。 */
async function verifyCppSingleTool(args) {
  const file = resolveFileArg(args, '');
  if (!C_LIKE_RE.test(file)) throw new Error('只能校验 C/C++ 源文件或头文件');
  const root = rootForFile(file);
  const firstSource = readSource(file);
  if (!firstSource.exists) throw new Error('文件不存在: ' + file);
  const armccRequested = !!args && (args.compiler === 'armcc' || hasMacroOverrides(args));
  if (armccRequested) return verifyCppWithArmcc(root, file, args, firstSource);

  if (args && (args.flavor != null || args.target != null)) {
    let variant;
    try { variant = buildVariantContext(root, file, { flavor: args.flavor, target: args.target }); }
    catch (e) {
      return failedVerification('configuration-unavailable', String(e && e.message ? e.message : e), {
        configurationMode: 'virtual', writesWorkspace: false
      });
    }
    let entry = variant.entry;
    if (!entry && C_LIKE_RE.test(file) && variant.fileCoverage !== 'header-target-only') {
      return failedVerification('configuration-unavailable', '目标配置里没有这个源文件的编译参数', {
        configurationMode: 'virtual', writesWorkspace: false,
        configuration: { flavor: variant.flavor, target: variant.target, project: variant.projectFile },
        fileCoverage: 'missing'
      });
    }
    if (!entry) {
      entry = {
        file: file,
        directory: variant.mdk,
        arguments: compileArguments(variant.targetFlags, variant.mdk)
      };
    }
    const checkedSignature = variantSignature(variant);
    const context = buildCodeContext(root);
    const source = readSource(file);
    const settings = clangdSettings(root);
    let checked;
    try {
      checked = await timedCppClangdCheck(root, 'virtual', {
        root: root,
        file: file,
        text: source.text,
        command: settings.command,
        clangdArgs: settings.args,
        fallbackFlags: settings.fallbackFlags,
        compileCommands: [entry],
        sessionRevision: checkedSignature,
        sessionLane: args.sessionLane,
        timeoutMs: args.timeoutMs
      });
    } catch (e) {
      return failedVerification('clangd-unavailable', String(e && e.message ? e.message : e), {
        revision: context.revision,
        checkedRevision: checkedSignature,
        configurationMode: 'virtual', writesWorkspace: false,
        configuration: { flavor: variant.flavor, target: variant.target, project: variant.projectFile },
        fileCoverage: variant.fileCoverage,
        compiler: variant.compiler,
        unsupported: variant.unsupported,
        ignored: variant.ignored
      });
    }
    const afterSource = readSource(file);
    let afterSignature = '';
    try { afterSignature = variantSignature(buildVariantContext(root, file, { flavor: args.flavor, target: args.target })); }
    catch (_) { afterSignature = ''; }
    const common = {
      revision: context.revision,
      checkedRevision: checkedSignature,
      configurationMode: 'virtual',
      writesWorkspace: false,
      file: file,
      fileDigest: source.digest,
      configuration: { flavor: variant.flavor, target: variant.target, project: variant.projectFile },
      compileCommandsRefreshed: false,
      fileCoverage: variant.fileCoverage,
      compiler: variant.compiler,
      unsupported: variant.unsupported,
      ignored: variant.ignored,
      clangd: { command: checked.command, state: checked.state, confirmed: !!checked.confirmed }
    };
    const settled = settleVerification(
      checked, source.digest, afterSource.digest,
      checkedSignature, afterSignature, common
    );
    return finishCppResult(settled, args, root, file, settings);
  }

  let context = buildCodeContext(root);
  let refreshed = false;
  if (!context.configuration.projectExists) {
    return failedVerification('configuration-unavailable', '找不到当前配置对应的 Keil 工程', {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context)
    });
  }
  if (!context.compileCommands.current) {
    try {
      await requestCompileCommands(root, { log: () => { } });
      refreshed = true;
    } catch (e) {
      return failedVerification('refresh-failed', String(e && e.message ? e.message : e), {
        revision: context.revision,
        checkedRevision: context.revision,
        configuration: briefConfig(context)
      });
    }
    context = buildCodeContext(root);
  }
  if (!context.configuration.projectExists) {
    return failedVerification('configuration-unavailable', '找不到当前配置对应的 Keil 工程', {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed
    });
  }
  if (!context.compileCommands.current) {
    return failedVerification('configuration-unavailable', 'compile_commands.json 仍未跟上当前配置: ' + context.compileCommands.reasons.join(', '), {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed
    });
  }
  const coverage = C_EXT_RE.test(file) ? compileCommandCovers(root, file) : null;
  if (coverage === false) {
    return failedVerification('configuration-unavailable', 'compile_commands.json 没有这个源文件的编译参数', {
      revision: context.revision,
      checkedRevision: context.revision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed,
      fileCoverage: 'missing'
    });
  }

  const checkedRevision = context.revision;
  const source = readSource(file);
  const settings = clangdSettings(root);
  let compiler = null;
  let unsupported = [];
  let ignored = [];
  try {
    const currentConfig = resolveTargetConfiguration(root, {});
    const detail = currentConfig.built.details.find((item) => normFile(item.file) === normFile(file));
    compiler = currentConfig.compiler;
    unsupported = detail ? detail.unsupported : currentConfig.unsupported;
    ignored = detail ? detail.ignored : currentConfig.ignored;
  } catch (_) { /* 使用已经验证可用的磁盘编译数据库 */ }
  let checked;
  try {
    checked = await timedCppClangdCheck(root, 'workspace', {
      root: root,
      file: file,
      text: source.text,
      command: settings.command,
      clangdArgs: settings.args,
      fallbackFlags: settings.fallbackFlags,
      sessionRevision: checkedRevision,
      sessionLane: args && args.sessionLane,
      timeoutMs: args && args.timeoutMs
    });
  } catch (e) {
    return failedVerification('clangd-unavailable', String(e && e.message ? e.message : e), {
      revision: context.revision,
      checkedRevision: checkedRevision,
      configuration: briefConfig(context),
      compileCommandsRefreshed: refreshed,
      fileCoverage: coverage === null ? 'header' : 'direct'
    });
  }

  const afterSource = readSource(file);
  const afterContext = buildCodeContext(root);
  const common = {
    revision: afterContext.revision,
    checkedRevision: checkedRevision,
    file: file,
    fileDigest: source.digest,
    configuration: briefConfig(context),
    configurationMode: 'workspace',
    writesWorkspace: refreshed,
    compiler: compiler,
    unsupported: unsupported,
    ignored: ignored,
    compileCommandsRefreshed: refreshed,
    fileCoverage: coverage === null ? 'header' : 'direct',
    clangd: { command: checked.command, state: checked.state, confirmed: !!checked.confirmed }
  };
  const settled = settleVerification(
    checked, source.digest, afterSource.digest,
    checkedRevision, afterContext.revision, common
  );
  return finishCppResult(settled, args, root, file, settings);
}

/** 读取批量校验文件列表并去重，返回受限数量的规范路径。批量 C/C++ 校验调用。 */
function batchCheckFiles(args) {
  if (!args || args.files == null) return null;
  if (!Array.isArray(args.files)) throw new Error('files 必须是字符串数组');
  const maxFiles = args.maxFiles == null ? 32 : Number(args.maxFiles);
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 50) throw new Error('maxFiles 必须是 1 到 50 之间的整数');
  const files = [];
  const seen = new Set();
  let uniqueCount = 0;
  for (const item of args.files) {
    const value = String(item || '').trim();
    if (!value) continue;
    const key = value.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueCount += 1;
    if (files.length < maxFiles) files.push(value);
  }
  if (!files.length) throw new Error('files 不能为空');
  return { files: files, requested: args.files.length, unique: uniqueCount, maxFiles: maxFiles };
}

/** 依次批量校验多个 C/C++ 文件，返回逐文件结果和汇总状态。批量 MCP 工具调用。 */
async function verifyCppBatchTool(args, batch) {
  const timeoutBudgetMs = args && args.timeoutMs != null ? Number(args.timeoutMs) : 45000;
  if (!Number.isFinite(timeoutBudgetMs) || timeoutBudgetMs <= 0) throw new Error('timeoutMs 必须是正数');
  const concurrency = args && args.concurrency != null ? Number(args.concurrency) : 2;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 2) throw new Error('concurrency 只能是 1 或 2');
  const started = Date.now();
  const deadline = started + timeoutBudgetMs;
  const files = new Array(batch.files.length);
  let nextFile = 0;
  const runWorker = async (lane) => {
    for (; ;) {
      const index = nextFile;
      nextFile += 1;
      if (index >= batch.files.length) return;
      const file = batch.files[index];
      const remainingMs = Math.floor(deadline - Date.now());
      if (remainingMs <= 0) {
        files[index] = {
          schema: 1, verified: false, state: 'timeout', file: file,
          error: '批次总超时，未开始校验该文件',
          diagnostics: [], summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
        };
        continue;
      }
      const one = Object.assign({}, args, { file: file });
      delete one.files;
      delete one.maxFiles;
      delete one.concurrency;
      if (concurrency > 1) one.sessionLane = lane;
      else delete one.sessionLane;
      one.timeoutMs = Math.max(1, remainingMs);
      try {
        files[index] = await verifyCppSingleTool(one);
      } catch (error) {
        files[index] = {
          schema: 1, verified: false, state: 'error', file: file,
          error: String(error && error.message ? error.message : error),
          diagnostics: [], summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
        };
      }
    }
  };
  const workers = [];
  for (let lane = 0; lane < Math.min(concurrency, batch.files.length); lane++) workers.push(runWorker(lane));
  await Promise.all(workers);
  const summary = { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 };
  let verifiedCount = 0;
  let failedCount = 0;
  let errorFiles = 0;
  let warningFiles = 0;
  let reusedItems = 0;
  let timeoutCount = 0;
  const revisions = new Set();
  for (const item of files) {
    addSummary(summary, item.summary || {});
    const revision = item.revision || item.checkedRevision || '';
    if (revision) revisions.add(revision);
    if (item.verified) verifiedCount += 1;
    else failedCount += 1;
    if (item.state === 'timeout') timeoutCount += 1;
    if (item.state === 'errors' || Number(item.summary && item.summary.errors) > 0) errorFiles += 1;
    else if (item.state === 'warnings' || Number(item.summary && item.summary.warnings) > 0) warningFiles += 1;
    if (item.cached === true || item.baselineSource === 'saved') reusedItems += 1;
  }
  const completeCache = files.length > 0 && files.every((item) => item.cached === true);
  const cacheKind = completeCache ? 'full-hit' : (reusedItems ? 'partial' : 'none');
  const consistentRevision = revisions.size <= 1;
  const filesTruncated = batch.unique > files.length;
  const verified = !filesTruncated && failedCount === 0 && consistentRevision;
  return {
    schema: 1, batch: true, readOnly: false, total: files.length,
    requestedFiles: batch.requested, uniqueFiles: batch.unique, maxFiles: batch.maxFiles,
    filesTruncated: filesTruncated,
    verified: verified, success: verified, verifiedCount: verifiedCount, failedCount: failedCount,
    consistentRevision: consistentRevision, revisions: Array.from(revisions),
    state: failedCount || !consistentRevision ? 'unverified' : (filesTruncated ? 'partial' : (errorFiles ? 'errors' : (warningFiles ? 'warnings' : 'clean'))),
    summary: summary, errorFiles: errorFiles, warningFiles: warningFiles,
    timeoutMs: timeoutBudgetMs, concurrency: concurrency, timedOut: timeoutCount > 0,
    timeoutCount: timeoutCount, elapsedMs: Date.now() - started,
    cacheKind: cacheKind, cache: { kind: cacheKind, complete: completeCache, reusedItems: reusedItems },
    files: files
  };
}

/** 校验一个文件或 files 列表，返回单文件兼容结果或批量汇总。MCP 工具调用。 */
async function verifyCppTool(args) {
  const batch = batchCheckFiles(args);
  if (batch) {
    if (args && args.file != null) throw new Error('file 和 files 只能提供一种');
    return verifyCppBatchTool(args, batch);
  }
  return verifyCppSingleTool(args);
}

/** 汇总多组诊断数量。 */
function addSummary(total, item) {
  const keys = ['errors', 'warnings', 'information', 'hints', 'unknown'];
  for (let i = 0; i < keys.length; i++) total[keys[i]] += Number(item && item[keys[i]] || 0);
  return total;
}

/** 按文件规范化路径建立编译条目映射。 */

  return { clangdSettings, failedVerification, verifyCppTool, addSummary, settleVerification };
}

module.exports = { createVerifyTools };
