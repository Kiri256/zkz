'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function git(cwd, args, encoding) {
  const r = spawnSync('git', args, {
    cwd: cwd, windowsHide: true, encoding: encoding === undefined ? 'utf8' : encoding
  });
  assert.strictEqual(r.status, 0, String(r.stderr || r.stdout || ''));
  return r.stdout;
}

function initRepo(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'core.autocrlf', 'false']);
}

/** 验证 Native 在真实 Gitlink 下按子模块仓库审计、安装过滤器和同步编烧树。 */
module.exports = async function runSubmoduleSupport() {
  const audit = require('../src/agent_audit');
  const bootstrap = require('../src/bootstrap');
  const { isInstalled } = require('../src/git_config');
  const { syncKeilTree, keilTreeStatus } = require('../src/keil_tree');
  const { decodeCp936 } = require('../src/encoding');
  const scope = fs.mkdtempSync(path.join(os.tmpdir(), 'zkz-native-submodule-'));
  const product = path.join(scope, 'product');
  const source = path.join(scope, 'source');
  fs.mkdirSync(product);
  fs.mkdirSync(source);
  try {
    initRepo(source);
    fs.writeFileSync(path.join(source, 'yt_screw.c'), 'int screw_value;\n', 'ascii');
    git(source, ['add', 'yt_screw.c']);
    git(source, ['commit', '-qm', 'base']);
    const sourceBranch = String(git(source, ['branch', '--show-current'])).trim();

    initRepo(product);
    fs.writeFileSync(path.join(product, 'main.c'), 'int main(void) { return 0; }\n', 'ascii');
    git(product, ['add', 'main.c']);
    git(product, ['commit', '-qm', 'base']);
    git(product, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', sourceBranch, source.replace(/\\/g, '/'), 'process_screw']);
    git(product, ['commit', '-qm', 'add submodule']);

    const submodule = path.join(product, 'process_screw');
    const before = audit.fileStatus(product, path.join(submodule, 'yt_screw.c'));
    assert.strictEqual(before.repository.submodule, true);
    assert.strictEqual(path.resolve(before.repository.root).toLowerCase(), path.resolve(submodule).toLowerCase());
    assert.strictEqual(before.tracked, true);
    assert.strictEqual(before.edit.commitMode, 'normal');

    const extensionRoot = path.resolve(__dirname, '..');
    const enabled = await bootstrap.enable(product, extensionRoot, {});
    assert.strictEqual(enabled.installed, true);
    assert.strictEqual(enabled.repositories.length, 2);
    assert.strictEqual(isInstalled(product), true);
    assert.strictEqual(isInstalled(submodule), true);
    const statusJson = await audit.nativeStatus(product);
    const subStatus = statusJson.submodules.items.find((item) => item.path === 'process_screw');
    assert.strictEqual(subStatus.native.filterInstalled, true);
    assert.ok(subStatus.native.tableCount > 0);

    fs.writeFileSync(path.join(submodule, 'yt_screw.c'), '// 中文\nint screw_value = 1;\n', 'utf8');
    git(submodule, ['add', 'yt_screw.c']);
    const blob = git(submodule, ['show', ':yt_screw.c'], null);
    assert.ok(!String(blob).includes('中文'), '子模块 clean 过滤器应保存原编码');

    syncKeilTree(product);
    const keilSource = path.join(product, '.zkz', 'keil-native', 'process_screw', 'yt_screw.c');
    assert.ok(fs.existsSync(keilSource), '编烧树应包含子模块源码');
    assert.ok(decodeCp936(fs.readFileSync(keilSource)).includes('中文'));
    const status = keilTreeStatus(product);
    assert.ok(!status.changedFiles.some((item) => item.file === 'process_screw/yt_screw.c'));

    bootstrap.disable(product);
    assert.strictEqual(isInstalled(product), false);
    assert.strictEqual(isInstalled(submodule), false);
  } finally {
    fs.rmSync(scope, { recursive: true, force: true });
  }
};
