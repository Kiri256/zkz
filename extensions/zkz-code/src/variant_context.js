'use strict';

const path = require('path');
const {
  resolveTargetConfiguration,
  compileDetailForFile
} = require('./compile_commands');
const { loadVariantMacroTable } = require('./macros');

/** 把 -D 参数拆成宏名和值。 */
function splitDefine(text) {
  const raw = String(text || '');
  const eq = raw.indexOf('=');
  return eq < 0 ? { name: raw, value: '' } : { name: raw.slice(0, eq), value: raw.slice(eq + 1) };
}

/** 把一层宏定义转换成对象，后出现的同名项覆盖前面的项。 */
function defineMap(values) {
  const out = {};
  for (let i = 0; i < (values || []).length; i++) {
    const d = splitDefine(values[i]);
    if (d.name) out[d.name] = d.value;
  }
  return out;
}

/** 按 target、file 的顺序应用宏和取消定义，生成 clangd 启动宏和来源。 */
function compileInitialMacros(config, detail) {
  const targetFlags = detail ? detail.targetFlags : config.built.targetFlags;
  const fileFlags = detail ? detail.fileFlags : null;
  const macros = {};
  const origins = {};
  const layers = [
    { flags: targetFlags, kind: 'keil-target' },
    { flags: fileFlags, kind: 'keil-file' }
  ];
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer.flags) continue;
    for (let j = 0; j < (layer.flags.undefines || []).length; j++) {
      const name = layer.flags.undefines[j];
      delete macros[name];
      delete origins[name];
    }
    for (let j = 0; j < (layer.flags.defines || []).length; j++) {
      const d = splitDefine(layer.flags.defines[j]);
      if (!d.name) continue;
      macros[d.name] = d.value;
      origins[d.name] = { kind: layer.kind, file: config.projectFile, line: null };
    }
  }
  return { macros: macros, origins: origins };
}

/** 汇总各层宏来源并找出同名但动作或值不同的覆盖关系。 */
function macroEvidence(config, detail, table) {
  const targetFlags = detail ? detail.targetFlags : config.built.targetFlags;
  const fileFlags = detail ? detail.fileFlags : null;
  const sources = {
    keilTarget: {
      defines: defineMap(targetFlags && targetFlags.defines),
      undefines: (targetFlags && targetFlags.undefines || []).slice()
    },
    keilFile: fileFlags ? {
      defines: defineMap(fileFlags.defines),
      undefines: (fileFlags.undefines || []).slice()
    } : null,
    clangd: { operations: table.clangdOps || [] },
    ytVersion: { defines: {} }
  };
  const names = Object.keys(table.macros).sort();
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const source = table.origins && table.origins[name];
    if (source && source.kind === 'yt_version') sources.ytVersion.defines[name] = table.macros[name];
  }
  const refs = {};
  const add = (name, source, action, value) => {
    if (!refs[name]) refs[name] = [];
    refs[name].push({ source: source, action: action, value: value == null ? null : String(value) });
  };
  const addDefines = (source, values) => {
    for (const name of Object.keys(values || {}).sort()) add(name, source, 'define', values[name]);
  };
  const addUndefines = (source, values) => {
    for (let i = 0; i < (values || []).length; i++) add(values[i], source, 'undefine', null);
  };
  addDefines('keilTarget', sources.keilTarget.defines);
  addUndefines('keilTarget', sources.keilTarget.undefines);
  if (sources.keilFile) {
    addDefines('keilFile', sources.keilFile.defines);
    addUndefines('keilFile', sources.keilFile.undefines);
  }
  for (let i = 0; i < (sources.clangd.operations || []).length; i++) {
    const op = sources.clangd.operations[i];
    add(op.name, 'clangd', op.kind, op.value);
  }
  addDefines('ytVersion', sources.ytVersion.defines);
  const conflicts = [];
  for (const name of Object.keys(refs).sort()) {
    const list = refs[name];
    const signatures = new Set(list.map((x) => x.action + ':' + (x.value == null ? '' : x.value)));
    if (list.length > 1 && signatures.size > 1) conflicts.push({ name: name, values: list });
  }
  return { sources: sources, conflicts: conflicts };
}

/** 解析某个文件对应的内存编译配置、宏表和参数来源。 */
function buildVariantContext(root, file, opts) {
  const config = resolveTargetConfiguration(root, opts || {});
  const detail = compileDetailForFile(config, file);
  const initial = compileInitialMacros(config, detail);
  const table = loadVariantMacroTable({
    workspaceRoot: root,
    initialMacros: initial.macros,
    initialSources: initial.origins
  });
  let entry = null;
  for (let i = 0; i < config.built.entries.length; i++) {
    const same = process.platform === 'win32'
      ? path.resolve(config.built.entries[i].file).toLowerCase() === path.resolve(file).toLowerCase()
      : path.resolve(config.built.entries[i].file) === path.resolve(file);
    if (same) { entry = config.built.entries[i]; break; }
  }
  const evidence = macroEvidence(config, detail, table);
  return {
    root: path.resolve(root),
    file: path.resolve(file),
    flavor: config.flavor,
    target: config.target,
    mdk: config.mdk,
    projectFile: config.projectFile,
    virtual: config.virtual,
    detail: detail,
    targetFlags: detail ? detail.targetFlags : config.built.targetFlags,
    fileFlags: detail ? detail.fileFlags : null,
    entry: entry,
    table: table,
    compiler: config.compiler,
    unsupported: detail ? detail.unsupported : config.unsupported,
    ignored: detail ? detail.ignored : config.ignored,
    fileCoverage: entry ? 'direct' : (/\.[^.]*h[^.]*$/i.test(file) ? 'header-target-only' : 'missing'),
    macroSources: evidence.sources,
    macroConflicts: evidence.conflicts
  };
}

/** 生成虚拟配置的稳定签名，用于发现 clangd 检查期间的工程或宏变化。 */
function variantSignature(variant) {
  return JSON.stringify({
    flavor: variant.flavor,
    target: variant.target,
    project: variant.projectFile,
    table: variant.table.key,
    targetFlags: variant.targetFlags,
    fileFlags: variant.fileFlags,
    entry: variant.entry && variant.entry.arguments || null,
    compiler: variant.compiler
  });
}

module.exports = {
  splitDefine,
  defineMap,
  compileInitialMacros,
  macroEvidence,
  buildVariantContext,
  variantSignature
};
