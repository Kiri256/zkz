'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { XMLParser, XMLValidator } = require('fast-xml-parser');
const { readHeadName, writeCompileCommandsStamp } = require('./cc_stamp');
const loadShared = require('./load_shared');
const { resolveKeilLayout: resolveShared, layoutOptionsFromGet, normalizeFlavor } = loadShared('keil_layout');
const { get } = loadShared('zkz_settings');
const { record: recordPerf } = loadShared('perf');

// 机型在设置文件顶层。目标名和工具路径仍在 keil 下。返回读一项设置的函数。扩展宿主调用。
function readKeilSetting(root) {
  return function (key, fallback) {
    if (key === 'flavor') return get(root, '', 'flavor', fallback);
    return get(root, 'keil', key, fallback);
  };
}

function resolveKeilLayout(root) {
  return resolveShared(root, layoutOptionsFromGet(readKeilSetting(root)));
}

function list(value) {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

function tagText(node, tag) {
  const value = node && node[tag];
  return value == null || typeof value === 'object' ? '' : String(value).trim();
}

function splitList(text, sep) {
  return String(text || '').split(sep).map((s) => s.trim()).filter(Boolean);
}

function normPath(p) {
  return path.normalize(p).replace(/\//g, '\\');
}

function absFromMdk(mdk, rel) {
  const raw = String(rel || '').trim().replace(/^"|"$/g, '');
  if (!raw) return '';
  const abs = path.isAbsolute(raw) ? raw : path.join(mdk, raw);
  return normPath(abs);
}

function pickTarget(targets, name) {
  if (!targets.length) {
    const err = new Error('Keil 工程里没有 Target');
    err.code = 'ZKZ_NO_TARGET';
    throw err;
  }
  if (!name) return targets[0];
  for (let i = 0; i < targets.length; i++) {
    if (tagText(targets[i], 'TargetName') === name) return targets[i];
  }
  const err = new Error('Keil 目标不存在: ' + name);
  err.code = 'ZKZ_NO_TARGET';
  throw err;
}

function splitCompilerArgs(text) {
  const out = [];
  let cur = '';
  let quote = '';
  const raw = String(text || '');
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) quote = '';
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (/\s/.test(c)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** 解析 MiscControls 中能映射到 clang 的参数，并记录被忽略或不支持的项。 */
function analyzeMiscControls(text, mdk, scope) {
  const tokens = splitCompilerArgs(text);
  const out = {
    defines: [], undefines: [], includes: [], preincludes: [], standard: [],
    ignored: [], unsupported: [], tokens: tokens
  };
  const add = (kind, option, reason) => out[kind].push({ scope: scope, option: option, reason: reason });
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '-D' || token === '-U' || token === '-I' || token === '-include' || token === '--preinclude') {
      const value = tokens[++i] || '';
      if (!value) { add('unsupported', token, 'missing-value'); continue; }
      if (token === '-D') out.defines.push(value);
      else if (token === '-U') out.undefines.push(value);
      else if (token === '-I') { const abs = absFromMdk(mdk, value); if (abs) out.includes.push(abs); }
      else { const abs = absFromMdk(mdk, value); if (abs) out.preincludes.push(abs); }
      continue;
    }
    if (token.startsWith('-D') && token.length > 2) { out.defines.push(token.slice(2)); continue; }
    if (token.startsWith('-U') && token.length > 2) { out.undefines.push(token.slice(2)); continue; }
    if (token.startsWith('-I') && token.length > 2) {
      const abs = absFromMdk(mdk, token.slice(2));
      if (abs) out.includes.push(abs);
      continue;
    }
    if (token.startsWith('--define=')) { out.defines.push(token.slice(9)); continue; }
    if (token.startsWith('--undefine=')) { out.undefines.push(token.slice(11)); continue; }
    if (token.startsWith('--preinclude=')) {
      const abs = absFromMdk(mdk, token.slice(13));
      if (abs) out.preincludes.push(abs);
      continue;
    }
    let std = token.match(/^(?:--c|--std=)(90|99|11)$/i);
    if (!std) std = token.match(/^-std=(c|gnu)?(90|99|11)$/i);
    if (std) {
      const n = std[1] === 'c' || std[1] === 'gnu' ? std[2] : std[1];
      const dialect = /gnu/i.test(token) ? 'gnu' : 'c';
      out.standard.push('-std=' + dialect + n);
      continue;
    }
    if (/^(--diag_|--remarks|-W|\/W)/i.test(token)) {
      add('ignored', token, 'diagnostic-only');
      continue;
    }
    add('unsupported', token, 'not-mapped-to-clang');
  }
  return out;
}

function flagsFromControls(vc, mdk, scope) {
  const misc = analyzeMiscControls(tagText(vc, 'MiscControls'), mdk, scope);
  const includes = splitList(tagText(vc, 'IncludePath'), ';')
    .map((p) => absFromMdk(mdk, p)).filter(Boolean).concat(misc.includes);
  return {
    defines: splitList(tagText(vc, 'Define'), ',').concat(misc.defines),
    undefines: splitList(tagText(vc, 'Undefine'), ',').concat(misc.undefines),
    includes: includes,
    preincludes: misc.preincludes,
    standard: misc.standard,
    miscTokens: misc.tokens,
    ignored: misc.ignored,
    unsupported: misc.unsupported
  };
}

function variousControls(node) {
  if (!node) return {};
  const cads = (node.FileArmAds || node.TargetArmAds || node).Cads || {};
  return cads.VariousControls || {};
}

/** 目标级宏、取消定义和头文件路径。 */
function compilerFlags(targetXml, mdk) {
  const opt = targetXml.TargetOption || {};
  const flags = flagsFromControls(variousControls(opt), mdk, 'target');
  const targetArmAds = opt.TargetArmAds || {};
  const cads = targetArmAds.Cads || opt.Cads || {};
  if (tagText(cads, 'uC99') === '1') {
    flags.standard.push(tagText(cads, 'uGnu') === '1' ? '-std=gnu99' : '-std=c99');
  }
  if (tagText(targetXml, 'uAC6') === '1' && tagText(cads, 'v6Lang')) {
    flags.unsupported.push({ scope: 'target', option: 'v6Lang=' + tagText(cads, 'v6Lang'), reason: 'armclang-language-mode-not-mapped' });
  }
  return flags;
}

/** 文件自己的宏和头文件路径。追加在目标级后面，空字段不产生参数。 */
function fileLevelFlags(fileXml, mdk) {
  const opt = fileXml && fileXml.FileOption;
  if (!opt) return { defines: [], undefines: [], includes: [], preincludes: [], standard: [], ignored: [], unsupported: [] };
  return flagsFromControls(variousControls(opt), mdk, 'file');
}

/** 这一层的源文件，加上子组里的源文件。 */
function filesInGroup(group) {
  const files = list(group && group.Files && group.Files.File);
  const nested = list(group && group.Groups && group.Groups.Group);
  for (let i = 0; i < nested.length; i++) {
    const inner = filesInGroup(nested[i]);
    for (let j = 0; j < inner.length; j++) files.push(inner[j]);
  }
  return files;
}

function appendFlags(args, mdk, flags) {
  for (let i = 0; i < flags.includes.length; i++) {
    const abs = path.isAbsolute(flags.includes[i]) ? normPath(flags.includes[i]) : absFromMdk(mdk, flags.includes[i]);
    if (abs) args.push('-I' + abs);
  }
  for (let i = 0; i < (flags.preincludes || []).length; i++) {
    const abs = path.isAbsolute(flags.preincludes[i]) ? normPath(flags.preincludes[i]) : absFromMdk(mdk, flags.preincludes[i]);
    if (abs) args.push('-include', abs);
  }
  for (let i = 0; i < flags.undefines.length; i++) args.push('-U' + flags.undefines[i]);
  for (let i = 0; i < flags.defines.length; i++) args.push('-D' + flags.defines[i]);
  for (let i = 0; i < (flags.standard || []).length; i++) args.push(flags.standard[i]);
  return args;
}

/** 判断 ARMCC 选项是否会把编译产物写到工程目录。 */
function armccWritesOutputOption(token) {
  if (token === '-S') return true;
  const name = String(token || '').split('=')[0].toLowerCase();
  return ['-o', '--output', '--depend', '--list', '--emit_asm', '--pch', '--create_pch', '--interleave', '--asm'].includes(name);
}

/** 找出 MiscControls 中已经由结构化字段转换的参数，透传其余选项并列出被省略的输出选项。 */
function armccMiscPassThrough(tokens, omitted) {
  const out = [];
  for (let i = 0; i < (tokens || []).length; i++) {
    const token = tokens[i];
    if (token === '-D' || token === '-U' || token === '-I' || token === '-include' || token === '--preinclude') {
      i += 1;
      continue;
    }
    if (/^(?:-D|-U|-I).+/.test(token)
      || /^--(?:define|undefine|preinclude)=/.test(token)
      || /^(?:(?:--c|--std=)(?:90|99|11)|-std=(?:c|gnu)?(?:90|99|11))$/i.test(token)) continue;
    if (armccWritesOutputOption(token)) {
      if (omitted) omitted.push(token);
      if (token.indexOf('=') < 0 && i + 1 < tokens.length && !/^[-/]/.test(tokens[i + 1])) i += 1;
      continue;
    }
    if (token === '--via' || token === '-via') {
      if (omitted) omitted.push(token);
      i += 1;
      continue;
    }
    if (/^(?:--via|-via)=/.test(token)) {
      if (omitted) omitted.push(token);
      continue;
    }
    out.push(token);
  }
  return out;
}

/** 把结构化宏、头文件、标准和 ARMCC 专用字段转换成真实 ARMCC 参数。 */
function appendArmccFlags(args, mdk, flags, cads, omitted) {
  const controls = cads || {};
  if (tagText(controls, 'interw') === '1') args.push('--apcs=interwork');
  if (tagText(controls, 'Ropi') === '1') args.push('--apcs=/ropi');
  if (tagText(controls, 'Rwpi') === '1') args.push('--apcs=/rwpi');
  const optim = tagText(controls, 'Optim');
  const optimMap = { '1': '-O0', '2': '-O1', '3': '-O2', '4': '-O3' };
  if (optimMap[optim]) args.push(optimMap[optim]);
  if (tagText(controls, 'oTime') === '1') args.push('-Otime');
  if (tagText(controls, 'SplitLS') === '1') args.push('--split_ldm');
  if (tagText(controls, 'OneElfS') === '1') args.push('--split_sections');
  if (tagText(controls, 'Strict') === '1') args.push('--strict');
  if (tagText(controls, 'EnumInt') === '1') args.push('--enum_is_int');
  if (tagText(controls, 'PlainCh') === '1') args.push('--signed_chars');
  if (tagText(controls, 'useXO') === '1') args.push('--execute_only');
  if (tagText(controls, 'wLevel') === '1') args.push('-W');
  if (tagText(controls, 'uThumb') === '1') args.push('--thumb');
  if (tagText(controls, 'uGnu') === '1') args.push('--gnu');
  if (tagText(controls, 'uC99') === '1'
    && !(flags.standard || []).some((item) => /^-std=(?:gnu|c)?99$/i.test(item))) args.push('--c99');
  for (let i = 0; i < (flags.standard || []).length; i++) {
    const standard = String(flags.standard[i] || '');
    const match = standard.match(/^-std=(gnu|c)?(90|99|11)$/i);
    if (!match) continue;
    if (match[2] === '99') args.push('--c99');
    else if (match[2] === '11') args.push('--c11');
    if (/^gnu/i.test(match[1] || '') && tagText(controls, 'uGnu') !== '1') args.push('--gnu');
  }
  for (let i = 0; i < (flags.includes || []).length; i++) {
    const include = path.isAbsolute(flags.includes[i]) ? flags.includes[i] : absFromMdk(mdk, flags.includes[i]);
    if (include) args.push('-I' + include);
  }
  for (let i = 0; i < (flags.preincludes || []).length; i++) {
    const include = path.isAbsolute(flags.preincludes[i]) ? flags.preincludes[i] : absFromMdk(mdk, flags.preincludes[i]);
    if (include) args.push('--preinclude=' + include);
  }
  for (let i = 0; i < (flags.undefines || []).length; i++) args.push('-U' + flags.undefines[i]);
  for (let i = 0; i < (flags.defines || []).length; i++) args.push('-D' + flags.defines[i]);
  // 未映射成结构化字段的选项仍交给 ARMCC；是否合法由真实编译器判断。
  args.push.apply(args, armccMiscPassThrough(flags.miscTokens, omitted));
  return args;
}

/** 生成目标级 ARMCC CPU、浮点、字节序和 C 编译选项。 */
function armccTargetArguments(targetXml, flags, mdk, omitted) {
  const option = targetXml.TargetOption || {};
  const arm = option.TargetArmAds || {};
  const misc = arm.ArmAdsMisc || {};
  const cads = arm.Cads || option.Cads || {};
  const out = [];
  const cpu = tagText(misc, 'AdsCpuType').replace(/^"|"$/g, '');
  if (cpu) out.push('--cpu=' + cpu);
  const vector = tagText(misc, 'RvdsVP');
  if (/cortex-m7/i.test(cpu) && vector === '3') out.push('--fpu=fpv5-d16');
  else if (/cortex-m7/i.test(cpu) && vector !== '' && vector !== '0') out.push('--fpu=fpv5-sp');
  else if (/cortex-m4/i.test(cpu) && vector !== '' && vector !== '0') out.push('--fpu=fpv4-sp');
  if (tagText(misc, 'BigEnd') === '1') out.push('--bigend');
  if (compilerInfo(targetXml).family !== 'armcc5') return out;
  return appendArmccFlags(out, mdk, flags, cads, omitted);
}

/** 生成单个文件额外的 ARMCC 宏、头文件和语言选项。 */
function armccFileArguments(fileXml, flags, mdk, omitted) {
  const cads = fileXml && fileXml.FileOption && fileXml.FileOption.FileArmAds
    ? fileXml.FileOption.FileArmAds.Cads || {} : {};
  return appendArmccFlags([], mdk, flags, cads, omitted);
}

/** 只用一层或合并后的标志生成 clang 参数，供虚拟 header 校验使用。 */
function compileArguments(flags, mdk) {
  return appendFlags(['clang'], mdk, flags);
}

function isCSource(rel) {
  return /\.(c|cc|cpp|cxx)$/i.test(String(rel || ''));
}

function parseProject(xml) {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) {
    const err = new Error('Invalid Keil XML: ' + valid.err.msg + ' (line ' + valid.err.line + ')');
    err.code = 'ZKZ_INVALID_XML';
    throw err;
  }
  return new XMLParser({ parseTagValue: false, processEntities: true, htmlEntities: true }).parse(xml).Project || {};
}

