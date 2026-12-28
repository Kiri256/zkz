'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildStatus } = require('../src/status');
const { prepareDevelopment, startDevelopment, prepareResume, resumeDevelopment, preparePin, pinVersion } = require('../src/actions');
const { checkEnvironment } = require('../src/environment');
const {
  GITMODULES_FILE, parseGitmodules, componentsFromGitmodules,
  loadComponents, configReport, validateComponents, matchesBranch, matchesTag, looksLikeToolboxRoot
} = require('../src/config');
const { MCP_TOOLS, invokeMcpTool } = require('../src/mcp');
const { deliveryCheck } = require('../src/delivery');
const { handleMcp, portCandidates, startAgentBridge } = require('../../shared/agent_mcp');
const gitWorkspace = require('../../shared/git_workspace');
const { startHeadWatch, readHeadState } = require('../src/head_watch');
const {
  reconcileSubmodules, readState, parseLsTreeGitlinks, normalizeRelative
} = require('../src/reconcile');
const {
  startGitRefreshBridge, discoverRepositoryTargets, resolveGitDirs, ensureGitFsCacheDisabled
} = require('../src/git_refresh_bridge');
const { parsePorcelainStatus } = require('../src/component_git');

/** 同步执行 Git 命令，测试失败时直接展示命令和错误输出。 */
function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, '-c', 'core.autocrlf=false'].concat(args), { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error('git ' + args.join(' ') + ' 失败\n' + result.stderr);
  return result.stdout.trim();
}

