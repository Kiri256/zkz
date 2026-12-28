'use strict';

const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const { resolveKeilLayout } = require('./compile_commands');
const { requestCompileCommands } = require('./refresh_controller');
const { buildCodeContext } = require('./code_context');
const { revisionInfo, unverifiedCompileVerification } = require('./analysis_contract');
const { acquireProjectOperation } = loadShared('project_operation');

let gSwitchTail = Promise.resolve();

/** 把 F429、H750 或小写机型名规范成共享设置使用的值。 */
function normalizeFlavor(value) {
  const flavor = String(value || '').trim().toLowerCase();
  if (flavor !== 'f429' && flavor !== 'h750') throw new Error('机型只能是 F429 或 H750');
  return flavor;
}

/** 机型对应的显示名。 */
function flavorLabel(flavor) {
  return normalizeFlavor(flavor) === 'h750' ? 'H750' : 'F429';
}

/** 不写设置，按目标机型算出对应的 Keil 工程、目录和目标。 */
function layoutForFlavor(root, flavor) {
  const settings = loadShared('yt_settings');
  const { resolveKeilLayout: resolveShared, layoutOptionsFromGet } = loadShared('keil_layout');
  const targetFlavor = normalizeFlavor(flavor);
  return resolveShared(root, layoutOptionsFromGet(function (key, fallback) {
    if (key === 'flavor') return targetFlavor;
    return settings.get(root, 'keil', key, fallback);
  }));
}

/** 切换前确认目标机型的 Keil 工程确实存在，返回错误文本或空串。 */
function missingProject(root, flavor) {
  const layout = layoutForFlavor(root, flavor);
  if (layout.projectFile && fs.existsSync(layout.projectFile)) return '';
  return '找不到 ' + flavorLabel(flavor) + ' 的 Keil 工程: ' + path.normalize(layout.projectFile || '');
}

/** 返回切换结果中的配置摘要。 */
function resultOf(root, changed, refresh, context) {
  return {
    schema: 1,
    changed: changed,
    flavor: context.configuration.flavor,
    label: flavorLabel(context.configuration.flavor),
    revision: context.revision,
    revisionInfo: revisionInfo('configuration'),
    compileVerification: unverifiedCompileVerification('context'),
    configuration: {
      flavor: context.configuration.flavor,
      target: context.configuration.target,
      project: context.configuration.project
    },
    compileCommandsRefreshed: !!refresh,
    compileCommands: {
      status: context.compileCommands.status,
      current: context.compileCommands.current,
      reasons: context.compileCommands.reasons,
      entries: context.compileCommands.entries,
      digest: context.compileCommands.digest
    },
    refresh: refresh || null
  };
}

/**
 * 切换机型并等待编译数据库落到同一机型。失败时把机型改回原值并恢复旧数据库。
 * 已经是目标机型且数据库可用时不写任何文件。
 */
async function performSwitch(root, want, opts) {
  const resolved = path.resolve(String(root || ''));
  const current = resolveKeilLayout(resolved).flavor || 'f429';
  const before = buildCodeContext(resolved);
  if (current === want && before.compileCommands.current) {
    return resultOf(resolved, false, null, before);
  }

  const missing = current === want ? '' : missingProject(resolved, want);
  if (missing) throw new Error(missing);

  const settings = loadShared('yt_settings');
  let changed = false;
  let refresh;
  try {
    const selected = settings.selectFlavor(resolved, want);
    changed = selected !== current;
    refresh = await requestCompileCommands(resolved, { log: opts && opts.log });
    const context = buildCodeContext(resolved);
    if (context.configuration.flavor !== want || !context.compileCommands.current) {
      throw new Error('机型已写入，但 compile_commands 未跟上: ' + context.compileCommands.reasons.join(', '));
    }
    return resultOf(resolved, changed, refresh, context);
  } catch (error) {
    let rollback = '';
    if (changed) {
      try {
        settings.selectFlavor(resolved, current);
        await requestCompileCommands(resolved, { log: opts && opts.log });
      } catch (e) {
        rollback = '；回滚 ' + flavorLabel(current) + ' 也失败: ' + String(e && e.message ? e.message : e);
      }
    }
    const message = String(error && error.message ? error.message : error) + rollback;
    throw new Error(message);
  }
}

/** 把整次切换排到上一次切换之后，返回本次切换自己的结果。 */
function switchFlavor(root, requested, opts) {
  const want = normalizeFlavor(requested);
  const run = async () => {
    const lease = await acquireProjectOperation(root, {
      purpose: 'yt-code:switch-flavor', timeoutMs: opts && opts.waitTimeoutMs
    });
    try { return await performSwitch(root, want, opts); }
    finally { lease.release(); }
  };
  const pending = gSwitchTail.then(run, run);
  gSwitchTail = pending.catch(() => { /* 上一次失败不阻塞下一次切换 */ });
  return pending;
}

module.exports = { normalizeFlavor, flavorLabel, layoutForFlavor, switchFlavor };