function compilerInfo(targetXml) {
  const uAC6 = tagText(targetXml, 'uAC6');
  const used = tagText(targetXml, 'pCCUsed');
  const family = uAC6 === '1' ? 'armclang' : (used.indexOf('ARMCC') >= 0 || uAC6 === '0' ? 'armcc5' : 'keil');
  return {
    family: family,
    uAC6: uAC6,
    version: used,
    fidelity: family === 'armclang' ? 'partial' : 'partial-armcc-builtins'
  };
}

function buildCompileCommands(xml, mdk, targetName) {
  const project = parseProject(xml);
  const target = pickTarget(list(project.Targets && project.Targets.Target), targetName);
  const flags = compilerFlags(target, mdk);
  const armccOmittedOptions = [];
  const armccTarget = armccTargetArguments(target, flags, mdk, armccOmittedOptions);
  const baseArgs = compileArguments(flags, mdk);
  const dir = normPath(mdk);
  const entries = [];
  const details = [];
  const unsupported = (flags.unsupported || []).map((x) => Object.assign({}, x));
  const ignored = (flags.ignored || []).map((x) => Object.assign({}, x));
  const compiler = compilerInfo(target);
  if (compiler.family === 'armcc5') {
    unsupported.push({ scope: 'compiler', option: compiler.version || 'ARMCC5', reason: 'clangd-does-not-emulate-all-armcc-builtins' });
  } else if (compiler.family === 'armclang') {
    unsupported.push({ scope: 'compiler', option: compiler.version || 'ARMCLANG', reason: 'clangd-uses-clang-frontend-and-may-differ-from-armclang' });
  }
  const targetArmAds = (target.TargetOption || {}).TargetArmAds || {};
  const cpu = tagText(targetArmAds.ArmAdsMisc, 'AdsCpuType').replace(/^"|"$/g, '');
  if (cpu) unsupported.push({ scope: 'target', option: cpu, reason: 'cpu-predefined-macros-not-fully-emulated' });
  const groups = list(target.Groups && target.Groups.Group);
  const files = [];
  for (let g = 0; g < groups.length; g++) {
    const inner = filesInGroup(groups[g]);
    for (let j = 0; j < inner.length; j++) files.push(inner[j]);
  }
  for (let i = 0; i < files.length; i++) {
    const fileXml = files[i];
    const type = tagText(fileXml, 'FileType');
    if (type !== '1' && type !== '8') continue;
    const common = fileXml.FileOption && fileXml.FileOption.CommonProperty;
    if (tagText(common, 'IncludeInBuild') === '0') continue;
    const rel = tagText(fileXml, 'FilePath');
    if (!isCSource(rel)) continue;
    const file = absFromMdk(mdk, rel);
    if (!file) continue;
    const own = fileLevelFlags(fileXml, mdk);
    const fileOmittedOptions = [];
    const armccArguments = armccTarget.concat(armccFileArguments(fileXml, own, mdk, fileOmittedOptions));
    entries.push({
      arguments: appendFlags(baseArgs.slice(), mdk, own),
      directory: dir,
      file: file
    });
    details.push({
      file: file,
      targetFlags: flags,
      fileFlags: own,
      unsupported: unsupported.concat(own.unsupported || []),
      ignored: ignored.concat(own.ignored || []),
      compiler: compiler,
      armccArguments: compiler.family === 'armcc5' ? armccArguments : [],
      armccOmittedOptions: compiler.family === 'armcc5'
        ? armccOmittedOptions.concat(fileOmittedOptions) : []
    });
  }
  return {
    target: tagText(target, 'TargetName'),
    entries: entries,
    details: details,
    targetFlags: flags,
    unsupported: unsupported,
    ignored: ignored,
    compiler: compiler
  };
}

