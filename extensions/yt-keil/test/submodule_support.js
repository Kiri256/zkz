'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** 验证构建输入按目录内容计算，不依赖 Git、子模块或固定值。 */
module.exports = async function runSubmoduleSupport() {
  const state = require('../src/build_state');
  const product = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-keil-content-'));
  try {
    fs.mkdirSync(path.join(product, 'process_screw'), { recursive: true });
    fs.writeFileSync(path.join(product, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
    const source = path.join(product, 'process_screw', 'yt_screw.c');
    fs.writeFileSync(source, 'int screw_value;\n', 'utf8');
    const layout = { relHex: 'out.hex', relAxf: 'out.axf', projectFile: path.join(product, 'project.uvprojx') };
    const context = { layout: layout, flavor: 'h750', target: 'H750_N', nativeOn: false };

    const first = state.inputSnapshot(product, context);
    assert.ok(/^c:[0-9a-f]{64}$/.test(first.files['process_screw/yt_screw.c']));
    assert.ok(!Object.prototype.hasOwnProperty.call(first, 'submodules'));
    assert.ok(!Object.prototype.hasOwnProperty.call(first, 'head'));

    const future = new Date(Date.now() + 5000);
    fs.utimesSync(source, future, future);
    const touched = state.inputSnapshot(product, context);
    assert.strictEqual(touched.digest, first.digest, '只改时间戳不应改变构建输入');

    fs.writeFileSync(source, 'int screw_value = 1;\n', 'utf8');
    const edited = state.inputSnapshot(product, context);
    assert.notStrictEqual(edited.digest, first.digest);
    assert.ok(state.compareSnapshots(first, edited).reasons.includes('source-changed'));

    const report = state.dependencyReport(product, {
      input: edited, previousInput: first, layout: layout, flavor: 'h750', target: 'H750_N', nativeOn: false
    });
    assert.strictEqual(report.source, 'content-snapshot');
    assert.strictEqual(report.changedCount, 1);
    assert.strictEqual(report.changedFiles[0].file, 'process_screw/yt_screw.c');
    assert.ok(!Object.prototype.hasOwnProperty.call(report, 'submodules'));

    state.writeBuildState(product, {
      version: 1, status: 'success', action: 'build', flavor: 'h750', target: 'H750_N',
      projectFile: layout.projectFile, nativeOn: false, input: edited, result: { verified: true }
    });
    const saved = state.readDependencyReport(product);
    assert.strictEqual(saved.tool.name, 'yt-keil');
    assert.strictEqual(saved.source, 'content-snapshot');
  } finally {
    fs.rmSync(product, { recursive: true, force: true });
  }
};