/** 在工作目录提交文件，返回新提交号。 */
function commitFile(cwd, name, text, message) {
  fs.writeFileSync(path.join(cwd, name), text, 'utf8');
  git(cwd, ['add', name]);
  git(cwd, ['commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

/** 等待指定毫秒，供刷新桥防抖和静默窗口测试使用。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 创建只含 .git 元数据的临时产品仓和子模块布局，返回各处绝对路径。测试线程调用。 */
function createRefreshLayout(parent, name) {
  const product = path.join(parent, name);
  const productGit = path.join(product, '.git');
  const submodule = path.join(product, 'process_screw');
  const submoduleGit = path.join(productGit, 'modules', 'process_screw');
  fs.mkdirSync(path.join(productGit, 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(submoduleGit, 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(submodule, { recursive: true });
  fs.writeFileSync(path.join(product, GITMODULES_FILE), [
    '[submodule "process_screw"]', '  path = process_screw', '  url = ../screw.git', ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(productGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(productGit, 'config'), [
    '[submodule "process_screw"]', '\tactive = true', ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(submoduleGit, 'HEAD'), 'ref: refs/heads/process_screw\n', 'utf8');
  fs.writeFileSync(path.join(submoduleGit, 'index'), 'index\n', 'utf8');
  fs.writeFileSync(path.join(submodule, '.git'), 'gitdir: ../.git/modules/process_screw\n', 'utf8');
  return { product: product, productGit: productGit, submodule: submodule, submoduleGit: submoduleGit };
}

/** 创建可手动触发事件的假文件监视器工厂，返回记录、工厂和 emit。测试线程调用。 */
function createFakeWatcherFactory() {
  const records = [];
  const same = (left, right) => process.platform === 'win32'
    ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right);
  const createWatcher = (base, pattern, listener) => {
    const record = { base: path.resolve(base), pattern: pattern, listener: listener, disposed: false };
    records.push(record);
    return { dispose() { record.disposed = true; } };
  };
  const emit = (base, pattern, file, kind) => {
    for (const record of records) {
      if (!record.disposed && same(record.base, base) && record.pattern === pattern) {
        record.listener({ fsPath: file, path: file }, kind || 'change');
      }
    }
  };
  return { records: records, createWatcher: createWatcher, emit: emit };
}

/** 创建记录 status 调用次数的假内置 Git API。测试线程调用。 */
function createFakeGitApi(roots) {
  const counts = new Map();
  const repositories = roots.map((root) => {
    const absolute = path.resolve(root);
    counts.set(absolute, 0);
    return {
      rootUri: { fsPath: absolute },
      async status() { counts.set(absolute, counts.get(absolute) + 1); }
    };
  });
  return {
    counts: counts,
    repositories: repositories,
    onDidOpenRepository() { return { dispose() { } }; },
    onDidCloseRepository() { return { dispose() { } }; }
  };
}

/** 建立远端裸仓、工艺开发仓、产品仓和初始 gitlink，返回测试路径与提交号。 */
function createFixture(root) {
  const origin = path.join(root, 'screw-origin.git');
  const dev = path.join(root, 'screw-dev');
  const product = path.join(root, 'product');
  git(root, ['init', '--bare', origin]);
  git(root, ['init', '-b', 'process_screw', dev]);
  git(dev, ['config', 'user.name', 'Test User']);
  git(dev, ['config', 'user.email', 'test@example.com']);
  git(dev, ['config', 'core.autocrlf', 'false']);
  const first = commitFile(dev, 'screw.c', 'v1\n', 'initial screw');
  git(dev, ['remote', 'add', 'origin', origin]);
  git(dev, ['push', '-u', 'origin', 'process_screw']);
  git(dev, ['tag', 'process_screw-v1.0.0', first]);
  git(dev, ['push', 'origin', 'process_screw-v1.0.0']);

  const submodule = path.join(product, 'process_screw');
  fs.mkdirSync(product, { recursive: true });
  git(root, ['clone', '--branch', 'process_screw', origin, submodule]);
  git(submodule, ['config', 'user.name', 'Test User']);
  git(submodule, ['config', 'user.email', 'test@example.com']);
  git(submodule, ['config', 'core.autocrlf', 'false']);
  git(product, ['init', '-b', 'main']);
  git(product, ['config', 'user.name', 'Product User']);
  git(product, ['config', 'user.email', 'product@example.com']);
  fs.writeFileSync(path.join(product, '.yt-gitmodules.json'), JSON.stringify({
    components: [{ path: 'process_screw', branchPrefix: 'process_screw', tagPrefix: 'process_screw-v' }]
  }, null, 2) + '\n', 'utf8');
  git(product, ['add', '.yt-gitmodules.json']);
  git(product, ['add', 'process_screw']);
  git(product, ['commit', '-m', 'add screw gitlink']);
  return { origin, dev, product, submodule, first };
}

/** 创建包含两个产品分支的同步夹具，返回产品路径、提交号和当前重命名前的 Gitlink。测试线程调用。 */
function createSyncProduct(parent, name, origin, platformSha) {
  const product = path.join(parent, name);
  fs.mkdirSync(product, { recursive: true });
  git(product, ['init', '-b', 'main']);
  git(product, ['config', 'user.name', 'Product User']);
  git(product, ['config', 'user.email', 'product@example.com']);
  git(product, ['config', 'protocol.file.allow', 'always']);
  git(product, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', 'process_screw', origin, 'process_screw']);
  git(product, ['commit', '-m', 'add process_screw']);
  const mainHead = git(product, ['rev-parse', 'HEAD']);
  const processSha = git(product, ['rev-parse', 'HEAD:process_screw']);
  git(product, ['checkout', '-b', 'other']);
  git(product, ['rm', '--cached', 'process_screw']);
  fs.writeFileSync(path.join(product, GITMODULES_FILE), [
    '[submodule "platform"]', '    path = platform',
    '    url = ' + String(origin).replace(/\\/g, '/'),
    '    branch = process_screw', ''
  ].join('\n'), 'utf8');
  git(product, ['add', GITMODULES_FILE]);
  git(product, ['update-index', '--add', '--cacheinfo', '160000,' + platformSha + ',platform']);
  git(product, ['commit', '-m', 'replace with platform']);
  const otherHead = git(product, ['rev-parse', 'HEAD']);
  return { product: product, mainHead: mainHead, otherHead: otherHead, processSha: processSha };
}

/** 创建包含多个提交和远端分支的严格匹配测试远端仓，返回开发仓、提交号和最新分支。 */
function createStrictOrigin(parent, name) {
  const caseRoot = path.join(parent, name);
  fs.mkdirSync(caseRoot, { recursive: true });
  const origin = path.join(caseRoot, 'process-origin.git');
  const dev = path.join(caseRoot, 'process-dev');
  git(caseRoot, ['init', '--bare', origin]);
  git(caseRoot, ['init', '-b', 'process_screw', dev]);
  git(dev, ['config', 'user.name', 'Strict User']);
  git(dev, ['config', 'user.email', 'strict@example.com']);
  git(dev, ['config', 'core.autocrlf', 'false']);
  const first = commitFile(dev, 'screw.c', 'v1\n', 'strict first');
  const second = commitFile(dev, 'screw.c', 'v2\n', 'strict second');
  const third = commitFile(dev, 'screw.c', 'v3\n', 'strict third');
  git(dev, ['remote', 'add', 'origin', origin]);
  git(dev, ['push', '-u', 'origin', 'process_screw']);
  git(dev, ['branch', 'process_screw-first', first]);
  git(dev, ['push', 'origin', 'process_screw-first']);
  git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/process_screw']);
  return { origin, dev, first, second, third };
}

/** 创建已初始化到指定 Gitlink 的产品仓，返回产品和子模块路径，供严格分支对账测试。 */
function createStrictProduct(parent, name, origin, targetSha, branchRule) {
  const product = path.join(parent, name);
  fs.mkdirSync(product, { recursive: true });
  git(product, ['init', '-b', 'main']);
  git(product, ['config', 'user.name', 'Product User']);
  git(product, ['config', 'user.email', 'product@example.com']);
  git(product, ['config', 'protocol.file.allow', 'always']);
  fs.writeFileSync(path.join(product, GITMODULES_FILE), [
    '[submodule "process_screw"]', '    path = process_screw',
    '    url = ' + String(origin).replace(/\\/g, '/'),
    '    branch = ' + (branchRule || 'process_screw'), ''
  ].join('\n'), 'utf8');
  git(product, ['update-index', '--add', '--cacheinfo', '160000,' + targetSha + ',process_screw']);
  git(product, ['add', GITMODULES_FILE]);
  git(product, ['commit', '-m', 'add strict submodule gitlink']);
  git(product, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'process_screw']);
  return { product: product, submodule: path.join(product, 'process_screw') };
}

/** 在独立开发克隆上提交并推送新版本，返回新提交号而不改动已检出的子模块。 */
function publishSecondVersion(fixture, root) {
  const work = path.join(root, 'publisher');
  git(root, ['clone', '--branch', 'process_screw', fixture.origin, work]);
  git(work, ['config', 'user.name', 'Release User']);
  git(work, ['config', 'user.email', 'release@example.com']);
  git(work, ['config', 'core.autocrlf', 'false']);
  const second = commitFile(work, 'screw.c', 'v2\n', 'second screw');
  git(work, ['tag', '-a', 'process_screw-v2.0.0', '-m', 'process_screw v2']);
  git(work, ['push', 'origin', 'process_screw']);
  git(work, ['push', 'origin', 'process_screw-v2.0.0']);
  return second;
}

/** 通过共享 JSON-RPC 处理器调用一个 MCP 工具，校验成功后返回解析后的 JSON。 */
async function callMcpTool(name, args, repoRoot) {
  const response = await handleMcp({
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args || {} }
  }, MCP_TOOLS, (tool, input) => invokeMcpTool(tool, input, repoRoot), 'yt-gitmodules');
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.body.result.isError, false, response.body.result.content[0].text);
  return JSON.parse(response.body.result.content[0].text);
}

/** 运行本扩展的端到端测试，结束时清理临时仓库并返回进程退出码。 */
async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-gitmodules-'));
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.js'), 'utf8');
    assert.strictEqual(manifest.name, 'yt-gitmodules');
    assert.strictEqual(manifest.publisher, 'yt');
    assert.deepStrictEqual(portCandidates('yt-gitmodules', ''), [49100]);
    assert.strictEqual(looksLikeToolboxRoot(path.resolve(__dirname, '..', '..', '..')), true);
    for (const entry of manifest.contributes.commands) {
      assert(extensionSource.includes("registerCommand('" + entry.command + "'"), '未注册命令 ' + entry.command);
    }
    assert(extensionSource.includes("loadShared('agent_mcp')"), '未注册 MCP 服务');
    assert(extensionSource.includes("require('./git_refresh_bridge')"), '未接入内置 Git 刷新桥');
    assert(extensionSource.includes('startGitRefreshBridge'), '未启动内置 Git 刷新桥');
    assert(extensionSource.includes('ensureGitFsCacheDisabled'), '未启用内置 Git fscache 修复');
    assert(extensionSource.includes('prepareResume'), '恢复开发未接入远端分支准备');
    assert(extensionSource.includes('startHeadWatch'), '未启动主仓 HEAD 监视');
    assert(extensionSource.includes('reconcileSubmodules'), '未接入子模块对账');
    assert(!extensionSource.includes('post-checkout'), '子模块同步不应安装 post-checkout hook');
    assert(manifest.contributes.commands.some((entry) => entry.command === 'yt-gitmodules.syncSubmodules'),
      '未注册同步/修复子模块命令');
    assert.strictEqual(normalizeRelative('../bad'), '');
    assert.strictEqual(normalizeRelative('.git/config'), '');
    const sampleSha = 'a'.repeat(40);
    const parsedTreeLinks = parseLsTreeGitlinks('160000 commit ' + sampleSha + '\tprocess_screw\0');
    assert.strictEqual(parsedTreeLinks.get('process_screw'), sampleSha);
    assert(extensionSource.includes("loadShared('notice').showNotice"), '信息提示未使用自动消失通知');
    assert(!extensionSource.includes('showInformationMessage'), '无需操作的信息提示不应等待手动关闭');
    const fakeEnv = {};
    ensureGitFsCacheDisabled(fakeEnv);
    ensureGitFsCacheDisabled(fakeEnv);
    if (process.platform === 'win32') {
      assert.strictEqual(fakeEnv.GIT_CONFIG_COUNT, '1');
      assert.strictEqual(fakeEnv.GIT_CONFIG_KEY_0, 'core.fscache');
      assert.strictEqual(fakeEnv.GIT_CONFIG_VALUE_0, 'false');
    }
    const parsedStatus = parsePorcelainStatus('## main...origin/main [ahead 1]\0M  staged.c\0 M work.c\0?? new.c\0');
    assert.strictEqual(parsedStatus.branch, 'main');
    assert.strictEqual(parsedStatus.upstream, 'origin/main');
    assert.strictEqual(parsedStatus.ahead, 1);
    assert.strictEqual(parsedStatus.changes.total, 3);
    assert.strictEqual(parsedStatus.changes.tracked, 2);
    assert.strictEqual(parsedStatus.changes.untracked, 1);
    assert(parsedStatus.changes.files.some((item) => item.path === 'staged.c' && item.index === 'M' && item.worktree === ' '));
    assert(parsedStatus.changes.files.some((item) => item.path === 'work.c' && item.index === ' ' && item.worktree === 'M'));
    const observed = [];
    const timed = await handleMcp({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'yt_gitmodules_status', arguments: {} }
    }, MCP_TOOLS, async () => '{"ok":true}', 'yt-gitmodules', (event) => observed.push(event));
    assert.strictEqual(timed.status, 200);
    assert.strictEqual(observed.length, 1);
    assert.strictEqual(observed[0].extension, 'yt-gitmodules');
    assert.strictEqual(observed[0].tool, 'yt_gitmodules_status');
    assert.strictEqual(observed[0].bytes, 11);
    assert.ok(observed[0].ms >= 0);

    const noConfig = path.join(root, 'no-gitmodules-config');
    fs.mkdirSync(noConfig, { recursive: true });
    const skipped = JSON.parse(await invokeMcpTool('yt_gitmodules_status', {}, noConfig));
    assert.deepStrictEqual(skipped, {
      schema: 1,
      skipped: true,
      reason: 'gitmodules-unconfigured',
      message: '当前产品仓没有 .gitmodules 或 .yt-gitmodules.json，已跳过'
    });

    const fixture = createFixture(root);
    let status = await buildStatus(fixture.product);
    assert.deepStrictEqual(
      (await gitWorkspace.gitlinkFactsAsync(fixture.product, ['process_screw'])).get('process_screw'),
      gitWorkspace.gitlinkFacts(fixture.product, ['process_screw']).get('process_screw')
    );
    const screw = status.components.find((item) => item.name === 'process_screw');
    assert.strictEqual(status.components.length, 1);
    assert.strictEqual(status.mappingSource, 'product');
    assert.strictEqual(screw.initialized, true);
    assert.strictEqual(screw.gitlink.committed, fixture.first);
    assert.strictEqual(screw.relation.expectedMatches, true);
    assert.strictEqual(screw.repository.branch.name, 'process_screw');
    assert.strictEqual(screw.repository.branch.matchesPrefix, true);
    assert.deepStrictEqual(screw.repository.allBranches, ['process_screw'], 'origin HEAD 符号引用不应被当作本地分支');
    assert.deepStrictEqual(screw.repository.tags.matchingAtHead, ['process_screw-v1.0.0']);

    const generalProduct = path.join(root, 'general-product');
    fs.mkdirSync(generalProduct, { recursive: true });
    git(generalProduct, ['init', '-b', 'main']);
    git(generalProduct, ['config', 'user.name', 'Product User']);
    git(generalProduct, ['config', 'user.email', 'product@example.com']);
    git(generalProduct, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', 'process_screw', fixture.origin, 'vendor/screw']);
    git(generalProduct, ['commit', '-m', 'add general submodule']);
    const generalStatus = await buildStatus(generalProduct);
    const general = generalStatus.components.find((item) => item.name === 'vendor/screw');
    assert(general, '非 process 嵌套子模块应自动进入状态');
    assert.strictEqual(general.path, 'vendor/screw');
    assert.strictEqual(general.branchPrefix, 'process_screw');
    assert.strictEqual(general.tagPrefix, 'process_screw-v');
    assert.strictEqual(general.repository.branch.matchesPrefix, true);
    assert.deepStrictEqual(general.repository.tags.matchingAtHead, ['process_screw-v1.0.0']);
    const generalReport = await checkEnvironment(generalProduct, generalStatus);
    assert.deepStrictEqual(generalReport.counts, { error: 0, warning: 0, info: 0 }, JSON.stringify(generalReport.issues));
    const generalStarted = await startDevelopment({
      repoRoot: generalProduct,
      componentName: 'vendor/screw',
      baseRef: 'origin/process_screw',
      branchName: 'process_screw-feature'
    });
    assert.strictEqual(generalStarted.branch, 'process_screw-feature');
    const generalPinned = await pinVersion({
      repoRoot: generalProduct,
      componentName: 'vendor/screw',
      target: { type: 'tag', value: 'process_screw-v1.0.0' }
    });
    assert.strictEqual(generalPinned.tag, 'process_screw-v1.0.0');

    let report = await checkEnvironment(fixture.product, status);
    assert.deepStrictEqual(report.counts, { error: 0, warning: 0, info: 0 });
    const delivery = await deliveryCheck({ repoRoot: fixture.product });
    assert.strictEqual(delivery.ok, true);
    assert.strictEqual(delivery.buildMatrix[0].selected, true);
    const deliveryNoChanges = await deliveryCheck({ repoRoot: fixture.product, base: 'HEAD' });
    assert.strictEqual(deliveryNoChanges.ok, true);
    assert.strictEqual(deliveryNoChanges.buildMatrix[0].current, true);
    assert.strictEqual(deliveryNoChanges.buildMatrix[0].selected, true);
    const deliveryWithBuild = await deliveryCheck({ repoRoot: fixture.product, requireBuild: true });
    assert.strictEqual(deliveryWithBuild.ok, false);
    assert(deliveryWithBuild.errors.some((item) => /缺少 Keil 构建状态/.test(item)));
    const deliveryBadBase = await deliveryCheck({ repoRoot: fixture.product, base: 'missing-base-ref' });
    assert.strictEqual(deliveryBadBase.ok, false);
    assert(deliveryBadBase.errors.some((item) => /基准提交不存在/.test(item)));
    const init = await handleMcp({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' }
    }, MCP_TOOLS, (tool, input) => invokeMcpTool(tool, input, fixture.product), 'yt-gitmodules');
    assert.strictEqual(init.body.result.serverInfo.name, 'yt-gitmodules');
    const listed = await handleMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, MCP_TOOLS, () => '');
    assert.deepStrictEqual(listed.body.result.tools.map((tool) => tool.name), [
      'yt_gitmodules_status', 'yt_gitmodules_check',
      'yt_gitmodules_start_development', 'yt_gitmodules_pin_version', 'yt_gitmodules_resume_branch'
    ]);
    const mcpStatus = await callMcpTool('yt_gitmodules_status', { detail: 'full' }, fixture.product);
    assert.strictEqual(mcpStatus.components[0].gitlink.committed, fixture.first);
    const mcpSummary = await callMcpTool('yt_gitmodules_status', {}, fixture.product);
    assert.strictEqual(mcpSummary.components[0].actual, fixture.first);
    assert.strictEqual(mcpSummary.components[0].repository, undefined, '默认摘要不应返回完整仓库对象');
    const mcpCheck = await callMcpTool('yt_gitmodules_check', {}, fixture.product);
    assert.strictEqual(mcpCheck.ok, true);
    const mcpConfig = await callMcpTool('yt_gitmodules_status', { detail: 'full' }, fixture.product);
    assert.strictEqual(mcpConfig.mappingSource, 'product');
    assert.deepStrictEqual(mcpConfig.added, ['process_screw']);
    const bridgeContext = {
      workspaceState: { get: () => undefined, update: async () => undefined },
      subscriptions: []
    };
    fs.mkdirSync(path.join(fixture.product, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(fixture.product, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2) + '\n', 'utf8');
    fs.mkdirSync(path.join(fixture.product, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fixture.product, '.codex', 'config.toml'), '', 'utf8');
    const bridge = await startAgentBridge({
      cursor: true,
      workspace: { workspaceFolders: [{ uri: { fsPath: fixture.product } }] }
    }, bridgeContext, {
      name: 'yt-gitmodules',
      roots: [fixture.product],
      tools: MCP_TOOLS,
      invoke: (tool, input) => invokeMcpTool(tool, input, fixture.product)
    });
    assert(bridge && bridge.url.startsWith('http://127.0.0.1:'));
    assert(bridgeContext.subscriptions.length > 0);
    const cursorConfig = JSON.parse(fs.readFileSync(path.join(fixture.product, '.cursor', 'mcp.json'), 'utf8'));
    assert.strictEqual(cursorConfig.mcpServers['yt-gitmodules'].url, bridge.url);
    const codexConfig = fs.readFileSync(path.join(fixture.product, '.codex', 'config.toml'), 'utf8');
    assert(codexConfig.includes('[mcp_servers.yt-gitmodules]'));
    assert(codexConfig.includes(JSON.stringify(bridge.url)));
    for (const disposable of bridgeContext.subscriptions) disposable.dispose();
    const cliResult = spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'status', '--repo', fixture.product, '--json'], {
      encoding: 'utf8', windowsHide: true
    });
    assert.strictEqual(cliResult.status, 0, cliResult.stderr);
    assert.strictEqual(JSON.parse(cliResult.stdout).components[0].gitlink.committed, fixture.first);

    fs.appendFileSync(path.join(fixture.submodule, 'screw.c'), 'dirty\n');
    status = await buildStatus(fixture.product);
    report = await checkEnvironment(fixture.product, status);
    assert.strictEqual(status.components[0].repository.changes.tracked, 1);
    assert(report.issues.some((item) => item.component === 'process_screw' && item.code === 'dirty'));
    fs.writeFileSync(path.join(fixture.submodule, 'screw.c'), 'v1\n', 'utf8');

    const prepared = await prepareDevelopment(fixture.product, 'process_screw');
    assert(prepared.bases.some((item) => item.type === 'branch' && item.name === 'process_screw'));
    assert(prepared.bases.some((item) => item.type === 'tag' && item.name === 'process_screw-v1.0.0'));
    fs.appendFileSync(path.join(fixture.submodule, 'screw.c'), 'changed after prepare\n');
    await assert.rejects(() => startDevelopment({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      prepared,
      baseRef: 'refs/remotes/origin/process_screw',
      branchName: 'process_screw-feature-a'
    }), /工作区不干净/);
    assert.strictEqual(spawnSync('git', ['-C', fixture.submodule, 'show-ref', '--verify', '--quiet', 'refs/heads/process_screw-feature-a']).status, 1);
    fs.writeFileSync(path.join(fixture.submodule, 'screw.c'), 'v1\n', 'utf8');
    const started = await startDevelopment({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      prepared,
      baseRef: 'refs/remotes/origin/process_screw',
      branchName: 'process_screw-feature-a'
    });
    assert.strictEqual(started.branch, 'process_screw-feature-a');
    assert.strictEqual(started.pushed, false);
    assert.strictEqual(git(fixture.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-feature-a');
    assert.strictEqual(spawnSync('git', ['-C', fixture.origin, 'show-ref', '--verify', '--quiet', 'refs/heads/process_screw-feature-a']).status, 1);
    let featureStatus = await buildStatus(fixture.product);
    assert.strictEqual(featureStatus.components[0].repository.upstream, null);
    assert.strictEqual(featureStatus.components[0].repository.unpushed, 0);
    git(fixture.submodule, ['commit', '--allow-empty', '-m', 'feature work']);
    featureStatus = await buildStatus(fixture.product);
    assert.strictEqual(featureStatus.components[0].repository.unpushed, 1);
    report = await checkEnvironment(fixture.product, featureStatus);
    assert(report.issues.some((item) => item.component === 'process_screw' && item.code === 'unpushed'));
    assert(report.issues.some((item) => item.component === 'process_screw' && item.code === 'pin-mismatch' && item.severity === 'error'));
    const developmentReport = await checkEnvironment(fixture.product, featureStatus, { mode: 'development' });
    assert.strictEqual(developmentReport.mode, 'development');
    assert.strictEqual(developmentReport.remoteChecked, false);
    assert(developmentReport.issues.some((item) => item.component === 'process_screw' &&
      item.code === 'pin-mismatch' && item.severity === 'info'));
    assert.strictEqual(developmentReport.counts.error, 0);

    const second = publishSecondVersion(fixture, root);
    const preparedPin = await preparePin(fixture.product, 'process_screw');
    assert.strictEqual(preparedPin.fetched, true);
    fs.appendFileSync(path.join(fixture.submodule, 'screw.c'), 'changed after pin prepare\n');
    await assert.rejects(() => pinVersion({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      prepared: preparedPin,
      target: { type: 'tag', value: 'process_screw-v2.0.0' }
    }), /工作区不干净/);
    fs.writeFileSync(path.join(fixture.submodule, 'screw.c'), 'v1\n', 'utf8');
    git(fixture.origin, ['tag', '-d', 'process_screw-v2.0.0']);
    await assert.rejects(() => pinVersion({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      prepared: preparedPin,
      target: { type: 'tag', value: 'process_screw-v2.0.0' }
    }), /不在 origin/);
    git(path.join(root, 'publisher'), ['push', 'origin', 'process_screw-v2.0.0']);
    const pinned = await pinVersion({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      target: { type: 'tag', value: 'process_screw-v2.0.0' }
    });
    assert.strictEqual(pinned.commit, second);
    assert.strictEqual(pinned.tag, 'process_screw-v2.0.0');
    assert.strictEqual(pinned.stagedGitlink, second);
    assert.strictEqual(pinned.committed, false);
    assert.strictEqual(git(fixture.submodule, ['rev-parse', 'HEAD']), second);
    assert.strictEqual(spawnSync('git', ['-C', fixture.submodule, 'symbolic-ref', '--quiet', 'HEAD']).status, 1);
    assert.strictEqual(git(fixture.product, ['rev-parse', 'HEAD:process_screw']), fixture.first);
    assert.strictEqual(git(fixture.product, ['ls-files', '--stage', '--', 'process_screw']).split(/\s+/)[1], second);

    status = await buildStatus(fixture.product);
    const pinnedStatus = status.components.find((item) => item.name === 'process_screw');
    assert.strictEqual(pinnedStatus.relation.pendingPin, true);
    assert.strictEqual(pinnedStatus.relation.stagedMatches, true);
    assert.strictEqual(pinnedStatus.relation.expectedMatches, true);
    assert.deepStrictEqual(pinnedStatus.repository.tags.matchingAtHead, ['process_screw-v2.0.0']);
    report = await checkEnvironment(fixture.product, status);
    assert(report.issues.some((item) => item.component === 'process_screw' && item.code === 'pending-pin'));
    assert.strictEqual(report.counts.error, 0);
    const resumed = await resumeDevelopment({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      branchName: 'process_screw-feature-a'
    });
    assert.strictEqual(resumed.branch, 'process_screw-feature-a');
    assert.strictEqual(resumed.previousBranch, null);
    assert.strictEqual(resumed.changed, true);
    assert.strictEqual(git(fixture.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-feature-a');

    const pinnedByCommit = await pinVersion({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      target: { type: 'commit', value: second }
    });
    assert.strictEqual(pinnedByCommit.commit, second);

    git(fixture.origin, ['branch', 'process_screw-remote-feature', fixture.first]);
    await assert.rejects(() => resumeDevelopment({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      branchName: 'process_screw-remote-missing'
    }), /origin 上也没有同名分支/);
    const preparedResume = await prepareResume(fixture.product, 'process_screw');
    assert(preparedResume.localBranches.includes('process_screw-feature-a'));
    assert(preparedResume.remoteBranches.includes('process_screw-remote-feature'));
    assert(!preparedResume.remoteBranches.includes('process_screw-feature-a'));
    const resumedFromRemote = await resumeDevelopment({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      branchName: 'process_screw-remote-feature',
      prepared: preparedResume
    });
    assert.strictEqual(resumedFromRemote.branch, 'process_screw-remote-feature');
    assert.strictEqual(resumedFromRemote.createdFromRemote, true);
    assert.strictEqual(resumedFromRemote.fetched, true);
    assert.strictEqual(resumedFromRemote.remoteRef, 'origin/process_screw-remote-feature');
    assert.strictEqual(resumedFromRemote.upstream, 'origin/process_screw-remote-feature');
    assert.strictEqual(git(fixture.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-remote-feature');
    assert.strictEqual(git(fixture.submodule, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
      'origin/process_screw-remote-feature');

    git(fixture.submodule, ['commit', '--allow-empty', '-m', 'local only']);
    const localOnly = git(fixture.submodule, ['rev-parse', 'HEAD']);
    await assert.rejects(() => pinVersion({
      repoRoot: fixture.product,
      componentName: 'process_screw',
      target: { type: 'commit', value: localOnly }
    }), /不在已获取的 origin/);

    const uninitialized = path.join(root, 'uninitialized-product');
    fs.mkdirSync(uninitialized, { recursive: true });
    git(uninitialized, ['init', '-b', 'main']);
    git(uninitialized, ['config', 'user.name', 'Product User']);
    git(uninitialized, ['config', 'user.email', 'product@example.com']);
    fs.writeFileSync(path.join(uninitialized, '.yt-gitmodules.json'), JSON.stringify({
      components: [{ path: 'process_weld', branchPrefix: 'weld', tagPrefix: 'weld-v' }],
      products: [{ name: 'weld-product', branch: 'main', components: ['process_weld'] }]
    }), 'utf8');
    git(uninitialized, ['add', '.yt-gitmodules.json']);
    git(uninitialized, ['commit', '-m', 'configure weld']);
    fs.mkdirSync(path.join(uninitialized, 'process_weld'));
    git(uninitialized, ['update-index', '--add', '--cacheinfo', '160000,' + fixture.first + ',process_weld']);
    git(uninitialized, ['commit', '-m', 'add uninitialized weld gitlink']);
    const uninitializedStatus = await buildStatus(uninitialized);
    assert(uninitializedStatus.mappingFile.endsWith('.yt-gitmodules.json'));
    assert.strictEqual(uninitializedStatus.components[0].initialized, false);
    assert.strictEqual(uninitializedStatus.components[0].repository, null);
    const uninitializedReport = await checkEnvironment(uninitialized, uninitializedStatus);
    assert(uninitializedReport.issues.some((item) => item.component === 'process_weld' && item.code === 'missing-submodule'));
    assert(uninitializedReport.issues.some((item) => item.component === 'weld-product' && item.code === 'missing-product-component'));

    const mcpRoot = path.join(root, 'mcp-case');
    fs.mkdirSync(mcpRoot);
    const mcpFixture = createFixture(mcpRoot);
    const mcpStart = await callMcpTool('yt_gitmodules_start_development', {
      component: 'process_screw', base: 'origin/process_screw', branch: 'process_screw-mcp-branch'
    }, mcpFixture.product);
    assert.strictEqual(mcpStart.branch, 'process_screw-mcp-branch');
    assert.strictEqual(mcpStart.pushed, false);
    const mcpSecond = publishSecondVersion(mcpFixture, mcpRoot);
    const mcpPin = await callMcpTool('yt_gitmodules_pin_version', {
      component: 'process_screw', targetType: 'tag', target: 'process_screw-v2.0.0'
    }, mcpFixture.product);
    assert.strictEqual(mcpPin.commit, mcpSecond);
    assert.strictEqual(mcpPin.stagedGitlink, mcpSecond);
    const mcpResume = await callMcpTool('yt_gitmodules_resume_branch', {
      component: 'process_screw', branch: 'process_screw-mcp-branch'
    }, mcpFixture.product);
    assert.strictEqual(mcpResume.branch, 'process_screw-mcp-branch');
    assert.strictEqual(mcpResume.changed, true);
    assert.strictEqual(mcpResume.createdFromRemote, false);
    git(mcpFixture.origin, ['branch', 'process_screw-mcp-remote', mcpFixture.first]);
    git(mcpFixture.submodule, ['switch', '--detach', mcpSecond]);
    const mcpRemoteResume = await callMcpTool('yt_gitmodules_resume_branch', {
      component: 'process_screw', branch: 'process_screw-mcp-remote'
    }, mcpFixture.product);
    assert.strictEqual(mcpRemoteResume.branch, 'process_screw-mcp-remote');
    assert.strictEqual(mcpRemoteResume.createdFromRemote, true);
    assert.strictEqual(mcpRemoteResume.fetched, true);
    assert.strictEqual(git(mcpFixture.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-mcp-remote');

    const gitmodulesText = [
      '[submodule "process_screw"]', '  path = process_screw', '  url = ../screw.git', '  branch = process_screw', '',
      '[submodule "process_coat"]', '  path = "process_coat" # comment', '  url = ../coat.git', '  branch = coat-main', '',
      '[submodule "library"]', '  path = Libraries', '  url = ../libs.git', '  branch = library-main', '',
      '[submodule "nested"]', '  path = modules/process_nested', '  url = ../nested.git', '  branch = process_nested', ''
    ].join('\n');
    assert.deepStrictEqual(parseGitmodules(gitmodulesText).map((item) => item.path), [
      'process_screw', 'process_coat', 'Libraries', 'modules/process_nested'
    ]);
    const conventionProduct = path.join(root, 'convention-product');
    fs.mkdirSync(conventionProduct);
    git(conventionProduct, ['init', '-b', 'main']);
    git(conventionProduct, ['config', 'user.name', 'Product User']);
    git(conventionProduct, ['config', 'user.email', 'product@example.com']);
    fs.writeFileSync(path.join(conventionProduct, GITMODULES_FILE), gitmodulesText, 'utf8');
    git(conventionProduct, ['add', GITMODULES_FILE]);
    git(conventionProduct, ['commit', '-m', 'add process submodules convention']);
    git(conventionProduct, ['update-index', '--add', '--cacheinfo', '160000,' + fixture.first + ',process_screw']);
    git(conventionProduct, ['update-index', '--add', '--cacheinfo', '160000,' + fixture.first + ',process_coat']);
    git(conventionProduct, ['commit', '-m', 'add process gitlinks']);
    const discovered = componentsFromGitmodules(conventionProduct).components;
    assert.deepStrictEqual(discovered.map((item) => [item.name, item.path, item.branchPrefix, item.tagPrefix]), [
      ['Libraries', 'Libraries', 'library-main', 'library-main-v'],
      ['modules/process_nested', 'modules/process_nested', 'process_nested', 'process_nested-v'],
      ['process_coat', 'process_coat', 'coat-main', 'coat-main-v'],
      ['process_screw', 'process_screw', 'process_screw', 'process_screw-v']
    ]);
    assert(discovered.every((item) => item.required === true));
    const screwRule = discovered.find((item) => item.name === 'process_screw');
    assert.strictEqual(matchesBranch('process_screw-feature', screwRule), true);
    assert.strictEqual(matchesBranch('process_screw2-feature', screwRule), false);
    const conventionStatus = await buildStatus(conventionProduct);
    assert.strictEqual(conventionStatus.mappingSource, 'gitmodules');
    assert.deepStrictEqual(conventionStatus.products, [{
      name: 'main', branch: 'main',
      components: ['Libraries', 'modules/process_nested', 'process_coat', 'process_screw']
    }]);
    assert.deepStrictEqual(conventionStatus.components.map((item) => item.name), [
      'Libraries', 'modules/process_nested', 'process_coat', 'process_screw'
    ]);
    const optionalReport = await checkEnvironment(conventionProduct, conventionStatus);
    assert.strictEqual(optionalReport.issues.some((item) => item.component === 'Libraries' && item.code === 'missing-gitlink'), true);
    assert.strictEqual(optionalReport.issues.some((item) => item.component === 'modules/process_nested' && item.code === 'missing-gitlink'), true);
    fs.writeFileSync(path.join(conventionProduct, '.yt-gitmodules.json'), JSON.stringify({ components: [
      { path: 'Libraries', required: false },
      { path: 'process_coat', branchPrefix: 'coat', tagPrefix: 'coat-release' },
      { path: 'process_weld', branchPrefix: 'weld', tagPrefix: 'weld-v' }
    ], products: [
      { name: 'combined-product', branch: 'combined', components: ['process_screw', 'process_coat'] }
    ] }), 'utf8');
    const merged = loadComponents(conventionProduct);
    assert.strictEqual(merged.source, 'product+gitmodules');
    assert.deepStrictEqual(merged.products, [{ name: 'combined-product', branch: 'combined', components: ['process_screw', 'process_coat'] }]);
    assert.deepStrictEqual(merged.components.map((item) => [item.name, item.tagPrefix]), [
      ['Libraries', 'library-main-v'], ['modules/process_nested', 'process_nested-v'], ['process_coat', 'coat-release'],
      ['process_screw', 'process_screw-v'], ['process_weld', 'weld-v']
    ]);
    assert.strictEqual(merged.components.find((item) => item.name === 'Libraries').required, false);
    const reportConfig = configReport(conventionProduct);
    assert.strictEqual(reportConfig.discoveredCount, 4);
    assert.deepStrictEqual(reportConfig.overrides, ['Libraries', 'process_coat']);
    assert.deepStrictEqual(reportConfig.added, ['process_weld']);
    assert.strictEqual(reportConfig.products[0].name, 'combined-product');
    fs.writeFileSync(path.join(conventionProduct, '.process-submodules.json'), JSON.stringify({ components: [
      { path: 'process_coat', branchPrefix: 'coat', tagPrefix: 'legacy-v' }
    ] }), 'utf8');
    assert.strictEqual(loadComponents(conventionProduct).components.find((item) => item.name === 'process_coat').tagPrefix, 'coat-release',
      '旧清单 .process-submodules.json 不应被读取');

    const fetchRoot = path.join(root, 'declared-fetch');
    fs.mkdirSync(fetchRoot);
    const fetchFixture = createFixture(fetchRoot);
    const productOrigin = path.join(fetchRoot, 'product-origin.git');
    git(root, ['init', '--bare', productOrigin]);
    git(productOrigin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(fetchFixture.product, ['remote', 'add', 'origin', productOrigin]);
    fs.writeFileSync(path.join(fetchFixture.product, GITMODULES_FILE), [
      '[submodule "process_screw"]', '  path = process_screw', '  url = ../screw-origin.git',
      '  branch = process_screw', ''
    ].join('\n'), 'utf8');
    git(fetchFixture.product, ['add', GITMODULES_FILE]);
    git(fetchFixture.product, ['commit', '-m', 'declare process_screw branch']);
    git(fetchFixture.product, ['push', '-u', 'origin', 'main']);
    git(fetchFixture.submodule, ['config', '--replace-all', 'remote.origin.fetch',
      '+refs/heads/mls000:refs/remotes/origin/mls000']);
    git(fetchFixture.submodule, ['update-ref', '-d', 'refs/remotes/origin/process_screw']);
    const fetchedDelivery = await deliveryCheck({ repoRoot: fetchFixture.product, fetch: true });
    assert.strictEqual(fetchedDelivery.ok, true, JSON.stringify(fetchedDelivery));
    assert(fetchedDelivery.remote.some((item) => item.component === 'process_screw'
      && item.branch === 'process_screw' && item.code === 'verified'));
    assert.strictEqual(git(fetchFixture.submodule, ['rev-parse', '--verify', 'refs/remotes/origin/process_screw']), fetchFixture.first);

    const patterned = validateComponents([{
      path: 'process_coat', branchPrefix: '', tagPrefix: '',
      branchPattern: '^coat(?:/|$)', tagPattern: '^coat-v\\d+\\.'
    }])[0];
    assert.strictEqual(matchesBranch('coat/fix', patterned), true);
    assert.strictEqual(matchesBranch('coatfix', patterned), false);
    assert.strictEqual(matchesTag('coat-v1.2.3', patterned), true);
    assert.strictEqual(matchesTag('other-v1.2.3', patterned), false);
    const unrestricted = validateComponents([{ path: 'vendor/lib' }])[0];
    assert.strictEqual(matchesBranch('feature/plain', unrestricted), true);
    assert.strictEqual(matchesBranch('release', unrestricted), true);
    assert.strictEqual(matchesTag('v1.2.3', unrestricted), true);
    assert.strictEqual(matchesTag('snapshot', unrestricted), true);
    const emptyProduct = path.join(root, 'empty-product');
    fs.mkdirSync(emptyProduct);
    assert.deepStrictEqual(loadComponents(emptyProduct), { components: [], products: [], source: 'none', file: '' });

    const refreshBase = path.join(root, 'refresh-bridge');
    fs.mkdirSync(refreshBase);
    const layout = createRefreshLayout(refreshBase, 'product');
    const subDirs = resolveGitDirs(layout.submodule);
    assert.strictEqual(subDirs.gitDir, layout.submoduleGit);
    assert.strictEqual(subDirs.commonDir, layout.submoduleGit);
    const linkedWorktree = path.join(refreshBase, 'linked-worktree');
    const linkedGit = path.join(layout.productGit, 'worktrees', 'linked-worktree');
    fs.mkdirSync(linkedWorktree, { recursive: true });
    fs.mkdirSync(linkedGit, { recursive: true });
    fs.writeFileSync(path.join(linkedGit, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(linkedWorktree, '.git'), 'gitdir: ' + linkedGit + '\n', 'utf8');
    const linkedDirs = resolveGitDirs(linkedWorktree);
    assert.strictEqual(linkedDirs.commonDir, layout.productGit);
    const discoveredLayouts = discoverRepositoryTargets(layout.product, []);
    assert.deepStrictEqual(discoveredLayouts.map((item) => [item.role, item.root]), [
      ['product', layout.product], ['submodule', layout.submodule]
    ]);

    const fakeWatchers = createFakeWatcherFactory();
    const fakeApi = createFakeGitApi([layout.product, layout.submodule]);
    const bridgeErrors = [];
    let stateRefreshes = 0;
    const gitBridge = startGitRefreshBridge({
      productRoot: layout.product,
      createWatcher: fakeWatchers.createWatcher,
      getGitApi: async () => fakeApi,
      onRefresh: () => { stateRefreshes += 1; },
      onError: (error) => bridgeErrors.push(error),
      debounceMs: 5
    });
    await gitBridge.ready;
    fakeWatchers.emit(layout.submoduleGit, '*', path.join(layout.submoduleGit, 'HEAD'), 'change');
    fakeWatchers.emit(layout.submoduleGit, '*', path.join(layout.submoduleGit, 'index'), 'change');
    fakeWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'index'), 'change');
    await delay(25);
    assert.strictEqual(fakeApi.counts.get(layout.product), 1);
    assert.strictEqual(fakeApi.counts.get(layout.submodule), 1);
    assert.strictEqual(stateRefreshes, 1);
    assert.deepStrictEqual(bridgeErrors, []);

    fakeWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'HEAD'), 'change');
    await delay(20);
    assert.strictEqual(fakeApi.counts.get(layout.product), 2);
    assert.strictEqual(fakeApi.counts.get(layout.submodule), 1);
    assert.strictEqual(stateRefreshes, 2);
    fakeWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'index'), 'change');
    fakeWatchers.emit(layout.submoduleGit, '*', path.join(layout.submoduleGit, 'index'), 'change');
    await delay(60);
    assert.strictEqual(fakeApi.counts.get(layout.product), 2, 'index 事件应被忽略，避免自身刷新形成循环');
    assert.strictEqual(stateRefreshes, 2);
    fakeWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'HEAD'), 'change');
    await delay(20);
    assert.strictEqual(fakeApi.counts.get(layout.product), 3);
    assert.strictEqual(stateRefreshes, 3);

    const platform = path.join(layout.product, 'platform');
    const platformGit = path.join(layout.productGit, 'modules', 'platform');
    fs.mkdirSync(path.join(platformGit, 'refs', 'heads'), { recursive: true });
    fs.mkdirSync(platform, { recursive: true });
    fs.writeFileSync(path.join(platformGit, 'HEAD'), 'ref: refs/heads/platform\n', 'utf8');
    fs.writeFileSync(path.join(platform, '.git'), 'gitdir: ../.git/modules/platform\n', 'utf8');
    fs.writeFileSync(path.join(layout.product, GITMODULES_FILE), [
      '[submodule "process_screw"]', '  path = process_screw', '  url = ../screw.git', '',
      '[submodule "platform"]', '  path = platform', '  url = ../b_01.git', ''
    ].join('\n'), 'utf8');
    fakeWatchers.emit(layout.product, '.gitmodules', path.join(layout.product, GITMODULES_FILE), 'change');
    await delay(95);
    assert(stateRefreshes >= 4);
    assert(fakeWatchers.records.some((item) => !item.disposed && item.pattern === '*'
      && path.resolve(item.base).toLowerCase() === path.resolve(platformGit).toLowerCase()), '新增子模块应进入监视目标');
    gitBridge.dispose();

    let retryAttempts = 0;
    const retryWatchers = createFakeWatcherFactory();
    const retryErrors = [];
    const retryApi = {
      repositories: [{
        rootUri: { fsPath: layout.product },
        async status() {
          retryAttempts += 1;
          if (retryAttempts < 3) throw new Error('Repository not initialized');
        }
      }],
      onDidOpenRepository() { return { dispose() { } }; },
      onDidCloseRepository() { return { dispose() { } }; }
    };
    const retryBridge = startGitRefreshBridge({
      productRoot: layout.product,
      createWatcher: retryWatchers.createWatcher,
      getGitApi: async () => retryApi,
      onRefresh: () => { },
      onError: (error) => retryErrors.push(error),
      sleep: async () => { },
      debounceMs: 5
    });
    await retryBridge.ready;
    retryWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'HEAD'), 'change');
    await delay(25);
    assert.strictEqual(retryAttempts, 3, '内置 Git 仓库未初始化时应自动重试');
    assert.deepStrictEqual(retryErrors, []);
    retryBridge.dispose();

    const fallbackWatchers = createFakeWatcherFactory();
    let fallbackRefreshes = 0;
    const fallbackBridge = startGitRefreshBridge({
      productRoot: layout.product,
      createWatcher: fallbackWatchers.createWatcher,
      getGitApi: async () => { throw new Error('git disabled'); },
      onRefresh: () => { fallbackRefreshes += 1; },
      debounceMs: 5
    });
    await fallbackBridge.ready;
    fallbackWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'HEAD'), 'change');
    await delay(20);
    assert.strictEqual(fallbackRefreshes, 1, '内置 Git API 不可用时仍刷新扩展状态树');
    fallbackWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'HEAD'), 'change');
    fallbackBridge.dispose();
    await delay(20);
    assert.strictEqual(fallbackRefreshes, 1, '释放后不应继续刷新');
    assert(fallbackWatchers.records.every((item) => item.disposed), '释放后应清理全部监视器');

    const disabledWatchers = createFakeWatcherFactory();
    const disabledApi = createFakeGitApi([layout.product, layout.submodule]);
    let disabledRefreshes = 0;
    const disabledBridge = startGitRefreshBridge({
      vscode: { workspace: { getConfiguration: () => ({ get: () => false }) } },
      productRoot: layout.product,
      createWatcher: disabledWatchers.createWatcher,
      getGitApi: async () => disabledApi,
      onRefresh: () => { disabledRefreshes += 1; },
      debounceMs: 5
    });
    await disabledBridge.ready;
    disabledWatchers.emit(layout.productGit, '*', path.join(layout.productGit, 'HEAD'), 'change');
    await delay(20);
    assert.strictEqual(disabledRefreshes, 0, 'git.autorefresh=false 时应跳过自动刷新');
    await disabledBridge.refreshNow();
    assert.strictEqual(disabledRefreshes, 1, '手动刷新应绕过自动刷新开关');
    assert.strictEqual(disabledApi.counts.get(layout.product), 1);
    await disabledBridge.refreshNow(undefined, { skipState: true });
    assert.strictEqual(disabledRefreshes, 1, '调用方已刷新状态树时不应再重复刷新');
    assert.strictEqual(disabledApi.counts.get(layout.product), 2);
    disabledBridge.dispose();

    const headRepo = path.join(root, 'head-watch-repo');
    fs.mkdirSync(headRepo);
    git(headRepo, ['init', '-b', 'main']);
    git(headRepo, ['config', 'user.name', 'Head User']);
    git(headRepo, ['config', 'user.email', 'head@example.com']);
    const headFirst = commitFile(headRepo, 'a.c', 'one\n', 'head first');
    const headInitial = readHeadState(headRepo);
    assert.strictEqual(headInitial.name, 'main');
    assert.strictEqual(headInitial.oid, headFirst);
    const headChanges = [];
    const headWatch = startHeadWatch(null, headRepo, (change) => headChanges.push(change), { debounceMs: 1, pollMs: 0 });
    const headSecond = commitFile(headRepo, 'a.c', 'two\n', 'head second');
    const sameBranch = headWatch.check();
    assert.strictEqual(sameBranch.branchChanged, false);
    assert.strictEqual(sameBranch.from, headFirst);
    assert.strictEqual(sameBranch.to, headSecond);
    await delay(10);
    assert.strictEqual(headChanges.length, 1);
    git(headRepo, ['checkout', '-b', 'feature']);
    const branchChange = headWatch.check();
    assert.strictEqual(branchChange.branchChanged, true);
    assert.strictEqual(branchChange.to, headSecond);
    headWatch.dispose();

    const sync = createSyncProduct(root, 'sync-clean-product', fixture.origin, fixture.first);
    const syncResult = await reconcileSubmodules({
      repoRoot: sync.product,
      fromCommit: sync.mainHead,
      toCommit: sync.otherHead,
      allowFileProtocol: true,
      fetchTimeoutMs: 15000,
      lockTimeoutMs: 5000
    });
    assert.strictEqual(syncResult.changed, true, JSON.stringify(syncResult));
    assert(syncResult.removed.some((item) => item.path === 'process_screw' && item.status === 'removed'), JSON.stringify(syncResult));
    assert(syncResult.updated.some((item) => item.path === 'platform' && item.status === 'updated'), JSON.stringify(syncResult));
    assert.strictEqual(fs.existsSync(path.join(sync.product, 'process_screw')), false);
    assert.strictEqual(fs.existsSync(path.join(sync.product, '.git', 'modules', 'process_screw')), true);
    assert.strictEqual(fs.existsSync(path.join(sync.product, 'platform', '.git')), true);
    assert.strictEqual(git(path.join(sync.product, 'platform'), ['rev-parse', 'HEAD']), fixture.first);
    const savedSync = readState(sync.product);
    assert.strictEqual(savedSync.productHead, sync.otherHead);
    assert.strictEqual(savedSync.gitlinks.platform, fixture.first);
    assert.deepStrictEqual(savedSync.pendingRemoved, []);

    const dirtySync = createSyncProduct(root, 'sync-dirty-product', fixture.origin, fixture.first);
    fs.appendFileSync(path.join(dirtySync.product, 'process_screw', 'screw.c'), 'local edit\n');
    const dirtyResult = await reconcileSubmodules({
      repoRoot: dirtySync.product,
      fromCommit: dirtySync.mainHead,
      toCommit: dirtySync.otherHead,
      allowFileProtocol: true,
      fetchTimeoutMs: 15000,
      lockTimeoutMs: 5000
    });
    assert(dirtyResult.preserved.some((item) => item.path === 'process_screw' && item.reason === 'dirty'),
      JSON.stringify(dirtyResult));
    assert.strictEqual(fs.existsSync(path.join(dirtySync.product, 'process_screw')), true, '脏子模块目录必须保留');
    assert(readState(dirtySync.product).pendingRemoved.some((item) => item.path === 'process_screw'));

    const strictOrigin = createStrictOrigin(root, 'strict-cases');
    const strictOptions = { allowFileProtocol: true, fetchTimeoutMs: 15000, remoteVerifyTimeoutMs: 10000, lockTimeoutMs: 5000 };

    const localCase = createStrictProduct(root, 'strict-local-product', strictOrigin.origin, strictOrigin.first);
    git(localCase.submodule, ['branch', 'process_screw-local', strictOrigin.first]);
    const localResult = await reconcileSubmodules(Object.assign({ repoRoot: localCase.product }, strictOptions));
    const localUpdated = localResult.updated.find((item) => item.path === 'process_screw');
    assert(localUpdated && localUpdated.branchAction === 'switched-local', JSON.stringify(localResult));
    assert.strictEqual(localUpdated.branch, 'process_screw-local');
    assert.strictEqual(git(localCase.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-local');
    const localRepeat = await reconcileSubmodules(Object.assign({ repoRoot: localCase.product }, strictOptions));
    assert.strictEqual(localRepeat.changed, false, JSON.stringify(localRepeat));
    assert(!localRepeat.updated.some((item) => item.path === 'process_screw'), JSON.stringify(localRepeat));
    assert.strictEqual(git(localCase.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-local');

    const mismatchCase = createStrictProduct(root, 'strict-mismatch-product', strictOrigin.origin, strictOrigin.second);
    git(mismatchCase.submodule, ['branch', 'process_screw-old', strictOrigin.first]);
    git(mismatchCase.submodule, ['update-ref', 'refs/remotes/origin/process_screw', strictOrigin.second]);
    const mismatchResult = await reconcileSubmodules(Object.assign({ repoRoot: mismatchCase.product }, strictOptions));
    const mismatchPreserved = mismatchResult.preserved.find((item) => item.path === 'process_screw');
    assert(mismatchPreserved && mismatchPreserved.reason === 'remote-branch-mismatch', JSON.stringify(mismatchResult));
    assert.strictEqual(mismatchPreserved.candidateBranch, 'process_screw');
    assert.strictEqual(mismatchPreserved.candidateRemoteOid, strictOrigin.third,
      '必须使用 origin 真实最新提交，不能信任陈旧的远程跟踪引用');
    assert.strictEqual(git(mismatchCase.submodule, ['rev-parse', 'HEAD']), strictOrigin.second);
    assert.notStrictEqual(spawnSync('git', ['-C', mismatchCase.submodule, 'symbolic-ref', '--quiet', 'HEAD']).status, 0,
      '领先或落后的本地分支不能自动切换');

    const remoteCase = createStrictProduct(root, 'strict-remote-product', strictOrigin.origin, strictOrigin.first);
    git(remoteCase.submodule, ['update-ref', '-d', 'refs/remotes/origin/process_screw-first']);
    const remoteResult = await reconcileSubmodules(Object.assign({ repoRoot: remoteCase.product }, strictOptions));
    const remoteUpdated = remoteResult.updated.find((item) => item.path === 'process_screw');
    assert(remoteUpdated && remoteUpdated.branchAction === 'created-tracking', JSON.stringify(remoteResult));
    assert.strictEqual(remoteUpdated.branch, 'process_screw-first');
    assert.strictEqual(git(remoteCase.submodule, ['symbolic-ref', '--short', 'HEAD']), 'process_screw-first');
    assert.strictEqual(git(remoteCase.submodule, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
      'origin/process_screw-first');

    const noMatchCase = createStrictProduct(root, 'strict-no-match-product', strictOrigin.origin, strictOrigin.second, 'release');
    const noMatchResult = await reconcileSubmodules(Object.assign({ repoRoot: noMatchCase.product }, strictOptions));
    const noMatchPreserved = noMatchResult.preserved.find((item) => item.path === 'process_screw');
    assert(noMatchPreserved && noMatchPreserved.reason === 'no-matching-branch', JSON.stringify(noMatchResult));
    assert.strictEqual(git(noMatchCase.submodule, ['rev-parse', 'HEAD']), strictOrigin.second);
    assert.notStrictEqual(spawnSync('git', ['-C', noMatchCase.submodule, 'symbolic-ref', '--quiet', 'HEAD']).status, 0,
      '没有严格匹配分支时应保留 Gitlink 提交');

    const restoreCase = createStrictProduct(root, 'strict-restore-product', strictOrigin.origin, strictOrigin.first, 'release');
    git(restoreCase.product, ['update-index', '--cacheinfo', '160000,' + strictOrigin.second + ',process_screw']);
    git(restoreCase.product, ['commit', '-m', 'move strict gitlink']);
    const restoreResult = await reconcileSubmodules(Object.assign({ repoRoot: restoreCase.product }, strictOptions));
    const restoreUpdated = restoreResult.updated.find((item) => item.path === 'process_screw');
    const restoreWarning = restoreResult.preserved.find((item) => item.path === 'process_screw');
    assert(restoreUpdated && restoreUpdated.branchAction === 'preserved', JSON.stringify(restoreResult));
    assert.strictEqual(restoreUpdated.branchReason, 'no-matching-branch');
    assert(restoreWarning && restoreWarning.reason === 'no-matching-branch', JSON.stringify(restoreResult));
    assert.strictEqual(restoreResult.changed, true, JSON.stringify(restoreResult));
    assert.strictEqual(git(restoreCase.submodule, ['rev-parse', 'HEAD']), strictOrigin.second);
    assert.notStrictEqual(spawnSync('git', ['-C', restoreCase.submodule, 'symbolic-ref', '--quiet', 'HEAD']).status, 0);

    const dirtyStrictCase = createStrictProduct(root, 'strict-dirty-product', strictOrigin.origin, strictOrigin.first);
    git(dirtyStrictCase.submodule, ['branch', 'process_screw-local', strictOrigin.first]);
    fs.appendFileSync(path.join(dirtyStrictCase.submodule, 'screw.c'), 'local strict edit\n');
    const dirtyStrictResult = await reconcileSubmodules(Object.assign({ repoRoot: dirtyStrictCase.product }, strictOptions));
    const dirtyStrictPreserved = dirtyStrictResult.preserved.find((item) => item.path === 'process_screw');
    assert(dirtyStrictPreserved && dirtyStrictPreserved.reason === 'dirty', JSON.stringify(dirtyStrictResult));
    assert.notStrictEqual(spawnSync('git', ['-C', dirtyStrictCase.submodule, 'symbolic-ref', '--quiet', 'HEAD']).status, 0,
      '脏子模块不能自动切换分支');
    assert(fs.readFileSync(path.join(dirtyStrictCase.submodule, 'screw.c'), 'utf8').includes('local strict edit'));

    assert.throws(() => validateComponents([{ path: 'process_screw', branchPrefix: 'screw', tagPrefix: 'screw-v', commit: 'abc' }]), /不允许记录 commit/);
    console.log('yt-gitmodules tests passed');
    return 0;
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

run().then((code) => { process.exitCode = code; }).catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