/** 按指定机型用共享布局算出工程、目录和目标，不改设置。 */
function resolveKeilLayoutForFlavor(root, flavor) {
  const want = normalizeFlavor(flavor);
  return resolveShared(root, layoutOptionsFromGet(function (key, fallback) {
    if (key === 'flavor') return want;
    return get(root, 'keil', key, fallback);
  }));
}

/** 读取一个 Keil 工程里的全部 Target，不写任何文件。 */
function projectTargets(layout) {
  if (!layout || !layout.projectFile || !fs.existsSync(layout.projectFile)) return [];
  const xml = fs.readFileSync(layout.projectFile, 'utf8').replace(/^\uFEFF/, '');
  const project = parseProject(xml);
  const targets = list(project.Targets && project.Targets.Target);
  const mdk = layout.mdk || layout.projectDir || path.dirname(layout.projectFile);
  return targets.map((target) => {
    const name = tagText(target, 'TargetName');
    const built = buildCompileCommands(xml, mdk, name);
    return {
      name: name,
      sourceCount: built.entries.length,
      compiler: built.compiler,
      defines: splitList(tagText(variousControls(target.TargetOption || {}), 'Define'), ','),
      undefines: splitList(tagText(variousControls(target.TargetOption || {}), 'Undefine'), ','),
      includeCount: splitList(tagText(variousControls(target.TargetOption || {}), 'IncludePath'), ';').length,
      ignored: built.ignored,
      unsupported: built.unsupported
    };
  });
}

