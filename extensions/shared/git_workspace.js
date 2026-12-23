'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** 返回可用 Git 可执行文件；native 替身通过 ZKZ_REAL_GIT 指定真实 Git。 */
function gitBin() {
  return (process.env.ZKZ_REAL_GIT && fs.existsSync(process.env.ZKZ_REAL_GIT))
    ? process.env.ZKZ_REAL_GIT : 'git';
}

/** 规范化比较路径，Windows 下不区分大小写和斜杠方向。 */
function comparable(value) {
  const resolved = path.resolve(String(value || ''));
  const normalized = resolved.replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** 判断 child 是否位于 root 内或等于 root。 */
function containsPath(root, child) {
  const base = comparable(root).replace(/\/$/, '');
  const target = comparable(child);
  return target === base || target.startsWith(base + '/');
}

/** 返回文件或目录最近一级包含 .git 的仓库根；找不到返回空串。 */
function findGitRoot(target) {
  if (!target) return '';
  let cur = path.resolve(String(target));
  try {
    if (!fs.statSync(cur).isDirectory()) cur = path.dirname(cur);
  } catch (_) {
    if (path.extname(cur)) cur = path.dirname(cur);
  }
  for (let i = 0; i < 64; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch (_) { /* 继续向上 */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

/** 解析 .gitmodules 的 path 和 branch，保持声明顺序。 */
function parseGitmodules(text) {
  const out = [];
  let current = null;
  const lines = String(text || '').split(/\r?\n/);
  const cleanValue = (value) => {
    const source = String(value || '');
    let v = '';
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source.charAt(i);
      if (escaped) {
        v += ch === 'n' ? '\n' : (ch === 't' ? '\t' : ch);
        escaped = false;
        continue;
      }
      if (ch === '\\' && quoted) { escaped = true; continue; }
      if (ch === '"') { quoted = !quoted; continue; }
      if (!quoted && (ch === '#' || ch === ';') && (i === 0 || /\s/.test(source.charAt(i - 1)))) break;
      v += ch;
    }
    v = v.trim();
    return v.replace(/\\/g, '/');
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const head = /^\s*\[submodule\s+"([^"]+)"\]\s*(?:[#;].*)?$/.exec(line);
    if (head) {
      current = { name: head[1], path: '', branch: '' };
      out.push(current);
      continue;
    }
    if (!current) continue;
    const prop = /^\s*(path|branch)\s*=\s*(.*?)\s*$/.exec(line);
    if (prop) current[prop[1]] = cleanValue(prop[2]);
  }
  return out.filter((item) => !!item.path);
}

/** 读取产品仓根目录的 .gitmodules；不存在返回空数组。 */
function readGitmodules(root) {
  try {
    const file = path.join(path.resolve(root), '.gitmodules');
    if (!fs.existsSync(file)) return [];
    return parseGitmodules(fs.readFileSync(file, 'utf8'));
  } catch (_) { return []; }
}

/** 执行只读 Git 命令，失败时按 allowFail 返回空串或抛错。 */
function gitText(root, args, allowFail) {
  try {
    return String(execFileSync(gitBin(), ['-C', path.resolve(root)].concat(args), {
      windowsHide: true, timeout: GIT_TIMEOUT_MS, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER
    }) || '');
  } catch (e) {
    if (allowFail) return '';
    throw e;
  }
}

/** 从 git ls-files --stage -z 中提取 gitlink 固定提交。 */
function gitlinkMap(root) {
  const map = new Map();
  const raw = gitText(root, ['ls-files', '--stage', '-z'], true);
  for (const rec of raw.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 3 || meta[0] !== '160000' || meta[2] !== '0') continue;
    map.set(rec.slice(tab + 1).replace(/\\/g, '/'), meta[1]);
  }
  return map;
}

/** 从产品仓 HEAD 树读取已提交的 Gitlink，返回路径到提交号的 Map。 */
function committedGitlinkMap(root) {
  const map = new Map();
  const raw = gitText(root, ['ls-tree', '-r', '-z', 'HEAD'], true);
  for (const rec of raw.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 3 || meta[0] !== '160000') continue;
    map.set(rec.slice(tab + 1).replace(/\\/g, '/'), meta[2]);
  }
  return map;
}

