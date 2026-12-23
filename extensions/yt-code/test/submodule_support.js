'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd: cwd, windowsHide: true, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, String(r.stderr || r.stdout || ''));
  return String(r.stdout || '');
}

function initRepo(root) {
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'core.autocrlf', 'false']);
}

/** 验证代码上下文把子模块实际提交纳入 revision，并正确识别文件所属仓库。 */
module.exports = async function runSubmoduleSupport() {
  const { buildCodeContext, buildCodeContextAsync } = require('../src/code_context');
  const { buildComponentBoundary } = require('../src/component_boundary');
  const gitWorkspace = require('../../shared/git_workspace');
  const scope = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-code-submodule-'));
  const product = path.join(scope, 'product');
  const source = path.join(scope, 'source');
  fs.mkdirSync(product);
  fs.mkdirSync(source);
  try {
    initRepo(source);
    fs.writeFileSync(path.join(source, 'yt_screw.c'), '#include "../application/product_only.h"\nint screw_value;\n', 'utf8');
    git(source, ['add', 'yt_screw.c']);
    git(source, ['commit', '-qm', 'base']);
    const sourceBranch = git(source, ['branch', '--show-current']).trim();

    initRepo(product);
    fs.writeFileSync(path.join(product, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
    fs.mkdirSync(path.join(product, 'application'));
    fs.writeFileSync(path.join(product, 'application', 'product_only.h'), '#define PRODUCT_ONLY 1\n', 'utf8');
    git(product, ['add', 'main.c', 'application/product_only.h']);
    git(product, ['commit', '-qm', 'base']);
    git(product, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', sourceBranch,
      source.replace(/\\/g, '/'), 'process_screw']);
    git(product, ['commit', '-qm', 'add submodule']);

    const submodule = path.join(product, 'process_screw');
    const first = buildCodeContext(product);
    const firstAsync = await buildCodeContextAsync(product);
    assert.strictEqual(firstAsync.revision, first.revision);
    assert.deepStrictEqual(firstAsync.workspace.submodules, first.workspace.submodules);
    const firstSub = first.workspace.submodules.find((item) => item.path === 'process_screw');
    assert.strictEqual(firstSub.state, 'clean');
    const fileRepo = gitWorkspace.fileRepository(product, path.join(submodule, 'yt_screw.c'));
    assert.strictEqual(fileRepo.isSubmodule, true);
    assert.strictEqual(path.resolve(fileRepo.repositoryRoot).toLowerCase(), path.resolve(submodule).toLowerCase());

    git(submodule, ['checkout', '-q', '-b', 'dev']);
    fs.writeFileSync(path.join(submodule, 'yt_screw.c'),
      '#include "../application/product_only.h"\nint screw_value = 1;\n', 'utf8');
    git(submodule, ['add', 'yt_screw.c']);
    git(submodule, ['commit', '-qm', 'edit']);

    const second = buildCodeContext(product);
    const secondSub = second.workspace.submodules.find((item) => item.path === 'process_screw');
    assert.strictEqual(secondSub.head, git(submodule, ['rev-parse', 'HEAD']).trim());
    assert.strictEqual(secondSub.state, 'mismatch');
    assert.notStrictEqual(second.revision, first.revision);

    const boundary = buildComponentBoundary(product);
    assert.strictEqual(boundary.summary.ok, false, JSON.stringify({ summary: boundary.summary, dependencies: boundary.dependencies }));
    assert.ok(boundary.violations.some((item) => item.fromComponent === 'process_screw'
      && item.toComponent === 'product' && /只可依赖 platform/.test(item.rule)));
  } finally {
    fs.rmSync(scope, { recursive: true, force: true });
  }
};