/** 列出 F429、H750 的工程和可用 Target；只读文件。 */
function listConfigurations(root) {
  const current = resolveKeilLayout(root);
  const configurations = [];
  for (const flavor of ['f429', 'h750']) {
    const layout = flavor === current.flavor ? current : resolveKeilLayoutForFlavor(root, flavor);
    const exists = !!(layout && layout.projectFile && fs.existsSync(layout.projectFile));
    const item = {
      flavor: flavor,
      label: flavor === 'h750' ? 'H750' : 'F429',
      current: flavor === current.flavor,
      project: layout && layout.projectFile || '',
      exists: exists,
      selectedTarget: layout && layout.defaultTarget || '',
      targets: [],
      error: null
    };
    if (exists) {
      try { item.targets = projectTargets(layout); }
      catch (e) { item.error = String(e && e.message ? e.message : e); }
    }
    configurations.push(item);
  }
  return { current: { flavor: current.flavor, target: current.defaultTarget || '' }, configurations: configurations };
}

/** 读取指定机型和目标的完整编译参数；只在内存中生成，不写工作区。 */
function resolveTargetConfiguration(root, opts) {
  const options = opts || {};
  const current = resolveKeilLayout(root);
  const flavor = options.flavor ? normalizeFlavor(options.flavor) : current.flavor;
  const layout = flavor === current.flavor ? current : resolveKeilLayoutForFlavor(root, flavor);
  if (!layout.projectFile || !fs.existsSync(layout.projectFile)) {
    throw new Error('找不到 ' + (flavor === 'h750' ? 'H750' : 'F429') + ' 的 Keil 工程');
  }
  const targetName = options.target != null && String(options.target).trim()
    ? String(options.target).trim() : (layout.defaultTarget || '');
  const xml = fs.readFileSync(layout.projectFile, 'utf8').replace(/^\uFEFF/, '');
  const mdk = layout.mdk || layout.projectDir || path.dirname(layout.projectFile);
  const built = buildCompileCommands(xml, mdk, targetName);
  return {
    flavor: flavor,
    requestedTarget: targetName,
    target: built.target,
    layout: layout,
    projectFile: layout.projectFile,
    mdk: mdk,
    xml: xml,
    built: built,
    compiler: built.compiler,
    unsupported: built.unsupported,
    ignored: built.ignored,
    virtual: !!(options.flavor && flavor !== current.flavor) || !!(options.target && targetName !== current.defaultTarget)
  };
}