/** 返回指定路径的已提交和已暂存 Gitlink；路径省略时返回仓库内全部 Gitlink。 */
function gitlinkFacts(root, paths) {
  const committed = committedGitlinkMap(root);
  const staged = gitlinkMap(root);
  const names = Array.isArray(paths) && paths.length
    ? paths.map((item) => String(item || '').replace(/\\/g, '/')).filter(Boolean)
    : Array.from(new Set(Array.from(committed.keys()).concat(Array.from(staged.keys()))));
  const out = new Map();
  for (const rel of names) out.set(rel, {
    committedGitlink: committed.get(rel) || '',
    stagedGitlink: staged.get(rel) || ''
  });
  return out;
}

/** 解析子模块状态行，保留状态标记、实际提交、路径和分支提示。 */
function parseSubmoduleStatus(text) {
  const list = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    if (!rawLine) continue;
    const m = /^([ +\-U])([0-9a-f]{40}) (.+)$/.exec(rawLine);
    if (!m) continue;
    let rest = m[3];
    let branch = '';
    const suffix = /^(.*) \(([^()]*)\)$/.exec(rest);
    if (suffix) {
      rest = suffix[1];
      if (/^heads\//.test(suffix[2])) branch = suffix[2].slice(6);
    }
    list.push({ marker: m[1], sha: m[2], path: rest.replace(/\\/g, '/'), branch: branch });
  }
  return list;
}

/** 读取工作区状态中的路径集合；用于判断产品仓把子模块记为改动。 */
function statusPaths(root) {
  const set = new Set();
  const raw = gitText(root, ['status', '--porcelain=v1', '-z', '--ignore-submodules=none', '--untracked-files=normal', '--no-renames'], true);
  for (const rec of raw.split('\0')) {
    if (rec.length < 4) continue;
    set.add(rec.slice(3).replace(/\\/g, '/'));
  }
  return set;
}

/** 判断子模块仓库自身是否有未提交或未跟踪内容。 */
function repositoryDirty(root) {
  try {
    return gitText(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--no-renames'], true).length > 0;
  } catch (_) { return false; }
}

/** 返回产品仓及各已初始化子模块的稳定快照；没有 .gitmodules 时返回空列表。 */
function submoduleSnapshot(root) {
  const productRoot = path.resolve(String(root || ''));
  const mapped = readGitmodules(productRoot);
  if (!mapped.length) return { present: false, available: true, count: 0, submodules: [], error: '' };
  const pins = gitlinkMap(productRoot);
  const committedPins = committedGitlinkMap(productRoot);
  const parentChanged = statusPaths(productRoot);
  const statusText = gitText(productRoot, ['submodule', 'status', '--recursive'], true);
  const statusMap = new Map(parseSubmoduleStatus(statusText).map((item) => [item.path, item]));
  const known = new Map(mapped.map((item) => [item.path, item]));
  const paths = Array.from(new Set(Array.from(known.keys()).concat(Array.from(statusMap.keys())))).sort();
  const submodules = [];
  for (let i = 0; i < paths.length; i++) {
    const rel = paths[i].replace(/\\/g, '/');
    const declaration = known.get(rel) || { name: rel, path: rel, branch: '' };
    const absolutePath = path.resolve(productRoot, rel);
    const status = statusMap.get(rel) || null;
    const stagedGitlink = pins.get(rel) || '';
    const committedGitlink = committedPins.get(rel) || '';
    const gitlink = stagedGitlink || committedGitlink;
    const initialized = fs.existsSync(path.join(absolutePath, '.git'));
    const marker = status ? status.marker : (initialized ? '+' : '-');
    const head = marker === '-' ? '' : (status ? status.sha : '');
    const parentDirty = parentChanged.has(rel) || parentChanged.has(rel + '/');
    const dirty = initialized && parentDirty ? repositoryDirty(absolutePath) : false;
    const headDiffers = !!(gitlink && head && gitlink !== head);
    let state = 'clean';
    if (!initialized || marker === '-') state = 'uninitialized';
    else if (marker === 'U') state = 'conflict';
    else if (headDiffers) state = 'mismatch';
    else if (dirty || parentDirty) state = 'dirty';
    else if (marker === '+') state = 'mismatch';
    submodules.push({
      name: declaration.name || rel,
      path: rel,
      absolutePath: absolutePath,
      declaredBranch: declaration.branch || '',
      gitlink: gitlink,
      committedGitlink: committedGitlink,
      stagedGitlink: stagedGitlink,
      head: head,
      branch: status && status.branch || '',
      initialized: initialized,
      dirty: dirty,
      changed: dirty || headDiffers,
      matchesPin: !!(gitlink && head && gitlink === head),
      marker: marker,
      state: state
    });
  }
  return {
    present: true,
    available: statusText.length > 0 || pins.size > 0,
    count: submodules.length,
    submodules: submodules,
    error: statusText ? '' : '无法读取 git submodule status'
  };
}

/** 返回用于文件 Git 操作的最近仓库上下文；文件仍在产品根外时抛错。 */
function fileRepository(productRoot, file) {
  const root = path.resolve(String(productRoot || ''));
  const abs = path.isAbsolute(String(file || '')) ? path.resolve(String(file)) : path.resolve(root, String(file || ''));
  if (!containsPath(root, abs)) throw new Error('文件不在当前仓库中: ' + file);
  const repositoryRoot = findGitRoot(abs) || root;
  const repositoryRel = path.relative(repositoryRoot, abs).replace(/\\/g, '/');
  const productRel = path.relative(root, abs).replace(/\\/g, '/');
  return {
    productRoot: root,
    repositoryRoot: repositoryRoot,
    repositoryRel: repositoryRel,
    productRel: productRel,
    isSubmodule: comparable(repositoryRoot) !== comparable(root)
  };
}

/** 返回产品根和全部已初始化子模块根，产品根始终排在第一个。 */
function workspaceRepositories(root) {
  const product = path.resolve(String(root || ''));
  const snapshot = submoduleSnapshot(product);
  return [product].concat(snapshot.submodules
    .filter((item) => item.initialized)
    .map((item) => item.absolutePath));
}

/** 列出某仓库索引和工作区中的文件，返回相对仓库根的路径列表。 */
function listRepositoryFiles(root) {
  const raw = gitText(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], true);
  return raw.split('\0').filter(Boolean).map((item) => item.replace(/\\/g, '/')).sort();
}

