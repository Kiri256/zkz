'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** 验证代码上下文和组件分层在没有 Git 元数据时仍可工作。 */
module.exports = async function runSubmoduleSupport() {
  const { buildCodeContext, buildCodeContextAsync } = require('../src/code_context');
  const { buildComponentBoundary } = require('../src/component_boundary');
  const product = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-code-no-git-'));
  try {
    fs.mkdirSync(path.join(product, 'application'), { recursive: true });
    fs.mkdirSync(path.join(product, 'process_screw'), { recursive: true });
    fs.mkdirSync(path.join(product, 'vendor_plugin'), { recursive: true });
    fs.writeFileSync(path.join(product, '.yt-gitmodules.json'), JSON.stringify({
      components: [{ name: 'vendor_plugin', path: 'vendor_plugin' }]
    }), 'utf8');
    fs.writeFileSync(path.join(product, 'application', 'product_only.h'), '#define PRODUCT_ONLY 1\n', 'utf8');
    fs.writeFileSync(path.join(product, 'process_screw', 'yt_screw.c'),
      '#include "../application/product_only.h"\nint screw_value;\n', 'utf8');

    const first = buildCodeContext(product);
    const firstAsync = await buildCodeContextAsync(product);
    assert.strictEqual(firstAsync.revision, first.revision);
    assert.deepStrictEqual(Object.keys(first.workspace), ['root']);
    assert.ok(!Object.prototype.hasOwnProperty.call(first, 'branch'));
    assert.ok(!Object.prototype.hasOwnProperty.call(first, 'submodules'));

    const boundary = buildComponentBoundary(product);
    assert.strictEqual(boundary.mappingSource, 'directories');
    assert.strictEqual(boundary.summary.ok, false, JSON.stringify({ summary: boundary.summary, dependencies: boundary.dependencies }));
    assert.ok(boundary.violations.some((item) => item.fromComponent === 'process_screw'
      && item.toComponent === 'product' && /只可依赖 platform/.test(item.rule)));
    assert.ok(boundary.components.some((item) => item.path === 'vendor_plugin'));
  } finally {
    fs.rmSync(product, { recursive: true, force: true });
  }
};