/** 在内存编译配置里找某个源文件的详细参数，没找到返回 null。 */
function compileDetailForFile(config, file) {
  if (!config || !config.built) return null;
  const want = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  const details = config.built.details || [];
  for (let i = 0; i < details.length; i++) {
    const got = process.platform === 'win32' ? path.resolve(details[i].file).toLowerCase() : path.resolve(details[i].file);
    if (got === want) return details[i];
  }
  return null;
}

function projectFileOf(layout) {
  if (layout && layout.projectFile && fs.existsSync(layout.projectFile)) return layout.projectFile;
  const mdk = layout && (layout.mdk || layout.projectDir);
  const name = layout && layout.uvproj;
  if (mdk && name) {
    const p = path.join(mdk, name);
    if (fs.existsSync(p)) return p;
  }
  return '';
}

/** 内容有变化时先写同目录临时文件再替换，返回是否改写过。 */
function writeIfChanged(file, text) {
  try {
    if (fs.readFileSync(file, 'utf8') === text) return false;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  try {
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch (_) { /* 临时文件可能还没建出来 */ }
    throw err;
  }
  return true;
}

const compileCaches = new Map();
const COMPILE_CACHE_SLOTS = 4;

function compileCommandsCachePath(root) {
  return path.join(root, '.zkz', 'run', 'compile-commands-cache.json');
}

/** 返回编译数据库分槽缓存的数据目录。扩展宿主线程调用。 */
function compileCommandsCacheDir(root) {
  return path.join(root, '.zkz', 'run', 'compile-commands-cache');
}

/** 返回指定缓存键的数据文件路径。扩展宿主线程调用。 */
function compileCommandsCacheDataPath(root, key) {
  return path.join(compileCommandsCacheDir(root), String(key) + '.json');
}

/** 返回按工程隔离的内存缓存表，并按最近使用维护最多四个槽位。扩展宿主线程调用。 */
function compileCacheMap(root, create) {
  const key = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  let map = compileCaches.get(key);
  if (!map && create) {
    map = new Map();
    compileCaches.set(key, map);
  }
  return map || null;
}

/** 从当前工程的内存多槽缓存读取一个键，命中后移到最近使用位置。扩展宿主线程调用。 */
function readMemoryCompileCommands(root, key) {
  const map = compileCacheMap(root, false);
  if (!map || !map.has(key)) return null;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

/** 把一个结果放入当前工程的内存多槽缓存并裁掉最旧槽位。扩展宿主线程调用。 */
function rememberMemoryCompileCommands(root, cached) {
  const map = compileCacheMap(root, true);
  map.delete(cached.key);
  map.set(cached.key, cached);
  while (map.size > COMPILE_CACHE_SLOTS) map.delete(map.keys().next().value);
}

/** 这次工程内容的摘要。生成规则变了就换版本前缀，避免用上旧结果。扩展宿主线程调用。 */
function compileCommandsCacheKey(mdk, xml, flavor, targetName) {
  return crypto.createHash('sha1')
    .update('v5\0' + path.resolve(mdk))
    .update('\0' + xml)
    .update('\0' + (flavor || ''))
    .update('\0' + targetName)
    .digest('hex');
}

/** 校验一个缓存对象并解析内嵌编译数据库，内容坏了返回 null。扩展宿主线程调用。 */
function validatePersistedCompileCommands(obj, key) {
  if (!obj || obj.key !== key || typeof obj.text !== 'string') return null;
  let entries;
  try { entries = JSON.parse(obj.text); } catch (_) { return null; }
  if (!Array.isArray(entries) || !entries.length) return null;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry.file !== 'string' || typeof entry.directory !== 'string' || !Array.isArray(entry.arguments)) {
      return null;
    }
  }
  return { key: key, text: obj.text, entries: entries, target: obj.target || '' };
}