/** 列出产品仓和已初始化子模块中的全部文件，返回产品仓相对路径。 */
function listWorkspaceFiles(root) {
  const product = path.resolve(String(root || ''));
  const files = listRepositoryFiles(product);
  const snapshot = submoduleSnapshot(product);
  for (const sub of snapshot.submodules) {
    if (!sub.initialized) continue;
    const list = listRepositoryFiles(sub.absolutePath);
    for (const rel of list) files.push(sub.path + '/' + rel);
  }
  return Array.from(new Set(files)).sort();
}

/** 规范化产品清单中的子模块路径，非法路径抛错。 */
function normalizeComponentPath(value) {
  const rel = String(value || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)
    || rel.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('.gitmodules 包含无效子模块路径: ' + String(value || ''));
  }
  return rel;
}

/** 按完整路径生成默认组件规则；process_<name> 使用同名分支和 -v 标签前缀。 */
function defaultComponent(rel) {
  const base = rel.split('/').pop();
  const conventional = /^process_[A-Za-z0-9_-]+$/.test(base);
  return {
    name: rel,
    path: rel,
    branchPrefix: conventional ? rel : '',
    tagPrefix: conventional ? rel + '-v' : '',
    required: false
  };
}

/** 校验并规范化组件清单，禁止记录版本和名称别名。 */
function validateComponentList(value) {
  if (!Array.isArray(value) || !value.length) throw new Error('组件映射必须是非空数组');
  const allowed = new Set(['path', 'branchPrefix', 'tagPrefix', 'branchPattern', 'tagPattern', 'required']);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const source = value[i];
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('组件映射第 ' + (i + 1) + ' 项必须是对象');
    for (const key of Object.keys(source)) {
      if (!allowed.has(key)) throw new Error('组件映射不允许记录 ' + key + '，只能记录 path、branchPrefix、tagPrefix、branchPattern、tagPattern、required');
    }
    const rel = normalizeComponentPath(source.path);
    if (seen.has(rel.toLowerCase())) throw new Error('组件目录重复: ' + rel);
    seen.add(rel.toLowerCase());
    if (source.required !== undefined && typeof source.required !== 'boolean') throw new Error('组件 ' + rel + ' 的 required 必须是布尔值');
    const item = {
      name: rel,
      path: rel,
      branchPrefix: String(source.branchPrefix || '').trim(),
      tagPrefix: String(source.tagPrefix || '').trim(),
      required: source.required !== false
    };
    for (const key of ['branchPattern', 'tagPattern']) {
      const pattern = String(source[key] || '').trim();
      if (!pattern) continue;
      try { new RegExp(pattern); }
      catch (error) { throw new Error('组件 ' + rel + ' 的 ' + key + ' 无效: ' + error.message); }
      item[key] = pattern;
    }
    out.push(item);
  }
  return out;
}

