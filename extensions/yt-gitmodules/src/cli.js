#!/usr/bin/env node
'use strict';

const path = require('path');
const { buildStatus } = require('./status');
const { prepareDevelopment, startDevelopment, resumeDevelopment, pinVersion } = require('./actions');
const { checkFromStatus } = require('./reports');
const { formatStatus, formatEnvironment } = require('./format');
const { configReport } = require('./config');
const { deliveryCheck, formatDelivery } = require('./delivery');

/** 解析命令行参数，返回位置参数和 --name 值映射；命令层同步调用。 */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

/** 输出状态、检查或动作结果，支持紧凑 JSON 与中文文本；命令层调用。 */
function emit(value, asJson, textFormatter) {
  process.stdout.write((asJson ? JSON.stringify(value, null, 2) : (textFormatter ? textFormatter(value) : JSON.stringify(value, null, 2))) + '\n');
}

/** 返回命令行帮助文本，说明无需插件的主要流程。 */
function usage() {
  return [
    '用法:',
    '  yt-gitmodules status --repo <产品仓> [--json]',
    '  yt-gitmodules check --repo <产品仓> [--mode development|delivery] [--json]',
    '  yt-gitmodules config --repo <产品仓> [--json]',
    '  yt-gitmodules start --repo <产品仓> --component <完整路径> --base <分支或标签> --branch <新分支> [--json]',
    '  yt-gitmodules resume --repo <产品仓> --component <完整路径> --branch <本地或远端分支> [--json]',
    '  yt-gitmodules pin --repo <产品仓> --component <完整路径> (--tag <标签> | --commit <提交号>) [--json]',
    '  yt-gitmodules delivery --repo <产品仓> [--base <基准提交>] [--fetch] [--require-build] [--json]',
    '',
    'start 会先获取 origin，再建立本地分支，不推送。',
    'resume 本地不存在时会获取 origin，从同名远端分支自动创建本地跟踪分支，不推送。',
    'pin 会更新子模块并只暂存产品仓 gitlink，不提交、不推送、不移动标签。'
  ].join('\n');
}

/** 执行命令行主流程，返回退出码给 Node 进程。 */
async function main(argv) {
  const parsed = parseArgs(argv);
  const command = parsed.positional[0] || 'help';
  const flags = parsed.flags;
  if (command === 'help' || flags.help) {
    process.stdout.write(usage() + '\n');
    return 0;
  }
  const repoRoot = path.resolve(String(flags.repo || process.cwd()));
  if (command === 'status') {
    emit(await buildStatus(repoRoot), !!flags.json, formatStatus);
    return 0;
  }
  if (command === 'config') {
    emit(configReport(repoRoot), true);
    return 0;
  }
  if (command === 'check') {
    const report = await checkFromStatus(repoRoot, null, { mode: flags.mode ? String(flags.mode) : 'delivery' });
    emit(report, !!flags.json, formatEnvironment);
    return report.counts.error ? 1 : 0;
  }
  if (command === 'start') {
    if (!flags.component || !flags.base || !flags.branch) throw new Error('start 需要 --component、--base 和 --branch');
    const prepared = await prepareDevelopment(repoRoot, String(flags.component));
    const result = await startDevelopment({
      repoRoot,
      componentName: String(flags.component),
      prepared,
      baseRef: String(flags.base),
      branchName: String(flags.branch)
    });
    emit(result, !!flags.json);
    return 0;
  }
  if (command === 'resume') {
    if (!flags.component || !flags.branch) throw new Error('resume 需要 --component 和 --branch');
    const result = await resumeDevelopment({
      repoRoot,
      componentName: String(flags.component),
      branchName: String(flags.branch)
    });
    emit(result, !!flags.json);
    return 0;
  }
  if (command === 'pin') {
    if (!flags.component || (!flags.tag && !flags.commit)) throw new Error('pin 需要 --component 和 --tag 或 --commit');
    const result = await pinVersion({
      repoRoot,
      componentName: String(flags.component),
      target: flags.commit ? { type: 'commit', value: String(flags.commit) } : { type: 'tag', value: String(flags.tag) }
    });
    emit(result, !!flags.json);
    return 0;
  }
  if (command === 'delivery') {
    const result = await deliveryCheck({
      repoRoot: repoRoot,
      base: flags.base ? String(flags.base) : '',
      fetch: !!flags.fetch,
      requireBuild: !!flags['require-build']
    });
    emit(result, !!flags.json, formatDelivery);
    return result.ok ? 0 : 1;
  }
  throw new Error('未知命令: ' + command + '\n\n' + usage());
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write((error && error.message ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs, usage };