/** 返回磁盘索引里的缓存槽元数据；旧单槽格式只返回它的键。扩展宿主线程调用。 */
function readCompileCacheIndex(file) {
  let obj;
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return []; }
  if (obj && obj.version === 2 && Array.isArray(obj.entries)) {
    return obj.entries.filter((item) => item && typeof item.key === 'string')
      .map((item) => ({ key: item.key, target: item.target || '', updatedAt: item.updatedAt || '' }));
  }
  if (obj && typeof obj.key === 'string') return [{ key: obj.key, target: obj.target || '', updatedAt: '' }];
  return [];
}

/** 从多槽磁盘缓存读取指定键，兼容旧的单槽文件；内容坏了返回 null。扩展宿主线程调用。 */
function readPersistedCompileCommands(root, key) {
  const file = compileCommandsCachePath(root);
  let obj;
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
  if (obj && obj.key === key) {
    const legacy = validatePersistedCompileCommands(obj, key);
    if (legacy) legacy.legacy = true;
    return legacy;
  }
  const metadata = readCompileCacheIndex(file).find((item) => item.key === key);
  if (!metadata) return null;
  try { return validatePersistedCompileCommands(JSON.parse(fs.readFileSync(compileCommandsCacheDataPath(root, key), 'utf8')), key); }
  catch (_) { return null; }
}

