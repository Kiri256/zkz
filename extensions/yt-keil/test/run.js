'use strict';

const Module = require('module');
const vscodeMock = {
  window: {
    createOutputChannel() {
      return { appendLine() { }, show() { }, dispose() { } };
    }
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration() {
      return { get(_key, def) { return def; } };
    }
  },
  commands: {
    getCommands: async () => [],
    executeCommand: async () => undefined
  },
  ProgressLocation: { Notification: 1 }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return origLoad.apply(this, arguments);
};

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseIntelHex, assertH750HexQspiOnly, assertF429HexSkipsBoot, jlinkGdbServerPath, createJLinkSink } = require('../src/keil_flash');
const { discoverFlavor, resolveKeilLayout } = require('../src/keil_layout');
const { summarizeBuild, parseBuildDiagnostics, takeCompleteGbk, buildPhaseTitles } = require('../src/keil');
const { flavorBarText } = require('../../shared/keil_layout');

function ihex(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
  const cs = (0x100 - sum) & 0xff;
  const all = bytes.concat([cs]);
  return ':' + all.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

function writeHex(dir, name, lines) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

let failed = 0;
const pending = [];
function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      pending.push(result.then(
        () => { console.log('ok  ' + name); },
        (e) => {
          failed += 1;
          console.log('FAIL ' + name);
          console.log('  ' + (e && e.stack ? e.stack : e));
        }
      ));
      return;
    }
    console.log('ok  ' + name);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + name);
    console.log('  ' + (e && e.stack ? e.stack : e));
  }
}

test('a notice without a choice closes itself', () => {
  const { showNotice, showFailure, FAILURE_MS } = require('../../shared/notice');
  const seen = [];
  const host = {
    ProgressLocation: { Notification: 15 },
    window: {
      withProgress(options, fn) {
        seen.push(options);
        return fn();
      }
    }
  };
  const quiet = {
    ProgressLocation: { Notification: 15 },
    window: {
      withProgress(options) {
        seen.push(options);
        return Promise.resolve();
      }
    }
  };
  return showNotice('', 1, host).then(() => {
    assert.strictEqual(seen.length, 0);
    return showNotice('已切换到 H750', 1, host);
  }).then(() => {
    assert.strictEqual(seen[0].title, '已切换到 H750');
    assert.strictEqual(seen[0].cancellable, false);
    assert.strictEqual(seen[0].location, 15);
    return showFailure('编译失败', quiet);
  }).then(() => {
    assert.strictEqual(seen[1].title, '编译失败');
    assert.strictEqual(seen[1].cancellable, false);
    assert.strictEqual(FAILURE_MS > 4000, true);
  });
});

