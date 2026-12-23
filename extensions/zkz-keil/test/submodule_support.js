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

/** 验证 Keil 构建输入使用子模块 blob 和 Gitlink 状态，不依赖干净文件时间戳。 */
module.exports = async function runSubmoduleSupport() {
  const state = require('../src/build_state');
  const scope = fs.mkdtempSync(path.join(os.tmpdir(), 'zkz-keil-submodule-'));
  const product = path.join(scope, 'product');
  const source = path.join(scope, 'source');
  fs.mkdirSync(product);
  fs.mkdirSync(source);
  try {
    initRepo(source);
    const sourceFile = path.join(source, 'yt_screw.c');
    fs.writeFileSync(sourceFile, 'int screw_value;\n', 'utf8');
    git(source, ['add', 'yt_screw.c']);
    git(source, ['commit', '-qm', 'base']);
    const sourceBranch = git(source, ['branch', '--show-current']).trim();

    initRepo(product);
    fs.writeFileSync(path.join(product, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
    git(product, ['add', 'main.c']);
    git(product, ['commit', '-qm', 'base']);
    git(product, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-b', sourceBranch,
      source.replace(/\\/g, '/'), 'process_screw']);
    git(product, ['commit', '-qm', 'add submodule']);

    const submodule = path.join(product, 'process_screw');
    const layout = { relHex: 'out.hex', relAxf: 'out.axf', projectFile: path.join(product, 'project.uvprojx') };
    const context = { layout: layout, flavor: 'h750', target: 'H750_N', nativeOn: false };
    const productBranch = git(product, ['branch', '--show-current']).trim();
    fs.writeFileSync(path.join(product, '.zkz-gitmodules.json'), JSON.stringify({
      products: [{ name: 'screw-product', branch: productBranch, components: ['process_screw'] }]
    }), 'utf8');
    git(product, ['add', '.zkz-gitmodules.json']);
    git(product, ['commit', '-qm', 'declare product matrix']);
    const first = state.inputSnapshot(product, context);
    assert.ok(/^b:/.test(first.files['process_screw/yt_screw.c']));
    assert.strictEqual(first.submodules.find((item) => item.path === 'process_screw').state, 'clean');

    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(submodule, 'yt_screw.c'), future, future);
    const touched = state.inputSnapshot(product, context);
    assert.strictEqual(touched.digest, first.digest, '干净子模块文件只改时间戳不应改变构建输入');

    fs.writeFileSync(path.join(submodule, 'yt_screw.c'), 'int screw_value = 1;\n', 'utf8');
    const dirty = state.inputSnapshot(product, context);
    assert.notStrictEqual(dirty.digest, first.digest);
    assert.strictEqual(dirty.submodules.find((item) => item.path === 'process_screw').state, 'dirty');
    assert.ok(state.compareSnapshots(first, dirty).reasons.includes('submodules-changed'));
    const report = state.dependencyReport(product, {
      input: dirty, previousInput: first, layout: layout, flavor: 'h750', target: 'H750_N', nativeOn: false
    });
    assert.strictEqual(report.configuration.flavor, 'h750');
    assert.strictEqual(report.configuration.target, 'H750_N');
    assert.deepStrictEqual(report.changedComponents, ['process_screw']);
    assert.strictEqual(report.products[0].name, 'screw-product');
    assert.strictEqual(report.products[0].current, true);
    assert.strictEqual(report.products[0].affected, true);
    assert.strictEqual(report.submodules[0].gitlink,
      first.submodules.find((item) => item.path === 'process_screw').gitlink);
    state.writeBuildState(product, {
      version: 1, status: 'success', action: 'build', flavor: 'h750', target: 'H750_N',
      projectFile: layout.projectFile, nativeOn: false, input: dirty, result: { verified: true }
    });
    const savedReport = state.readDependencyReport(product);
    assert.strictEqual(savedReport.tool.name, 'zkz-keil');
    assert.strictEqual(savedReport.submodules[0].head, dirty.submodules[0].head);

    git(submodule, ['add', 'yt_screw.c']);
    git(submodule, ['commit', '-qm', 'edit']);
    const moved = state.inputSnapshot(product, context);
    assert.notStrictEqual(moved.digest, dirty.digest);
    assert.strictEqual(moved.submodules.find((item) => item.path === 'process_screw').state, 'mismatch');
    assert.ok(state.compareSnapshots(dirty, moved).reasons.includes('submodules-changed'));
  } finally {
    fs.rmSync(scope, { recursive: true, force: true });
  }
};