/** 把这次解析结果写入分槽数据文件，并更新至多四个槽位的索引。写失败不影响编译数据库。扩展宿主线程调用。 */
function writePersistedCompileCommands(root, cached) {
  try {
    writeIfChanged(compileCommandsCacheDataPath(root, cached.key), JSON.stringify({
      key: cached.key,
      text: cached.text,
      target: cached.target
    }, null, 2) + '\n');
    const file = compileCommandsCachePath(root);
    const entries = readCompileCacheIndex(file).filter((item) => item.key !== cached.key);
    entries.unshift({ key: cached.key, target: cached.target || '', updatedAt: new Date().toISOString() });
    const kept = entries.slice(0, COMPILE_CACHE_SLOTS);
    writeIfChanged(file, JSON.stringify({ version: 2, entries: kept }, null, 2) + '\n');
    const active = new Set(kept.map((item) => item.key + '.json'));
    try {
      for (const name of fs.readdirSync(compileCommandsCacheDir(root))) {
        if (name.endsWith('.json') && !active.has(name)) fs.unlinkSync(path.join(compileCommandsCacheDir(root), name));
      }
    } catch (_) { /* 数据目录不存在或清理失败时不影响本次缓存 */ }
  } catch (_) { /* 持久化失败仍继续写出 compile_commands */ }
}

