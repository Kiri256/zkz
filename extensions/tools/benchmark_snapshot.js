'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(p * sorted.length) - 1);
  return sorted[index];
}

function summarize(samples) {
  const ms = samples.filter((item) => item.ok).map((item) => item.ms).filter(Number.isFinite);
  if (!ms.length) return { n: samples.length, failures: samples.length, p50Ms: null, p95Ms: null, bytes: 0 };
  return {
    n: samples.length, failures: samples.filter((item) => !item.ok).length,
    p50Ms: percentile(ms, 0.5), p95Ms: percentile(ms, 0.95),
    bytes: Math.round(samples.reduce((sum, item) => sum + (item.bytes || 0), 0) / samples.length)
  };
}

function runHelper(tool, profile, detail, iterations) {
  const source = arg('source', path.resolve(__dirname, '..'));
  const workspace = path.resolve(arg('workspace', ''));
  const result = spawnSync(process.execPath, [__filename, tool, profile, detail, '--helper',
    '--source', source, '--workspace', workspace, '--iterations', String(iterations)
  ], { encoding: 'utf8', windowsHide: true, timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) return [{ ok: false, ms: 0, bytes: 0, error: result.stderr || result.stdout }];
  return JSON.parse(result.stdout).samples;
}

async function helper() {
  const tool = process.argv[2];
  const profile = process.argv[3];
  const detail = process.argv[4] || 'summary';
  const source = path.resolve(arg('source'));
  const workspace = path.resolve(arg('workspace'));
  const iterations = Math.max(1, Number(arg('iterations', '7')) || 7);
  const Module = require('module');
  const folder = { uri: { fsPath: workspace, scheme: 'file' } };
  const vscode = {
    workspace: {
      workspaceFolders: [folder], textDocuments: [], getWorkspaceFolder: () => folder,
      getConfiguration: (name) => ({ get: (key, fallback) => name === 'git' && key === 'path' ? 'git' : fallback, inspect: () => ({}) }),
      onDidChangeWorkspaceFolders: () => ({ dispose() { } })
    },
    window: { activeTextEditor: null, createOutputChannel: () => ({ appendLine() { }, show() { }, clear() { }, dispose() { } }) },
    commands: { executeCommand: async () => undefined, registerCommand: () => ({ dispose() { } }) },
    Uri: { file: (value) => ({ fsPath: value, scheme: 'file' }) }
  };
  const originalLoad = Module._load;
  Module._load = function (request) {
    if (request === 'vscode') return vscode;
    return originalLoad.apply(this, arguments);
  };
  const model = require(path.join(source, 'shared', 'workspace_model'));
  function setup() {
    if (tool === 'native') {
      const ext = require(path.join(source, 'yt-native', 'src', 'extension'));
      return () => ext.invokeAgentTool('yt_native_status', { detail: detail });
    }
    if (tool === 'code') {
      const ext = require(path.join(source, 'yt-code', 'src', 'extension'));
      return () => ext.invokeAgentTool('yt_code_context', { detail: detail });
    }
    if (tool === 'keil') {
      const ext = require(path.join(source, 'yt-keil', 'src', 'extension'));
      return () => ext.invokeAgentTool('yt_keil_status', { detail: detail, includeFlash: false });
    }
    if (tool === 'gitmodules') {
      const mcp = require(path.join(source, 'yt-gitmodules', 'src', 'mcp'));
      return () => mcp.invokeMcpTool('yt_gitmodules_status', { detail: detail }, workspace);
    }
    throw new Error('未知工具 ' + tool);
  }
  const invoke = setup();
  if (profile === 'warm') {
    try { await invoke(); } catch (_) { /* 正式采样记录失败 */ }
  }
  const samples = [];
  (async () => {
    for (let i = 0; i < iterations; i++) {
      if (profile === 'cold') model.clearWorkspaceCache(workspace);
      const started = process.hrtime.bigint();
      let ok = false;
      let bytes = 0;
      let error = '';
      try {
        const returned = await invoke();
        const text = returned && returned.ytMcpResult ? returned.text : (typeof returned === 'string' ? returned : JSON.stringify(returned));
        bytes = Buffer.byteLength(String(text), 'utf8');
        const parsed = JSON.parse(text);
        ok = parsed && !parsed.error;
        if (parsed.error) error = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || parsed.error.code;
      } catch (caught) {
        error = String(caught && caught.message || caught);
      }
      samples.push({ ok: ok, ms: Number(process.hrtime.bigint() - started) / 1e6, bytes: bytes, error: error });
    }
    console.log(JSON.stringify({ samples: samples }));
  })().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
}

function main() {
  if (process.argv.includes('--helper')) return helper();
  const workspace = path.resolve(arg('workspace', ''));
  if (!arg('workspace', '')) throw new Error('workspace path required');
  const iterations = Math.max(3, Number(arg('iterations', '7')) || 7);
  const source = path.resolve(arg('source', path.resolve(__dirname, '..')));
  process.argv.push('--source', source, '--workspace', workspace);
  const report = { schema: 1, workspace: workspace, source: source, node: process.version,
    platform: os.platform() + '-' + os.release(), generatedAt: new Date().toISOString(), summaries: {} };
  for (const tool of ['native', 'code', 'keil', 'gitmodules']) {
    for (const detail of ['summary', 'full']) {
      for (const profile of ['cold', 'warm']) {
        let samples = [];
        if (profile === 'cold') {
          for (let i = 0; i < iterations; i++) samples = samples.concat(runHelper(tool, profile, detail, 1));
        } else {
          samples = runHelper(tool, profile, detail, iterations + 1).slice(1);
        }
        report.summaries[[tool, profile, detail].join('.')] = summarize(samples);
      }
    }
  }
  const baselineFile = arg('baseline', '');
  const previousSource = arg('previous-source', '');
  let baseline = baselineFile ? JSON.parse(fs.readFileSync(path.resolve(baselineFile), 'utf8')) : null;
  if (!baseline && previousSource) {
    const child = spawnSync(process.execPath, [__filename, '--workspace', workspace, '--source', path.resolve(previousSource),
      '--iterations', String(iterations)], { encoding: 'utf8', windowsHide: true, timeout: 900000, maxBuffer: 64 * 1024 * 1024 });
    if (child.status !== 0) throw new Error('上一版基准失败: ' + child.stderr);
    baseline = JSON.parse(child.stdout);
  }
  if (baseline) {
    report.comparison = {};
    const maxRatio = Number(arg('max-p95-ratio', '1.5')) || 1.5;
    const regressions = [];
    for (const key of Object.keys(report.summaries)) {
      const current = report.summaries[key];
      const old = baseline.summaries && baseline.summaries[key];
      if (!old) continue;
      const p95Ratio = old.p95Ms && current.p95Ms ? current.p95Ms / old.p95Ms : null;
      const bytesRatio = old.bytes && current.bytes ? current.bytes / old.bytes : null;
      const item = { previous: old, current: current, p95Ratio: p95Ratio, bytesRatio: bytesRatio };
      report.comparison[key] = item;
      if (current.failures > old.failures || (p95Ratio != null && p95Ratio > maxRatio) || (bytesRatio != null && bytesRatio > maxRatio)) {
        regressions.push({ key: key, reason: current.failures > old.failures ? '失败数增加' : (p95Ratio != null && p95Ratio > maxRatio ? 'P95 回退' : '返回体积回退') });
      }
    }
    report.regressions = regressions;
    report.ok = regressions.length === 0;
  } else {
    report.ok = Object.values(report.summaries).every((item) => item.failures === 0);
  }
  const out = arg('out', path.join(source, 'dist', 'benchmark-results', 'snapshot-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'));
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: report.ok, out: path.resolve(out), summaries: report.summaries, regressions: report.regressions || [] }, null, 2));
  return report.ok ? 0 : 1;
}

if (process.argv.includes('--helper')) {
  helper().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
} else {
  try { process.exitCode = main(); }
  catch (error) { console.error(error.stack || error); process.exitCode = 1; }
}
