'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const model = require('./workspace_model');
const { hasWorkspaceMetadata } = require('./agent_mcp');

function git(root, args) {
  return execFileSync('git', ['-C', root].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

(async () => {
  const summary = { workspaceRevision: 'r1', generatedAt: '2026-01-02T03:04:05.000Z', cached: false, partial: false };
  assert.strictEqual(model.digest(Buffer.from('abc')), model.digest('abc'));
  assert.strictEqual(model.digest(Buffer.from('abc')), model.digest(Buffer.from('abc')));
  assert.notStrictEqual(model.digest(Buffer.from('abc')), model.digest(Buffer.from('abd')));
  assert.strictEqual(hasWorkspaceMetadata(summary, false), true);
  assert.strictEqual(hasWorkspaceMetadata(summary, true), false);
  assert.strictEqual(hasWorkspaceMetadata(Object.assign({}, summary, {
    gitRevision: 'g', encodingRevision: 'e', codeRevision: 'c', buildRevision: 'b'
  }), true), true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-workspace-model-'));
  try {
    git(root, ['init']);
    git(root, ['config', 'user.name', 'yt-test']);
    git(root, ['config', 'user.email', 'yt-test@example.invalid']);
    fs.writeFileSync(path.join(root, '.gitignore'), '.yt/\n', 'utf8');
    fs.writeFileSync(path.join(root, 'a.c'), 'int value = 1;\n', 'utf8');
    git(root, ['add', '.gitignore', 'a.c']);
    git(root, ['commit', '-m', 'initial']);

    const first = await model.getWorkspaceSnapshot(root);
    const again = await model.getWorkspaceSnapshot(root);
    assert.strictEqual(first.workspaceRevision, again.workspaceRevision);
    assert.strictEqual(again.cached, true);
    assert.deepStrictEqual(Object.keys(first.revisions).sort(), ['buildRevision', 'codeRevision', 'encodingRevision', 'gitRevision']);

    let calls = 0;
    const firstResult = await model.cachedWorkspaceResult(root, 'test', {}, async () => {
      calls += 1;
      return { generatedAt: '2026-01-02T03:04:05.000Z', calls: calls };
    });
    const hit = await model.cachedWorkspaceResult(root, 'test', {}, async () => {
      calls += 1;
      return { generatedAt: 'changed', calls: calls };
    });
    assert.strictEqual(firstResult.cached, false);
    assert.strictEqual(hit.cached, true);
    assert.strictEqual(hit.generatedAt, firstResult.generatedAt);
    assert.strictEqual(hit.calls, 1);

    fs.writeFileSync(path.join(root, 'a.c'), 'int value = 2;\n', 'utf8');
    model.invalidateWorkspace(root, 'file:a.c');
    const changed = await model.getWorkspaceSnapshot(root);
    assert.notStrictEqual(changed.workspaceRevision, first.workspaceRevision);
    assert.notStrictEqual(changed.revisions.codeRevision, first.revisions.codeRevision);
    const fallback = await model.cachedWorkspaceResult(root, 'test', {}, async () => {
      throw Object.assign(new Error('读取失败'), { code: 'YT_TEST_READ' });
    });
    assert.strictEqual(fallback.cached, true);
    assert.strictEqual(fallback.partial, true);
    assert.strictEqual(fallback.generatedAt, firstResult.generatedAt);
    assert.strictEqual(fallback.error.code, 'YT_TEST_READ');

    model.invalidateWorkspace(root, 'test');
    const rebuilt = await model.getWorkspaceSnapshot(root);
    assert.strictEqual(rebuilt.cached, false);
    const full = model.attachMetadata({}, rebuilt, { full: true, cached: false, partial: false });
    assert.ok(full.workspaceRevision);
    assert.ok(full.gitRevision && full.encodingRevision && full.codeRevision && full.buildRevision);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('workspace_model tests passed');
})().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