/** 生成 compile_commands。先用内存，没有再读磁盘缓存，都没有才解析工程。扩展宿主线程调用。 */
async function generateOnRoot(root, log) {
  const perfStart = process.hrtime.bigint();
  const layout = resolveKeilLayout(root);
  const proj = projectFileOf(layout);
  if (!proj) {
    const err = new Error('找不到 Keil 工程，compile_commands 没有刷新');
    err.code = 'ZKZ_NO_PROJECT';
    if (log) log(err.message);
    throw err;
  }
  const mdk = (layout && (layout.mdk || layout.projectDir)) || path.dirname(proj);
  const targetName = (layout && layout.defaultTarget) || '';
  const flavor = layout.flavor || '';
  if (log) log('generate compile_commands flavor=' + flavor + ' uvproj=' + path.basename(proj) + ' target=' + targetName);
  const xml = fs.readFileSync(proj, 'utf8').replace(/^\uFEFF/, '');
  const projectDigest = crypto.createHash('sha1').update(xml, 'utf8').digest('hex');
  const cacheKey = compileCommandsCacheKey(mdk, xml, flavor, targetName);
  let memoryHit = false;
  let cacheHit = false;
  let cached = null;
  cached = readMemoryCompileCommands(root, cacheKey);
  if (cached) {
    memoryHit = true;
    cacheHit = true;
  } else {
    cached = readPersistedCompileCommands(root, cacheKey);
    if (cached) {
      rememberMemoryCompileCommands(root, cached);
      cacheHit = true;
      if (cached.legacy) {
        delete cached.legacy;
        writePersistedCompileCommands(root, cached);
      }
    }
  }
  if (!cached) {
    const built = buildCompileCommands(xml, mdk, targetName);
    if (!built.entries.length) throw new Error('目标 ' + built.target + ' 里没有 C 源文件');
    cached = {
      key: cacheKey,
      text: JSON.stringify(built.entries, null, 4) + '\n',
      entries: built.entries,
      target: built.target
    };
    rememberMemoryCompileCommands(root, cached);
    writePersistedCompileCommands(root, cached);
  }
  const text = cached.text;
  const src = path.join(mdk, 'compile_commands.json');
  const dst = path.join(root, 'compile_commands.json');
  const files = [];
  if (writeIfChanged(src, text)) files.push(src);
  if (path.resolve(src) !== path.resolve(dst) && writeIfChanged(dst, text)) files.push(dst);
  try {
    writeCompileCommandsStamp(root, {
      flavor: flavor,
      target: cached.target || targetName,
      projectFile: proj,
      projectDigest: projectDigest,
      outputDigest: crypto.createHash('sha1').update(text, 'utf8').digest('hex')
    });
  } catch (_) { /* ignore */ }
  if (log) log('compile_commands.json ready: ' + dst + ' (' + cached.entries.length + ')');
  recordPerf(root, 'zkz-code.generateCompileCommands', {
    ms: Number(process.hrtime.bigint() - perfStart) / 1e6,
    entries: cached.entries.length,
    flavor: flavor,
    target: targetName,
    cacheHit: cacheHit,
    memoryHit: memoryHit
  });
  return {
    status: 'generated',
    root: root,
    file: dst,
    files: files,
    branch: readHeadName(root),
    flavor: flavor,
    target: cached.target || targetName,
    entries: cached.entries.length,
    cacheHit: cacheHit,
    memoryHit: memoryHit
  };
}

async function refreshCompileCommands(root, opts) {
  const log = opts && opts.log;
  const force = !!(opts && opts.force);
  const cc = path.join(root, 'compile_commands.json');
  if (force || !fs.existsSync(cc)) {
    return generateOnRoot(root, log);
  }
  const layout = resolveKeilLayout(root);
  return {
    status: 'exists',
    root: root,
    file: cc,
    files: [],
    branch: readHeadName(root),
    flavor: layout.flavor || '',
    target: layout.defaultTarget || '',
    entries: null,
    cacheHit: true,
    memoryHit: false
  };
}

module.exports = {
  resolveKeilLayout,
  resolveKeilLayoutForFlavor,
  refreshCompileCommands,
  buildCompileCommands,
  listConfigurations,
  resolveTargetConfiguration,
  compileDetailForFile,
  analyzeMiscControls,
  compileArguments
};
