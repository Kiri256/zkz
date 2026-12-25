'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildStatus } = require('../src/status');
const { prepareDevelopment, startDevelopment, resumeDevelopment, preparePin, pinVersion } = require('../src/actions');
const { checkEnvironment } = require('../src/environment');
const {
  GITMODULES_FILE, parseGitmodules, componentsFromGitmodules,
  loadComponents, configReport, validateComponents, matchesBranch, matchesTag, looksLikeToolboxRoot
} = require('../src/config');
const { MCP_TOOLS, invokeMcpTool } = require('../src/mcp');
const { deliveryCheck } = require('../src/delivery');
const { handleMcp, portCandidates, startAgentBridge } = require('../../shared/agent_mcp');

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
    assert.strictEqual(general.branchPrefix, '');
    assert.strictEqual(general.tagPrefix, '');
    assert.strictEqual(general.repository.branch.matchesPrefix, true);
    assert.deepStrictEqual(general.repository.tags.matchingAtHead, ['process_screw-v1.0.0']);
    const generalReport = await checkEnvironment(generalProduct, generalStatus);
    assert.deepStrictEqual(generalReport.counts, { error: 0, warning: 0, info: 0 }, JSON.stringify(generalReport.issues));
    const generalStarted = await startDevelopment({
      repoRoot: generalProduct,
      componentName: 'vendor/screw',
      baseRef: 'origin/process_screw',
      branchName: 'feature/general'
    });
    assert.strictEqual(generalStarted.branch, 'feature/general');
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

    const gitmodulesText = [
      '[submodule "process_screw"]', '  path = process_screw', '  url = ../screw.git', '',
      '[submodule "process_coat"]', '  path = "process_coat" # comment', '  url = ../coat.git', '',
      '[submodule "library"]', '  path = Libraries', '  url = ../libs.git', '',
      '[submodule "nested"]', '  path = modules/process_nested', '  url = ../nested.git', ''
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
      ['Libraries', 'Libraries', '', ''],
      ['modules/process_nested', 'modules/process_nested', 'modules/process_nested', 'modules/process_nested-v'],
      ['process_coat', 'process_coat', 'process_coat', 'process_coat-v'],
      ['process_screw', 'process_screw', 'process_screw', 'process_screw-v']
    ]);
    const screwRule = discovered.find((item) => item.name === 'process_screw');
    assert.strictEqual(matchesBranch('process_screw-feature', screwRule), true);
    assert.strictEqual(matchesBranch('process_screw2-feature', screwRule), false);
    const conventionStatus = await buildStatus(conventionProduct);
    assert.strictEqual(conventionStatus.mappingSource, 'gitmodules');
    assert.deepStrictEqual(conventionStatus.components.map((item) => item.name), [
      'Libraries', 'modules/process_nested', 'process_coat', 'process_screw'
    ]);
    const optionalReport = await checkEnvironment(conventionProduct, conventionStatus);
    assert.strictEqual(optionalReport.issues.some((item) => item.component === 'Libraries' && item.code === 'missing-gitlink'), false);
    assert.strictEqual(optionalReport.issues.some((item) => item.component === 'modules/process_nested' && item.code === 'missing-gitlink'), false);
    fs.writeFileSync(path.join(conventionProduct, '.yt-gitmodules.json'), JSON.stringify({ components: [
      { path: 'process_coat', branchPrefix: 'coat', tagPrefix: 'coat-release' },
      { path: 'process_weld', branchPrefix: 'weld', tagPrefix: 'weld-v' }
    ], products: [
      { name: 'combined-product', branch: 'combined', components: ['process_screw', 'process_coat'] }
    ] }), 'utf8');
    const merged = loadComponents(conventionProduct);
    assert.strictEqual(merged.source, 'product+gitmodules');
    assert.deepStrictEqual(merged.products, [{ name: 'combined-product', branch: 'combined', components: ['process_screw', 'process_coat'] }]);
    assert.deepStrictEqual(merged.components.map((item) => [item.name, item.tagPrefix]), [
      ['Libraries', ''], ['modules/process_nested', 'modules/process_nested-v'], ['process_coat', 'coat-release'],
      ['process_screw', 'process_screw-v'], ['process_weld', 'weld-v']
    ]);
    const reportConfig = configReport(conventionProduct);
    assert.strictEqual(reportConfig.discoveredCount, 4);
    assert.deepStrictEqual(reportConfig.overrides, ['process_coat']);
    assert.deepStrictEqual(reportConfig.added, ['process_weld']);
    assert.strictEqual(reportConfig.products[0].name, 'combined-product');
    fs.writeFileSync(path.join(conventionProduct, '.process-submodules.json'), JSON.stringify({ components: [
      { path: 'process_coat', branchPrefix: 'coat', tagPrefix: 'legacy-v' }
    ] }), 'utf8');
    assert.strictEqual(loadComponents(conventionProduct).components.find((item) => item.name === 'process_coat').tagPrefix, 'coat-release',
      '旧清单 .process-submodules.json 不应被读取');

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