test('settings cache reuses reads and invalidates without leaking mutations', () => {
  const settings = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-settings-cache-'));
  const original = fs.readFileSync;
  let reads = 0;
  try {
    settings.set(root, '', 'flavor', 'f429');
    const file = settings.settingsFile(root);
    fs.readFileSync = function (p, ...args) {
      if (p === file) reads++;
      return original.call(this, p, ...args);
    };
    assert.strictEqual(settings.get(root, '', 'flavor'), 'f429');
    assert.strictEqual(settings.get(root, '', 'flavor'), 'f429');
    assert.strictEqual(reads, 1);
    settings.load(root).flavor = 'bad';
    settings.get(root, 'native', 'paths').push('bad');
    assert.strictEqual(settings.get(root, '', 'flavor'), 'f429');
    assert.ok(!settings.get(root, 'native', 'paths').includes('bad'));
    fs.writeFileSync(file, JSON.stringify({ flavor: 'h750', extra: 1 }));
    assert.strictEqual(settings.get(root, '', 'flavor'), 'h750');
    settings.set(root, '', 'flavor', 'f429');
    assert.strictEqual(settings.get(root, '', 'flavor'), 'f429');
    fs.unlinkSync(file);
    assert.strictEqual(settings.get(root, '', 'flavor', 'missing'), 'missing');
    fs.writeFileSync(file, 'invalid');
    assert.deepStrictEqual(settings.load(root), {});
  } finally {
    fs.readFileSync = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseIntelHex checksum and length', () => {
  const recs = parseIntelHex([
    ':0200000490006A',
    ':00000001FF'
  ].join('\n'));
  assert.strictEqual(recs.length, 2);
  assert.strictEqual(recs[0].type, 4);
  assert.strictEqual((recs[0].data[0] << 8) | recs[0].data[1], 0x9000);
  assert.strictEqual(recs[1].type, 1);
});

test('parseIntelHex rejects bad checksum', () => {
  let threw = false;
  try { parseIntelHex(':0200000490006B\n'); } catch (e) {
    threw = /校验和/.test(String(e && e.message ? e.message : e));
  }
  assert.ok(threw);
});

test('parseIntelHex rejects length mismatch', () => {
  let threw = false;
  try { parseIntelHex(':0400000490006A\n'); } catch (e) {
    threw = /长度/.test(String(e && e.message ? e.message : e));
  }
  assert.ok(threw);
});

test('resolveKeilLayout defaults to h750 unless flavor is f429', () => {
  const { set } = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-layout-'));
  const h750 = path.join(root, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx');
  const f429 = path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvprojx');
  try {
    fs.mkdirSync(path.dirname(h750), { recursive: true });
    fs.writeFileSync(h750, '<Project/>', 'utf8');
    fs.mkdirSync(path.dirname(f429), { recursive: true });
    fs.writeFileSync(f429, '<Project/>', 'utf8');
    assert.strictEqual(discoverFlavor(root), 'h750');
    const f = resolveKeilLayout(root);
    assert.strictEqual(f.flavor, 'h750');
    assert.strictEqual(f.projectFile, h750);
    assert.strictEqual(f.defaultTarget, 'H750_N');

    set(root, '', 'flavor', 'auto');
    assert.strictEqual(discoverFlavor(root), 'h750');
    set(root, '', 'flavor', 'f429');
    assert.strictEqual(resolveKeilLayout(root).flavor, 'f429');
    set(root, '', 'flavor', 'h750');
    assert.strictEqual(discoverFlavor(root), 'h750');
    const h = resolveKeilLayout(root);
    assert.strictEqual(h.flavor, 'h750');
    assert.strictEqual(h.projectFile, h750);
    assert.strictEqual(h.defaultTarget, 'H750_N');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings.jsonc keeps false and blank falls back', () => {
  const { get, getNumber, set, ensure, settingsFile, switchFlavor } = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-settings-'));
  try {
    const seeded = ensure(root);
    assert.strictEqual(seeded.flavor, 'f429');
    assert.strictEqual(seeded.keil.flavor, undefined);
    assert.strictEqual(seeded.keil.uv4Path, 'D:/ruanjian/keil/UV4/UV4.exe');
    assert.strictEqual(seeded.keil.packRoot, 'D:/ruanjian/Keil/Packs/Keil');
    const written = JSON.parse(fs.readFileSync(settingsFile(root), 'utf8'));
    assert.strictEqual(written.keil.uv4Path, 'D:/ruanjian/keil/UV4/UV4.exe');
    assert.strictEqual(written.keil.h750.svdFile, 'D:/ruanjian/Keil/Packs/Keil/STM32H7xx_DFP/3.1.0/CMSIS/SVD/STM32H750.svd');
    assert.strictEqual(written.keil.h750.device, 'STM32H750IB');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(seeded.native, 'enabled'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(seeded.native, 'local'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(written.native, 'enabled'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(written.native, 'local'), false);
    assert.strictEqual(get(root, 'native', 'enabled', false), false);
    assert.strictEqual(get(root, 'native', 'local', false), false);
    assert.strictEqual(seeded.native.glob, '*.c,*.h');
    assert.strictEqual(seeded.code.ifdefFold.enabled, false);
    assert.strictEqual(seeded.code.ifdefFold.minLines, 2);
    assert.ok(fs.existsSync(settingsFile(root)));
    set(root, 'keil', 'uv4Path', '');
    assert.strictEqual(get(root, 'keil', 'uv4Path', 'from-env'), 'from-env');
    set(root, 'keil', 'h750.target', 'Custom');
    set(root, 'keil', 'speedKHz', 0);
    set(root, 'code', 'ifdefFold.enabled', false);
    set(root, 'native', 'enabled', false);
    assert.strictEqual(get(root, 'keil', 'h750.target', 'H750_N'), 'Custom');
    assert.strictEqual(getNumber(root, 'keil', 'speedKHz', 6000), 0);
    assert.strictEqual(get(root, 'code', 'ifdefFold.enabled', true), false);
    assert.strictEqual(get(root, 'native', 'enabled', true), false);
    ensure(root);
    assert.strictEqual(get(root, 'keil', 'h750.target', ''), 'Custom');
    assert.strictEqual(get(root, 'code', 'ifdefFold.enabled', true), false);
    assert.strictEqual(get(root, '', 'flavor', ''), 'f429');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensure leaves missing native switches for git to adopt', () => {
  const { ensure, settingsFile } = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-settings-adopt-'));
  const file = settingsFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{\n  "flavor": "f429"\n}\n', 'utf8');
    const next = ensure(root);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(next.native, 'enabled'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(next.native, 'local'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(written.native, 'enabled'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(written.native, 'local'), false);
    assert.strictEqual(written.code.ifdefFold.enabled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('commented flavor stays and a broken settings file is not overwritten', () => {
  const { get, set, ensure, settingsFile } = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-settings-comment-'));
  const file = settingsFile(root);
  try {
    ensure(root);
    const text = fs.readFileSync(file, 'utf8').replace(
      '"flavor": "f429"',
      '"flavor": "h750", // active\n    // "flavor": "f429"'
    );
    fs.writeFileSync(file, text, 'utf8');
    ensure(root);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    assert.strictEqual(get(root, '', 'flavor', ''), 'h750');
    set(root, 'native', 'local', true);
    set(root, '', 'flavor', 'f429');
    const after = fs.readFileSync(file, 'utf8');
    assert.strictEqual(get(root, '', 'flavor', ''), 'f429');
    assert.strictEqual(get(root, 'native', 'local', false), true);
    assert.ok(after.indexOf('// active') >= 0);
    assert.ok(after.indexOf('// "flavor": "f429"') >= 0);
    fs.writeFileSync(file, '{', 'utf8');
    ensure(root);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{');
    assert.throws(function () { set(root, 'native', 'local', true); });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('switchFlavor keeps the other flavor commented', () => {
  const { get, settingsFile, switchFlavor, switchFlavorText, selectFlavor } = require('../../shared/yt_settings');
  const text = '{\n  "flavor": "f429",\n  // "flavor": "h750",\n  "keil": {\n    "uv4Path": "D:/keil/UV4.exe"\n  }\n}\n';
  const once = switchFlavorText(text);
  assert.strictEqual(once.flavor, 'h750');
  assert.ok(once.text.indexOf('// "flavor": "f429",') >= 0);
  assert.ok(once.text.indexOf('\n  "flavor": "h750",\n') >= 0);
  assert.ok(once.text.indexOf('uv4Path') >= 0);
  const twice = switchFlavorText(once.text);
  assert.strictEqual(twice.flavor, 'f429');
  assert.ok(twice.text.indexOf('// "flavor": "h750",') >= 0);
  const crlf = text.replace(/\n/g, '\r\n');
  const crlfOnce = switchFlavorText(crlf);
  assert.strictEqual(crlfOnce.flavor, 'h750');
  assert.ok(crlfOnce.text.indexOf('\r\n') >= 0);
  assert.ok(crlfOnce.text.indexOf('// "flavor": "f429",') >= 0);
  assert.deepStrictEqual(crlfOnce.text.split(/\r?\n/).filter((line) => /^\s*"flavor"/.test(line)), ['  "flavor": "h750",']);
  const crlfOnly = switchFlavorText('{\r\n  "flavor": "f429",\r\n  "keil": {}\r\n}\r\n');
  assert.strictEqual(crlfOnly.flavor, 'h750');
  assert.deepStrictEqual(crlfOnly.text.split(/\r?\n/).filter((line) => /^\s*"flavor"/.test(line)), ['  "flavor": "h750",']);
  assert.ok(crlfOnly.text.indexOf('// "flavor": "f429",') >= 0);
  const nested = switchFlavorText('{\n  "flavor": "f429",\n  "keil": {\n    "flavor": "h750"\n  }\n}\n');
  assert.strictEqual(nested.flavor, 'h750');
  assert.ok(nested.text.indexOf('    "flavor": "h750"') >= 0);
  assert.ok(nested.text.indexOf('// "flavor": "f429",') >= 0);
  assert.deepStrictEqual(buildPhaseTitles('build', true), ['同步编烧树', 'Keil 编译']);
  assert.deepStrictEqual(buildPhaseTitles('rebuild', true), ['同步编烧树', 'Keil 重新编译']);
  assert.deepStrictEqual(buildPhaseTitles('build', false), ['Keil 编译']);
  assert.strictEqual(flavorBarText('h750'), 'yt-keil H750');
  assert.strictEqual(flavorBarText('f429'), 'yt-keil F429');
  assert.strictEqual(flavorBarText('other'), 'yt-keil H750');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-switch-flavor-'));
  const file = settingsFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    assert.strictEqual(switchFlavor(root), 'h750');
    assert.strictEqual(get(root, '', 'flavor', ''), 'h750');
    const swapped = fs.readFileSync(file, 'utf8');
    assert.ok(swapped.indexOf('// "flavor": "f429",') >= 0);
    assert.ok(swapped.indexOf('"uv4Path"') >= 0);
    assert.strictEqual(switchFlavor(root), 'f429');
    assert.strictEqual(get(root, '', 'flavor', ''), 'f429');
    const stayed = fs.readFileSync(file, 'utf8');
    assert.strictEqual(selectFlavor(root, 'F429'), 'f429');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), stayed);
    assert.strictEqual(selectFlavor(root, 'h750'), 'h750');
    assert.strictEqual(get(root, '', 'flavor', ''), 'h750');
    assert.throws(function () { selectFlavor(root, 'nope'); });
    assert.strictEqual(get(root, '', 'flavor', ''), 'h750');
    fs.writeFileSync(file, '{', 'utf8');
    assert.throws(function () { switchFlavor(root); });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{');
    assert.throws(function () { selectFlavor(root, 'f429'); });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensure leaves an old keil.flavor in place', () => {
  const { get, ensure, settingsFile } = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-settings-old-flavor-'));
  const file = settingsFile(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{\n  // keep\n  "keil": { "flavor": "h750" }\n}\n', 'utf8');
    ensure(root);
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(after.indexOf('// keep') >= 0);
    assert.ok(after.indexOf('"flavor": "h750"') >= 0);
    assert.strictEqual(get(root, '', 'flavor', ''), 'f429');
    assert.strictEqual(get(root, 'keil', 'flavor', ''), 'h750');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('jlink gdb server path follows flavor', () => {
  const { set } = require('../../shared/yt_settings');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-jlink-'));
  const f429 = path.join(root, 'j502');
  const h750 = path.join(root, 'j698');
  try {
    fs.mkdirSync(f429, { recursive: true });
    fs.mkdirSync(h750, { recursive: true });
    fs.writeFileSync(path.join(f429, 'JLink.exe'), '');
    fs.writeFileSync(path.join(f429, 'JLinkGDBServerCL.exe'), '');
    fs.writeFileSync(path.join(h750, 'JLink.exe'), '');
    fs.writeFileSync(path.join(h750, 'JLinkGDBServerCL.exe'), '');
    set(root, 'keil', 'f429.jlinkPath', path.join(f429, 'JLink.exe'));
    set(root, 'keil', 'h750.jlinkPath', path.join(h750, 'JLink.exe'));
    set(root, 'keil', 'f429.jlinkGdbServerPath', '');
    set(root, 'keil', 'h750.jlinkGdbServerPath', '');
    assert.strictEqual(jlinkGdbServerPath(root, 'f429'), path.join(f429, 'JLinkGDBServerCL.exe'));
    assert.strictEqual(jlinkGdbServerPath(root, 'h750'), path.join(h750, 'JLinkGDBServerCL.exe'));
    set(root, 'keil', 'f429.jlinkPath', path.join(f429, 'JLinkGDBServerCL.exe'));
    assert.strictEqual(jlinkGdbServerPath(root, 'f429'), path.join(f429, 'JLinkGDBServerCL.exe'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('configureLaunch writes flavor device and keeps other configs', () => {
  const { set } = require('../../shared/yt_settings');
  const { writeLaunchJson, stripJsonComments } = require('../src/keil_launch');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-launch-'));
  const gdb = path.join(root, 'arm-none-eabi-gdb.exe');
  const svdF = path.join(root, 'STM32F429x.svd');
  const svdH = path.join(root, 'STM32H750x.svd');
  try {
    fs.writeFileSync(gdb, '');
    fs.writeFileSync(svdF, '');
    fs.writeFileSync(svdH, '');
    set(root, 'keil', 'gdbPath', gdb);
    set(root, 'keil', 'f429.svdFile', svdF);
    set(root, 'keil', 'h750.svdFile', svdH);
    set(root, 'keil', 'debugSpeedKHz', 4000);
    fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(root, '.vscode', 'launch.json'), [
      '{',
      '  // keep me',
      '  "version": "2.0.0",',
      '  "compounds": [{ "name": "全部", "configurations": ["调试"] }],',
      '  "configurations": [',
      '    { "name": "其它", "type": "node", "request": "launch", },',
      '  ],',
      '}',
      ''
    ].join('\n'), 'utf8');
    const f429 = writeLaunchJson(root);
    assert.strictEqual(f429.flavor, 'f429');
    assert.strictEqual(f429.device, 'STM32F429BI');
    const text = fs.readFileSync(f429.file, 'utf8');
    assert.ok(text.indexOf('Written by yt-keil.configureLaunch') >= 0);
    const doc = JSON.parse(stripJsonComments(text));
    assert.strictEqual(doc.configurations.length, 3);
    assert.strictEqual(doc.configurations[0].name, '编译调试');
    assert.strictEqual(doc.configurations[0].device, '${command:yt-keil.device}');
    assert.strictEqual(doc.configurations[0].svdFile, '${command:yt-keil.svdFile}');
    assert.strictEqual(doc.configurations[0].serverpath, '${command:yt-keil.jlinkGdbServerPath}');
    assert.strictEqual(doc.configurations[0].gdbPath, '${command:yt-keil.gdbPath}');
    assert.strictEqual(doc.configurations[0].preLaunchTask, 'yt-keil: Build + Flash + Prepare Debug');
    assert.deepStrictEqual(doc.configurations[0].serverArgs, ['-speed', '${command:yt-keil.debugSpeed}']);
    assert.deepStrictEqual(doc.configurations[0].debuggerArgs, ['-x', '${workspaceFolder}/.yt/gdb_source_map.gdb']);
    assert.strictEqual(doc.configurations[0].postStartSessionCommands, undefined);
    assert.strictEqual(doc.configurations[1].name, '调试');
    assert.strictEqual(doc.configurations[1].preLaunchTask, 'yt-keil: Prepare Cortex Debug');
    assert.strictEqual(doc.configurations[2].name, '其它');
    assert.strictEqual(doc.compounds[0].name, '全部');
    set(root, '', 'flavor', 'h750');
    set(root, 'keil', 'h750.device', 'STM32H750IB');
    const h750 = writeLaunchJson(root);
    const again = JSON.parse(stripJsonComments(fs.readFileSync(h750.file, 'utf8')));
    assert.strictEqual(again.configurations[0].device, '${command:yt-keil.device}');
    assert.strictEqual(again.configurations[0].svdFile, '${command:yt-keil.svdFile}');
    assert.strictEqual(again.configurations[1].device, '${command:yt-keil.device}');
    assert.strictEqual(again.configurations.length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertH750HexQspiOnly rejects internal flash, no ext addr, type 02', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-hex-'));
  const eof = ihex([0x00, 0x00, 0x00, 0x01]);
  const qspi = ihex([0x02, 0x00, 0x00, 0x04, 0x90, 0x00]);
  try {
    const internal = writeHex(dir, 'internal.hex', [
      ihex([0x02, 0x00, 0x00, 0x04, 0x08, 0x00]),
      eof
    ]);
    let internalMsg = '';
    try { assertH750HexQspiOnly(internal, null, null); } catch (e) {
      internalMsg = String(e && e.message ? e.message : e);
    }
    assert.ok(/片内/.test(internalMsg), internalMsg);

    const bare = writeHex(dir, 'bare.hex', [
      ihex([0x00, 0x00, 0x00, 0x00]),
      eof
    ]);
    let bareMsg = '';
    try { assertH750HexQspiOnly(bare, null, null); } catch (e) {
      bareMsg = String(e && e.message ? e.message : e);
    }
    assert.ok(/扩展线性地址/.test(bareMsg), bareMsg);

    const seg = writeHex(dir, 'seg.hex', [
      qspi,
      ihex([0x02, 0x00, 0x00, 0x02, 0x00, 0x00]),
      eof
    ]);
    let segMsg = '';
    try { assertH750HexQspiOnly(seg, null, null); } catch (e) {
      segMsg = String(e && e.message ? e.message : e);
    }
    assert.ok(/类型 02/.test(segMsg), segMsg);

    const okHex = writeHex(dir, 'ok.hex', [qspi, eof]);
    let logged = '';
    assertH750HexQspiOnly(okHex, (m) => { logged += m; }, null);
    assert.ok(/QSPI/.test(logged), logged);

    const early = writeHex(dir, 'early.hex', [
      ihex([0x01, 0x00, 0x00, 0x00, 0x11]),
      qspi,
      eof
    ]);
    let earlyMsg = '';
    try { assertH750HexQspiOnly(early, null, null); } catch (e) {
      earlyMsg = String(e && e.message ? e.message : e);
    }
    assert.ok(/扩展地址之前有数据/.test(earlyMsg), earlyMsg);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assertF429HexSkipsBoot rejects boot and accepts the app', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-f429-hex-'));
  const eof = ihex([0x00, 0x00, 0x00, 0x01]);
  const ela = ihex([0x02, 0x00, 0x00, 0x04, 0x08, 0x00]);
  try {
    const boot = writeHex(dir, 'boot.hex', [
      ela,
      ihex([0x01, 0x00, 0x00, 0x00, 0x11]),
      eof
    ]);
    let bootMsg = '';
    try { assertF429HexSkipsBoot(boot, null); } catch (e) {
      bootMsg = String(e && e.message ? e.message : e);
    }
    assert.ok(/0x08000000/.test(bootMsg), bootMsg);

    const app = writeHex(dir, 'app.hex', [
      ela,
      ihex([0x01, 0xC0, 0x00, 0x00, 0x22]),
      eof
    ]);
    let logged = '';
    assertF429HexSkipsBoot(app, (m) => { logged += m; });
    assert.ok(/0x0800BFFF/.test(logged), logged);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('takeCompleteGbk holds a trailing GBK lead byte', () => {
  const split = takeCompleteGbk(Buffer.from([0x41, 0xB2]));
  assert.deepStrictEqual(Array.from(split.done), [0x41]);
  assert.deepStrictEqual(Array.from(split.rest), [0xB2]);
  const whole = takeCompleteGbk(Buffer.concat([split.rest, Buffer.from([0xE2, 0x42])]));
  assert.deepStrictEqual(Array.from(whole.done), [0xB2, 0xE2, 0x42]);
  assert.strictEqual(whole.rest.length, 0);
});

test('summarizeBuild maps keil exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sum-'));
  const logFile = path.join(dir, 'build.log');
  const run = (code, body) => {
    if (body == null) {
      try { fs.rmSync(logFile); } catch (_) { /* ignore */ }
    } else {
      fs.writeFileSync(logFile, body, 'utf8');
    }
    const lines = [];
    const exitCode = summarizeBuild(logFile, dir, code, (m) => lines.push(String(m)));
    return { exitCode, text: lines.join('\n') };
  };
  try {
    const c0 = run(0, '');
    assert.strictEqual(c0.exitCode, 0);
    assert.ok(/编译成功（无警告）/.test(c0.text), c0.text);
    const c1 = run(1, '');
    assert.strictEqual(c1.exitCode, 0);
    assert.ok(/编译成功（有警告）/.test(c1.text), c1.text);
    const c2 = run(2, 'main.c(1): error: boom\n');
    assert.strictEqual(c2.exitCode, 1);
    assert.ok(/编译失败（有错误）/.test(c2.text), c2.text);
    const c3 = run(3, '');
    assert.strictEqual(c3.exitCode, 1);
    assert.ok(/编译失败（致命错误）/.test(c3.text), c3.text);
    const clog = run(4, 'main.c(1): error: boom\n');
    assert.strictEqual(clog.exitCode, 1);
    assert.ok(/编译失败（日志里有错误）/.test(clog.text), clog.text);
    const cwarn = run(4, 'main.c(2): warning: note\n');
    assert.strictEqual(cwarn.exitCode, 1);
    assert.ok(/编译失败（UV4 退出码 4）/.test(cwarn.text), cwarn.text);
    const c15 = run(15, '');
    assert.strictEqual(c15.exitCode, 1);
    assert.ok(/编译失败（UV4 退出码 15）/.test(c15.text), c15.text);
    assert.ok(c2.text.indexOf('---------- 编译摘要 ----------') >= 0, c2.text);
    assert.ok(c2.text.indexOf('main.c(1): error: boom') >= 0, c2.text);
    assert.ok(c2.text.indexOf('[错误]') < 0, c2.text);
    assert.ok(cwarn.text.indexOf('main.c(2): warning: note') >= 0, cwarn.text);
    const named = run(0, 'compiling error_handler.c...\n".\\output.axf" - 0 Error(s), 0 Warning(s).\n');
    assert.strictEqual(named.exitCode, 0);
    assert.ok(named.text.indexOf('error_handler') < 0, named.text);
    assert.ok(named.text.indexOf('编译摘要') < 0, named.text);
    const warnNamed = run(1, 'error_handler.c(3): warning: unused\n');
    assert.strictEqual(warnNamed.exitCode, 0);
    assert.ok(/warning: unused/.test(warnNamed.text), warnNamed.text);
    assert.ok(warnNamed.text.indexOf('编译失败') < 0, warnNamed.text);

    const root = path.join(dir, 'ws');
    const proj = path.join(root, '.yt', 'keil-native', 'Project', 'MDK-ARM(uV4)');
    const src = path.join(root, '.yt', 'keil-native', 'fpga_motion', 'run_function.h');
    const body = src + '(424): error: #147: declared at line 26 of "..\\..\\driver\\motion\\axis\\inc\\yt_axis_buffer.h"\n'
      + 'main.c(3): warning: note\n';
    fs.writeFileSync(logFile, body, 'utf8');
    const lines2 = [];
    const mapped = summarizeBuild(logFile, proj, 2, (m) => lines2.push(String(m)));
    const shown = lines2.join('\n');
    assert.strictEqual(mapped, 1);
    const errAt = shown.indexOf('(424): error:');
    const warnAt = shown.indexOf('main.c(3): warning: note');
    assert.ok(errAt >= 0 && warnAt > errAt, shown);
    assert.ok(shown.indexOf(path.join(root, 'fpga_motion', 'run_function.h')) >= 0, shown);
    assert.ok(shown.indexOf(path.join(root, 'driver', 'motion', 'axis', 'inc', 'yt_axis_buffer.h')) >= 0, shown);
    assert.ok(shown.toLowerCase().indexOf('keil-native') < 0, shown);
    const localBody = '.\\startup.s(12): error: boom\n..\\MDK-ARM(uV4)\\startup.s(4): warning: note\n';
    fs.writeFileSync(logFile, localBody, 'utf8');
    const lines3 = [];
    summarizeBuild(logFile, proj, 2, (m) => lines3.push(String(m)));
    const shown3 = lines3.join('\n');
    const shownStartup = path.join(root, 'Project', 'MDK-ARM(uV4)', 'startup.s');
    assert.ok(shown3.indexOf(shownStartup + '(12): error: boom') >= 0, shown3);
    assert.ok(shown3.indexOf(shownStartup + '(4): warning: note') >= 0, shown3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseBuildDiagnostics returns stable file, line, code and message', () => {
  const dir = path.resolve('diagnostic-project');
  const text = [
    '.\\app\\main.c(12): error:  #20: identifier "x" is undefined',
    path.join(dir, 'app', 'main.c') + '(12): error: #20: identifier "x" is undefined',
    '.\\app\\main.c(18): warning:  #177-D: variable "unused" was declared but never referenced',
    '..\\inc\\head.h(7): fatal error: #5: cannot open source input file "missing.h"',
    '.\\Flash\\Obj\\output.axf: Error: L6218E: Undefined symbol foo (referred from main.o).',
    'Error: L6406E: No space in execution regions with .ANY selector matching main.o.',
    '"' + path.join(dir, 'emWin', 'Include', 'Global.h') + '", line 33: Error:  #5: cannot open source input file "RTL.H": No such file or directory'
  ].join('\n');
  const out = parseBuildDiagnostics(text, dir);
  assert.strictEqual(out.length, 6);
  assert.strictEqual(out[0].file, path.join(dir, 'app', 'main.c'));
  assert.strictEqual(out[0].line, 12);
  assert.strictEqual(out[0].code, '#20');
  assert.strictEqual(out[0].severity, 'error');
  assert.strictEqual(out[1].severity, 'warning');
  assert.ok(/never referenced/.test(out[1].message));
  assert.strictEqual(out[2].fatal, true);
  assert.strictEqual(out[2].code, '#5');
  assert.strictEqual(out[3].file, path.join(dir, 'emWin', 'Include', 'Global.h'));
  assert.strictEqual(out[3].line, 33);
  assert.strictEqual(out[3].code, '#5');
  assert.strictEqual(out[4].phase, 'link');
  assert.strictEqual(out[4].code, 'L6218E');
  assert.strictEqual(out[5].file, '');
  assert.strictEqual(out[5].phase, 'link');
});

test('ARMCC subset check pre-includes the in-memory version header and remaps diagnostics', async () => {
  const { runArmccCheck } = require('../src/armcc_check');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-armcc-check-'));
  const source = path.join(dir, 'main.c');
  const version = path.join(dir, 'yt_version.h');
  fs.writeFileSync(source, 'int main(void) { return 0; }\n', 'utf8');
  fs.writeFileSync(version, '#define MODE 0\n', 'utf8');
  let seenArgs = [];
  let tempHeader = '';
  let compilerCwd = '';
  const plan = {
    schema: 1, available: true, digest: 'stable-plan',
    configuration: { flavor: 'f429', target: 'Flash', projectFile: path.join(dir, 'b_01.uvproj'),
      compiler: { family: 'armcc5', version: 'ARMCC 5.06' } },
    files: [{ file: source, directory: dir, arguments: ['--cpu=Cortex-M4', '--c99', '-DFLAG=1'], digest: 'source' }],
    overrides: {
      requested: { MODE: 1 }, applied: { MODE: 1 },
      header: { file: version, guard: 'YT_VERSION_H', encoding: 'utf8', bom: false,
        text: '#ifndef YT_VERSION_H\n#define YT_VERSION_H\n#define MODE 1\n#endif\n' }
    }
  };
  try {
    const result = await runArmccCheck(dir, { files: [source], overrides: { MODE: 1 } }, {
      plan: plan, executable: 'fake-armcc.exe',
      execute: async (executable, args, options) => {
        seenArgs = args.slice();
        assert.strictEqual(executable, 'fake-armcc.exe');
        assert.notStrictEqual(options.cwd, dir);
        assert.ok(fs.existsSync(options.cwd));
        compilerCwd = options.cwd;
        const option = args.find((item) => item.startsWith('--preinclude='));
        assert.ok(option);
        tempHeader = option.slice('--preinclude='.length);
        assert.ok(fs.readFileSync(tempHeader, 'utf8').includes('#define MODE 1'));
        fs.writeFileSync(args[args.indexOf('-o') + 1], 'object', 'utf8');
        return { code: 1, stdout: Buffer.from(tempHeader + '(3): error: #20: override rejected\n'), stderr: Buffer.alloc(0) };
      }
    });
    assert.ok(seenArgs.includes('--cpu=Cortex-M4'));
    assert.ok(seenArgs.includes('--c99'));
    assert.ok(seenArgs.includes('-c'));
    assert.ok(seenArgs.includes(source));
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.state, 'errors');
    assert.strictEqual(result.diagnostics.length, 1);
    assert.strictEqual(result.diagnostics[0].file, version);
    assert.strictEqual(result.diagnostics[0].code, '#20');
    assert.strictEqual(result.overrides.appliedInMemory, true);
    assert.strictEqual(fs.existsSync(compilerCwd), false);
    assert.strictEqual(fs.existsSync(tempHeader), false);
    assert.strictEqual(fs.readFileSync(version, 'utf8'), '#define MODE 0\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ARMCC subset check compiles the synchronized native tree and restores workspace paths', async () => {
  const { runArmccCheck } = require('../src/armcc_check');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const iconv = require('iconv-lite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-armcc-native-'));
  const nativeRoot = path.join(dir, '.yt', 'keil-native');
  const source = path.join(dir, 'app', 'main.c');
  const nativeSource = path.join(nativeRoot, 'app', 'main.c');
  const include = path.join(dir, 'inc');
  const nativeInclude = path.join(nativeRoot, 'inc');
  const version = path.join(dir, 'User', 'common', 'yt_version.h');
  const nativeVersion = path.join(nativeRoot, 'User', 'common', 'yt_version.h');
  for (const file of [source, nativeSource, path.join(include, 'a.h'), path.join(nativeInclude, 'a.h'),
    version, nativeVersion]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(source, '// 工作区中文\nint main(void) { return 0; }\n', 'utf8');
  fs.writeFileSync(nativeSource, iconv.encode('// 编烧树中文\nint main(void) { return 0; }\n', 'gbk'));
  fs.writeFileSync(path.join(include, 'a.h'), '#define A 1\n', 'utf8');
  fs.writeFileSync(path.join(nativeInclude, 'a.h'), iconv.encode('#define A 1\n', 'gbk'));
  const versionText = '#ifndef V_H\n#define V_H\n#define MODE 0\n// 中文\n#endif\n';
  fs.writeFileSync(version, versionText, 'utf8');
  fs.writeFileSync(nativeVersion, iconv.encode(versionText, 'gbk'));
  const plan = {
    schema: 1, available: true, digest: 'native-plan',
    configuration: { flavor: 'f429', target: 'Flash', projectFile: path.join(dir, 'b_01.uvproj'),
      compiler: { family: 'armcc5', version: 'ARMCC 5.06' } },
    files: [{ file: source, directory: dir, digest: 'source',
      arguments: ['-I' + include, '-J', include, '--preinclude=' + version,
        '--userlibpath=' + include, '-DFLAG=1'] }],
    overrides: {
      requested: { MODE: 1 }, applied: { MODE: 1 },
      header: { file: version, guard: 'V_H', encoding: 'utf8', bom: false,
        text: '#ifndef V_H\n#define V_H\n#define MODE 1\n// 中文\n#endif\n' }
    }
  };
  try {
    let seenArgs = [];
    const result = await runArmccCheck(dir, { files: [source], overrides: { MODE: 1 } }, {
      plan: plan, nativeRoot: nativeRoot, executable: 'fake-armcc.exe',
      execute: async (_executable, args) => {
        seenArgs = args.slice();
        const option = args.filter((item) => item.startsWith('--preinclude=')).slice(-1)[0];
        const tempHeader = option.slice('--preinclude='.length);
        const bytes = fs.readFileSync(tempHeader);
        assert.ok(iconv.decode(bytes, 'gbk').includes('// 中文'));
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return { code: 1, stdout: Buffer.from(nativeSource + '(1): error: #20: native error\n'), stderr: Buffer.alloc(0) };
      }
    });
    assert.ok(seenArgs.includes(nativeSource));
    assert.ok(seenArgs.includes('-I' + nativeInclude));
    assert.ok(seenArgs.includes('-J'));
    assert.strictEqual(seenArgs[seenArgs.indexOf('-J') + 1], nativeInclude);
    assert.ok(seenArgs.includes('--preinclude=' + nativeVersion));
    assert.ok(seenArgs.includes('--userlibpath=' + nativeInclude));
    assert.ok(!seenArgs.includes(source));
    assert.deepStrictEqual(result.files, [source]);
    assert.deepStrictEqual(result.compiled, [{ file: source, exitCode: 1 }]);
    assert.strictEqual(result.diagnostics[0].file, source);
    assert.strictEqual(result.overrides.versionHeader, version);
    assert.strictEqual(result.fidelity.sourceTree, 'keil-native');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ARMCC subset check refuses an incomplete native tree', async () => {
  const { runArmccCheck } = require('../src/armcc_check');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-armcc-native-missing-'));
  const nativeRoot = path.join(dir, '.yt', 'keil-native');
  const source = path.join(dir, 'app', 'main.c');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(nativeRoot, { recursive: true });
  fs.writeFileSync(source, 'int main(void) { return 0; }\n', 'utf8');
  const plan = {
    schema: 1, available: true, digest: 'missing-plan',
    configuration: { flavor: 'f429', target: 'Flash', compiler: { family: 'armcc5' } },
    files: [{ file: source, directory: dir, arguments: [], digest: 'source' }],
    overrides: { requested: {}, applied: {}, header: null }
  };
  try {
    let executed = false;
    const result = await runArmccCheck(dir, { files: [source] }, {
      plan: plan, nativeRoot: nativeRoot, executable: 'fake-armcc.exe',
      execute: async () => {
        executed = true;
        return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
    });
    assert.strictEqual(executed, false);
    assert.strictEqual(result.verified, false);
    assert.strictEqual(result.state, 'native-tree-incomplete');
    assert.ok(/缺少本次 ARMCC 校验所需路径/.test(result.error));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ARMCC subset deadline is shared across files and cancellation reaches the token', async () => {
  const { runArmccCheck } = require('../src/armcc_check');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-armcc-deadline-'));
  const plan = {
    schema: 1, available: true, digest: 'deadline-plan',
    configuration: { flavor: 'f429', target: 'Flash', projectFile: path.join(dir, 'b_01.uvproj'),
      compiler: { family: 'armcc5', version: 'ARMCC 5.06' } },
    files: ['a.c', 'b.c', 'c.c'].map((name) => ({ file: path.join(dir, name), directory: dir, arguments: [], digest: name })),
    overrides: { requested: {}, applied: {}, header: null }
  };
  try {
    let tick = 0;
    const remaining = [];
    const timed = await runArmccCheck(dir, { files: plan.files.map((item) => item.file), timeoutMs: 1000 }, {
      plan: plan, executable: 'fake-armcc.exe', now: () => tick,
      execute: async (_executable, _args, options) => {
        remaining.push(options.timeoutMs);
        tick += 700;
        return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
    });
    assert.deepStrictEqual(remaining, [1000, 300]);
    assert.strictEqual(timed.state, 'timeout');
    assert.strictEqual(timed.verified, false);

    let cancelled = false;
    let notify = null;
    const control = {
      isCancelRequested: () => cancelled,
      onCancel: (listener) => { notify = listener; return { dispose() { notify = null; } }; }
    };
    let callbackSeen = false;
    const stopped = await runArmccCheck(dir, { files: [plan.files[0].file], timeoutMs: 1000 }, {
      plan: Object.assign({}, plan, { files: [plan.files[0]] }), executable: 'fake-armcc.exe', control: control,
      execute: async (_executable, _args, options) => {
        const subscription = options.token.onCancellationRequested(() => { callbackSeen = true; });
        cancelled = true;
        notify();
        subscription.dispose();
        return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), cancelled: true };
      }
    });
    assert.strictEqual(callbackSeen, true);
    assert.strictEqual(stopped.state, 'cancelled');
    assert.strictEqual(stopped.verified, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ARMCC child process stops promptly when the cancellation token fires', async () => {
  const { runCompiler } = require('../src/armcc_check');
  let requested = false;
  let listener = null;
  const token = {
    get isCancellationRequested() { return requested; },
    onCancellationRequested(fn) {
      listener = fn;
      return { dispose() { listener = null; } };
    }
  };
  const started = Date.now();
  const pending = runCompiler(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    cwd: os.tmpdir(), timeoutMs: 10000, token: token
  });
  setTimeout(() => { requested = true; if (listener) listener(); }, 30);
  const result = await pending;
  assert.strictEqual(result.cancelled, true);
  assert.ok(Date.now() - started < 3000);
});

test('ARMCC executable discovery follows the configured UV4 installation', () => {
  const { resolveArmccExecutable, armccBuiltinIncludeDirs } = require('../src/armcc_check');
  const settings = require('../../shared/yt_settings');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-armcc-path-'));
  try {
    const uv4 = path.join(dir, 'UV4', 'UV4.exe');
    const armcc = path.join(dir, 'ARM', 'ARMCC', 'bin', 'armcc.exe');
    const legacyInclude = path.join(dir, 'ARM', 'RV31', 'INC');
    fs.mkdirSync(path.dirname(uv4), { recursive: true });
    fs.mkdirSync(path.dirname(armcc), { recursive: true });
    fs.mkdirSync(legacyInclude, { recursive: true });
    fs.writeFileSync(uv4, '', 'utf8');
    fs.writeFileSync(armcc, '', 'utf8');
    settings.ensure(dir);
    settings.set(dir, 'keil', 'uv4Path', uv4);
    assert.strictEqual(resolveArmccExecutable(dir), armcc);
    assert.ok(armccBuiltinIncludeDirs(armcc).includes(legacyInclude));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build state detects source and artifact changes and keeps diagnostics delta', () => {
  const state = require('../src/build_state');
  const { resolveKeilLayout } = require('../src/keil_layout');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-build-state-'));
  try {
    const layout = resolveKeilLayout(root);
    fs.mkdirSync(path.dirname(layout.projectFile), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(root, layout.relAxf)), { recursive: true });
    fs.writeFileSync(layout.projectFile, '<Project />', 'utf8');
    const source = path.join(root, 'main.c');
    fs.writeFileSync(source, 'int main(void) { return 0; }\n', 'utf8');
    fs.writeFileSync(path.join(root, layout.relAxf), 'axf-one', 'utf8');
    fs.writeFileSync(path.join(root, layout.relHex), ':00000001FF\n', 'utf8');
    const input = state.inputSnapshot(root, { layout, flavor: 'h750', target: 'H750_N', nativeOn: false });
    const artifacts = state.artifactSnapshot(root, layout);
    state.writeBuildState(root, {
      version: 1, status: 'success', action: 'build', flavor: 'h750', target: 'H750_N',
      input: input, artifacts: artifacts, result: { exitCode: 0, diagnostics: [], summary: { errors: 0, warnings: 0 } }
    });
    assert.strictEqual(state.buildPreflight(root, layout, false).fresh, true);
    fs.writeFileSync(path.join(root, layout.relHex), ':00000002FE\n', 'utf8');
    assert.strictEqual(state.inputSnapshot(root, { layout, flavor: 'h750', target: 'H750_N', nativeOn: false }).digest, input.digest);
    let pre = state.buildPreflight(root, layout, false);
    assert.ok(pre.reasons.indexOf('hex-changed') >= 0);
    fs.writeFileSync(source, 'int main(void) { return 1; }\n', 'utf8');
    pre = state.buildPreflight(root, layout, false);
    assert.ok(pre.reasons.indexOf('source-changed') >= 0);
    const old = [{ file: source, line: 1, severity: 'error', code: '#20', message: 'old' }];
    const now = [
      old[0],
      { file: source, line: 2, severity: 'error', code: '#20', message: 'new' }
    ];
    const delta = state.compareDiagnostics(old, now);
    assert.strictEqual(delta.summary.new, 1);
    assert.strictEqual(delta.summary.preexisting, 1);
    state.recordBuildHistory(root, {
      action: 'build', status: 'success', startedAt: '2026-12-19T01:00:00Z', finishedAt: '2026-12-19T01:00:02Z',
      durationMs: 2000, flavor: 'f429', target: 'Flash',
      timings: { prepareMs: 100, uv4Ms: 1500, analyzeMs: 300 },
      preBuild: { same: false, reasons: ['source-changed'], changedCount: 1, changedFiles: [{ file: source, change: 'modified' }] },
      result: { verified: true, inputChanges: [source], summary: { errors: 0, warnings: 1 },
        activity: state.summarizeBuildActivity('compiling main.c...\nassembling startup.s...\nlinking...') }
    });
    const history = state.readBuildHistory(root);
    assert.strictEqual(history.length, 1);
    assert.strictEqual(history[0].durationMs, 2000);
    assert.strictEqual(history[0].inputChangedCount, 1);
    assert.strictEqual(history[0].compiledCount, 1);
    assert.strictEqual(history[0].assembledCount, 1);
    assert.strictEqual(history[0].linked, true);
    assert.strictEqual(history[0].timings.uv4Ms, 1500);
    assert.strictEqual(history[0].preBuildChangedCount, 1);
    assert.deepStrictEqual(history[0].preBuildReasons, ['source-changed']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('incremental build reuses an up-to-date verified result unless forced or busy', () => {
  const state = require('../src/build_state');
  const pre = {
    fresh: true,
    state: { status: 'success', result: { verified: true } },
    artifacts: { hex: { exists: true } }
  };
  assert.strictEqual(state.reuseBuildReason('build', {}, pre, false), 'up-to-date');
  assert.strictEqual(state.reuseBuildReason('build', { force: true }, pre, false), '');
  assert.strictEqual(state.reuseBuildReason('build', {}, pre, true), '');
  assert.strictEqual(state.reuseBuildReason('rebuild', {}, pre, false), '');
  assert.strictEqual(state.reuseBuildReason('build', {}, Object.assign({}, pre, { fresh: false }), false), '');
  assert.strictEqual(state.reuseBuildReason('build', {}, Object.assign({}, pre, {
    state: { status: 'success', result: { verified: false } }
  }), false), '');
});

test('normal build action skips UV4 when verified input and artifacts are unchanged', async () => {
  const state = require('../src/build_state');
  const { resolveKeilLayout } = require('../src/keil_layout');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-build-reuse-'));
  const oldFolders = vscodeMock.workspace.workspaceFolders;
  try {
    const layout = resolveKeilLayout(root);
    fs.mkdirSync(path.dirname(layout.projectFile), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(root, layout.relAxf)), { recursive: true });
    fs.writeFileSync(layout.projectFile, '<Project />', 'utf8');
    fs.writeFileSync(path.join(root, layout.relAxf), 'axf', 'utf8');
    fs.writeFileSync(path.join(root, layout.relHex), ':00000001FF\n', 'utf8');
    const input = state.inputSnapshot(root, { layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: false });
    state.writeBuildState(root, {
      version: 1, status: 'success', action: 'build', flavor: layout.flavor, target: layout.defaultTarget,
      input: input, artifacts: state.artifactSnapshot(root, layout), recommendedAction: 'none',
      result: { verified: true, exitCode: 0, diagnostics: [], summary: { errors: 0, warnings: 0 } }
    });
    vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: root } }];
    const lines = [];
    const code = await require('../src/keil').runKeilAction('build', { log: (line) => lines.push(String(line)) });
    assert.strictEqual(code, 0);
    assert.ok(lines.some((line) => /无需编译/.test(line)));
    const extension = require('../src/extension');
    const keilModule = require('../src/keil');
    const originalRun = keilModule.runKeilAction;
    let forcedCalls = 0;
    let forcedOptions = null;
    keilModule.runKeilAction = async (_action, options) => { forcedCalls += 1; forcedOptions = options; return 0; };
    try {
      const blocked = await extension.runAgentBuildResult('build', { force: true, forceReason: 'manual-check' });
      assert.strictEqual(blocked.status, 'reuse-available');
      assert.strictEqual(blocked.reason, 'force-reuse-available');
      assert.strictEqual(blocked.forceWouldBypassReuse, true);
      assert.strictEqual(blocked.forceBypassedReuse, false);
      assert.strictEqual(forcedCalls, 0);
      const confirmed = await extension.runAgentBuildResult('build', {
        force: true, forceReason: 'manual-check', confirmBypassReuse: true
      });
      assert.strictEqual(confirmed.forceBypassedReuse, true);
      assert.strictEqual(forcedCalls, 1);
      assert.ok(forcedOptions && forcedOptions.inputSnapshot);
      assert.ok(Date.now() - forcedOptions.inputSnapshotAt <= 2000);
    } finally {
      keilModule.runKeilAction = originalRun;
    }
  } finally {
    vscodeMock.workspace.workspaceFolders = oldFolders;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native build keeps the input snapshot captured after synchronization', () => {
  const state = require('../src/build_state');
  const { selectBuildInputSnapshot } = require('../src/keil');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-native-build-baseline-'));
  try {
    const layout = resolveKeilLayout(root);
    const source = path.join(root, 'main.c');
    fs.writeFileSync(source, 'const char *text = "one";\n', 'utf8');
    const beforeSync = state.inputSnapshot(root, {
      layout: layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: true
    });
    fs.writeFileSync(source, 'const char *text = "normalized";\n', 'utf8');
    const afterSync = state.inputSnapshot(root, {
      layout: layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: true
    });
    const afterBuild = state.inputSnapshot(root, {
      layout: layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: true
    });
    assert.notStrictEqual(beforeSync.digest, afterSync.digest);
    const compiledInput = selectBuildInputSnapshot(true, beforeSync, afterSync);
    assert.strictEqual(compiledInput, afterSync);
    assert.strictEqual(state.compareSnapshots(compiledInput, afterBuild).same, true);
    assert.strictEqual(selectBuildInputSnapshot(false, beforeSync, afterSync), beforeSync);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('removed files affect build reuse only when they are inside the current Target scope', () => {
  const state = require('../src/build_state');
  const root = path.resolve('scope-project');
  const source = path.join(root, 'active', 'main.c');
  const scope = {
    available: true, root: root, files: [source],
    sourceDirectories: [path.join(root, 'active')],
    includeDirectories: [path.join(root, 'active', 'inc')]
  };
  const pre = {
    fresh: false, reasons: ['source-changed'], inputChanges: [{ file: 'deleted/old/obsolete.c', change: 'removed' }],
    inputChangesTruncated: false,
    state: { status: 'success', result: { verified: true } },
    artifacts: { hex: { exists: true } }
  };
  const ignored = state.classifyBuildChanges(pre, scope);
  assert.strictEqual(ignored.required, false);
  assert.strictEqual(ignored.irrelevantRemoved.length, 1);
  assert.ok(!ignored.reasons.includes('source-changed'));
  assert.strictEqual(state.reuseBuildReason('build', {}, pre, false, scope), 'up-to-date');
  assert.strictEqual(state.reuseBuildReason('build', {}, pre, false, null), '');
  const relevant = state.classifyBuildChanges({
    fresh: false, reasons: ['source-changed'], inputChanges: [{ file: 'active/main.c', change: 'removed' }],
    inputChangesTruncated: false, artifacts: { hex: { exists: true } }
  }, scope);
  assert.strictEqual(relevant.required, true);
  assert.strictEqual(relevant.relevantRemoved.length, 1);
  const relevantHeader = state.classifyBuildChanges({
    fresh: false, reasons: ['source-changed'],
    inputChanges: [{ file: 'active/inc/removed.h', change: 'removed' }],
    inputChangesTruncated: false, artifacts: { hex: { exists: true } }
  }, scope);
  assert.strictEqual(relevantHeader.required, true);
});

test('build input snapshot uses content hashes and ignores timestamp-only touches', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const state = require('../src/build_state');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-build-content-snapshot-'));
  try {
    const source = path.join(root, 'main.c');
    fs.writeFileSync(source, 'int main(void) { return 0; }\n', 'utf8');
    const layout = { relHex: 'out.hex', relAxf: 'out.axf', projectFile: path.join(root, 'b_01.uvproj') };
    const first = state.inputSnapshot(root, { layout, flavor: 'f429', target: 'Flash', nativeOn: false });
    const asyncFirst = await state.inputSnapshotAsync(root, { layout, flavor: 'f429', target: 'Flash', nativeOn: false });
    assert.strictEqual(asyncFirst.digest, first.digest);
    assert.deepStrictEqual(asyncFirst.files, first.files);
    const caseVariant = Object.assign({}, layout, {
      projectFile: process.platform === 'win32'
        ? layout.projectFile.charAt(0).toLowerCase() + layout.projectFile.slice(1) : layout.projectFile
    });
    const caseVariantInput = state.inputSnapshot(root, {
      layout: caseVariant, flavor: 'f429', target: 'Flash', nativeOn: false
    });
    assert.strictEqual(caseVariantInput.digest, first.digest);
    assert.deepStrictEqual(state.compareSnapshots(first, caseVariantInput).reasons, []);
    assert.ok(/^c:[0-9a-f]{64}$/.test(first.files['main.c']));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(source, future, future);
    const touched = state.inputSnapshot(root, { layout, flavor: 'f429', target: 'Flash', nativeOn: false });
    assert.strictEqual(touched.digest, first.digest);
    fs.writeFileSync(source, 'int main(void) { return 1; }\n', 'utf8');
    const edited = state.inputSnapshot(root, { layout, flavor: 'f429', target: 'Flash', nativeOn: false });
    assert.notStrictEqual(edited.digest, first.digest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build input digest cache survives process restarts and rehashes changed files', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const state = require('../src/build_state');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-build-digest-cache-'));
  const source = path.join(root, 'main.c');
  const project = path.join(root, 'project.uvproj');
  const layout = { relHex: 'out.hex', relAxf: 'out.axf', projectFile: project };
  const context = { layout, flavor: 'f429', target: 'Flash', nativeOn: false };
  const readInChild = () => {
    const script = `
      const fs=require('fs');
      const target=process.argv[1], root=process.argv[2], modulePath=process.argv[3];
      const original=fs.readFileSync; let reads=0;
      fs.readFileSync=function(file,...args){ if(String(file)===target) reads+=1; return original.call(this,file,...args); };
      const originalAsync=fs.promises.readFile;
      fs.promises.readFile=function(file,...args){ if(String(file)===target) reads+=1; return originalAsync.call(this,file,...args); };
      const state=require(modulePath);
      (async()=>{
        const snapshot=await state.inputSnapshotAsync(root,{layout:{relHex:'out.hex',relAxf:'out.axf',projectFile:process.argv[4]},flavor:'f429',target:'Flash',nativeOn:false});
        process.stdout.write(JSON.stringify({reads,digest:snapshot.files['main.c']}));
      })().catch((error)=>{console.error(error);process.exitCode=1;});
    `;
    const r = spawnSync(process.execPath, ['-e', script, source, root, require.resolve('../src/build_state'), project], {
      windowsHide: true, encoding: 'utf8'
    });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  try {
    fs.writeFileSync(project, 'project', 'utf8');
    fs.writeFileSync(source, 'int value = 1;\n', 'utf8');
    const first = state.inputSnapshot(root, context);
    assert.strictEqual(fs.existsSync(state.inputDigestCachePath(root)), true);
    const warm = readInChild();
    assert.strictEqual(warm.reads, 0);
    assert.strictEqual(warm.digest, first.files['main.c']);
    fs.writeFileSync(source, 'int value = 123456;\n', 'utf8');
    const changed = readInChild();
    assert.strictEqual(changed.reads, 1);
    assert.notStrictEqual(changed.digest, first.files['main.c']);
    const changedWarm = readInChild();
    assert.strictEqual(changedWarm.reads, 0);
    assert.strictEqual(changedWarm.digest, changed.digest);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build plan summarizes removed inputs instead of mixing deleted directories into active changes', async () => {
  const { buildPlanTool } = require('../src/extension');
  const state = require('../src/build_state');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-build-plan-removed-'));
  const previousFolders = vscodeMock.workspace.workspaceFolders;
  const previousExecute = vscodeMock.commands.executeCommand;
  try {
    const project = path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj');
    fs.mkdirSync(path.dirname(project), { recursive: true });
    fs.writeFileSync(project, '<Project><Targets><Target><TargetName>Flash</TargetName></Target></Targets></Project>', 'utf8');
    vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: root } }];
    const layout = resolveKeilLayout(root);
    const current = state.inputSnapshot(root, {
      layout: layout, flavor: layout.flavor, target: layout.defaultTarget, nativeOn: false
    });
    for (const rel of [layout.relHex, layout.relAxf]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'artifact', 'utf8');
    }
    const artifacts = state.artifactSnapshot(root, layout);
    const previous = JSON.parse(JSON.stringify(current));
    for (let i = 0; i < 40; i++) previous.files['deleted/dir-' + i + '/old.c'] = 'b:dead';
    previous.digest = 'removed-directory-snapshot';
    state.writeBuildState(root, {
      version: 1, status: 'success', action: 'build', flavor: layout.flavor, target: layout.defaultTarget,
      input: previous, artifacts: artifacts,
      result: { exitCode: 0, diagnostics: [], summary: { errors: 0, warnings: 0 }, verified: true }
    });
    vscodeMock.commands.executeCommand = async (name) => name === 'yt-code.agentTargetInputs' ? {
      available: true, root: root, files: [path.join(root, 'active', 'main.c')],
      sourceDirectories: [path.join(root, 'active')], includeDirectories: [path.join(root, 'active', 'inc')]
    } : undefined;
    const view = await buildPlanTool({});
    assert.strictEqual(view.changes.total, 0);
    assert.strictEqual(view.changes.sources.length, 0);
    assert.strictEqual(view.changes.other.length, 0);
    assert.strictEqual(view.changes.removed.count, 40);
    assert.strictEqual(view.changes.removed.relevantCount, 0);
    assert.strictEqual(view.changes.removed.ignoredCount, 40);
    assert.strictEqual(view.changes.removed.files.length, 8);
    assert.strictEqual(view.changes.removed.truncated, true);
    assert.strictEqual(view.required, false);
    assert.strictEqual(view.canFastSkip, true);
    assert.ok(!view.reasons.includes('source-changed'));
    assert.deepStrictEqual(view.nextActions, []);
  } finally {
    vscodeMock.workspace.workspaceFolders = previousFolders;
    vscodeMock.commands.executeCommand = previousExecute;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build plan recommends background execution for long or rough builds', () => {
  const { backgroundBuildRecommendation, buildForceAudit } = require('../src/extension');
  assert.strictEqual(backgroundBuildRecommendation(false, 0, false).recommended, false);
  assert.strictEqual(backgroundBuildRecommendation(true, 5000, false).recommended, false);
  assert.strictEqual(backgroundBuildRecommendation(true, 10000, false).recommended, true);
  assert.strictEqual(backgroundBuildRecommendation(true, null, false).recommended, true);
  assert.strictEqual(backgroundBuildRecommendation(true, 2000, true).recommended, true);
  assert.strictEqual(backgroundBuildRecommendation(true, 10000, false).thresholdMs, 10000);
  assert.deepStrictEqual(buildForceAudit('build', { force: true }, 'up-to-date'), {
    force: true, forceReason: 'unspecified', forceReasonMissing: true, forceBypassedReuse: true
  });
  assert.deepStrictEqual(buildForceAudit('build', { force: true, forceReason: 'target-corrupt' }, ''), {
    force: true, forceReason: 'target-corrupt', forceReasonMissing: false, forceBypassedReuse: false
  });
});

test('keil status reuses the build snapshot while keeping lock fields realtime', async () => {
  const { keilSnapshot } = require('../src/extension');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-keil-status-cache-'));
  try {
    const project = path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj');
    fs.mkdirSync(path.dirname(project), { recursive: true });
    fs.writeFileSync(project, '<Project><Targets><Target><TargetName>Flash</TargetName></Target></Targets></Project>', 'utf8');
    const layout = resolveKeilLayout(root);
    const first = await keilSnapshot({ root: root }, layout, false);
    const second = await keilSnapshot({ root: root }, layout, false);
    assert.strictEqual(first.cached, false);
    assert.strictEqual(second.cached, true);
    assert.strictEqual(second.value.pre.currentInput.digest, first.value.pre.currentInput.digest);
    assert.strictEqual(second.ttlMs, 5000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared project operation lock is nested in one call and excludes other owners', async () => {
  const { acquireProjectOperation, readOperation, lockDir } = require('../../shared/project_operation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-operation-lock-'));
  try {
    const outer = await acquireProjectOperation(root, { purpose: 'outer' });
    const nested = await acquireProjectOperation(root, { purpose: 'inner' });
    assert.strictEqual(nested.nested, true);
    nested.release();
    const byToken = await acquireProjectOperation(root, { purpose: 'command', token: outer.token });
    assert.strictEqual(byToken.nested, true);
    byToken.release();
    outer.release();
    assert.strictEqual(readOperation(root).busy, false);
    fs.mkdirSync(lockDir(root), { recursive: true });
    fs.writeFileSync(path.join(lockDir(root), 'owner.json'), JSON.stringify({
      token: 'other', pid: process.pid, purpose: 'other-operation'
    }), 'utf8');
    await assert.rejects(() => acquireProjectOperation(root, { purpose: 'wait', timeoutMs: 40, pollMs: 10 }),
      (e) => e && e.code === 'YT_OPERATION_BUSY');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('jlink sink reports stage percent and logs one line per finished bar', () => {
  const lines = [];
  const messages = [];
  const sink = createJLinkSink(
    (s) => lines.push(s),
    { report(p) { messages.push(p.message); } }
  );
  sink.push('Info: Found SWD-DP with ID 0x2BA01477\n');
  sink.push('Info: Device "STM32F429BI" selected.\n');
  sink.push('Comparing flash   [....................] 12%\r');
  sink.push('Comparing flash   [##########..........] 40%\r');
  sink.push('Comparing flash   [####################] 100%\r\n');
  sink.push('Programming flash [#####...............] 20%\rProgramming flash [####################] 100%\r\n');
  sink.push('ERROR: Programming failed\n');
  sink.end();
  assert.deepStrictEqual(lines.filter((l) => /Comparing flash/.test(l)), [
    'Comparing flash   [####################] 100%'
  ]);
  assert.deepStrictEqual(lines.filter((l) => /Programming flash/.test(l)), [
    'Programming flash [####################] 100%'
  ]);
  assert.ok(lines.some((l) => l.indexOf('ERROR: Programming failed') >= 0));
  assert.ok(lines.some((l) => l.indexOf('Found SWD-DP') >= 0));
  assert.deepStrictEqual(messages, [
    '已连接',
    '比较 12%',
    '比较 40%',
    '比较 100%',
    '编程 20%',
    '编程 100%'
  ]);
});

test('jlink sink does not invent a percent when Commander prints none', () => {
  const lines = [];
  const messages = [];
  const sink = createJLinkSink(
    (s) => lines.push(s),
    { report(p) { messages.push(p.message); } }
  );
  sink.push('Info: Found SWD-DP with ID 0x2BA01477\n');
  sink.push('O.K.\n');
  sink.push('Downloading file [C:/output.hex]...\n');
  assert.deepStrictEqual(messages, ['已连接', '下载']);
  sink.push('Info: J-Link: Flash download: Flash programming performed for 1 range (49152 bytes)\n');
  sink.end();
  assert.deepStrictEqual(messages, ['已连接', '下载', '完成']);
  assert.ok(lines.some((l) => l.indexOf('Downloading file') === 0));
  assert.ok(!lines.some((l) => l.indexOf('Downloading file') >= 0 && l.indexOf('Flash programming performed') >= 0));
  assert.ok(lines.some((l) => l === 'O.K.'));
  assert.ok(!messages.some((m) => /%/.test(m)));
});

test('capture keeps a zero exit when not cancelled', () => {
  const { runCaptured } = require('../src/keil_flash');
  return runCaptured(process.execPath, ['-e', 'process.exit(0)'], process.cwd(), () => { }, null, null)
    .then((result) => { assert.strictEqual(result.code, 0); });
});

test('cancelled capture rejects even when the process exits 0', () => {
  const { runCaptured } = require('../src/keil_flash');
  const token = {
    isCancellationRequested: true,
    onCancellationRequested() { return { dispose() { } }; }
  };
  return runCaptured(process.execPath, ['-e', 'process.exit(0)'], process.cwd(), () => { }, token, null).then(
    () => { throw new Error('zero exit was kept'); },
    (err) => { assert.strictEqual(err.message, '已取消'); }
  );
});

test('cancelling a live capture rejects instead of keeping exit 0', () => {
  const { runCaptured } = require('../src/keil_flash');
  let cancel = null;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested(fn) {
      cancel = fn;
      return { dispose() { cancel = null; } };
    }
  };
  const running = runCaptured(
    process.execPath,
    ['-e', 'setTimeout(() => process.exit(0), 5000)'],
    process.cwd(),
    () => { },
    token,
    null
  );
  setTimeout(() => { if (cancel) cancel(); }, 40);
  return running.then(
    () => { throw new Error('exit 0 was kept after cancel'); },
    (err) => { assert.strictEqual(err.message, '已取消'); }
  );
});

test('agent mcp lists only the tools passed in', () => {
  const http = require('http');
  const { handleMcp, startAgentMcp, startAgentBridge } = require('../../shared/agent_mcp');
  const tools = [{ name: 'yt_build', description: '编译', inputSchema: { type: 'object', properties: {} } }];
  return handleMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, tools, async () => '').then((init) => {
    assert.strictEqual(init.status, 200);
    assert.strictEqual(init.body.result.serverInfo.name, 'yt');
    return handleMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'yt_build' } }, tools, async (name) => name + ' ok');
  }).then((called) => {
    assert.strictEqual(called.body.result.isError, false);
    assert.strictEqual(called.body.result.content[0].text, 'yt_build ok');
    return handleMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'yt_flash' } }, tools, async () => '');
  }).then((missing) => {
    assert.strictEqual(missing.body.result.isError, true);
    return handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, tools, async () => '');
  }).then((note) => {
    assert.strictEqual(note.status, 202);
    return startAgentMcp(tools, async () => 'pong');
  }).then((session) => {
    function post(target, headers) {
      return new Promise((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
        const req = http.request(target, {
          method: 'POST',
          headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, headers)
        }, (res) => {
          const chunks = [];
          res.on('data', (buf) => chunks.push(buf));
          res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end(body);
      });
    }
    assert.ok(/\/mcp$/.test(session.url));
    return post(session.url, {}).then((ok) => {
      assert.strictEqual(ok.status, 200);
      const listed = JSON.parse(ok.raw).result.tools.map((tool) => tool.name);
      assert.deepStrictEqual(listed, ['yt_build']);
      assert.ok(listed.indexOf('yt_flash') < 0);
      assert.ok(typeof startAgentBridge === 'function');
    }).then(() => {
      session.server.close();
    }, (err) => {
      session.server.close();
      throw err;
    });
  });
});

test('agent mcp accepts cached result metadata from tool handlers', async () => {
  const { handleMcp, resultEventFields } = require('../../shared/agent_mcp');
  const tools = [{ name: 'yt_code_context', description: '上下文', inputSchema: { type: 'object', properties: {} } }];
  let observed = null;
  const payload = JSON.stringify({
    success: true, status: 'success', verified: true, force: true, forceBypassedReuse: true,
    forceReason: 'target-corrupt', cacheKind: 'full-hit',
    pagination: { complete: false, nextCursor: 'next' }
  });
  const response = await handleMcp({
    jsonrpc: '2.0', id: 8, method: 'tools/call',
    params: { name: 'yt_code_context', arguments: { detail: 'summary' } }
  }, tools, async () => ({ ytMcpResult: true, text: payload, cached: true }), 'yt-code', (event) => { observed = event; });
  assert.strictEqual(response.body.result.isError, false);
  assert.strictEqual(response.body.result.content[0].text, payload);
  assert.strictEqual(observed.cached, true);
  assert.strictEqual(observed.legacyCached, false);
  assert.strictEqual(observed.bytes, Buffer.byteLength(payload));
  assert.strictEqual(observed.detail, 'summary');
  assert.strictEqual(observed.success, true);
  assert.strictEqual(observed.force, true);
  assert.strictEqual(observed.forceBypassedReuse, true);
  assert.strictEqual(observed.cacheKind, 'full-hit');
  assert.strictEqual(observed.paginated, true);
  assert.strictEqual(observed.hasMore, true);
  assert.strictEqual(resultEventFields(JSON.stringify({ result: { cacheHit: true } }), false).cacheKind, 'generated-cache');
  assert.strictEqual(resultEventFields(JSON.stringify({ cache: { kind: 'full-hit' } }), false).cacheKind, 'full-hit');
  let legacy = null;
  await handleMcp({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'yt_code_context', arguments: {} }
  }, tools, async () => ({
    ytMcpResult: true, text: JSON.stringify({ baselineSource: 'saved' }), cached: true, cacheKind: 'legacy-cache'
  }), 'yt-code', (event) => { legacy = event; });
  assert.strictEqual(legacy.cached, false);
  assert.strictEqual(legacy.legacyCached, true);
  assert.strictEqual(legacy.cacheKind, 'legacy-cache');
});

test('shared mcp metrics migrates records and aggregates tools across extensions', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const metrics = require('../../shared/mcp_metrics');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mcp-metrics-'));
  try {
    const file = metrics.file(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      tools: {
        yt_check_impact: {
          calls: 2, totalMs: 20, maxMs: 10, totalBytes: 200, cacheHits: 1,
          lastMs: 5, lastBytes: 50, lastAt: '2026-01-01T00:00:00.000Z'
        }
      }
    }), 'utf8');
    assert.strictEqual(metrics.record(root, {
      extension: 'yt-code', tool: 'yt_check_impact', ms: 5, bytes: 50, ok: true, cached: true,
      detail: 'summary', success: true, cacheKind: 'partial', legacyCached: true, paginated: true, hasMore: true,
      batch: true, itemCount: 3
    }), true);
    assert.strictEqual(metrics.record(root, {
      extension: 'yt-keil', tool: 'yt_build', ms: 20, bytes: 100, ok: false,
      error: 'uv4 failed', action: 'build', background: true, success: false,
      force: true, forceBypassedReuse: true, forceReason: 'target-corrupt', reason: 'uv4-failed', jobId: 'job-1'
    }), true);
    assert.strictEqual(metrics.record(root, {
      extension: 'yt-keil', tool: 'yt_build_guard', ms: 3, bytes: 80, ok: true,
      success: false, force: true, forceWouldBypassReuse: true, reason: 'force-reuse-available'
    }), true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(saved.version, 3);
    assert.strictEqual(saved.tools.yt_check_impact.extension, 'yt-code');
    assert.strictEqual(saved.tools.yt_check_impact.calls, 3);
    assert.strictEqual(saved.tools.yt_check_impact.ok, 3);
    assert.strictEqual(saved.tools.yt_check_impact.totalMs, 25);
    assert.strictEqual(saved.tools.yt_check_impact.cacheHits, 2);
    assert.strictEqual(saved.tools.yt_check_impact.legacyCacheHits, 1);
    assert.strictEqual(saved.tools.yt_check_impact.businessCalls, 1);
    assert.strictEqual(saved.tools.yt_check_impact.businessSuccesses, 1);
    assert.strictEqual(saved.tools.yt_check_impact.paginatedCalls, 1);
    assert.strictEqual(saved.tools.yt_check_impact.batchCalls, 1);
    assert.strictEqual(saved.tools.yt_check_impact.batchItems, 3);
    assert.strictEqual(saved.tools.yt_check_impact.cacheKinds.partial, 1);
    assert.strictEqual(saved.tools.yt_check_impact.variants['detail=summary'], 1);
    assert.strictEqual(saved.tools.yt_build.errors, 1);
    assert.strictEqual(saved.tools.yt_build.lastError, 'uv4 failed');
    assert.strictEqual(saved.tools.yt_build.businessFailures, 1);
    assert.strictEqual(saved.tools.yt_build.forceCalls, 1);
    assert.strictEqual(saved.tools.yt_build.forceBypassedReuse, 1);
    assert.strictEqual(saved.tools.yt_build.backgroundCalls, 1);
    assert.strictEqual(saved.tools.yt_build.reasons['uv4-failed'], 1);
    assert.strictEqual(saved.tools.yt_build.lastOutcome.jobId, 'job-1');
    assert.strictEqual(saved.tools.yt_build_guard.forceWouldBypassReuse, 1);
    assert.strictEqual(saved.tools.yt_build_guard.lastOutcome.forceWouldBypassReuse, true);
    assert.strictEqual(saved.tools.yt_build.variants['action=build;background=true;force=true'], 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared bounded cache enforces LRU, byte limits and TTL', require('../../shared/test_bounded_cache'));

test('keil sees the native sync command only when that extension registered it', () => {
  const { nativeSyncCommandReady } = require('../src/keil');
  return nativeSyncCommandReady().then((ready) => {
    assert.strictEqual(ready, false);
    vscodeMock.commands.getCommands = async () => ['yt-native.syncKeilTree'];
    return nativeSyncCommandReady();
  }).then((ready) => {
    assert.strictEqual(ready, true);
    vscodeMock.commands.getCommands = async () => [];
  });
});

test('each extension registers its own mcp name', () => {
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const native = read('yt-native/src/extension.js');
  const keil = read('yt-keil/src/extension.js');
  const code = read('yt-code/src/extension.js');
  assert.ok(read('shared/agent_mcp.js').indexOf('!workspaceMetadata || !parsed') >= 0);
  const { KEIL_TOOLS } = require('../src/extension');
  assert.ok(KEIL_TOOLS.some((tool) => tool.name === 'yt_keil_job'));
  assert.ok(native.indexOf("name: 'yt-native'") >= 0);
  assert.ok(keil.indexOf("name: 'yt-keil'") >= 0);
  assert.ok(keil.indexOf('workspaceMetadata: false') >= 0);
  assert.ok(keil.indexOf("name: 'yt_flash'") >= 0);
  assert.ok(keil.indexOf("name: 'yt_build_plan'") >= 0);
  assert.ok(keil.indexOf("name: 'yt_build'") >= 0);
  assert.ok(keil.indexOf("name: 'yt_rebuild'") >= 0);
  assert.ok(keil.indexOf("agentJobTools.toolDefinition('yt_keil_job'") >= 0);
  assert.ok(keil.indexOf('用 yt_keil_job action=status') >= 0);
  const buildState = read('yt-keil/src/build_state.js');
  assert.ok(buildState.indexOf('git_workspace') < 0);
  assert.ok(buildState.indexOf("require('child_process')") < 0);
  assert.ok(buildState.indexOf("'c:' + contentDigest") >= 0);
  assert.ok(keil.indexOf("name: 'yt_switch_flavor'") < 0);
  assert.ok(keil.indexOf("name: 'yt_job_status'") < 0);
  assert.ok(keil.indexOf("name: 'yt_job_cancel'") < 0);
  assert.ok(keil.indexOf("name: 'yt_job_list'") < 0);
  assert.ok(keil.indexOf("background: { type: 'boolean'") >= 0);
  assert.ok(keil.indexOf("loadShared('agent_jobs')") >= 0);
  assert.ok(native.indexOf("name: 'yt_native_file_status'") < 0);
  assert.ok(native.indexOf("name: 'yt_native_check_files'") >= 0);
  assert.ok(native.indexOf("name: 'yt_change_plan'") < 0);
  assert.ok(native.indexOf("name: 'yt_diagnostics'") < 0);
  assert.ok(native.indexOf("name: 'yt_refresh_encoding_table'") < 0);
  assert.ok(native.indexOf("name: 'yt_sync_keil_tree'") < 0);
  assert.ok(native.indexOf("name: 'yt_job_status'") < 0);
  assert.ok(code.indexOf("name: 'yt-code'") >= 0);
  assert.ok(code.indexOf('workspaceMetadata: false') >= 0);
  assert.ok(code.indexOf("name: 'yt_job'") >= 0);
  assert.ok(code.indexOf("name: 'yt_job_status'") < 0);
  assert.ok(code.indexOf("name: 'yt_job_cancel'") < 0);
  assert.ok(code.indexOf("name: 'yt_job_list'") < 0);
  assert.ok(code.indexOf("name: 'yt_config_analysis'") >= 0);
  assert.ok(code.indexOf("name: 'yt_list_configurations'") < 0);
  assert.ok(code.indexOf("name: 'yt_symbol_impact'") < 0);
  assert.ok(code.indexOf("name: 'yt_macro_impact'") < 0);
  assert.ok(code.indexOf("name: 'yt_branch_matrix'") < 0);
  assert.ok(code.indexOf("name: 'yt_feature_atlas'") < 0);
  assert.ok(code.indexOf("name: 'yt_config_sandbox'") < 0);
  assert.ok(code.indexOf("name: 'yt_rtos_state_map'") < 0);
  assert.ok(code.indexOf("name: 'yt_report_get'") >= 0);
  assert.ok(code.indexOf("name: 'yt_context_brief'") >= 0);
  assert.ok(code.indexOf("name: 'yt_cache_prune'") < 0);
  assert.ok(keil.indexOf('syncKeilTree') < 0);
  assert.ok(native.indexOf("require('../../yt-keil") < 0);
  assert.ok(native.indexOf("require('../../yt-code") < 0);
  assert.ok(native.indexOf("'yt-keil.agentStatus'") >= 0);
  assert.ok(native.indexOf("'yt-code.agentContext'") >= 0);
  assert.ok(code.indexOf("require('../../yt-keil") < 0);
  assert.ok(code.indexOf("'yt-code.agentArmccPlan'") >= 0);
  assert.ok(code.indexOf('yt-native') < 0);
  assert.ok(keil.indexOf("require('../../yt-code") < 0);
  assert.ok(keil.indexOf("'yt-code.agentImpact'") >= 0);
  const status = keil.slice(keil.indexOf('async function keilStatusText'), keil.indexOf('function switchToFlavor'));
  assert.ok(status.indexOf("require('./keil_layout')") >= 0);
  assert.ok(status.indexOf("loadShared('keil_layout')") < 0);
  assert.ok(status.indexOf('includeFlash && pre.artifacts.hex.exists') >= 0);
  assert.ok(status.indexOf('checked: includeFlash') >= 0);
});

test('vscode mcp is written into the workspace mcp.json', () => {
  const fs = require('fs');
  const http = require('http');
  const os = require('os');
  const path = require('path');
  const { startAgentBridge } = require('../../shared/agent_mcp');
  const calls = [];
  const subscriptions = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-vscode-mcp-'));
  fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '');
  const mcpFile = path.join(dir, '.vscode', 'mcp.json');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  fs.writeFileSync(mcpFile, JSON.stringify({ servers: { other: { type: 'stdio', command: 'other' } }, inputs: [] }) + '\n');
  const vscode = {
    workspace: { workspaceFolders: [{ uri: { fsPath: dir } }] },
    lm: {
      registerMcpServerDefinitionProvider() { calls.push('reg'); }
    }
  };
  return startAgentBridge(vscode, { subscriptions: subscriptions }, {
    name: 'yt-keil',
    tools: [{ name: 'yt_build', description: '编译', inputSchema: { type: 'object', properties: {} } }],
    invoke: async () => 'ok'
  }).then(() => {
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fs.existsSync(path.join(dir, '.cursor', 'mcp.json')), false);
    const obj = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    assert.strictEqual(obj.servers.other.command, 'other');
    assert.deepStrictEqual(obj.inputs, []);
    assert.strictEqual(obj.servers['yt-keil'].type, 'http');
    const mcpUrl = obj.servers['yt-keil'].url;
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(mcpUrl));
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const req = http.request(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }, (res) => {
        const chunks = [];
        res.on('data', (buf) => chunks.push(buf));
        res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }).then((ok) => {
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(JSON.parse(ok.raw).result.tools.map((tool) => tool.name), ['yt_build']);
    subscriptions[0].dispose();
    const left = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    assert.strictEqual(left.servers['yt-keil'], undefined);
    assert.strictEqual(left.servers.other.command, 'other');
    assert.deepStrictEqual(left.inputs, []);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test('agent bridge records tool calls in shared mcp metrics', async () => {
  const fs = require('fs');
  const http = require('http');
  const os = require('os');
  const path = require('path');
  const { startAgentBridge } = require('../../shared/agent_mcp');
  const subscriptions = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mcp-metrics-bridge-'));
  fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '');
  const vscode = { workspace: { workspaceFolders: [{ uri: { fsPath: dir } }] } };
  try {
    await startAgentBridge(vscode, { subscriptions: subscriptions }, {
      name: 'yt-keil',
      tools: [{ name: 'yt_build', description: '编译', inputSchema: { type: 'object', properties: {} } }],
      invoke: async () => 'ok'
    });
    const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8'));
    const body = JSON.stringify({
      jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'yt_build', arguments: { action: 'build' } }
    });
    const response = await new Promise((resolve, reject) => {
      const req = http.request(mcp.servers['yt-keil'].url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.strictEqual(response, 200);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, '.yt', 'run', 'mcp-metrics.json'), 'utf8'));
    assert.strictEqual(saved.tools.yt_build.extension, 'yt-keil');
    assert.strictEqual(saved.tools.yt_build.calls, 1);
    assert.strictEqual(saved.tools.yt_build.variants['action=build'], 1);
  } finally {
    for (const item of subscriptions) item.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('vscode mcp accepts JSONC trailing commas and preserves developer fields', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { startAgentBridge } = require('../../shared/agent_mcp');
  const subscriptions = [];
  const saved = new Map();
  const workspaceState = { get: (k, d) => saved.has(k) ? saved.get(k) : d, update: async (k, v) => { saved.set(k, v); } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-vscode-jsonc-'));
  fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '');
  const file = path.join(dir, '.vscode', 'mcp.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{\n  "servers": {\n    "yt-code": {\n      "dev": { "watch": "src/**/*.ts" },\n      "type": "http",\n      "url": "http://127.0.0.1:1/mcp",\n    },\n    "yt-keil": {\n      "dev": { "watch": "keil/**/*.ts" },\n      "type": "http",\n      "url": "http://127.0.0.1:2/mcp",\n    },\n  },\n}\n', 'utf8');
  const vscode = { workspace: { workspaceFolders: [{ uri: { fsPath: dir } }] } };
  return startAgentBridge(vscode, { subscriptions, workspaceState }, { name: 'yt-keil', tools: [], invoke: async () => 'ok' })
    .then(() => {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(obj.servers['yt-code'].dev, { watch: 'src/**/*.ts' });
      assert.deepStrictEqual(obj.servers['yt-keil'].dev, { watch: 'keil/**/*.ts' });
      assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(obj.servers['yt-keil'].url));
      obj.servers['yt-keil'].late = { enabled: true };
      fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
      subscriptions[0].dispose();
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).servers['yt-keil'], undefined);
      return startAgentBridge(vscode, { subscriptions, workspaceState }, { name: 'yt-keil', tools: [], invoke: async () => 'ok' });
    }).then(() => {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(obj.servers['yt-keil'].dev, { watch: 'keil/**/*.ts' });
      assert.deepStrictEqual(obj.servers['yt-keil'].late, { enabled: true });
      subscriptions[1].dispose();
    }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
});

test('cursor mcp is written into the workspace mcp.json', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { startAgentBridge } = require('../../shared/agent_mcp');
  const calls = [];
  const subscriptions = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mcp-json-'));
  fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '');
  const mcpFile = path.join(dir, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { other: { url: 'http://127.0.0.1:9/mcp' } } }) + '\n');
  const vscode = {
    workspace: { workspaceFolders: [{ uri: { fsPath: dir } }] },
    cursor: {
      mcp: {
        registerServer() { calls.push('reg'); },
        unregisterServer() { calls.push('unreg'); }
      }
    }
  };
  return startAgentBridge(vscode, { subscriptions: subscriptions }, {
    name: 'yt-keil',
    tools: [{ name: 'yt_keil_status', description: '状态', inputSchema: { type: 'object', properties: {} } }],
    invoke: async () => 'ok'
  }).then(() => {
    assert.strictEqual(calls.length, 0);
    const obj = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    assert.strictEqual(obj.mcpServers.other.url, 'http://127.0.0.1:9/mcp');
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(obj.mcpServers['yt-keil'].url));
    assert.strictEqual(fs.existsSync(path.join(dir, '.vscode', 'mcp.json')), false);
    subscriptions[0].dispose();
    const left = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    assert.strictEqual(left.mcpServers['yt-keil'], undefined);
    assert.strictEqual(left.mcpServers.other.url, 'http://127.0.0.1:9/mcp');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test('codex mcp config follows the workspace mcp url', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { startAgentBridge, setCodexMcp } = require('../../shared/agent_mcp');
  const subscriptions = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-codex-mcp-'));
  fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '');
  const codexFile = path.join(dir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexFile), { recursive: true });
  fs.writeFileSync(codexFile, '[features]\ncodex_hooks = true\n', 'utf8');
  const vscode = { workspace: { workspaceFolders: [{ uri: { fsPath: dir } }] } };
  return startAgentBridge(vscode, { subscriptions: subscriptions }, {
    name: 'yt-keil',
    tools: [{ name: 'yt_build', description: '编译', inputSchema: { type: 'object', properties: {} } }],
    invoke: async () => 'ok'
  }).then(() => {
    const mcpObj = JSON.parse(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8'));
    const mcpUrl = mcpObj.servers['yt-keil'].url;
    const first = fs.readFileSync(codexFile, 'utf8');
    assert.ok(first.indexOf('[features]\ncodex_hooks = true') >= 0);
    assert.ok(first.indexOf('# >>> yt mcp yt-keil') >= 0);
    assert.ok(first.indexOf('[mcp_servers.yt-keil]') >= 0);
    assert.ok(first.indexOf('url = ' + JSON.stringify(mcpUrl)) >= 0);
    assert.strictEqual(setCodexMcp(dir, 'yt-keil', 'http://127.0.0.1:65530/mcp'), true);
    const changed = fs.readFileSync(codexFile, 'utf8');
    assert.ok(changed.indexOf(mcpUrl) < 0);
    assert.ok(changed.indexOf('http://127.0.0.1:65530/mcp') >= 0);
    assert.strictEqual((changed.match(/# >>> yt mcp yt-keil/g) || []).length, 1);
    subscriptions[0].dispose();
    const left = fs.readFileSync(codexFile, 'utf8');
    assert.ok(left.indexOf('[features]\ncodex_hooks = true') >= 0);
    assert.ok(left.indexOf('yt-keil') < 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test('codex mcp does not overwrite an unmanaged server', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { setCodexMcp } = require('../../shared/agent_mcp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-codex-manual-'));
  const file = path.join(dir, '.codex', 'config.toml');
  const original = '[mcp_servers.yt-keil]\nurl = "http://127.0.0.1:9/mcp"\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original, 'utf8');
  assert.strictEqual(setCodexMcp(dir, 'yt-keil', 'http://127.0.0.1:65530/mcp'), false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('each workspace window gets its own mcp port', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { startAgentBridge, portCandidates } = require('../../shared/agent_mcp');
  const tools = [{ name: 'yt_keil_status', description: '状态', inputSchema: { type: 'object', properties: {} } }];
  const one = portCandidates('yt-keil', 'e:/work/b_01_1');
  const two = portCandidates('yt-keil', 'e:/work/b_01_2');
  assert.strictEqual(one.length, 32);
  assert.notStrictEqual(one[0], two[0]);
  assert.ok(one[0] >= 47643 && one[0] <= 47674);
  assert.strictEqual(portCandidates('yt-native', 'e:/work/b_01_1')[0] < 47200, true);
  function open(dir) {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    const project = path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj');
    if (!fs.existsSync(project)) fs.writeFileSync(project, '');
    const subscriptions = [];
    const vscode = { workspace: { workspaceFolders: [{ uri: { fsPath: dir } }] } };
    return startAgentBridge(vscode, { subscriptions: subscriptions }, {
      name: 'yt-keil',
      tools: tools,
      invoke: async () => 'ok'
    }).then(() => {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8'));
      return { subscriptions: subscriptions, url: obj.servers['yt-keil'].url };
    });
  }
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mcp-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mcp-b-'));
  return open(dirA).then((first) => {
    return open(dirA).then((same) => {
      return open(dirB).then((other) => {
        assert.notStrictEqual(first.url, same.url);
        assert.notStrictEqual(first.url, other.url);
        first.subscriptions[0].dispose();
        same.subscriptions[0].dispose();
        other.subscriptions[0].dispose();
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
      });
    });
  });
});

test('active debug keeps MCP build and rebuild available while blocking flash', () => {
  const { mcpToolBlockedByDebug } = require('../src/extension');
  assert.strictEqual(mcpToolBlockedByDebug('yt_build', true), false);
  assert.strictEqual(mcpToolBlockedByDebug('yt_rebuild', true), false);
  assert.strictEqual(mcpToolBlockedByDebug('yt_flash', true), true);
  assert.strictEqual(mcpToolBlockedByDebug('yt_flash', false), false);
});

test('debug MCP covers lifecycle, DAP observation, safe evaluation and managed breakpoints', require('./debug_mcp_test'));

function finish() {
  if (failed) {
    console.log('\n' + failed + ' failed');
    process.exit(1);
  }
  console.log('\nall passed');
}

Promise.resolve(pending.length ? Promise.all(pending) : null)
  .then(() => require('./submodule_support')())
  .then(() => {
    console.log('ok  build inputs use content hashes without Git metadata');
  }, (e) => {
    failed += 1;
    console.log('FAIL build inputs use content hashes without Git metadata');
    console.log('  ' + (e && e.stack ? e.stack : e));
  })
  .then(finish, finish);
