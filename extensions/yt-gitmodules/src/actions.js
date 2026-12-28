'use strict';

const fs = require('fs');
const { runGit, gitText, tryGit, findGitRoot, inside, samePath } = require('./git');
const { loadComponents, findComponent, matchesBranch, matchesTag } = require('./config');
const { readChanges } = require('./status');
const loadShared = require('./load_shared');
const gitWorkspace = loadShared('git_workspace');

/** 查找产品仓、组件和子模块绝对路径，供各流程动作复用。 */
async function resolveContext(repoRoot, componentName) {
  const productRoot = await findGitRoot(repoRoot);
  if (!productRoot) throw new Error('不是 Git 产品仓: ' + repoRoot);
  const loaded = loadComponents(productRoot);
  const component = findComponent(loaded, componentName);
  return { productRoot, component, absolutePath: inside(productRoot, component.path) };
}

/** 读取产品仓当前 gitlink，确认配置目录确实是产品仓子模块。 */
async function requireGitlink(productRoot, componentPath) {
  const facts = gitWorkspace.gitlinkFacts(productRoot, [componentPath]).get(componentPath) || {};
  const committed = facts.committedGitlink || '';
  const staged = facts.stagedGitlink || '';
  if (!committed && !staged) throw new Error('产品仓缺少子模块 gitlink: ' + componentPath);
  return { committed: committed || null, staged: staged || null };
}

/** 确认子模块已经检出为独立 Git 仓库，必要时按产品仓 gitlink 初始化。 */
async function ensureSubmodule(productRoot, component) {
  const absolutePath = inside(productRoot, component.path);
  await requireGitlink(productRoot, component.path);
  if (fs.existsSync(absolutePath)) {
    const stat = fs.statSync(absolutePath);
    if (!stat.isDirectory()) throw new Error('子模块路径不是目录: ' + component.path);
    const existingRoot = await findGitRoot(absolutePath);
    if (existingRoot && samePath(existingRoot, absolutePath)) return existingRoot;
    let entries = [];
    try { entries = fs.readdirSync(absolutePath); } catch (_) { entries = []; }
    if (entries.length) throw new Error('子模块目录存在但未初始化且不是空目录: ' + component.path);
  }
  const result = await tryGit(productRoot, ['submodule', 'update', '--init', '--', component.path]);
  if (!result.ok) throw new Error('初始化子模块失败: ' + result.stderr.trim());
  const root = await findGitRoot(absolutePath);
  if (!root || !samePath(root, absolutePath)) throw new Error('子模块初始化后仍未找到独立 Git 仓库: ' + component.path);
  return root;
}

/** 要求子模块没有已跟踪修改、暂存修改或未跟踪文件，避免流程动作覆盖工作区。 */
async function assertClean(submoduleRoot) {
  const changes = await readChanges(submoduleRoot);
  if (changes.total) {
    throw new Error('子模块工作区不干净：未提交 ' + changes.tracked + ' 项，未跟踪 ' + changes.untracked + ' 项。请先处理这些文件。');
  }
}

