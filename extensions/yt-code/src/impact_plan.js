'use strict';

const path = require('path');

/** 把路径统一成正斜杠形式，返回用于模块比较的文本。扩展宿主和测试线程调用。 */
function slashPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

/** 计算文件相对工程根的路径，返回正斜杠文本。扩展宿主和测试线程调用。 */
function relativePath(root, file) {
  return slashPath(path.relative(path.resolve(root), path.resolve(file)));
}

/** 取文件所属模块名，返回 core/子模块、application/子模块 或顶层目录。扩展宿主和测试线程调用。 */
function moduleOf(root, file) {
  const parts = relativePath(root, file).split('/').filter(Boolean);
  if (!parts.length) return '';
  if (parts.length > 1 && (parts[0] === 'core' || parts[0] === 'application' || parts[0] === 'driver')) {
    return parts[0] + '/' + parts[1];
  }
  return parts[0];
}

/** 规范化模块过滤参数，未提供时返回空数组。扩展宿主和测试线程调用。 */
function normalizeModules(modules) {
  if (modules == null) return [];
  if (!Array.isArray(modules)) throw new Error('modules 必须是字符串数组');
  const out = [];
  const seen = new Set();
  for (const raw of modules) {
    const value = slashPath(String(raw || '').trim().toLowerCase()).replace(/\/+$/, '');
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** 判断相对路径是否位于任一指定模块，返回是否命中。扩展宿主和测试线程调用。 */
function matchesModules(rel, modules) {
  const value = String(rel || '').toLowerCase();
  const parts = value.split('/').filter(Boolean);
  for (const module of modules || []) {
    if (module.indexOf('/') >= 0) {
      if (value === module || value.startsWith(module + '/') || value.indexOf('/' + module + '/') >= 0
        || value.endsWith('/' + module)) return true;
    } else if (parts.includes(module)) {
      return true;
    }
  }
  return false;
}

/** 按模块轮转选择翻译单元，返回候选、选中列表和分层统计。扩展宿主和测试线程调用。 */
function selectImpactUnits(root, files, maxUnits, modules) {
  const requestedModules = normalizeModules(modules);
  const unique = Array.from(new Map((files || []).map((file) => {
    const abs = path.resolve(String(file));
    return [process.platform === 'win32' ? abs.toLowerCase() : abs, abs];
  })).values()).sort((a, b) => relativePath(root, a).localeCompare(relativePath(root, b)));
  const discoveredByModule = {};
  for (const file of unique) {
    const name = moduleOf(root, file);
    discoveredByModule[name] = (discoveredByModule[name] || 0) + 1;
  }
  const candidates = requestedModules.length
    ? unique.filter((file) => matchesModules(relativePath(root, file), requestedModules))
    : unique;
  const limit = Math.max(1, Math.min(256, Number(maxUnits) || 64));
  const groups = new Map();
  for (const file of candidates) {
    const name = moduleOf(root, file);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(file);
  }
  const names = Array.from(groups.keys()).sort();
  const selected = [];
  if (candidates.length <= limit) {
    selected.push.apply(selected, candidates);
  } else {
    const indexes = new Map(names.map((name) => [name, 0]));
    while (selected.length < limit) {
      let progressed = false;
      for (const name of names) {
        const group = groups.get(name);
        const index = indexes.get(name);
        if (index < group.length) {
          selected.push(group[index]);
          indexes.set(name, index + 1);
          progressed = true;
          if (selected.length >= limit) break;
        }
      }
      if (!progressed) break;
    }
  }
  const selectedByModule = {};
  for (const file of selected) {
    const name = moduleOf(root, file);
    selectedByModule[name] = (selectedByModule[name] || 0) + 1;
  }
  return {
    candidates: candidates,
    selected: selected,
    selection: {
      mode: requestedModules.length ? 'module-filter' : (candidates.length > limit ? 'stratified' : 'all'),
      requestedModules: requestedModules,
      totalDiscoveredUnits: unique.length,
      filteredOutUnits: unique.length - candidates.length,
      requestedUnits: candidates.length,
      selectedUnits: selected.length,
      discoveredByModule: discoveredByModule,
      selectedByModule: selectedByModule
    }
  };
}

module.exports = { relativePath, moduleOf, normalizeModules, matchesModules, selectImpactUnits };