/** 读取并校验产品清单，返回组件覆盖和产品组合。 */
function readProductManifest(root) {
  const file = path.join(path.resolve(root), '.zkz-gitmodules.json');
  if (!fs.existsSync(file)) return { file: '', components: [], products: [] };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error('无法解析 .zkz-gitmodules.json: ' + error.message); }
  const allowed = new Set(['components', 'products']);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.keys(parsed).some((key) => !allowed.has(key))) {
    throw new Error('.zkz-gitmodules.json 只能包含 components 或 products 字段');
  }
  const components = parsed.components === undefined ? [] : validateComponentList(parsed.components);
  const products = [];
  const names = new Set();
  for (const item of Array.isArray(parsed.products) ? parsed.products : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('产品组合项必须是对象');
    const keys = Object.keys(item);
    if (keys.some((key) => !['name', 'branch', 'components'].includes(key))) throw new Error('产品组合只能包含 name、branch、components');
    const name = String(item.name || '').trim();
    const branch = String(item.branch || name).trim();
    const required = Array.isArray(item.components)
      ? Array.from(new Set(item.components.map(normalizeComponentPath))) : [];
    if (!name || !branch || !required.length) throw new Error('产品组合需要 name、branch 和非空 components');
    if (names.has(name)) throw new Error('产品名称重复: ' + name);
    names.add(name);
    products.push({ name: name, branch: branch, components: required });
  }
  return { file: file, components: components, products: products };
}

/** 合并 .gitmodules 自动发现和产品清单，返回四个扩展共用的组件与产品组合模型。 */
function componentModel(root) {
  const resolved = path.resolve(String(root || ''));
  const gitmodulesFile = path.join(resolved, '.gitmodules');
  const discovered = readGitmodules(resolved);
  const manifest = readProductManifest(resolved);
  const merged = discovered.map((item) => defaultComponent(normalizeComponentPath(item.path)));
  const overrides = [];
  const added = [];
  for (const component of manifest.components) {
    const index = merged.findIndex((item) => item.path.toLowerCase() === component.path.toLowerCase());
    if (index >= 0) { merged[index] = component; overrides.push(component.path); }
    else { merged.push(component); added.push(component.path); }
  }
  merged.sort((left, right) => left.path.localeCompare(right.path));
  const hasGitmodules = discovered.length > 0;
  const hasManifest = !!manifest.file;
  const source = hasManifest && hasGitmodules ? 'product+gitmodules'
    : hasManifest ? 'product' : hasGitmodules ? 'gitmodules' : 'none';
  return {
    root: resolved,
    components: merged,
    products: manifest.products,
    source: source,
    file: hasManifest ? manifest.file : (hasGitmodules ? gitmodulesFile : ''),
    files: [hasGitmodules ? gitmodulesFile : '', hasManifest ? manifest.file : ''].filter(Boolean),
    discoveredCount: discovered.length,
    overrides: overrides,
    added: added
  };
}

module.exports = {
  findGitRoot,
  fileRepository,
  parseGitmodules,
  readGitmodules,
  submoduleSnapshot,
  gitlinkFacts,
  normalizeComponentPath,
  defaultComponent,
  validateComponentList,
  readProductManifest,
  componentModel,
  workspaceRepositories,
  listRepositoryFiles,
  listWorkspaceFiles,
  containsPath,
  comparable
};
