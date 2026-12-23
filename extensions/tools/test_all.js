'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const workspaceArg = process.argv[2] && !process.argv[2].startsWith('-') ? path.resolve(process.argv[2]) : '';
const base = path.resolve(__dirname, '..');
const results = [];

function run(label, script, args, cwd) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [script].concat(args || []), {
    cwd: cwd, stdio: 'inherit', windowsHide: true
  });
  results.push({ label: label, exitCode: result.status, ms: Date.now() - started });
  return result.status === 0;
}

let ok = true;
ok = run('shared workspace model', path.join(base, 'shared', 'test_workspace_model.js'), [], path.join(base, 'shared')) && ok;
for (const pkg of ['yt-gitmodules', 'yt-code', 'yt-keil', 'yt-native']) {
  ok = run(pkg + ' unit', 'test/run.js', [], path.join(base, pkg)) && ok;
}
if (workspaceArg) {
  ok = run('mcp-e2e', path.join(__dirname, 'test_mcp_e2e.js'), [workspaceArg], base) && ok;
}
console.log(JSON.stringify({ ok: ok, workspace: workspaceArg || null, results: results }, null, 2));
process.exit(ok ? 0 : 1);