/** 获取 origin 的全部分支和标签并清理失效远程分支引用，供显式操作调用。 */
async function fetchOrigin(submoduleRoot) {
  const result = await tryGit(submoduleRoot, ['fetch', '--prune', '--tags', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
  if (!result.ok) throw new Error('获取 origin 失败: ' + result.stderr.trim());
}

/** 列出已获取且符合组件规则的远程分支和标签，返回用户可明确选择的基础版本。 */
async function listRemoteBases(submoduleRoot, component, knownRemoteRefs) {
  const remoteRefs = knownRemoteRefs || await readRemoteRefs(submoduleRoot);
  const [branchResult, tagResult] = await Promise.all([
    runGit(submoduleRoot, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/remotes/origin']),
    runGit(submoduleRoot, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/tags'])
  ]);
  const bases = [];
  for (const line of branchResult.stdout.split(/\r?\n/).filter(Boolean)) {
    const [ref] = line.split('\0');
    if (!ref || ref.endsWith('/HEAD')) continue;
    const name = ref.replace(/^refs\/remotes\/origin\//, '');
    if (!matchesBranch(name, component) || !remoteRefs.has('refs/heads/' + name)) continue;
    bases.push({ type: 'branch', name, ref, label: name, description: '远程分支 ' + ref });
  }
  for (const line of tagResult.stdout.split(/\r?\n/).filter(Boolean)) {
    const [ref] = line.split('\0');
    if (!ref) continue;
    const name = ref.replace(/^refs\/tags\//, '');
    if (!matchesTag(name, component) || !remoteRefs.has('refs/tags/' + name)) continue;
    bases.push({ type: 'tag', name, ref, label: name, description: '远端标签 ' + ref });
  }
  return bases.sort((left, right) => left.type.localeCompare(right.type) || left.label.localeCompare(right.label));
}

/** 为开始开发初始化子模块、确认干净、获取远程并列出可选基础版本。 */
async function prepareDevelopment(repoRoot, componentName) {
  const context = await resolveContext(repoRoot, componentName);
  const submoduleRoot = await ensureSubmodule(context.productRoot, context.component);
  await assertClean(submoduleRoot);
  await fetchOrigin(submoduleRoot);
  const remoteRefs = await readRemoteRefs(submoduleRoot);
  return {
    productRoot: context.productRoot,
    component: context.component,
    submoduleRoot,
    bases: await listRemoteBases(submoduleRoot, context.component, remoteRefs)
  };
}

/** 在已获取的远程基础版本上建立新的本地开发分支，不设置共享上游也不推送。 */
async function startDevelopment(options) {
  const opts = options || {};
  if (!opts.repoRoot || !opts.componentName) throw new Error('开始开发需要产品仓和组件');
  const prepared = opts.prepared || await prepareDevelopment(opts.repoRoot, opts.componentName);
  const component = prepared.component;
  await assertClean(prepared.submoduleRoot);
  const branchName = String(opts.branchName || '').trim();
  if (!branchName) throw new Error('缺少新功能分支名');
  if (!matchesBranch(branchName, component)) {
    throw new Error('新分支 ' + branchName + ' 不符合组件分支规则 ' + (component.branchPattern || component.branchPrefix));
  }
  const base = prepared.bases.find((item) => item.ref === opts.baseRef || item.name === opts.baseRef ||
    (item.type === 'branch' && ('origin/' + item.name) === opts.baseRef));
  if (!base) throw new Error('基础版本不在已获取且符合规则的分支或标签中: ' + opts.baseRef);
  const localExists = await tryGit(prepared.submoduleRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branchName]);
  if (localExists.ok) throw new Error('本地分支已经存在: ' + branchName);
  const remoteExists = await tryGit(prepared.submoduleRoot, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/' + branchName]);
  if (remoteExists.ok) throw new Error('远程分支已经存在: origin/' + branchName);
  const format = await tryGit(prepared.submoduleRoot, ['check-ref-format', '--branch', branchName]);
  if (!format.ok) throw new Error('分支名不符合 Git 规则: ' + branchName);
  const commit = await gitText(prepared.submoduleRoot, ['rev-parse', '--verify', base.ref + '^{commit}']);
  const switched = await tryGit(prepared.submoduleRoot, ['checkout', '--no-track', '-b', branchName, commit]);
  if (!switched.ok) throw new Error('建立开发分支失败: ' + switched.stderr.trim());
  return {
    component: component.name,
    path: component.path,
    branch: branchName,
    base: { type: base.type, name: base.name, ref: base.ref, commit },
    fetched: !opts.prepared,
    pushed: false,
    committed: false
  };
}

/** 列出本地符合组件规则的开发分支，返回排序后的分支名数组。动作层调用。 */
async function listLocalDevelopmentBranches(submoduleRoot, component) {
  const result = await runGit(submoduleRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
  return Array.from(new Set(result.stdout.split(/\r?\n/).filter(Boolean)
    .map((ref) => ref.slice('refs/heads/'.length))
    .filter((name) => matchesBranch(name, component)))).sort();
}

/** 列出 origin 上符合组件规则的远端分支，返回排序后的分支名数组。动作层调用。 */
async function listRemoteDevelopmentBranches(submoduleRoot, component) {
  const result = await runGit(submoduleRoot, ['for-each-ref', '--format=%(refname)%00%(symref)', 'refs/remotes/origin']);
  const names = [];
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const [ref, symref] = line.split('\0');
    if (!ref || symref || ref.endsWith('/HEAD')) continue;
    const name = ref.slice('refs/remotes/origin/'.length);
    if (name && matchesBranch(name, component)) names.push(name);
  }
  return Array.from(new Set(names)).sort();
}

/** 为恢复开发获取 origin 并列出本地与远端候选分支；扩展宿主和命令层异步调用。 */
async function prepareResume(repoRoot, componentName) {
  const context = await resolveContext(repoRoot, componentName);
  const submoduleRoot = await ensureSubmodule(context.productRoot, context.component);
  await assertClean(submoduleRoot);
  await fetchOrigin(submoduleRoot);
  const [localBranches, remoteBranches] = await Promise.all([
    listLocalDevelopmentBranches(submoduleRoot, context.component),
    listRemoteDevelopmentBranches(submoduleRoot, context.component)
  ]);
  const localSet = new Set(localBranches);
  return {
    productRoot: context.productRoot,
    component: context.component,
    submoduleRoot,
    fetched: true,
    localBranches,
    remoteBranches: remoteBranches.filter((name) => !localSet.has(name))
  };
}

/** 从本地切回开发分支；本地不存在时获取 origin 并从同名远端分支创建本地跟踪分支，不推送。 */
async function resumeDevelopment(options) {
  const opts = options || {};
  if (!opts.repoRoot || !opts.componentName || !opts.branchName) {
    throw new Error('恢复开发分支需要产品仓、组件和分支名');
  }
  let context;
  let submoduleRoot;
  if (opts.prepared) {
    context = { productRoot: opts.prepared.productRoot, component: opts.prepared.component };
    submoduleRoot = opts.prepared.submoduleRoot;
  } else {
    context = await resolveContext(opts.repoRoot, opts.componentName);
    submoduleRoot = await ensureSubmodule(context.productRoot, context.component);
  }
  await assertClean(submoduleRoot);
  const branchName = String(opts.branchName).trim();
  if (!matchesBranch(branchName, context.component)) {
    throw new Error('分支 ' + branchName + ' 不符合组件分支规则 ' + (context.component.branchPattern || context.component.branchPrefix));
  }
  const currentBranchResult = await tryGit(submoduleRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const previousBranch = currentBranchResult.ok ? currentBranchResult.stdout.trim() : null;
  const previousCommit = (await runGit(submoduleRoot, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
  let fetched = !!(opts.prepared && opts.prepared.fetched);
  let createdFromRemote = false;
  let remoteRef = null;
  const localExists = await tryGit(submoduleRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branchName]);
  if (localExists.ok) {
    if (previousBranch !== branchName) {
      const switched = await tryGit(submoduleRoot, ['switch', branchName]);
      if (!switched.ok) throw new Error('恢复开发分支失败: ' + switched.stderr.trim());
    }
  } else {
    if (!fetched) {
      await fetchOrigin(submoduleRoot);
      fetched = true;
    }
    remoteRef = 'origin/' + branchName;
    const remoteExists = await tryGit(submoduleRoot, ['show-ref', '--verify', '--quiet', 'refs/remotes/' + remoteRef]);
    if (!remoteExists.ok) throw new Error('本地开发分支不存在，origin 上也没有同名分支: ' + branchName);
    const created = await tryGit(submoduleRoot, ['switch', '--track', '-c', branchName, 'refs/remotes/' + remoteRef]);
    if (!created.ok) throw new Error('从远端自动创建开发分支失败: ' + created.stderr.trim());
    createdFromRemote = true;
  }
  const commit = (await runGit(submoduleRoot, ['rev-parse', '--verify', 'refs/heads/' + branchName])).stdout.trim();
  const upstreamResult = await tryGit(submoduleRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = upstreamResult.ok ? upstreamResult.stdout.trim() : null;
  return {
    component: context.component.name,
    path: context.component.path,
    branch: branchName,
    commit,
    previousBranch,
    previousCommit,
    changed: previousBranch !== branchName,
    fetched: fetched,
    createdFromRemote: createdFromRemote,
    remoteRef: createdFromRemote ? remoteRef : null,
    upstream: upstream,
    pushed: false
  };
}

/** 解析 ls-remote 输出，返回引用名与对象号映射。 */
function parseLsRemote(text) {
  const refs = new Map();
  for (const line of String(text || '').split(/\r?\n/).filter(Boolean)) {
    const match = /^([0-9a-f]+)\t(.+)$/.exec(line);
    if (match) refs.set(match[2], match[1]);
  }
  return refs;
}

/** 读取远程当前引用快照，用来验证标签和提交确实存在于 origin。 */
async function readRemoteRefs(submoduleRoot) {
  const result = await tryGit(submoduleRoot, ['ls-remote', '--heads', '--tags', 'origin']);
  if (!result.ok) throw new Error('查询 origin 引用失败: ' + result.stderr.trim());
  return parseLsRemote(result.stdout);
}

/** 列出 origin 上符合当前组件标签规则的标签，不按版本或时间自动挑选。 */
async function listRemoteTags(submoduleRoot, component, knownRefs) {
  const refs = knownRefs || await readRemoteRefs(submoduleRoot);
  const names = [];
  for (const ref of refs.keys()) {
    if (!ref.startsWith('refs/tags/') || ref.endsWith('^{}')) continue;
    const name = ref.slice('refs/tags/'.length);
    if (matchesTag(name, component)) names.push(name);
  }
  return [...new Set(names)].sort().map((name) => ({
    type: 'tag', name, ref: 'refs/tags/' + name, label: name, description: '远端标签 refs/tags/' + name
  }));
}

/** 为固定版本初始化子模块、确认干净、获取远程并列出可选远端标签。 */
async function preparePin(repoRoot, componentName) {
  const context = await resolveContext(repoRoot, componentName);
  const submoduleRoot = await ensureSubmodule(context.productRoot, context.component);
  await assertClean(submoduleRoot);
  await fetchOrigin(submoduleRoot);
  const remoteRefs = await readRemoteRefs(submoduleRoot);
  return {
    productRoot: context.productRoot,
    component: context.component,
    submoduleRoot,
    fetched: true,
    remoteRefs,
    tags: await listRemoteTags(submoduleRoot, context.component, remoteRefs)
  };
}

/** 验证目标标签确实存在于 origin，且本地标签对象与远端一致，返回其提交号。 */
async function resolveRemoteTag(submoduleRoot, component, name, remoteRefs) {
  if (!matchesTag(name, component)) throw new Error('标签 ' + name + ' 不符合组件标签规则 ' + (component.tagPattern || component.tagPrefix));
  const remoteKey = 'refs/tags/' + name;
  const remoteObject = remoteRefs.get(remoteKey);
  if (!remoteObject) throw new Error('标签不在 origin 上: ' + name);
  const localObject = await tryGit(submoduleRoot, ['rev-parse', '--verify', 'refs/tags/' + name]);
  if (!localObject.ok) throw new Error('本地尚未获取标签: ' + name);
  if (localObject.stdout.trim() !== remoteObject) throw new Error('本地与远端标签对象不一致: ' + name);
  const commit = await gitText(submoduleRoot, ['rev-parse', '--verify', 'refs/tags/' + name + '^{commit}']);
  const peeled = remoteRefs.get(remoteKey + '^{}');
  if (peeled && peeled !== commit) throw new Error('远端标签解析出的提交不一致: ' + name);
  return { commit, tag: name, ref: remoteKey };
}

/** 验证给定提交可从 origin 的远程分支或已核对标签到达，返回解析后的完整提交号。 */
async function resolveRemoteCommit(submoduleRoot, remoteRefs, input) {
  const value = String(input || '').trim();
  if (!value) throw new Error('缺少要固定的标签或提交');
  const resolved = await tryGit(submoduleRoot, ['rev-parse', '--verify', value + '^{commit}']);
  if (!resolved.ok) throw new Error('本地没有该提交，无法证明它存在于 origin: ' + value);
  const commit = resolved.stdout.trim();
  const contained = await tryGit(submoduleRoot, ['for-each-ref', '--contains=' + commit, '--format=%(refname)', 'refs/remotes/origin', 'refs/tags']);
  if (!contained.ok) throw new Error('检查远端可达性失败: ' + contained.stderr.trim());
  for (const ref of contained.stdout.split(/\r?\n/).filter(Boolean)) {
    if (ref.startsWith('refs/remotes/origin/')) {
      const headRef = 'refs/heads/' + ref.slice('refs/remotes/origin/'.length);
      const localHead = await tryGit(submoduleRoot, ['rev-parse', '--verify', ref]);
      if (remoteRefs.has(headRef) && localHead.ok && localHead.stdout.trim() === remoteRefs.get(headRef)) return { commit, tag: null, ref };
    } else if (ref.startsWith('refs/tags/')) {
      const tagRef = 'refs/tags/' + ref.slice('refs/tags/'.length);
      const remoteObject = remoteRefs.get(tagRef);
      if (!remoteObject) continue;
      const localObject = await tryGit(submoduleRoot, ['rev-parse', '--verify', tagRef]);
      if (localObject.ok && localObject.stdout.trim() === remoteObject) return { commit, tag: tagRef.slice('refs/tags/'.length), ref: tagRef };
    }
  }
  throw new Error('提交不在已获取的 origin 分支或已核对标签中: ' + value);
}

/** 解析固定版本目标，区分标签和提交，并完成远端存在性验证。 */
async function resolvePinTarget(submoduleRoot, component, target, remoteRefs) {
  const value = typeof target === 'string' ? target : String(target && target.value || '').trim();
  const type = typeof target === 'object' && target ? target.type : '';
  if (type === 'tag' || (!type && remoteRefs.has('refs/tags/' + value))) {
    return resolveRemoteTag(submoduleRoot, component, value, remoteRefs);
  }
  if (type === 'tag') throw new Error('标签不在 origin 上: ' + value);
  const result = await resolveRemoteCommit(submoduleRoot, remoteRefs, value);
  return { commit: result.commit, tag: null, ref: result.ref };
}

/** 把子模块切换到指定提交并只暂存产品仓对应 gitlink，不提交或推送。 */
async function pinVersion(options) {
  const opts = options || {};
  if (!opts.repoRoot || !opts.componentName) throw new Error('固定版本需要产品仓和组件');
  const prepared = opts.prepared || await preparePin(opts.repoRoot, opts.componentName);
  await assertClean(prepared.submoduleRoot);
  if (!prepared.fetched) await fetchOrigin(prepared.submoduleRoot);
  const remoteRefs = await readRemoteRefs(prepared.submoduleRoot);
  const target = await resolvePinTarget(prepared.submoduleRoot, prepared.component, opts.target, remoteRefs);
  const previous = await tryGit(prepared.submoduleRoot, ['rev-parse', '--verify', 'HEAD']);
  const switched = await tryGit(prepared.submoduleRoot, ['switch', '--detach', target.commit]);
  if (!switched.ok) throw new Error('子模块切换到 ' + target.commit + ' 失败: ' + switched.stderr.trim());
  const staged = await tryGit(prepared.productRoot, ['add', '--', prepared.component.path]);
  if (!staged.ok) {
    throw new Error('子模块已切换到 ' + target.commit + '，但产品仓 gitlink 暂存失败: ' + staged.stderr.trim());
  }
  const stagedPin = (gitWorkspace.gitlinkFacts(prepared.productRoot, [prepared.component.path])
    .get(prepared.component.path) || {}).stagedGitlink || '';
  if (stagedPin !== target.commit) throw new Error('暂存完成后 gitlink 校验失败: ' + prepared.component.path);
  return {
    component: prepared.component.name,
    path: prepared.component.path,
    commit: target.commit,
    tag: target.tag,
    remoteRef: target.ref,
    previous: previous.ok ? previous.stdout.trim() : null,
    stagedGitlink: stagedPin,
    committed: false,
    pushed: false,
    tagsChanged: false
  };
}

module.exports = { prepareDevelopment, startDevelopment, prepareResume, resumeDevelopment, preparePin, pinVersion, parseLsRemote, resolvePinTarget };
