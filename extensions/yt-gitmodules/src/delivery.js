'use strict';

const fs = require('fs');
const path = require('path');
const loadShared = require('./load_shared');
const gitWorkspace = loadShared('git_workspace');
const { buildStatus } = require('./status');
const { checkEnvironment } = require('./environment');
const { runGit, tryGit, findGitRoot } = require('./git');

/** 读取产品仓和所有已初始化子模块的声明分支。 */
function declaredBranches(root) {
  const map = new Map();
  for (const item of gitWorkspace.readGitmodules(root)) map.set(item.path, item.branch || '');
  return map;
}

/** 规范化 .gitmodules 中声明的远端分支名，返回短分支名或空串。 */
function declaredBranchName(value) {
  const branch = String(value || '').trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
  return branch && branch !== '.' ? branch : '';
}

/** 读取 Git 工作区中的已跟踪改动路径。 */
async function trackedChanges(root) {
  const statusConfig = process.platform === 'win32' ? ['-c', 'core.fscache=false'] : [];
  const result = await runGit(root, statusConfig.concat(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames']));
  const out = [];
  for (const rec of result.stdout.split('\0')) {
    if (rec.length >= 4) out.push(rec.slice(3).replace(/\\/g, '/'));
  }
  return out;
}

/** 获取产品仓和子模块 origin；任一失败交给 CI 报告。 */
async function fetchWorkspace(root, submodules, branches) {
  const errors = [];
  const items = [{ root: root, branch: '' }].concat((submodules || []).map((item) => ({
    root: item.absolutePath || item,
    branch: declaredBranchName((branches && branches.get(item.path)) || '')
  })));
  for (const item of items) {
    const args = ['fetch', '--prune', '--tags', 'origin'];
    if (item.branch) args.push('+refs/heads/' + item.branch + ':refs/remotes/origin/' + item.branch);
    const result = await tryGit(item.root, args);
    if (!result.ok) errors.push('获取 origin 失败: ' + item.root + ': ' + String(result.stderr || '').trim());
  }
  return errors;
}

/** 验证固定提交属于 .gitmodules 声明的远端分支。 */
async function verifyRemoteMembership(component, branch) {
  const root = component.absolutePath;
  const commit = component.repository && component.repository.commit;
  if (!commit) return { ok: false, code: 'missing-commit', message: component.path + ' 没有可验证的子模块提交' };
  branch = declaredBranchName(branch);
  if (!branch) return { ok: true, code: 'no-declared-branch', message: '' };
  const ref = 'refs/remotes/origin/' + branch;
  const resolved = await tryGit(root, ['rev-parse', '--verify', ref + '^{commit}']);
  if (!resolved.ok) return { ok: false, code: 'missing-remote-branch', message: component.path + ' 缺少远端分支 ' + branch };
  const contained = await tryGit(root, ['merge-base', '--is-ancestor', commit, ref]);
  if (!contained.ok) return { ok: false, code: 'not-on-declared-branch',
    message: component.path + ' 的提交 ' + commit.slice(0, 8) + ' 不属于 origin/' + branch };
  return { ok: true, code: 'verified', message: component.path + ' 属于 origin/' + branch };
}

/** 根据基准提交与当前产品提交找出 Gitlink 发生变化的组件。 */
async function changedComponents(root, components, base) {
  if (!base) return { base: '', paths: [], components: [] };
  const result = await tryGit(root, ['diff', '--name-only', '-z', base + '..HEAD', '--']);
  if (!result.ok) return { base: base, paths: [], components: [], error: '无法比较基准提交 ' + base };
  const paths = result.stdout.split('\0').filter(Boolean).map((item) => item.replace(/\\/g, '/'));
  const changed = [];
  for (const component of components) {
    if (paths.some((item) => item === component.path || item.startsWith(component.path + '/'))) changed.push(component.path);
  }
  return { base: base, paths: paths, components: Array.from(new Set(changed)).sort() };
}

/** 依据共享组件与产品清单生成受影响产品构建矩阵。 */
function buildMatrix(root, model, branch, changed, base, components) {
  const allChanged = !base || changed.length > 0;
  const available = new Set((components || []).filter((item) => item.initialized && item.relation && item.relation.expectedMatches)
    .map((item) => item.path));
  let products = model.products;
  if (!products.length) products = [{
    name: branch || 'current', branch: branch,
    components: model.components.map((item) => item.path)
  }];
  return products.map((item) => {
    const current = !!branch && item.branch === branch;
    const missing = item.components.filter((rel) => !available.has(rel));
    const affected = current || (allChanged ? (item.components.length > 0) : item.components.some((rel) => changed.includes(rel)));
    return Object.assign({}, item, {
      current: current, affected: affected, selected: affected || (!base && current), missing: missing
    });
  });
}

/** 核对 Keil 构建状态是否对应当前产品提交和完整子模块依赖。 */
function verifyBuildState(root, status) {
  const file = path.join(root, '.yt', 'run', 'keil-build-state.json');
  let state = null;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { state = null; }
  if (!state) return { ok: false, required: true, code: 'missing-build-state', message: '缺少 Keil 构建状态' };
  if (state.status !== 'success' || !state.result || !state.result.verified) {
    return { ok: false, required: true, code: 'build-not-verified', message: 'Keil 构建未成功或未确认' };
  }
  const currentHead = status.productHead || '';
  if (!state.input || state.input.head !== currentHead) {
    return { ok: false, required: true, code: 'product-head-mismatch', message: '构建状态不属于当前产品提交' };
  }
  const built = new Map(((state.input && state.input.submodules) || []).map((item) => [item.path, item]));
  for (const component of status.components) {
    const item = built.get(component.path);
    const actual = component.repository && component.repository.commit || '';
    if (!item || item.head !== actual || item.gitlink !== (component.expectedPin || '')) {
      return { ok: false, required: true, code: 'dependency-mismatch',
        message: '构建依赖与当前 Gitlink 不一致: ' + component.path };
    }
  }
  return { ok: true, required: true, code: 'verified', message: 'Keil 构建状态对应当前完整依赖' };
}

/** 执行统一 CI 交付检查，返回结构化结果而不直接退出进程。 */
async function deliveryCheck(options) {
  const opts = options || {};
  const root = await findGitRoot(path.resolve(String(opts.repoRoot || opts.repo || '')));
  if (!root) throw new Error('不是 Git 产品仓: ' + String(opts.repoRoot || opts.repo || ''));
  const model = gitWorkspace.componentModel(root);
  let status = await buildStatus(root);
  const errors = [];
  const warnings = [];
  const branches = declaredBranches(root);
  if (opts.fetch) {
    const fetched = await fetchWorkspace(root, status.components.filter((item) => item.initialized), branches);
    errors.push.apply(errors, fetched);
    status = await buildStatus(root);
  }
  const environment = await checkEnvironment(root, status, { mode: 'delivery' });
  for (const issue of environment.issues) {
    if (issue.severity === 'info') warnings.push(issue);
    else errors.push(issue.message);
  }
  const productChanges = await trackedChanges(root);
  if (productChanges.length) errors.push('产品仓存在未提交修改: ' + productChanges.join('、'));
  const remote = [];
  for (const component of status.components.filter((item) => item.initialized)) {
    const check = await verifyRemoteMembership(component, branches.get(component.path) || '');
    remote.push({ component: component.path, branch: branches.get(component.path) || '', ok: check.ok,
      code: check.code, message: check.message });
    if (!check.ok) errors.push(check.message);
  }
  let base = '';
  if (opts.base) {
    const baseTree = await tryGit(root, ['rev-parse', '--verify', opts.base + '^{commit}']);
    if (!baseTree.ok) errors.push('基准提交不存在或无法解析: ' + opts.base);
    else base = baseTree.stdout.trim();
  }
  const changed = await changedComponents(root, model.components, base);
  if (changed.error) errors.push(changed.error);
  const branchResult = await tryGit(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = branchResult.ok ? branchResult.stdout.trim() : '';
  const matrix = buildMatrix(root, model, branch, changed.components, base, status.components);
  for (const product of matrix) {
    if (product.current && product.missing.length) {
      errors.push('当前产品 ' + product.name + ' 缺少必需组件: ' + product.missing.join('、'));
    }
  }
  const headResult = await tryGit(root, ['rev-parse', 'HEAD']);
  status.productHead = headResult.ok ? headResult.stdout.trim() : '';
  const build = opts.requireBuild
    ? verifyBuildState(root, status)
    : { ok: true, required: false, code: 'not-required', message: '未要求核对构建状态' };
  if (!build.ok) errors.push(build.message);
  return {
    schema: 1,
    readOnly: true,
    ok: errors.length === 0,
    remoteChecked: !!opts.fetch,
    product: {
      root: root, branch: branch, head: status.productHead,
      clean: productChanges.length === 0, mappingSource: model.source
    },
    environment: { counts: environment.counts, issues: environment.issues },
    remote: remote,
    changed: changed,
    selectedProducts: matrix.filter((item) => item.selected).map((item) => item.name),
    buildMatrix: matrix,
    build: build,
    errors: Array.from(new Set(errors)),
    warnings: warnings
  };
}

/** 把交付检查结果格式化成 CI 日志文本。 */
function formatDelivery(result) {
  const lines = [];
  lines.push('交付检查: ' + (result.ok ? '通过' : '失败'));
  lines.push('产品: ' + result.product.branch + ' @ ' + String(result.product.head || '').slice(0, 8));
  lines.push('组件: ' + result.remote.length + '，受影响产品: ' + (result.selectedProducts.join(', ') || '无'));
  for (const error of result.errors) lines.push('错误: ' + error);
  for (const warning of result.warnings) lines.push('提示: ' + warning.message);
  return lines.join('\n');
}

module.exports = { deliveryCheck, formatDelivery, verifyBuildState };
