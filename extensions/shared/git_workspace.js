'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, execFile } = require('child_process');

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_STATUS_CONFIG = process.platform === 'win32' ? ['-c', 'core.fscache=false'] : [];

/** 返回可用 Git 可执行文件；native 替身通过 YT_REAL_GIT 指定真实 Git。 */
function gitBin() {
  return (process.env.YT_REAL_GIT && fs.existsSync(process.env.YT_REAL_GIT))
    ? process.env.YT_REAL_GIT : 'git';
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

/** 异步执行只读 Git 命令，供多个子模块并发取状态；失败时按 allowFail 返回空串。 */
function gitTextAsync(root, args, allowFail) {
  return new Promise((resolve, reject) => {
    execFile(gitBin(), ['-C', path.resolve(root)].concat(args), {
      windowsHide: true, timeout: GIT_TIMEOUT_MS, encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER
    }, (error, stdout) => {
      if (error) {
        if (allowFail) resolve('');
        else reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

/** 从 ls-files --stage 的原始输出中提取 Gitlink；返回路径到提交号的 Map。 */
function parseStagedGitlinks(raw) {
  const map = new Map();
  for (const rec of String(raw || '').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 3 || meta[0] !== '160000' || meta[2] !== '0') continue;
    map.set(rec.slice(tab + 1).replace(/\\/g, '/'), meta[1]);
  }
  return map;
}

/** 从 ls-tree HEAD 的原始输出中提取已提交 Gitlink；返回路径到提交号的 Map。 */
function parseCommittedGitlinks(raw) {
  const map = new Map();
  for (const rec of String(raw || '').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 3 || meta[0] !== '160000') continue;
    map.set(rec.slice(tab + 1).replace(/\\/g, '/'), meta[2]);
  }
  return map;
}

/** 从 git ls-files --stage -z 中提取 gitlink 固定提交。 */
function gitlinkMap(root) {
  return parseStagedGitlinks(gitText(root, ['ls-files', '--stage', '-z'], true));
}

/** 异步提取已暂存 Gitlink；返回路径到提交号的 Map。 */
async function gitlinkMapAsync(root) {
  return parseStagedGitlinks(await gitTextAsync(root, ['ls-files', '--stage', '-z'], true));
}

/** 从产品仓 HEAD 树读取已提交的 Gitlink，返回路径到提交号的 Map。 */
function committedGitlinkMap(root) {
  return parseCommittedGitlinks(gitText(root, ['ls-tree', '-r', '-z', 'HEAD'], true));
}

/** 异步提取 HEAD 中已提交 Gitlink；返回路径到提交号的 Map。 */
async function committedGitlinkMapAsync(root) {
  return parseCommittedGitlinks(await gitTextAsync(root, ['ls-tree', '-r', '-z', 'HEAD'], true));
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

/** 异步返回指定路径的已提交和已暂存 Gitlink；路径省略时返回仓库内全部 Gitlink。扩展宿主线程异步调用。 */
async function gitlinkFactsAsync(root, paths) {
  const [committed, staged] = await Promise.all([committedGitlinkMapAsync(root), gitlinkMapAsync(root)]);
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

/** 用一次 porcelain v2 状态读取子模块分支、HEAD 和脏状态。 */
function parseRepositoryState(raw) {
  const records = raw.split('\0');
  let head = '';
  let branch = '';
  let dirty = false;
  for (const record of records) {
    if (!record) continue;
    if (record.startsWith('# branch.oid ')) {
      const value = record.slice('# branch.oid '.length).trim().toLowerCase();
      if (/^[0-9a-f]{40,64}$/.test(value)) head = value;
    } else if (record.startsWith('# branch.head ')) {
      const value = record.slice('# branch.head '.length).trim();
      if (value && value !== '(detached)' && value !== '(unknown)') branch = value;
    } else if (/^[12?u] /.test(record)) dirty = true;
  }
  return { head: head, branch: branch, dirty: dirty };
}

/** 读取一个仓库的分支、HEAD 和脏状态；返回稳定对象。 */
function repositoryState(root) {
  return parseRepositoryState(gitText(root, GIT_STATUS_CONFIG.concat(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal', '--no-renames']), true));
}

/** 异步读取一个仓库的分支、HEAD 和脏状态；返回稳定对象。 */
async function repositoryStateAsync(root) {
  return parseRepositoryState(await gitTextAsync(root, GIT_STATUS_CONFIG.concat(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal', '--no-renames']), true));
}

/** 收集子模块声明、Gitlink 和初始化标记；只读文件系统，不启动 Git。 */
function submoduleEntries(productRoot, mapped, pins, committedPins) {
  const known = new Map(mapped.map((item) => [item.path, item]));
  const paths = Array.from(known.keys()).sort();
  return paths.map((rel0) => {
    const rel = rel0.replace(/\\/g, '/');
    const declaration = known.get(rel) || { name: rel, path: rel, branch: '' };
    const absolutePath = path.resolve(productRoot, rel);
    const stagedGitlink = pins.get(rel) || '';
    const committedGitlink = committedPins.get(rel) || '';
    return {
      declaration: declaration,
      absolutePath: absolutePath,
      stagedGitlink: stagedGitlink,
      committedGitlink: committedGitlink,
      gitlink: stagedGitlink || committedGitlink,
      initialized: fs.existsSync(path.join(absolutePath, '.git')),
      path: rel
    };
  });
}

/** 合并子模块声明和各仓库现场状态；返回公共快照对象。 */
function finishSubmoduleSnapshot(pins, committedPins, entries, repositories) {
  const submodules = entries.map((entry, index) => {
    const repository = repositories[index] || { head: '', branch: '', dirty: false };
    const head = repository.head;
    const dirty = repository.dirty;
    const headDiffers = !!(entry.gitlink && head && entry.gitlink !== head);
    let state = 'clean';
    if (!entry.initialized) state = 'uninitialized';
    else if (headDiffers) state = 'mismatch';
    else if (dirty) state = 'dirty';
    else if (!head) state = 'uninitialized';
    return {
      name: entry.declaration.name || entry.path,
      path: entry.path,
      absolutePath: entry.absolutePath,
      declaredBranch: entry.declaration.branch || '',
      gitlink: entry.gitlink,
      committedGitlink: entry.committedGitlink,
      stagedGitlink: entry.stagedGitlink,
      head: head,
      branch: repository.branch,
      initialized: entry.initialized,
      dirty: dirty,
      changed: dirty || headDiffers,
      matchesPin: !!(entry.gitlink && head && entry.gitlink === head),
      marker: state === 'uninitialized' ? '-' : (state === 'mismatch' ? '+' : ' '),
      state: state
    };
  });
  return {
    present: true,
    available: pins.size > 0 || committedPins.size > 0,
    count: submodules.length,
    submodules: submodules,
    error: pins.size > 0 || committedPins.size > 0 ? '' : '无法读取产品仓 Gitlink'
  };
}

/** 返回产品仓及各已初始化子模块的稳定快照；没有 .gitmodules 时返回空列表。 */
function submoduleSnapshot(root) {
  const productRoot = path.resolve(String(root || ''));
  const mapped = readGitmodules(productRoot);
  if (!mapped.length) return { present: false, available: true, count: 0, submodules: [], error: '' };
  const pins = gitlinkMap(productRoot);
  const committedPins = committedGitlinkMap(productRoot);
  const entries = submoduleEntries(productRoot, mapped, pins, committedPins);
  const repositories = entries.map((entry) => entry.initialized
    ? repositoryState(entry.absolutePath) : { head: '', branch: '', dirty: false });
  return finishSubmoduleSnapshot(pins, committedPins, entries, repositories);
}

/** 并发读取产品仓 Gitlink 和全部子模块状态；返回与同步快照相同的结构。 */
async function submoduleSnapshotAsync(root) {
  const productRoot = path.resolve(String(root || ''));
  const mapped = readGitmodules(productRoot);
  if (!mapped.length) return { present: false, available: true, count: 0, submodules: [], error: '' };
  const pinsReady = gitlinkMapAsync(productRoot);
  const committedReady = committedGitlinkMapAsync(productRoot);
  const pins = await pinsReady;
  const committedPins = await committedReady;
  const entries = submoduleEntries(productRoot, mapped, pins, committedPins);
  const repositories = await Promise.all(entries.map((entry) => entry.initialized
    ? repositoryStateAsync(entry.absolutePath) : Promise.resolve({ head: '', branch: '', dirty: false })));
  return finishSubmoduleSnapshot(pins, committedPins, entries, repositories);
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
function listWorkspaceFiles(root, knownSnapshot) {
  const product = path.resolve(String(root || ''));
  const files = listRepositoryFiles(product);
  const snapshot = knownSnapshot || submoduleSnapshot(product);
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

/** 按路径和 .gitmodules 声明分支生成默认组件规则；未声明分支时沿用 process_ 约定。 */
function defaultComponent(rel, declaredBranch) {
  const base = rel.split('/').pop();
  const conventional = /^process_[A-Za-z0-9_-]+$/.test(base);
  const declared = String(declaredBranch || '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
  const branchPrefix = declared && declared !== '.' ? declared : (conventional ? rel : '');
  return {
    name: rel,
    path: rel,
    branchPrefix: branchPrefix,
    tagPrefix: branchPrefix ? branchPrefix + '-v' : '',
    required: true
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
  const file = path.join(path.resolve(root), '.yt-gitmodules.json');
  if (!fs.existsSync(file)) return { file: '', components: [], products: [] };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error('无法解析 .yt-gitmodules.json: ' + error.message); }
  const allowed = new Set(['components', 'products']);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.keys(parsed).some((key) => !allowed.has(key))) {
    throw new Error('.yt-gitmodules.json 只能包含 components 或 products 字段');
  }
  const componentFields = Array.isArray(parsed.components)
    ? parsed.components.map((item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.keys(item) : []) : [];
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
  return { file: file, components: components, componentFields: componentFields, products: products };
}

/** 合并 .gitmodules 自动发现和产品清单，返回四个扩展共用的组件与产品组合模型。 */
function componentModel(root) {
  const resolved = path.resolve(String(root || ''));
  const gitmodulesFile = path.join(resolved, '.gitmodules');
  const discovered = readGitmodules(resolved);
  const manifest = readProductManifest(resolved);
  const merged = discovered.map((item) => defaultComponent(normalizeComponentPath(item.path), item.branch));
  const overrides = [];
  const added = [];
  for (let manifestIndex = 0; manifestIndex < manifest.components.length; manifestIndex++) {
    const component = manifest.components[manifestIndex];
    const fields = new Set(manifest.componentFields[manifestIndex] || []);
    const index = merged.findIndex((item) => item.path.toLowerCase() === component.path.toLowerCase());
    if (index >= 0) {
      const base = merged[index];
      const value = Object.assign({}, base, component);
      if (!fields.has('branchPrefix')) value.branchPrefix = base.branchPrefix;
      if (!fields.has('tagPrefix')) value.tagPrefix = base.tagPrefix;
      if (!fields.has('branchPattern')) value.branchPattern = base.branchPattern;
      if (!fields.has('tagPattern')) value.tagPattern = base.tagPattern;
      if (!fields.has('required')) value.required = base.required;
      if (value.branchPattern === undefined) delete value.branchPattern;
      if (value.tagPattern === undefined) delete value.tagPattern;
      merged[index] = value;
      overrides.push(component.path);
    }
    else { merged.push(component); added.push(component.path); }
  }
  merged.sort((left, right) => left.path.localeCompare(right.path));
  const hasGitmodules = discovered.length > 0;
  const hasManifest = !!manifest.file;
  const source = hasManifest && hasGitmodules ? 'product+gitmodules'
    : hasManifest ? 'product' : hasGitmodules ? 'gitmodules' : 'none';
  const branch = gitText(resolved, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true).trim();
  const products = manifest.products.length ? manifest.products : (merged.length ? [{
    name: branch || 'current',
    branch: branch || 'current',
    components: merged.map((item) => item.path)
  }] : []);
  return {
    root: resolved,
    components: merged,
    products: products,
    source: source,
    file: hasManifest ? manifest.file : (hasGitmodules ? gitmodulesFile : ''),
    files: [hasGitmodules ? gitmodulesFile : '', hasManifest ? manifest.file : ''].filter(Boolean),
    discoveredCount: discovered.length,
    overrides: overrides,
    added: added
  };
}

module.exports = {
  gitBin,
  gitText,
  gitTextAsync,
  findGitRoot,
  fileRepository,
  parseGitmodules,
  readGitmodules,
  submoduleSnapshot,
  submoduleSnapshotAsync,
  repositoryStateAsync,
  gitlinkFacts,
  gitlinkFactsAsync,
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
