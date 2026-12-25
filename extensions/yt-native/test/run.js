'use strict';

const assert = require('assert');
const { detectKind, decodeCp936, encodeCp936, roundtripOk, applySmudge, applyClean, kindForNewFile, UTF8_BOM, stripCr } = require('../src/encoding');
const { smudge, clean } = require('../src/filter_core');
const { encodePacket, encodeFlush, encodeContent, MAX_PAYLOAD } = require('../src/pktline');
const { replaceMarkedBlock, stripMarkedBlock, BEGIN, END, isNodeExecutable, nodeBin } = require('../src/git_config');

let failed = 0;

function sourcePorcelain(stdout) {
  return String(stdout || '').split(/\r?\n/).filter((line) => {
    const t = line.trim();
    return t && !/^\?\? \.yt(\/|$)/.test(t);
  }).join('\n');
}

function test(name, fn) {
  try {
    fn();
    console.log('ok  ' + name);
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + name);
    console.log('  ' + (e && e.stack ? e.stack : e));
  }
}

test('porcelain rename preserves both full paths and literal arrow names', () => {
  const { parsePorcelainZ } = require('../src/git_status');
  assert.deepStrictEqual(Array.from(parsePorcelainZ('R  User/new.c\0User/old.c\0 M User/a -> b.c\0')), ['User/new.c', 'User/old.c', 'User/a -> b.c']);
});

test('library matcher snapshot avoids file I/O and refreshes per operation', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { createLibMatcher } = require('../src/paths');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-lib-cache-'));
  try {
    fs.mkdirSync(path.join(root, '.yt'));
    const file = path.join(root, '.yt', 'settings.jsonc');
    fs.writeFileSync(file, JSON.stringify({ lists: { libraryDirNames: ['Old'] } }));
    const first = createLibMatcher(root);
    fs.writeFileSync(file, JSON.stringify({ lists: { libraryDirNames: ['NewLibrary'] } }));
    const second = createLibMatcher(root);
    assert.ok(first('Old/a.c'));
    assert.ok(!first('NewLibrary/a.c'));
    assert.ok(second('NewLibrary/a.c'));
    const stat = fs.statSync;
    try {
      fs.statSync = () => { throw new Error('unexpected disk access'); };
      assert.ok(first('OLD\\a.c'));
    } finally { fs.statSync = stat; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('content framing preserves multi-packet binary payload', () => {
  const bytes = Buffer.alloc(MAX_PAYLOAD * 2 + 11);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  const encoded = encodeContent(bytes);
  let pos = 0;
  const parts = [];
  while (pos < encoded.length) {
    const size = parseInt(encoded.toString('ascii', pos, pos + 4), 16);
    assert.ok(size <= MAX_PAYLOAD + 4);
    parts.push(encoded.subarray(pos + 4, pos + size));
    pos += size;
  }
  assert.ok(Buffer.concat(parts).equals(bytes));
});

test('sync restores a reverted edit even when a different file stays dirty', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sync-undo-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n.yt/\n');
    fs.mkdirSync(path.join(root, 'User'));
    const a = path.join(root, 'User', 'a.c');
    const b = path.join(root, 'User', 'b.c');
    fs.writeFileSync(a, 'int a;\n');
    fs.writeFileSync(b, 'int b;\n');
    git(['add', 'User']);
    git(['commit', '-qm', 'base']);
    syncKeilTree(root);
    fs.writeFileSync(a, 'int changed;\n');
    syncKeilTree(root);
    git(['restore', '--', 'User/a.c']);
    fs.writeFileSync(b, 'int other;\n');
    syncKeilTree(root);
    const kn = path.join(root, '.yt', 'keil-native', 'User');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int other;\n');
    git(['restore', '--', 'User/b.c']);
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int b;\n');
    const reuseHit = syncKeilTree(root);
    assert.strictEqual(reuseHit.cacheHit, true);
    assert.strictEqual(reuseHit.sourceReuse, true);
    const indexFile = path.join(root, '.git', 'index');
    const later = new Date(Date.now() + 10000);
    fs.utimesSync(indexFile, later, later);
    const refreshed = syncKeilTree(root);
    assert.strictEqual(refreshed.cacheHit, true);
    assert.strictEqual(refreshed.sourceReuse, true);
    fs.writeFileSync(a, 'int staged;\n');
    git(['add', '--', 'User/a.c']);
    const staged = syncKeilTree(root);
    assert.strictEqual(staged.sourceReuse, false);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int staged;\n');
    git(['restore', '--staged', '--worktree', '--', 'User/a.c']);
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    fs.writeFileSync(a, 'int one;\n');
    const statOne = fs.statSync;
    let sawB = false;
    fs.statSync = function (p, ...args) {
      if (p === b) sawB = true;
      return statOne.call(this, p, ...args);
    };
    let one;
    try { one = syncKeilTree(root); } finally { fs.statSync = statOne; }
    assert.strictEqual(one.sourceReuse, true);
    assert.strictEqual(one.written, 1);
    assert.strictEqual(sawB, false);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int one;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int b;\n');
    fs.writeFileSync(a, 'int a;\n');
    const undone = syncKeilTree(root);
    assert.strictEqual(undone.sourceReuse, true);
    assert.strictEqual(undone.written, 1);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    const neu = path.join(root, 'User', 'n.c');
    fs.writeFileSync(neu, 'int n;\n');
    const added = syncKeilTree(root);
    assert.strictEqual(added.sourceReuse, true);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'n.c'), 'utf8'), 'int n;\n');
    fs.unlinkSync(neu);
    const dropped = syncKeilTree(root);
    assert.strictEqual(dropped.sourceReuse, true);
    assert.strictEqual(fs.existsSync(path.join(kn, 'n.c')), false);
    const stat = fs.statSync;
    try {
      fs.statSync = function (p, ...args) {
        if (p === a) {
          const err = new Error('clean tracked source was stated');
          err.code = 'EACCES';
          throw err;
        }
        return stat.call(this, p, ...args);
      };
      assert.strictEqual(syncKeilTree(root).cacheHit, true);
    } finally { fs.statSync = stat; }
    const target = path.join(kn, 'a.c');
    const targetTime = fs.statSync(target).mtime;
    fs.writeFileSync(target, 'int z;\n');
    fs.utimesSync(target, targetTime, targetTime);
    assert.strictEqual(syncKeilTree(root).written, 1);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'int a;\n');
    assert.strictEqual(syncKeilTree(root).cacheHit, true);
    fs.unlinkSync(path.join(kn, 'a.c'));
    assert.notStrictEqual(syncKeilTree(root).cacheHit, true);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    fs.rmSync(kn, { recursive: true });
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int b;\n');
    fs.unlinkSync(path.join(kn, 'a.c'));
    fs.writeFileSync(b, 'int dirty;\n');
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int dirty;\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('sync invalidates configuration and version changes and keeps project support files', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const { saveTable } = require('../src/enc_table');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sync-config-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n.yt/\n');
    fs.mkdirSync(path.join(root, 'User'));
    fs.writeFileSync(path.join(root, 'User', 'a.c'), '// \u4e2d\u6587\n');
    const support = ['Project/Obj/link.sct', 'Project/Flash/setup.ini', 'H750/Projects/MDK-ARM/Obj/link.scf'];
    for (const rel of support.concat(['Project/Obj/output.o', 'User/Obj/skip.sct'])) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'original');
    }
    git(['add', '.']);
    git(['commit', '-qm', 'base']);
    saveTable(root, { 'User/a.c': 'Utf8' });
    const kn = path.join(root, '.yt', 'keil-native');
    syncKeilTree(root);
    assert.strictEqual(syncKeilTree(root).cacheHit, true);
    for (const rel of support) assert.strictEqual(fs.readFileSync(path.join(kn, rel), 'utf8'), 'original');
    assert.ok(!fs.existsSync(path.join(kn, 'Project/Obj/output.o')));
    assert.ok(!fs.existsSync(path.join(kn, 'User/Obj/skip.sct')));
    saveTable(root, { 'User/a.c': 'Gbk' });
    assert.notStrictEqual(syncKeilTree(root).cacheHit, true);
    assert.ok(fs.readFileSync(path.join(kn, 'User/a.c')).equals(encodeCp936('// \u4e2d\u6587\n')));
    assert.strictEqual(syncKeilTree(root).cacheHit, true);
    const stampFile = path.join(root, '.yt', 'run', 'keil-stamp.json');
    const stamp = JSON.parse(fs.readFileSync(stampFile));
    stamp.version = -1;
    fs.writeFileSync(stampFile, JSON.stringify(stamp));
    assert.notStrictEqual(syncKeilTree(root).cacheHit, true);
    fs.writeFileSync(path.join(kn, 'User/a.c'), 'partial failed sync');
    fs.unlinkSync(path.join(kn, '.yt-sync-ready'));
    syncKeilTree(root);
    assert.ok(fs.readFileSync(path.join(kn, 'User/a.c')).equals(encodeCp936('// \u4e2d\u6587\n')));
    fs.writeFileSync(path.join(root, support[0]), 'updated');
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, support[0]), 'utf8'), 'updated');
    fs.unlinkSync(path.join(root, support[0]));
    syncKeilTree(root);
    assert.ok(!fs.existsSync(path.join(kn, support[0])));
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({ lists: { libraryDirNames: ['User'] } }));
    assert.notStrictEqual(syncKeilTree(root).cacheHit, true);
    assert.ok(fs.lstatSync(path.join(kn, 'User')).isSymbolicLink());
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({ lists: { libraryDirNames: [] } }));
    syncKeilTree(root);
    assert.ok(!fs.lstatSync(path.join(kn, 'User')).isSymbolicLink());
    // A configured library created later must be linked on the next operation.
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({ lists: { libraryDirNames: ['Later'] } }));
    syncKeilTree(root);
    fs.mkdirSync(path.join(root, 'Later'));
    syncKeilTree(root);
    assert.ok(fs.lstatSync(path.join(kn, 'Later')).isSymbolicLink());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('sync includes the complete H750 tree and upgrades the old complete stamp', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const { keilStampPath } = require('../src/paths');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sync-h750-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n.yt/\n');
    const rels = [
      'H750/Drivers/driver.c',
      'H750/fpga_motion/fpga.c',
      'H750/Middlewares/middleware.c',
      'H750/Projects/MDK-ARM/project.sct',
      'H750/User/main.c'
    ];
    for (const rel of rels) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'original ' + rel + '\n', 'utf8');
    }
    git(['add', '.']);
    git(['commit', '-qm', 'base']);
    const kn = path.join(root, '.yt', 'keil-native');
    syncKeilTree(root);
    for (const rel of rels) {
      assert.strictEqual(fs.readFileSync(path.join(kn, rel), 'utf8'), 'original ' + rel + '\n');
    }

    fs.writeFileSync(path.join(root, 'H750/Drivers/driver.c'), 'updated\n', 'utf8');
    fs.writeFileSync(path.join(root, 'H750/User/untracked.c'), 'new\n', 'utf8');
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'H750/Drivers/driver.c'), 'utf8'), 'updated\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'H750/User/untracked.c'), 'utf8'), 'new\n');

    const stampFile = keilStampPath(root);
    const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
    stamp.version = 5;
    fs.writeFileSync(stampFile, JSON.stringify(stamp));
    fs.rmSync(path.join(kn, 'H750', 'Middlewares'), { recursive: true });
    assert.notStrictEqual(syncKeilTree(root).cacheHit, true);
    assert.strictEqual(
      fs.readFileSync(path.join(kn, 'H750/Middlewares/middleware.c'), 'utf8'),
      'original H750/Middlewares/middleware.c\n'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('source snapshots handle staged edits, restored timestamps, new directories and library warnings', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sync-snapshot-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    git(['config', 'core.autocrlf', 'false']);
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n.yt/\nProject/Obj/\n');
    fs.mkdirSync(path.join(root, 'User'));
    fs.mkdirSync(path.join(root, 'Libraries'));
    const file = path.join(root, 'User', 'a.c');
    fs.writeFileSync(file, 'int a;\n');
    const original = new Date(1000000000000);
    fs.utimesSync(file, original, original);
    const lib = path.join(root, 'Libraries', 'a.c');
    const libBytes = encodeCp936('// \u4e2d\u6587\n');
    fs.writeFileSync(lib, libBytes);
    git(['add', '.']);
    git(['commit', '-qm', 'base']);
    const kn = path.join(root, '.yt', 'keil-native');
    syncKeilTree(root);
    assert.strictEqual(syncKeilTree(root).cacheHit, true);
    fs.writeFileSync(file, 'int b;\n');
    fs.utimesSync(file, original, original);
    git(['add', '--renormalize', '--', 'User/a.c']);
    assert.strictEqual(syncKeilTree(root).written, 1);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'User/a.c'), 'utf8'), 'int b;\n');
    // A staged change whose source is already copied must not be rewritten.
    assert.strictEqual(syncKeilTree(root).cacheHit, true);
    git(['restore', '--staged', '--worktree', '--', 'User/a.c']);
    assert.strictEqual(syncKeilTree(root).written, 1);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'User/a.c'), 'utf8'), 'int a;\n');
    fs.mkdirSync(path.join(root, 'User', 'new dir'));
    fs.writeFileSync(path.join(root, 'User', 'new dir', 'new file.c'), 'int new_file;\n');
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'User/new dir/new file.c'), 'utf8'), 'int new_file;\n');
    fs.renameSync(path.join(root, 'User/new dir/new file.c'), path.join(root, 'User/new dir/renamed.c'));
    syncKeilTree(root);
    assert.ok(!fs.existsSync(path.join(kn, 'User/new dir/new file.c')));
    assert.ok(fs.existsSync(path.join(kn, 'User/new dir/renamed.c')));
    fs.mkdirSync(path.join(root, 'Project/Obj'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Project/Obj/ignored.sct'), 'linker');
    syncKeilTree(root);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'Project/Obj/ignored.sct'), 'utf8'), 'linker');
    fs.writeFileSync(lib, '// \u4e2d\u6587\n', 'utf8');
    const write = fs.writeFileSync;
    try {
      fs.writeFileSync = function (p, ...args) {
        if (path.basename(p).startsWith('encoding-lib-warnings.json.')) throw new Error('warning write failed');
        return write.call(this, p, ...args);
      };
      syncKeilTree(root);
    } finally { fs.writeFileSync = write; }
    // The failed warning write must not consume the library change snapshot.
    assert.strictEqual(syncKeilTree(root).libWarnings.length, 1);
    assert.strictEqual(syncKeilTree(root).libWarnings.length, 1);
    fs.writeFileSync(file, 'int c;\n');
    assert.strictEqual(syncKeilTree(root).libWarnings.length, 1);
    fs.writeFileSync(lib, libBytes);
    assert.strictEqual(syncKeilTree(root).libWarnings.length, 0);
    const stat = fs.statSync;
    try {
      fs.statSync = function (p, ...args) {
        if (p === file) { const err = new Error('source denied'); err.code = 'EACCES'; throw err; }
        return stat.call(this, p, ...args);
      };
      assert.throws(() => syncKeilTree(root), /source denied/);
    } finally { fs.statSync = stat; }
    fs.rmSync(path.join(root, 'User'), { recursive: true });
    syncKeilTree(root);
    assert.ok(!fs.existsSync(path.join(kn, 'User/a.c')));
    assert.ok(!fs.existsSync(path.join(kn, 'User/new dir/renamed.c')));
    assert.strictEqual(syncKeilTree(root).cacheHit, true);
    fs.writeFileSync(path.join(root, '.git', 'index'), 'broken index');
    assert.throws(() => syncKeilTree(root), /git ls-files/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('performance log rotates and retains the latest record', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { record } = require('../../shared/perf');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-perf-'));
  try {
    record(root, 'initial', {});
    const file = path.join(root, '.yt', 'run', 'performance.jsonl');
    fs.truncateSync(file, 5 * 1024 * 1024);
    record(root, 'latest', { ms: 1 });
    assert.strictEqual(fs.statSync(file + '.1').size, 5 * 1024 * 1024);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).phase, 'latest');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('performance timestamp is readable Beijing time across date boundaries', () => {
  const { formatTimestamp } = require('../../shared/perf');
  assert.strictEqual(formatTimestamp(new Date('2026-10-10T03:28:30.532Z')), '2026-10-10 11:28:30.532 +0800');
  assert.strictEqual(formatTimestamp(new Date('2026-10-10T18:00:00.007Z')), '2026-10-11 02:00:00.007 +0800');
});

test('encoding table cache detects replacements with a preserved mtime', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { loadTable } = require('../src/enc_table');
  const { tablePath } = require('../src/paths');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-table-stamp-'));
  try {
    const file = tablePath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ files: { 'User/a.c': 'Gbk' } }));
    const time = new Date(1000000000000);
    fs.utimesSync(file, time, time);
    assert.strictEqual(loadTable(root)['User/a.c'], 'Gbk');
    fs.writeFileSync(file, JSON.stringify({ files: { 'User/a.c': 'Utf8Bom' } }));
    fs.utimesSync(file, time, time);
    assert.strictEqual(loadTable(root)['User/a.c'], 'Utf8Bom');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('detectKind ascii', () => {
  assert.strictEqual(detectKind(Buffer.from('int x;\n', 'utf8')), 'Ascii');
});

test('detectKind utf8 chinese', () => {
  assert.strictEqual(detectKind(Buffer.from('\u7a97\u53e3\n', 'utf8')), 'Utf8');
});

test('detectKind utf8bom', () => {
  const buf = Buffer.concat([UTF8_BOM, Buffer.from('\u7a97\u53e3', 'utf8')]);
  assert.strictEqual(detectKind(buf), 'Utf8Bom');
});

test('detectKind gbk', () => {
  const gbk = encodeCp936('\u7a97\u53e3\u7684\u4e2a\u6570');
  assert.strictEqual(detectKind(gbk), 'Gbk');
});

test('cp936 roundtrip chinese', () => {
  const t = '\u7a97\u53e3\u7684\u4e2a\u6570 \u52a0\u5de5\u6587\u4ef6 \u5b89\u5bcc\u83b1\u7535\u5b50';
  assert.ok(roundtripOk(t));
  assert.strictEqual(decodeCp936(encodeCp936(t)), t);
});

test('smudge/clean Gbk identity', () => {
  const blob = encodeCp936('\u4e2d\u6587\u6ce8\u91ca\nint x;\n');
  const table = { 'User/a.c': 'Gbk' };
  const wt = smudge('User/a.c', blob, table);
  assert.strictEqual(detectKind(wt), 'Utf8');
  assert.strictEqual(wt.toString('utf8'), '\u4e2d\u6587\u6ce8\u91ca\nint x;\n');
  const back = clean('User/a.c', wt, table);
  assert.ok(back.equals(blob));
});

test('smudge/clean Ascii passthrough', () => {
  const blob = Buffer.from('int main(void) { return 0; }\n');
  const table = { 'User/a.c': 'Ascii' };
  const wt = smudge('User/a.c', blob, table);
  assert.ok(wt.equals(blob));
  assert.ok(clean('User/a.c', wt, table).equals(blob));
});

test('smudge/clean Utf8 passthrough', () => {
  const blob = Buffer.from('/* \u65b0\u6587\u4ef6 */\n', 'utf8');
  const table = { 'User/new.c': 'Utf8' };
  assert.ok(smudge('User/new.c', blob, table).equals(blob));
  assert.ok(clean('User/new.c', blob, table).equals(blob));
});

test('Utf8Bom strip/restore', () => {
  const text = Buffer.from('hello', 'utf8');
  const blob = Buffer.concat([UTF8_BOM, text]);
  const table = { 'User/a.c': 'Utf8Bom' };
  const wt = smudge('User/a.c', blob, table);
  assert.ok(wt.equals(text));
  assert.ok(clean('User/a.c', wt, table).equals(blob));
});

test('new file utf8 chinese stays utf8', () => {
  const wt = Buffer.from('/* \u65b0\u589e */\n', 'utf8');
  const out = clean('User/brand_new.c', wt, {});
  assert.ok(out.equals(wt));
  assert.strictEqual(kindForNewFile(wt), 'Utf8');
  assert.strictEqual(detectKind(out), 'Utf8');
});

test('new file ascii stays ascii', () => {
  const wt = Buffer.from('int x;\n', 'utf8');
  const out = clean('User/brand_new.c', wt, {});
  assert.ok(out.equals(wt));
  assert.strictEqual(kindForNewFile(wt), 'Ascii');
});

test('new file gbk is stored as gbk', () => {
  const text = '/* \u4e2d\u6587 */\n';
  const wt = encodeCp936(text);
  const out = clean('User/bad.c', wt, {});
  assert.ok(out.equals(encodeCp936(text)));
  assert.strictEqual(kindForNewFile(wt), 'Gbk');
});

test('filter leaves non-source files unchanged', () => {
  const bytes = Buffer.from('int a;\n', 'utf8');
  assert.ok(clean('Project/b_01.uvproj', bytes, { 'Project/b_01.uvproj': 'Gbk' }).equals(bytes));
  assert.ok(smudge('Project/b_01.uvproj', bytes, { 'Project/b_01.uvproj': 'Gbk' }).equals(bytes));
});

test('new file preserves text cp936 cannot store', () => {
  const wt = Buffer.from('emoji \u{1F600}\n', 'utf8');
  assert.ok(clean('User/new.c', wt, {}).equals(wt));
});

test('new source encodings survive git add and repeated Keil sync', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { writeSourceOrCopy } = require('../src/keil_tree');
  const { loadTable } = require('../src/enc_table');
  const { evaluateStagedBlob } = require('../src/precommit');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-new-encoding-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
    return r.stdout;
  };
  try {
    git(['init', '-q']);
    git(['config', 'core.autocrlf', 'false']);
    const filter = require.resolve('../src/filter_process').replace(/\\/g, '/');
    git(['config', 'filter.ytnative.process', '"' + process.execPath.replace(/\\/g, '/') + '" "' + filter + '"']);
    git(['config', 'filter.ytnative.required', 'true']);
    fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '*.c filter=ytnative -text\n');
    fs.mkdirSync(path.join(dir, 'User'));
    const text = '// \u4e2d\u6587\r\nint x;\r\n';
    const variants = [
      ['utf8', Buffer.from(text), 'Utf8+crlf'],
      ['bom', Buffer.concat([UTF8_BOM, Buffer.from(text)]), 'Utf8Bom+crlf'],
      ['gbk', encodeCp936(text), 'Gbk+crlf'],
      ['ascii', Buffer.from('int x;\r\n'), 'Ascii+crlf'],
      ['emoji', Buffer.from('// \u{1F600}\n'), 'Utf8']
    ];
    for (const [name, bytes, mapped] of variants) {
      const rel = 'User/' + name + '.c';
      fs.writeFileSync(path.join(dir, rel), bytes);
      const kn = path.join(dir, '.yt', 'keil-native');
      for (let pass = 0; pass < 2; pass++) {
        // Exercise both first Git add and first build, then the mapped path.
        if (name !== 'utf8' || pass > 0) writeSourceOrCopy(dir, kn, loadTable(dir), rel);
        git(['add', '--', rel]);
        writeSourceOrCopy(dir, kn, loadTable(dir), rel);
        const blob = git(['show', ':' + rel]);
        assert.ok(blob.equals(bytes), name + ' staged bytes');
        assert.ok(fs.readFileSync(path.join(kn, rel)).equals(bytes), name + ' Keil bytes');
        assert.ok(fs.readFileSync(path.join(dir, rel)).equals(bytes), name + ' worktree bytes');
        assert.strictEqual(loadTable(dir)[rel], mapped);
        assert.ok(!evaluateStagedBlob(rel, blob, mapped).error);
        assert.ok(!evaluateStagedBlob(rel, blob, undefined).error);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clean Gbk passthrough leftover repo bytes', () => {
  const blob = encodeCp936('\u4e2d\u6587\u6ce8\u91ca\nint x;\n');
  assert.strictEqual(detectKind(blob), 'Gbk');
  const out = applyClean('Gbk', blob);
  assert.ok(out.equals(blob));
});

test('stripCr crlf and lone cr', () => {
  assert.ok(stripCr(Buffer.from('a\r\nb\rc\n')).equals(Buffer.from('a\nb\nc\n')));
});

test('clean strips CRLF for Ascii', () => {
  const wt = Buffer.from('int x;\r\n', 'utf8');
  const out = applyClean('Ascii', wt);
  assert.ok(out.equals(Buffer.from('int x;\n', 'utf8')));
});

test('clean keeps CRLF when table says +crlf', () => {
  const { parseMapped, encodeMapped, hasCrlf } = require('../src/encoding');
  assert.deepStrictEqual(parseMapped('Gbk+crlf'), { kind: 'Gbk', crlf: true });
  assert.strictEqual(encodeMapped('Gbk', true), 'Gbk+crlf');
  const gbk = encodeCp936('\u4e2d\u6587\r\n');
  assert.ok(hasCrlf(gbk));
  const wt = Buffer.from(decodeCp936(gbk), 'utf8');
  const out = applyClean('Gbk', wt, { crlf: true });
  assert.ok(out.equals(gbk));
});

test('clean Gbk unencodable is soft (status must not die)', () => {
  const wt = Buffer.from('emoji \u{1F600}', 'utf8');
  const out = applyClean('Gbk', wt);
  assert.ok(out.equals(wt));
  assert.ok(!roundtripOk('emoji \u{1F600}'));
});

test('lib path passthrough even if table says Gbk', () => {
  const { isLibRel } = require('../src/paths');
  const root = 'E:/work/b_01_yt_1';
  if (!isLibRel(root, 'emWin/Include/x.h')) return;
  const wt = Buffer.from('Cortex\uFFFD-M', 'utf8');
  const table = { 'emWin/Include/x.h': 'Gbk' };
  const out = clean('emWin/Include/x.h', wt, table, root);
  assert.ok(out.equals(wt));
});

test('pkt-line encode', () => {
  const p = encodePacket(Buffer.from('ab', 'utf8'));
  assert.strictEqual(p.slice(0, 4).toString('ascii'), '0006');
  assert.strictEqual(p.slice(4).toString('utf8'), 'ab');
  assert.strictEqual(encodeFlush().toString('ascii'), '0000');
  const big = Buffer.alloc(MAX_PAYLOAD + 10, 0x61);
  const packed = encodeContent(big);
  assert.ok(packed.length > MAX_PAYLOAD);
});

test('nodeBin is real node, not the editor', () => {
  assert.ok(isNodeExecutable(nodeBin()));
  assert.ok(!isNodeExecutable('D:/ruanjian/cursor/Cursor.exe'));
});

test('attributes mark block', () => {
  const body = '*.c filter=ytnative\n*.h filter=ytnative';
  const next = replaceMarkedBlock('', body);
  assert.ok(next.indexOf(BEGIN) >= 0);
  assert.ok(next.indexOf('*.c filter=ytnative') >= 0);
  const twice = replaceMarkedBlock(next, body + '\nLibraries/** -filter');
  assert.strictEqual(twice.split(BEGIN).length, 2);
  const gone = stripMarkedBlock(twice);
  assert.ok(gone.indexOf('ytnative') < 0);
});

test('precommit rejects Gbk table with UTF-8 blob', () => {
  const { evaluateStagedBlob } = require('../src/precommit');
  const emoji = evaluateStagedBlob('core/a.c', Buffer.from('emoji \u{1F600}\n', 'utf8'), 'Gbk');
  assert.ok(emoji.error.indexOf('无法编回 cp936') >= 0);
  assert.ok(emoji.error.indexOf('请重新 git add') < 0);
  assert.strictEqual(emoji.action, 'open');
  assert.ok(emoji.position > 0);
  const chinese = evaluateStagedBlob('core/a.c', Buffer.from('\u4e2d\u6587\n', 'utf8'), 'Gbk');
  assert.ok(chinese.error.indexOf('请重新 git add：core/a.c') >= 0);
  assert.strictEqual(chinese.action, 'restage');
  assert.strictEqual(chinese.rel, 'core/a.c');
});

test('precommit accepts Gbk blob for Gbk table', () => {
  const { evaluateStagedBlob } = require('../src/precommit');
  const blob = encodeCp936('\u4e2d\u6587\u6ce8\u91ca\nint x;\n');
  const r = evaluateStagedBlob('core/a.c', blob, 'Gbk');
  assert.ok(!r.error);
});

test('precommit accepts new file stored as Gbk', () => {
  const { evaluateStagedBlob } = require('../src/precommit');
  const blob = encodeCp936('\u4e2d\u6587\n');
  const r = evaluateStagedBlob('core/new.c', blob, undefined);
  assert.ok(!r.error);
});

test('precommit accepts new utf8 chinese blob', () => {
  const { evaluateStagedBlob } = require('../src/precommit');
  const blob = Buffer.from('\u4e2d\u6587\n', 'utf8');
  const r = evaluateStagedBlob('core/new.c', blob, undefined);
  assert.ok(!r.error);
});


test('parseNameStatusZ follows -z fields for M/A/D/R/C', () => {
  const { parseNameStatusZ } = require('../src/git_status');
  const z = String.fromCharCode(0);
  const out = [
    'M', 'core/keep.c',
    'A', 'core/new.c',
    'D', 'core/gone.h',
    'R100', 'User/old.c', 'User/new.c',
    'C075', 'lib/a.c', 'lib/b.c'
  ].join(z) + z;
  const p = parseNameStatusZ(out);
  const rec = (code) => p.records.filter((r) => r.status === code)[0];
  assert.strictEqual(rec('M').path, 'core/keep.c');
  assert.strictEqual(rec('A').path, 'core/new.c');
  assert.strictEqual(rec('D').path, 'core/gone.h');
  assert.strictEqual(rec('R').oldPath, 'User/old.c');
  assert.strictEqual(rec('R').path, 'User/new.c');
  assert.strictEqual(rec('C').oldPath, 'lib/a.c');
  assert.strictEqual(rec('C').path, 'lib/b.c');
  assert.ok(p.added.indexOf('core/keep.c') >= 0);
  assert.ok(p.added.indexOf('core/new.c') >= 0);
  assert.ok(p.removed.indexOf('core/gone.h') >= 0);
  assert.ok(p.removed.indexOf('User/old.c') >= 0);
  assert.ok(p.added.indexOf('User/new.c') >= 0);
  assert.ok(p.removed.indexOf('lib/a.c') >= 0);
  assert.ok(p.added.indexOf('lib/b.c') >= 0);
});

test('parseNameStatusZ reads real git diff -z output', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { parseNameStatusZ } = require('../src/git_status');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-ns-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(args.join(' ') + '\n' + r.stderr);
    return r;
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(dir, 'keep.c'), 'a\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'gone.h'), 'g\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'old.c'), 'old\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src.c'), 'same\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  fs.writeFileSync(path.join(dir, 'keep.c'), 'a\nb\n', 'utf8');
  fs.unlinkSync(path.join(dir, 'gone.h'));
  fs.writeFileSync(path.join(dir, 'new.c'), 'new\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src.c'), 'same\nx\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src2.c'), 'same\n', 'utf8');
  git(['mv', 'old.c', 'moved.c']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'edit']);
  const diff = git(['diff', '--name-status', '--find-copies-harder', '-z', 'HEAD~1', 'HEAD']);
  const p = parseNameStatusZ(diff.stdout);
  const has = (code, file) => p.records.some((r) => r.status === code && (r.path === file || r.oldPath === file));
  assert.ok(has('M', 'keep.c'), JSON.stringify(p.records));
  assert.ok(has('A', 'new.c'), JSON.stringify(p.records));
  assert.ok(has('D', 'gone.h'), JSON.stringify(p.records));
  assert.ok(p.records.some((r) => r.status === 'R' && r.oldPath === 'old.c' && r.path === 'moved.c'), JSON.stringify(p.records));
  assert.ok(p.records.some((r) => r.status === 'C' && r.path === 'src2.c'), JSON.stringify(p.records));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('countByKind folds crlf into the base kind', () => {
  const { countByKind } = require('../src/enc_table');
  const c = countByKind({ 'a.c': 'Gbk+crlf', 'b.c': 'Gbk', 'c.h': 'Utf8Bom+crlf', 'd.h': 'Utf8' });
  assert.strictEqual(c.Gbk, 2);
  assert.strictEqual(c.Utf8Bom, 1);
  assert.strictEqual(c.Utf8, 1);
  assert.strictEqual(c['Gbk+crlf'], undefined);
});

test('loadMeta reuses the loadTable cache', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { loadTable, loadMeta } = require('../src/enc_table');
  const { tablePath } = require('../src/paths');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-meta-'));
  const file = tablePath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    head: 'abc',
    ref: 'refs/heads/main',
    files: { 'a.c': 'Gbk+crlf' }
  }), 'utf8');
  assert.strictEqual(loadTable(dir)['a.c'], 'Gbk+crlf');
  const a = loadMeta(dir);
  const b = loadMeta(dir);
  assert.strictEqual(a, b);
  assert.strictEqual(a.head, 'abc');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    head: 'def',
    ref: 'refs/heads/main',
    files: { 'a.c': 'Utf8' }
  }), 'utf8');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  const c = loadMeta(dir);
  assert.notStrictEqual(c, a);
  assert.strictEqual(c.head, 'def');
  assert.strictEqual(loadTable(dir)['a.c'], 'Utf8');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('commandPathsExist missing and present', () => {
  const { commandPathsExist, quoteCmd } = require('../src/git_config');
  assert.strictEqual(commandPathsExist('"C:/no/such/node.exe" "C:/no/such/filter.js"'), false);
  assert.ok(commandPathsExist(quoteCmd(process.execPath.replace(/\\/g, '/'), __filename.replace(/\\/g, '/'))));
});

test('smudge table Utf8 but blob is Gbk', () => {
  const blob = encodeCp936('\u4e2d\u6587\u6ce8\u91ca\nint x;\n');
  const table = { 'User/a.c': 'Utf8' };
  const wt = smudge('User/a.c', blob, table);
  assert.strictEqual(wt.toString('utf8'), '\u4e2d\u6587\u6ce8\u91ca\nint x;\n');
});

test('smudge table Gbk but blob is Utf8', () => {
  const blob = Buffer.from('/* \u4e2d\u6587 */\n', 'utf8');
  const table = { 'User/a.c': 'Gbk' };
  const wt = smudge('User/a.c', blob, table);
  assert.ok(wt.equals(blob));
  assert.strictEqual(detectKind(wt), 'Utf8');
});

test('smudge BOM blob stays Utf8Bom even if table says Utf8', () => {
  const text = Buffer.from('hello', 'utf8');
  const blob = Buffer.concat([UTF8_BOM, text]);
  const table = { 'User/a.c': 'Utf8' };
  const wt = smudge('User/a.c', blob, table);
  assert.ok(wt.equals(text));
});

test('reconcileSmudgeKind utf family vs gbk', () => {
  const { reconcileSmudgeKind } = require('../src/filter_core');
  assert.strictEqual(reconcileSmudgeKind('Gbk', 'Utf8'), 'Gbk');
  assert.strictEqual(reconcileSmudgeKind('Utf8', 'Gbk'), 'Utf8');
  assert.strictEqual(reconcileSmudgeKind('Utf8Bom', 'Utf8'), 'Utf8Bom');
  assert.strictEqual(reconcileSmudgeKind('Utf8', 'Utf8Bom'), 'Utf8Bom');
});

test('undecodable gbk byte round-trips', () => {
  let drop = null;
  const blob = Buffer.from([0x20, 0x96, 0x20, 0x53, 0x42]);
  const wt = applySmudge('Gbk', blob, { onDrop: (info) => { drop = info; } });
  assert.ok(wt.toString('utf8').indexOf('\uFFFD') < 0);
  assert.strictEqual(wt.toString('utf8').charCodeAt(1), 0xE096);
  assert.strictEqual(drop.count, 0);
  assert.ok(applyClean('Gbk', wt).equals(blob));
  assert.ok(roundtripOk(wt.toString('utf8')));
});

test('clean drops U+FFFD without soft fail', () => {
  let hit = 0;
  let drop = null;
  const wt = Buffer.from('     \uFFFD SB54, SB55 OFF\n', 'utf8');
  const out = applyClean('Gbk', wt, {
    onSoftFail: () => { hit += 1; },
    onDrop: (info) => { drop = info; }
  });
  assert.strictEqual(hit, 0);
  assert.ok(out.equals(encodeCp936('      SB54, SB55 OFF\n')));
  assert.ok(roundtripOk('\uFFFD SB54'));
  assert.strictEqual(drop.stage, 'clean');
  assert.strictEqual(drop.count, 1);
  assert.deepStrictEqual(drop.positions, [5]);
  assert.ok(drop.message.indexOf('U+FFFD at 5') >= 0);
});

test('clean Gbk unencodable calls onSoftFail', () => {
  let hit = 0;
  const wt = Buffer.from('emoji \u{1F600}', 'utf8');
  const out = applyClean('Gbk', wt, { onSoftFail: () => { hit += 1; } });
  assert.ok(out.equals(wt));
  assert.strictEqual(hit, 1);
});

test('atomicWriteJson roundtrip', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { atomicWriteJson } = require('../src/paths');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-at-'));
  const p = path.join(dir, 't.json');
  atomicWriteJson(p, { a: 1 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { a: 1 });
  atomicWriteJson(p, { a: 2 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(p, 'utf8')), { a: 2 });
});

test('quotedPaths extracts both args', () => {
  const { quotedPaths } = require('../src/git_config');
  const paths = quotedPaths('"C:/n/node.exe" "D:/ext/src/filter_process.js"');
  assert.deepStrictEqual(paths, ['C:/n/node.exe', 'D:/ext/src/filter_process.js']);
});

test('clean Gbk unencodable records sidecar', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { loadRoundtripFailures, clearRoundtripFailure } = require('../src/observe');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-rt-'));
  const wt = Buffer.from('emoji \u{1F600}', 'utf8');
  const table = { 'User/a.c': 'Gbk' };
  fs.mkdirSync(path.join(dir, 'User'));
  fs.writeFileSync(path.join(dir, 'User', 'a.c'), wt);
  clean('User/a.c', wt, table, dir);
  const list = loadRoundtripFailures(dir);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].rel, 'User/a.c');
  clearRoundtripFailure(dir, 'User/a.c');
  assert.strictEqual(loadRoundtripFailures(dir).length, 0);
});

test('cp936 drop is recorded and cleared when that stage no longer drops', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { loadCp936Drops, loadRoundtripFailures } = require('../src/observe');
  const { roundtripFailPath } = require('../src/paths');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-drop-'));
  try {
    const rel = 'User/bsp/system_stm32f4xx.c';
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const broken = Buffer.from('     \uFFFD SB54\n', 'utf8');
    fs.writeFileSync(file, broken);
    const table = {};
    table[rel] = 'Gbk';
    clean(rel, broken, table, dir);
    const listed = loadCp936Drops(dir);
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(loadRoundtripFailures(dir).length, 0);
    assert.strictEqual(listed[0].rel, rel);
    assert.strictEqual(listed[0].count, 1);
    assert.deepStrictEqual(listed[0].stages, ['clean']);
    assert.ok(listed[0].message.indexOf('clean dropped 1 U+FFFD at 5') >= 0);
    const saved = JSON.parse(fs.readFileSync(roundtripFailPath(dir), 'utf8'));
    assert.ok(saved.drops[rel].clean);
    assert.strictEqual(fs.existsSync(path.join(dir, '.yt', 'run', 'cp936-drops.json')), false);
    smudge(rel, Buffer.from([0x81, 0x20, 0x41]), table, dir);
    const afterSmudge = loadCp936Drops(dir);
    assert.strictEqual(afterSmudge.length, 1);
    assert.deepStrictEqual(afterSmudge[0].stages, ['clean']);
    const plain = Buffer.from('      SB54\n', 'utf8');
    fs.writeFileSync(file, plain);
    clean(rel, plain, table, dir);
    assert.strictEqual(loadCp936Drops(dir).length, 0);
    assert.ok(fs.existsSync(roundtripFailPath(dir)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('roundtrip status ignores removed paths without deleting historical records', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { recordRoundtripFailure, loadRoundtripFailures } = require('../src/observe');
  const { roundtripFailPath } = require('../src/paths');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-rt-history-'));
  try {
    const rel = 'User/bsp/system_stm32f4xx.c';
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'broken');
    recordRoundtripFailure(root, rel, new Error('cp936 roundtrip failed'));
    assert.strictEqual(loadRoundtripFailures(root).length, 1);
    fs.mkdirSync(path.join(root, 'driver', 'bsp'), { recursive: true });
    fs.renameSync(file, path.join(root, 'driver', 'bsp', 'system_stm32f4xx.c'));
    assert.strictEqual(loadRoundtripFailures(root).length, 0);
    assert.ok(JSON.parse(fs.readFileSync(roundtripFailPath(root), 'utf8')).files[rel]);
    fs.writeFileSync(file, 'broken again');
    assert.strictEqual(loadRoundtripFailures(root).length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('config paths come from settings and leave the old file', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const settings = require('../../shared/yt_settings');
  const { loadConfigPaths } = require('../src/config_paths');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cfgp-'));
  const old = path.join(root, '.yt', 'config_paths.json');
  try {
    settings.set(root, 'native', 'paths', ['keep.txt']);
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ skipWorktree: ['secret.txt'] }), 'utf8');
    const cfg = loadConfigPaths(root);
    assert.deepStrictEqual(cfg.paths, ['keep.txt']);
    assert.ok(cfg.overlay.indexOf('secret.txt') < 0);
    assert.strictEqual(fs.readFileSync(old, 'utf8').indexOf('secret.txt') >= 0, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadFilterFail stale count decays to 0', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { formatLocalNow, filterFailPath, atomicWriteJson } = require('../src/paths');
  const { loadFilterFail, FILTER_FAIL_STALE_MS } = require('../src/observe');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-ff-'));
  const old = formatLocalNow(new Date(Date.now() - FILTER_FAIL_STALE_MS - 1000));
  atomicWriteJson(filterFailPath(dir), { count: 21, at: old, last: 'unsupported filter handshake', notified: true });
  const ff = loadFilterFail(dir);
  assert.strictEqual(ff.count, 0);
});

test('gitArgs injects required=false only in hook', () => {
  const { gitArgs } = require('../src/git_exec');
  const prev = process.env.YT_NATIVE_HOOK;
  try {
    delete process.env.YT_NATIVE_HOOK;
    assert.deepStrictEqual(gitArgs(['status']), ['status']);
    process.env.YT_NATIVE_HOOK = '1';
    assert.deepStrictEqual(gitArgs(['status']), ['-c', 'filter.ytnative.required=false', 'status']);
  } finally {
    if (prev == null) delete process.env.YT_NATIVE_HOOK;
    else process.env.YT_NATIVE_HOOK = prev;
  }
});

test('hooks and attributes follow a linked worktree gitdir', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { hookFile } = require('../src/hooks');
  const { attributesPath, excludePath } = require('../src/git_config');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-gitdir-'));
  const repo = path.join(root, 'repo');
  const wtGit = path.join(root, 'wtgit');
  const common = path.join(root, 'common');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(wtGit, 'info'), { recursive: true });
  fs.mkdirSync(common);
  fs.writeFileSync(path.join(wtGit, 'commondir'), common, 'utf8');
  fs.writeFileSync(path.join(repo, '.git'), 'gitdir: ' + wtGit.replace(/\\/g, '/') + '\n', 'utf8');
  assert.strictEqual(path.resolve(hookFile(repo, 'pre-commit')), path.join(common, 'hooks', 'pre-commit'));
  assert.strictEqual(path.resolve(attributesPath(repo)), path.join(wtGit, 'info', 'attributes'));
  assert.strictEqual(path.resolve(excludePath(repo)), path.join(wtGit, 'info', 'exclude'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('clean uses a disk encoding entry without reading the blob', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { spawnSync } = require('child_process');
  const { clean } = require('../src/filter_core');
  const { saveTable } = require('../src/enc_table');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-disk-enc-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);
  const gbk = encodeCp936('// \u4e2d\u6587\n');
  fs.writeFileSync(path.join(dir, 'a.c'), gbk);
  git(['add', 'a.c']);
  git(['commit', '-q', '-m', 'init']);
  saveTable(dir, { 'a.c': 'Utf8' });
  const wt = Buffer.from('// \u4e2d\u6587\n', 'utf8');
  const out = clean('a.c', wt, {}, dir);
  assert.ok(out.equals(wt));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('HOOKS are only pre-commit and pre-push', () => {
  const { HOOKS, LEGACY_REFRESH_HOOKS } = require('../src/hooks');
  assert.deepStrictEqual(HOOKS.slice().sort(), ['pre-commit', 'pre-push']);
  assert.ok(LEGACY_REFRESH_HOOKS.indexOf('post-checkout') >= 0);
});

test('installHooks strips legacy post-checkout native block', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { BEGIN, END, replaceMarkedBlock } = require('../src/git_config');
  const { installHooks, hookFile } = require('../src/hooks');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-hk-'));
  fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
  const body = replaceMarkedBlock('', '# yt-native post-checkout\necho native\n');
  fs.writeFileSync(hookFile(root, 'post-checkout'), '#!/bin/sh\n' + body + '\n# project keep\necho keep\n', 'utf8');
  installHooks(root, path.join(__dirname, '..'));
  const post = fs.readFileSync(hookFile(root, 'post-checkout'), 'utf8');
  assert.ok(post.indexOf(BEGIN) < 0);
  assert.ok(post.indexOf(END) < 0);
  assert.ok(post.indexOf('echo keep') >= 0);
  assert.ok(fs.existsSync(hookFile(root, 'pre-commit')));
  assert.ok(fs.existsSync(hookFile(root, 'pre-push')));
  const pre = fs.readFileSync(hookFile(root, 'pre-commit'), 'utf8');
  assert.ok(pre.indexOf('hook_runner.js') >= 0);
  assert.ok(pre.indexOf('pre-commit') >= 0);
  assert.ok(pre.indexOf('_yt_native_status') >= 0);
  assert.ok(pre.indexOf('\nexec ') < 0);
});

test('readHeadOid loose ref, detached, packed-refs', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { readHeadOid } = require('../src/git_exec');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-head-'));
  const git = path.join(root, '.git');
  const oid = '0123456789abcdef0123456789abcdef01234567';
  const detached = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
  const packed = 'fedcba9876543210fedcba9876543210fedcba98';
  try {
    fs.mkdirSync(path.join(git, 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(git, 'refs', 'heads', 'main'), oid + '\n', 'utf8');
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    assert.strictEqual(readHeadOid(root), oid);
    fs.writeFileSync(path.join(git, 'HEAD'), detached + '\n', 'utf8');
    assert.strictEqual(readHeadOid(root), detached);
    fs.rmSync(path.join(git, 'refs', 'heads', 'main'));
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/packed\n', 'utf8');
    fs.writeFileSync(path.join(git, 'packed-refs'), '# pack\n' + packed + ' refs/heads/packed\n', 'utf8');
    assert.strictEqual(readHeadOid(root), packed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readHeadName ignores same-branch commit and undo', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { readHeadName, readHeadOid } = require('../src/git_exec');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-headname-'));
  const git = path.join(root, '.git');
  const oid = '0123456789abcdef0123456789abcdef01234567';
  const next = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const detached = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
  try {
    fs.mkdirSync(path.join(git, 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(git, 'refs', 'heads', 'main'), oid + '\n', 'utf8');
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    assert.strictEqual(readHeadName(root), 'refs/heads/main');
    fs.writeFileSync(path.join(git, 'refs', 'heads', 'main'), next + '\n', 'utf8');
    assert.strictEqual(readHeadName(root), 'refs/heads/main');
    assert.strictEqual(readHeadOid(root), next);
    fs.writeFileSync(path.join(git, 'refs', 'heads', 'main'), oid + '\n', 'utf8');
    assert.strictEqual(readHeadName(root), 'refs/heads/main');
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/dev\n', 'utf8');
    assert.strictEqual(readHeadName(root), 'refs/heads/dev');
    fs.writeFileSync(path.join(git, 'HEAD'), detached + '\n', 'utf8');
    assert.strictEqual(readHeadName(root), 'detached');
    fs.writeFileSync(path.join(git, 'HEAD'), next + '\n', 'utf8');
    assert.strictEqual(readHeadName(root), 'detached');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tableDrift ignores same-branch commit and flags a branch switch', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { tableDrift } = require('../src/bootstrap');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-drift-'));
  const git = path.join(root, '.git');
  const oid = '0123456789abcdef0123456789abcdef01234567';
  const next = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const table = path.join(root, '.yt', 'run', 'encoding-table.json');
  try {
    fs.mkdirSync(path.join(git, 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(git, 'refs', 'heads', 'main'), next + '\n', 'utf8');
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.mkdirSync(path.dirname(table), { recursive: true });
    fs.writeFileSync(table, JSON.stringify({
      version: 1,
      head: oid,
      files: { 'a.c': 'Utf8' }
    }), 'utf8');
    assert.strictEqual(tableDrift(root), false);
    const stamped = JSON.parse(fs.readFileSync(table, 'utf8'));
    assert.strictEqual(stamped.ref, 'refs/heads/main');
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/dev\n', 'utf8');
    assert.strictEqual(tableDrift(root), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lib encoding flags gbk-to-utf8 and fffd, not ascii edits', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { encodeCp936 } = require('../src/encoding');
  const { judgeLibChange, saveLibWarnings, loadLibWarnings } = require('../src/lib_encoding');
  const gbk = encodeCp936('// \u4e2d\u6587\n');
  const utf8 = Buffer.from('// \u4e2d\u6587\n', 'utf8');
  const drift = judgeLibChange('Libraries/a.c', gbk, utf8, true);
  assert.ok(drift && drift.reasons.indexOf('drift') >= 0);
  assert.strictEqual(drift.blobKind, 'Gbk');
  assert.strictEqual(drift.wtKind, 'Utf8');
  const ascii = judgeLibChange('Libraries/b.c', Buffer.from('int x;\n'), Buffer.from('int y;\n'), true);
  assert.strictEqual(ascii, null);
  const gbk2 = encodeCp936('// \u6ce8\u91ca\n');
  assert.strictEqual(judgeLibChange('Libraries/c.c', gbk, gbk2, true), null);
  // Libraries bypass clean/smudge; valid non-CP936 bytes are not a warning.
  const nonCp936 = Buffer.from('/* Cortex\u00ae-M */\n', 'utf8');
  assert.strictEqual(judgeLibChange('Libraries/e.h', nonCp936, nonCp936, true), null);
  const broken = Buffer.concat([Buffer.from('int '), Buffer.from([0xEF, 0xBF, 0xBD])]);
  const fffd = judgeLibChange('Libraries/d.c', gbk, broken, true);
  assert.ok(fffd && fffd.reasons.indexOf('fffd') >= 0);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-libenc-'));
  try {
    saveLibWarnings(root, [drift]);
    const loaded = loadLibWarnings(root);
    assert.strictEqual(loaded.length, 1);
    assert.strictEqual(loaded[0].rel, 'Libraries/a.c');
    saveLibWarnings(root, []);
    assert.strictEqual(loadLibWarnings(root).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('status label and encoding actions', () => {
  const { barLabel, encodingActions } = require('../src/bootstrap');
  assert.strictEqual(barLabel({ installed: false }), 'native 关');
  assert.strictEqual(barLabel({ installed: true }), 'native 开');
  assert.strictEqual(barLabel({ installed: true, filterFails: 3, roundtripFails: ['a.c'] }), 'native 开');
  assert.strictEqual(barLabel({ installed: true, roundtripFails: ['a.c'], libWarnings: [{}] }), 'native 开');
  assert.strictEqual(barLabel({ installed: true, libWarnings: [{}] }), 'native 开');
  assert.strictEqual(barLabel({ installed: true, commitRejects: [{ rel: 'a.c' }] }), 'native 开');
  assert.strictEqual(barLabel({ installed: true, unstable: ['a.c'] }), 'native 开');
  assert.strictEqual(barLabel({ installed: true, encodingMismatch: ['User/a.c'] }), '1 个文件编码对不上');
  assert.strictEqual(barLabel({ installed: true, encodingMismatch: ['User/a.c', 'User/b.h'] }), '2 个文件编码对不上');
  assert.strictEqual(barLabel({ installed: false, encodingMismatch: ['User/a.c'] }), 'native 关');
  const actions = encodingActions({
    commitRejects: [
      { rel: 'User/a.c', action: 'restage', message: '请重新 git add' },
      { rel: 'User/b.c', action: 'open', message: 'User/b.c: 无法编回', position: 4 }
    ],
    roundtripItems: [{ rel: 'User/a.c', message: 'cp936 roundtrip failed (U+1F600 at 2)' }, { rel: 'User/c.c', message: 'failed at 9' }],
    cp936DropItems: [{ rel: 'User/d.c', positions: [3], message: '' }],
    unstable: ['User/e.c', 'User/b.c']
  });
  assert.deepStrictEqual(actions.restage.map((x) => x.rel), ['User/a.c']);
  assert.deepStrictEqual(actions.opens.map((x) => x.rel), ['User/b.c', 'User/c.c', 'User/d.c']);
  assert.strictEqual(actions.opens[1].position, 9);
  assert.strictEqual(actions.opens[2].position, 3);
  assert.deepStrictEqual(actions.unstable, ['User/e.c']);
  const { encodingMismatchFrom, parseDiffPaths } = require('../src/git_status');
  const porcelain = ' M User/a.c\0M  User/b.c\0 M User/c.h\0?? User/d.c\0 M Libraries/e.c\0';
  const rels = encodingMismatchFrom(porcelain, ['User/c.h'], ['User/b.c'], (rel) => rel.indexOf('Libraries/') === 0);
  assert.deepStrictEqual(rels, ['User/a.c']);
  assert.deepStrictEqual(encodingMismatchFrom('M  User/b.c\0', [], ['User/b.c']), []);
  const patch = [
    'diff --git a/User/c.h b/User/c.h',
    'index 111..222 100644',
    '--- a/User/c.h',
    '+++ b/User/c.h',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git "a/User/my file.c" "b/User/my file.c"',
    'index 111..222 100644',
    'diff --git "a/\\346\\226\\207.c" "b/\\346\\226\\207.c"',
    'index 111..222 100644'
  ].join('\n');
  assert.deepStrictEqual(parseDiffPaths(patch), ['User/c.h', 'User/my file.c', '文.c']);
  assert.deepStrictEqual(parseDiffPaths(''), []);
  assert.deepStrictEqual(encodingMismatchFrom(' M User/a.c\0 M User/c.h\0', parseDiffPaths(patch), []), ['User/a.c']);
});

test('commit rejection is recorded for the status bar', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { recordCommitReject, loadCommitRejects, dismissCommitReject, clearCommitReject } = require('../src/observe');
  const { evaluateStagedBlob } = require('../src/precommit');
  const { commitRejectPath } = require('../src/paths');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-reject-'));
  try {
    const rel = 'User/a.c';
    fs.mkdirSync(path.join(root, 'User'), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'x');
    const restage = evaluateStagedBlob(rel, Buffer.from('\u4e2d\u6587\n', 'utf8'), 'Gbk');
    const open = evaluateStagedBlob(rel, Buffer.from('emoji \u{1F600}\n', 'utf8'), 'Gbk');
    assert.strictEqual(restage.action, 'restage');
    assert.strictEqual(restage.rel, rel);
    assert.strictEqual(open.action, 'open');
    assert.ok(open.position > 0);
    recordCommitReject(root, [restage, open]);
    assert.strictEqual(loadCommitRejects(root).length, 2);
    dismissCommitReject(root, ['User/a.c'], 'restage');
    const left = loadCommitRejects(root);
    assert.strictEqual(left.length, 1);
    assert.strictEqual(left[0].action, 'open');
    clearCommitReject(root);
    assert.ok(!fs.existsSync(commitRejectPath(root)));
    assert.strictEqual(loadCommitRejects(root).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fixed worktree clears a stale commit rejection', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { spawnSync } = require('child_process');
  const { encodeCp936 } = require('../src/encoding');
  const { saveTable } = require('../src/enc_table');
  const { recordCommitReject } = require('../src/observe');
  const { reconcileCommitReject } = require('../src/precommit');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-reconcile-'));
  const git = (args, input) => {
    const r = spawnSync('git', args, { cwd: root, input: input, windowsHide: true, encoding: input ? undefined : 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return Buffer.isBuffer(r.stdout) ? r.stdout.toString('utf8').trim() : String(r.stdout || '').trim();
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.c'), '\u4e2d\u6587\n', 'utf8');
    git(['add', 'a.c']);
    saveTable(root, { 'a.c': 'Gbk' });
    recordCommitReject(root, [{ rel: 'a.c', action: 'open', message: 'a.c: old' }]);
    let left = reconcileCommitReject(root);
    assert.strictEqual(left.length, 1);
    assert.strictEqual(left[0].action, 'restage');
    fs.writeFileSync(path.join(root, 'a.c'), 'emoji \u{1F600}\n', 'utf8');
    left = reconcileCommitReject(root);
    assert.strictEqual(left.length, 1);
    assert.strictEqual(left[0].action, 'open');
    fs.writeFileSync(path.join(root, 'a.c'), '\u4e2d\u6587\n', 'utf8');
    const sha = git(['hash-object', '-w', '--stdin'], encodeCp936('\u4e2d\u6587\n'));
    git(['update-index', '--cacheinfo', '100644,' + sha + ',a.c']);
    left = reconcileCommitReject(root);
    assert.strictEqual(left.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ascii staged chinese asks to restage and emoji does not', () => {
  const { evaluateStagedBlob } = require('../src/precommit');
  const chinese = evaluateStagedBlob('core/a.c', Buffer.from('\u4e2d\u6587\n', 'utf8'), 'Ascii');
  assert.ok(chinese.error.indexOf('请重新 git add') >= 0);
  const emoji = evaluateStagedBlob('core/a.c', Buffer.from('emoji \u{1F600}\n', 'utf8'), 'Ascii');
  assert.ok(emoji.error.indexOf('无法编回 cp936') >= 0);
  assert.ok(/at \d+/.test(emoji.error));
});

function finish(extraFailed) {
  const n = failed + (extraFailed || 0);
  if (n) {
    console.log('\n' + n + ' failed');
    process.exit(1);
  }
  console.log('\nall passed');
}

async function runAsync() {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { spawn } = require('child_process');
  const { Readable } = require('stream');
  let extra = 0;

  function ok(name) { console.log('ok  ' + name); }
  function fail(name, e) {
    extra += 1;
    console.log('FAIL ' + name);
    console.log('  ' + (e && e.stack ? e.stack : e));
  }

  try {
    {
      const audit = require('../src/agent_audit');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-native-status-json-'));
      try {
        fs.mkdirSync(path.join(root, '.yt', 'run'), { recursive: true });
        const first = await audit.nativeStatus(root);
        const second = await audit.nativeStatus(root);
        assert.strictEqual(first.schema, 1);
        assert.strictEqual(first.revision, second.revision);
        assert.ok(first.localRecovery && first.keilSync && first.filter);
        ok('native status JSON keeps a stable revision without writing');
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
    const { PktReader } = require('../src/pktline');
    const stream = new Readable({ read() { } });
    const reader = new PktReader(stream);
    const error = new Error('input transport failed');
    const pending = assert.rejects(reader.readPacket(), (err) => err === error);
    stream.destroy(error);
    await pending;
    await assert.rejects(reader.readPacket(), (err) => err === error);
    assert.strictEqual(reader.buffered, 0);
    ok('pkt-line input preserves stream errors for pending and future reads');
  } catch (e) {
    fail('pkt-line input preserves stream errors for pending and future reads', e);
  }

  try {
    const { Writable } = require('stream');
    const { writeContent, writeAll, CONTENT_BATCH } = require('../src/pktline');
    const body = Buffer.alloc(MAX_PAYLOAD * 2 + 17, 0xa5);
    const packets = [];
    const sink = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        assert.ok(chunk.length <= CONTENT_BATCH);
        packets.push(Buffer.from(chunk));
        setImmediate(callback);
      }
    });
    await writeContent(sink, body);
    assert.ok(Buffer.concat(packets).equals(encodeContent(body)));
    assert.strictEqual(sink.listenerCount('drain'), 0);
    assert.strictEqual(sink.listenerCount('error'), 0);
    const error = new Error('output transport failed');
    const broken = new Writable({ write(_chunk, _encoding, callback) { setImmediate(() => callback(error)); } });
    await assert.rejects(writeAll(broken, Buffer.from('test')), (err) => err === error);
    const closing = new Writable({ write() { this.destroy(); } });
    await assert.rejects(writeAll(closing, Buffer.from('test')), /output closed/);
    ok('pkt-line output respects backpressure, bounds packets and rejects failures');
  } catch (e) {
    fail('pkt-line output respects backpressure, bounds packets and rejects failures', e);
  }

  try {
    const { PktReader, encodeContent, encodeFlush, MAX_PAYLOAD } = require('../src/pktline');
    const bytes = Buffer.alloc(MAX_PAYLOAD * 2 + 11);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
    const wire = Buffer.concat([encodeContent(bytes), encodeFlush()]);
    const stream = new Readable({ read() { } });
    const reader = new PktReader(stream);
    const result = reader.readBinaryUntilFlush();
    // Yield between fragments so both pending header and payload reads resume.
    const sizes = [1, 2, 1, 3, 8191, 7, 65519];
    let pos = 0;
    let part = 0;
    while (pos < wire.length) {
      const end = Math.min(wire.length, pos + sizes[part++ % sizes.length]);
      stream.push(wire.subarray(pos, end));
      pos = end;
      await new Promise((resolve) => setImmediate(resolve));
    }
    stream.push(null);
    const decoded = await result;
    assert.strictEqual(decoded.eof, false);
    assert.ok(decoded.data.equals(bytes));
    assert.strictEqual(await reader.readPacket(), null);
    assert.strictEqual(reader.buffered, 0);
    assert.deepStrictEqual(reader.chunks, []);
    ok('pkt-line fragmented multi-packet binary input releases consumed chunks');
  } catch (e) {
    fail('pkt-line fragmented multi-packet binary input releases consumed chunks', e);
  }

  try {
    const { PktReader, encodeContent, encodeFlush, MAX_PAYLOAD } = require('../src/pktline');
    const bytes = Buffer.alloc(MAX_PAYLOAD * 16, 0x61);
    const wire = Buffer.concat([encodeContent(bytes), encodeFlush()]);
    let offset = 0;
    const stream = new Readable({
      highWaterMark: 16384,
      read() {
        if (offset === wire.length) { this.push(null); return; }
        const end = Math.min(wire.length, offset + 16384);
        this.push(wire.subarray(offset, end));
        offset = end;
      }
    });
    const reader = new PktReader(stream);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(stream.isPaused());
    assert.ok(reader.buffered <= 4 * (MAX_PAYLOAD + 4) + 16384);
    assert.ok(offset < wire.length, 'producer must stop while the consumer is idle');
    const result = await reader.readBinaryUntilFlush();
    assert.ok(result.data.equals(bytes));
    assert.strictEqual(await reader.readPacket(), null);
    assert.strictEqual(reader.buffered, 0);
    ok('pkt-line input pauses idle consumers and resumes without losing bytes');
  } catch (e) {
    fail('pkt-line input pauses idle consumers and resumes without losing bytes', e);
  }

  try {
    const { PktReader } = require('../src/pktline');
    const stream = new Readable({ read() { } });
    const reader = new PktReader(stream);
    const first = reader.readPacket();
    stream.push(Buffer.from('0008ab', 'ascii'));
    await new Promise((resolve) => setImmediate(resolve));
    const second = reader.readPacket();
    stream.push(Buffer.from('cd0007xyz0000000100020004', 'ascii'));
    stream.push(null);
    assert.strictEqual((await first).data.toString(), 'abcd');
    assert.strictEqual((await second).data.toString(), 'xyz');
    assert.strictEqual((await reader.readPacket()).flush, true);
    assert.strictEqual((await reader.readPacket()).special, '0001');
    assert.strictEqual((await reader.readPacket()).special, '0002');
    assert.strictEqual((await reader.readPacket()).data.length, 0);
    assert.strictEqual(await reader.readPacket(), null);
    ok('pkt-line overlapping reads preserve order and special packets');
  } catch (e) {
    fail('pkt-line overlapping reads preserve order and special packets', e);
  }

  try {
    const { PktReader } = require('../src/pktline');
    for (const [wire, error] of [
      ['00', /truncated pkt-line header/],
      ['0008ab', /truncated pkt-line payload/],
      ['00zz', /invalid pkt-line length/],
      ['ffff', /invalid pkt-line length/]
    ]) {
      const stream = new Readable({ read() { } });
      const reader = new PktReader(stream);
      const rejected = assert.rejects(reader.readPacket(), error);
      stream.push(Buffer.from(wire, 'ascii'));
      stream.push(null);
      await rejected;
    }
    ok('pkt-line pending reads reject invalid and truncated input');
  } catch (e) {
    fail('pkt-line pending reads reject invalid and truncated input', e);
  }

  try {
    const { withLock } = require('../src/lock');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-lk-'));
    const order = [];
    await Promise.all([
      withLock(dir, async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 30));
        order.push(2);
      }),
      withLock(dir, async () => {
        order.push(3);
      })
    ]);
    assert.deepStrictEqual(order, [1, 2, 3]);
    ok('withLock serializes same key');
  } catch (e) {
    fail('withLock serializes same key', e);
  }

  try {
    const { withLock, lockDirFor } = require('../src/lock');
    const { writeSourceOrCopy } = require('../src/keil_tree');
    const { loadTable } = require('../src/enc_table');
    const { spawnSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-build-lock-'));
    try {
      const text = 'int x; // \u4e2d\u6587\n';
      fs.mkdirSync(path.join(dir, 'User'));
      fs.writeFileSync(path.join(dir, 'User', 'new.c'), text, 'utf8');
      const kn = path.join(dir, '.yt', 'keil-native');
      await withLock(dir, () => {
        const owner = fs.readFileSync(path.join(lockDirFor(dir), 'owner.json'), 'utf8');
        writeSourceOrCopy(dir, kn, {}, 'User/new.c');
        assert.ok(fs.readFileSync(path.join(kn, 'User', 'new.c')).equals(Buffer.from(text, 'utf8')));
        // A Git filter in another process must also finish while sync owns
        // the operation lock; same-process reentrancy alone cannot fix this.
        const filterJs = require.resolve('../src/filter_core');
        const script = 'require(' + JSON.stringify(filterJs) + ').clean("User/child.h", '
          + 'Buffer.from(' + JSON.stringify(text) + '), {}, process.argv[1]);';
        const child = spawnSync(process.execPath, ['-e', script, dir], {
          windowsHide: true, encoding: 'utf8', timeout: 3000
        });
        assert.ifError(child.error);
        assert.strictEqual(child.status, 0, child.stderr);
        assert.strictEqual(fs.readFileSync(path.join(lockDirFor(dir), 'owner.json'), 'utf8'), owner);
      });
      const table = loadTable(dir);
      assert.strictEqual(table['User/new.c'], 'Utf8');
      assert.strictEqual(table['User/child.h'], 'Utf8');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'User', 'new.c'), 'utf8'), text);
      assert.strictEqual(fs.existsSync(lockDirFor(dir)), false);
      assert.strictEqual(fs.existsSync(lockDirFor(dir, 'encoding-table')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    ok('Keil sync and child filter record new files under operation lock');
  } catch (e) {
    fail('Keil sync and child filter record new files under operation lock', e);
  }

  try {
    const { handshake } = require('../src/filter_process');
    const { PktReader, encodePacket, encodeFlush } = require('../src/pktline');
    const { handshakeRejectPath } = require('../src/paths');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-hs-'));
    const stream = new Readable({ read() { } });
    const reader = new PktReader(stream);
    stream.push(encodePacket(Buffer.from('not-a-client\n')));
    stream.push(encodeFlush());
    stream.push(null);
    let threw = false;
    try {
      await handshake(reader, process.stdout, dir);
    } catch (e) {
      threw = String(e && e.message ? e.message : e).indexOf('unsupported filter handshake') >= 0;
    }
    assert.ok(threw);
    const rec = JSON.parse(fs.readFileSync(handshakeRejectPath(dir), 'utf8'));
    assert.ok(rec.hex && rec.hex.length > 0);
    assert.ok(String(rec.raw).indexOf('not-a-client') >= 0);
    ok('handshake reject writes sidecar hex');
  } catch (e) {
    fail('handshake reject writes sidecar hex', e);
  }

  try {
    const { handshake } = require('../src/filter_process');
    const { PktReader, encodePacket, encodeFlush } = require('../src/pktline');
    const { Writable } = require('stream');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-hs2-'));
    const stream = new Readable({ read() { } });
    const reader = new PktReader(stream);
    // 复现 Cursor 内置 git：pkt-line 负载不带尾随 \n（会黏成 git-filter-clientversion=2）
    stream.push(encodePacket(Buffer.from('git-filter-client')));
    stream.push(encodePacket(Buffer.from('version=2')));
    stream.push(encodeFlush());
    stream.push(encodePacket(Buffer.from('capability=clean')));
    stream.push(encodePacket(Buffer.from('capability=smudge')));
    stream.push(encodeFlush());
    stream.push(null);
    const sink = new Writable({ write(_c, _e, cb) { cb(); } });
    const okHs = await handshake(reader, sink, dir);
    assert.strictEqual(okHs, true);
    ok('handshake accepts newline-less pkt-lines');
  } catch (e) {
    fail('handshake accepts newline-less pkt-lines', e);
  }

  try {
    const { PktReader, encodePacket, encodeFlush } = require('../src/pktline');
    const stream = new Readable({ read() { } });
    const reader = new PktReader(stream);
    // 命令头同样可能不带 \n；逐包解析后 command/pathname 必须分开
    stream.push(encodePacket(Buffer.from('command=smudge')));
    stream.push(encodePacket(Buffer.from('pathname=User/a.c')));
    stream.push(encodeFlush());
    stream.push(null);
    const h = await reader.readTextHeaders();
    assert.strictEqual(h.headers.command, 'smudge');
    assert.strictEqual(h.headers.pathname, 'User/a.c');
    ok('readTextHeaders parses newline-less packets per-line');
  } catch (e) {
    fail('readTextHeaders parses newline-less packets per-line', e);
  }

  try {
    const { atomicWriteJson } = require('../src/paths');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-aw2-'));
    const file = path.join(dir, 't.json');
    const pathsJs = require.resolve('../src/paths');
    const body = 'const { atomicWriteJson } = require(' + JSON.stringify(pathsJs) + ');\n'
      + 'const file = process.argv[2]; const tag = process.argv[3];\n'
      + 'for (let i = 0; i < 12; i++) atomicWriteJson(file, { tag: tag, i: i });\n';
    const script = path.join(dir, 'w.js');
    fs.writeFileSync(script, body, 'utf8');
    await Promise.all([0, 1].map((n) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, file, 'p' + n], { windowsHide: true });
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('writer exit ' + code)));
      child.on('error', reject);
    })));
    JSON.parse(fs.readFileSync(file, 'utf8'));
    const leftovers = fs.readdirSync(dir).filter((n) => n.slice(-4) === '.tmp');
    assert.strictEqual(leftovers.length, 0);
    ok('atomicWriteJson concurrent writers');
  } catch (e) {
    fail('atomicWriteJson concurrent writers', e);
  }

  try {
    const { withLock } = require('../src/lock');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-lk2-'));
    const marker = path.join(dir, 'seq.txt');
    fs.writeFileSync(marker, '', 'utf8');
    const lockJs = require.resolve('../src/lock');
    const body = 'const fs = require("fs");\n'
      + 'const { withLock } = require(' + JSON.stringify(lockJs) + ');\n'
      + 'const file = process.argv[2]; const id = process.argv[3]; const key = process.argv[4];\n'
      + 'withLock(key, async () => {\n'
      + '  fs.appendFileSync(file, id + "s");\n'
      + '  await new Promise((r) => setTimeout(r, 80));\n'
      + '  fs.appendFileSync(file, id + "e");\n'
      + '}).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });\n';
    const script = path.join(dir, 'lk.js');
    fs.writeFileSync(script, body, 'utf8');
    await Promise.all(['A', 'B'].map((id) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, marker, id, dir], { windowsHide: true });
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('lock worker ' + id + ' ' + code)));
      child.on('error', reject);
    })));
    const seq = fs.readFileSync(marker, 'utf8');
    assert.ok(seq === 'AsAeBsBe' || seq === 'BsBeAsAe', seq);
    ok('withLock two processes serialize');
  } catch (e) {
    fail('withLock two processes serialize', e);
  }

  try {
    const { withLock, lockDirFor } = require('../src/lock');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-lk3-'));
    const ld = lockDirFor(dir);
    fs.mkdirSync(ld, { recursive: true });
    fs.writeFileSync(path.join(ld, 'owner.json'), JSON.stringify({
      pid: 99999999,
      at: Date.now() - 120000
    }), 'utf8');
    let ran = false;
    await withLock(dir, async () => { ran = true; });
    assert.ok(ran);
    ok('withLock steals stale lock');
  } catch (e) {
    fail('withLock steals stale lock', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { encodeCp936, detectKind } = require('../src/encoding');
    const { enable, disable } = require('../src/bootstrap');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-enable-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return r;
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    const gbk = encodeCp936('int x; // \u4e2d\u6587\n');
    fs.writeFileSync(path.join(dir, 'a.c'), gbk);
    fs.mkdirSync(path.join(dir, 'Libraries'));
    fs.writeFileSync(path.join(dir, 'Libraries', 'lib.c'), gbk);
    git(['add', 'a.c', 'Libraries/lib.c']);
    git(['commit', '-q', '-m', 'init']);
    const ext = path.join(__dirname, '..');
    const st = await enable(dir, ext);
    const now = fs.readFileSync(path.join(dir, 'a.c'));
    assert.strictEqual(detectKind(now), 'Utf8');
    assert.ok(now.toString('utf8').indexOf('\u4e2d\u6587') >= 0);
    assert.strictEqual(detectKind(fs.readFileSync(path.join(dir, 'Libraries', 'lib.c'))), 'Gbk');
    assert.deepStrictEqual(st.unstable, []);
    const porcelain = git(['status', '--porcelain']);
    assert.strictEqual(sourcePorcelain(porcelain.stdout), '');
    const off = disable(dir);
    assert.strictEqual(off.installed, false);
    assert.strictEqual(off.leftover.length, 0);
    assert.strictEqual(detectKind(fs.readFileSync(path.join(dir, 'a.c'))), 'Gbk');
    const after = git(['status', '--porcelain']);
    assert.strictEqual(sourcePorcelain(after.stdout), '');
    fs.rmSync(dir, { recursive: true, force: true });
    ok('enable smudges worktree to UTF-8 and status stays clean');
  } catch (e) {
    fail('enable smudges worktree to UTF-8 and status stays clean', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { encodeCp936, detectKind, parseMapped } = require('../src/encoding');
    const { saveTable, loadTable, buildTable } = require('../src/enc_table');
    const { checkStaged } = require('../src/precommit');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-inc-table-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return String(r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    git(['config', 'diff.renames', 'copies']);
    fs.writeFileSync(path.join(dir, 'a.c'), 'int a;\n');
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    saveTable(dir, { 'a.c': 'Gbk+crlf' });
    fs.writeFileSync(path.join(dir, 'a.c'), 'int a;\nint b;\n');
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'edit']);
    const edited = git(['rev-parse', 'HEAD']);
    const kept = await buildTable(dir, { from: base, to: edited });
    assert.strictEqual(kept.files['a.c'], 'Gbk+crlf');
    git(['mv', 'a.c', 'b.c']);
    fs.writeFileSync(path.join(dir, 'c.c'), 'int a;\nint b;\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'move']);
    const moved = git(['rev-parse', 'HEAD']);
    const next = await buildTable(dir, { from: edited, to: moved });
    assert.strictEqual(next.files['b.c'], 'Gbk+crlf');
    assert.strictEqual(next.files['a.c'], undefined);
    assert.strictEqual(next.files['c.c'], 'Gbk+crlf');
    assert.strictEqual(parseMapped(loadTable(dir)['b.c']).kind, 'Gbk');
    ok('incremental table keeps modified encodings and copied sources');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('incremental table keeps modified encodings and copied sources', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { encodeCp936 } = require('../src/encoding');
    const { loadTable } = require('../src/enc_table');
    const { silentRefresh } = require('../src/bootstrap');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-branch-crlf-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return String(r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(dir, 'a.c'), encodeCp936('int a; // \u4e2d\u6587\n'));
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(path.join(dir, 'a.c'), encodeCp936('int a; // \u4e2d\u6587\r\n'));
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'crlf']);
    const other = git(['rev-parse', 'HEAD']);
    await silentRefresh(dir, { from: base, to: other });
    assert.strictEqual(loadTable(dir)['a.c'], 'Gbk+crlf');
    const lock = path.join(dir, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    let finished = false;
    const pending = silentRefresh(dir, { from: base, to: other }).then(() => { finished = true; });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.strictEqual(finished, false);
    fs.unlinkSync(lock);
    await pending;
    assert.strictEqual(finished, true);
    ok('branch refresh takes the blob crlf and waits out the index lock');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('branch refresh takes the blob crlf and waits out the index lock', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { buildTable, saveTable } = require('../src/enc_table');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sticky-blob-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return String(r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(dir, 'a.c'), 'int a;\n');
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    saveTable(dir, { 'a.c': 'Gbk+crlf' });
    fs.writeFileSync(path.join(dir, 'b.c'), 'int edited;\n');
    git(['add', 'b.c']);
    git(['commit', '-q', '-m', 'add']);
    const added = git(['rev-parse', 'HEAD']);
    await buildTable(dir, { from: base, to: added });
    fs.writeFileSync(path.join(dir, 'a.c'), 'int edited;\n');
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'edit']);
    const edited = git(['rev-parse', 'HEAD']);
    const kept = await buildTable(dir, { from: added, to: edited });
    assert.strictEqual(kept.files['a.c'], 'Gbk+crlf');
    ok('known blob keeps an encoding that is only in the current table');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('known blob keeps an encoding that is only in the current table', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { buildTable, loadTable } = require('../src/enc_table');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-table-cache-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return String(r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(dir, 'a.c'), 'int a;\n');
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    const built = await buildTable(dir);
    assert.strictEqual(built.cacheHit, undefined);
    assert.ok(built.files['a.c']);
    fs.writeFileSync(path.join(dir, 'b.c'), 'int b;\n');
    git(['add', 'b.c']);
    git(['commit', '-q', '-m', 'add']);
    const added = git(['rev-parse', 'HEAD']);
    const forward = await buildTable(dir, { from: base, to: added });
    assert.strictEqual(forward.cacheHit, false);
    assert.ok(forward.files['b.c']);
    git(['checkout', '-q', base]);
    const back = await buildTable(dir, { from: added, to: base });
    assert.strictEqual(back.cacheHit, true);
    assert.ok(back.files['a.c']);
    assert.strictEqual(back.files['b.c'], undefined);
    assert.strictEqual(loadTable(dir)['b.c'], undefined);
    const blobFile = path.join(dir, '.yt', 'run', 'encoding-blob.json');
    const blobStamp = fs.statSync(blobFile).mtimeMs;
    const again = await buildTable(dir, { from: added, to: base });
    assert.strictEqual(again.cacheHit, true);
    assert.strictEqual(fs.statSync(blobFile).mtimeMs, blobStamp);
    ok('encoding table reuses the map already built for that commit');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('encoding table reuses the map already built for that commit', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { buildTable, saveTable } = require('../src/enc_table');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-wide-table-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return String(r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(dir, 'keep.c'), 'int keep;\n');
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.c'), 'int v;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    const first = await buildTable(dir);
    const seeded = Object.assign({}, first.files);
    seeded['keep.c'] = 'Gbk+crlf';
    saveTable(dir, seeded);
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.c'), 'int changed;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'wide']);
    const wide = git(['rev-parse', 'HEAD']);
    const rebuilt = await buildTable(dir, { from: base, to: wide });
    assert.strictEqual(rebuilt.incremental, false);
    assert.strictEqual(rebuilt.files['keep.c'], 'Ascii');
    assert.strictEqual(rebuilt.files['f0.c'], 'Ascii');
    ok('distant trees rebuild the encoding table instead of diffing');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('distant trees rebuild the encoding table instead of diffing', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { encodeCp936, detectKind, decodeCp936 } = require('../src/encoding');
    const { saveTable, loadTable } = require('../src/enc_table');
    const { checkStaged } = require('../src/precommit');
    const { parseMapped } = require('../src/encoding');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-rename-gbk-'));
    const git = (args, encoding) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: encoding || 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return r.stdout;
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    const text = '// \u4e2d\u6587\n';
    fs.writeFileSync(path.join(dir, 'a.c'), encodeCp936(text));
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'base']);
    saveTable(dir, { 'a.c': 'Gbk' });
    const filter = require.resolve('../src/filter_process.js').replace(/\\/g, '/');
    const node = process.execPath.replace(/\\/g, '/');
    git(['config', 'filter.ytnative.process', '"' + node + '" "' + filter + '"']);
    git(['config', 'filter.ytnative.required', 'true']);
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '*.c filter=ytnative -text\n');
    fs.writeFileSync(path.join(dir, 'b.c'), Buffer.from(text, 'utf8'));
    fs.unlinkSync(path.join(dir, 'a.c'));
    git(['add', '-A']);
    const rejected = await checkStaged(dir);
    assert.ok(rejected.errors.length, JSON.stringify(rejected));
    assert.ok(rejected.errors.join('\n').indexOf('重新 git add') >= 0, rejected.errors.join('\n'));
    assert.strictEqual(parseMapped(loadTable(dir)['b.c']).kind, 'Gbk');
    git(['add', '--renormalize', '--', 'b.c']);
    const again = await checkStaged(dir);
    assert.deepStrictEqual(again.errors, [], JSON.stringify(again));
    const blob = git(['show', ':b.c'], 'buffer');
    assert.strictEqual(detectKind(blob), 'Gbk');
    assert.strictEqual(decodeCp936(blob), text);
    ok('gbk rename is rejected until it is re-added in gbk');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('gbk rename is rejected until it is re-added in gbk', e);
  }

  try {
    const { spawnSync } = require('child_process');
    const { encodeCp936 } = require('../src/encoding');
    const { findPushedEncodingErrors } = require('../src/precommit');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-push-gbk-'));
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(args.join(' ') + '\n' + (r.stderr || r.stdout));
      return String(r.stdout || '').trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(dir, 'a.c'), encodeCp936('// \u4e2d\u6587\n'));
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'gbk']);
    const base = git(['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(dir, 'a.c'), Buffer.from('// \u4e2d\u6587\nint y;\n', 'utf8'));
    git(['add', 'a.c']);
    git(['commit', '-q', '-m', 'utf8']);
    const head = git(['rev-parse', 'HEAD']);
    const errors = await findPushedEncodingErrors(dir, base, head);
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].indexOf('a.c') >= 0, errors.join('\n'));
    ok('push rejects a gbk file rewritten as utf8');
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    fail('push rejects a gbk file rewritten as utf8', e);
  }

  try {
    await require('./submodule_support')();
    ok('submodule files use their own Git root, filters and Keil tree');
  } catch (e) {
    fail('submodule files use their own Git root, filters and Keil tree', e);
  }

  finish(extra);
}

test('lib tops read libraryDirNames from settings.jsonc', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-libs-'));
  fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'VendorLib'));
  fs.mkdirSync(path.join(dir, 'Libraries'));
  fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), JSON.stringify({
    lists: { libraryDirNames: ['VendorLib', 'Libraries'] }
  }), 'utf8');
  const { libTopNames, libTops, isLibRel } = require('../src/paths');
  assert.deepStrictEqual(libTopNames(dir), ['VendorLib', 'Libraries']);
  assert.deepStrictEqual(libTops(dir), ['VendorLib', 'Libraries']);
  assert.strictEqual(isLibRel(dir, 'VendorLib/src/a.c'), true);
  assert.strictEqual(isLibRel(dir, 'FreeRTOS/include/task.h'), false);
  fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), JSON.stringify({
    lists: { libraryDirNames: ['Libraries'] }
  }), 'utf8');
  assert.deepStrictEqual(libTopNames(dir), ['Libraries']);
});

test('library attributes cancel -text so autocrlf still applies', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-attr-'));
  fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Libraries'));
  fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), JSON.stringify({
    lists: { libraryDirNames: ['Libraries', 'output.hex'] }
  }), 'utf8');
  const { attributesBody } = require('../src/git_config');
  const body = attributesBody(dir);
  assert.ok(body.indexOf('*.c filter=ytnative diff=ytnative -text') >= 0);
  assert.ok(body.indexOf('*.h filter=ytnative diff=ytnative -text') >= 0);
  fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), JSON.stringify({
    native: { glob: '*.c' },
    lists: { libraryDirNames: ['Libraries'] }
  }), 'utf8');
  const onlyC = attributesBody(dir);
  assert.ok(onlyC.indexOf('*.c filter=ytnative diff=ytnative -text') >= 0);
  assert.ok(onlyC.indexOf('*.h filter=ytnative') < 0);
  const { isSourceExt, sourceGlobs } = require('../src/paths');
  const { filterSwitchWanted } = require('../src/git_config');
  assert.deepStrictEqual(sourceGlobs(dir), ['*.c']);
  assert.strictEqual(isSourceExt('User/a.c', dir), true);
  assert.strictEqual(isSourceExt('User/a.h', dir), false);
  fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), JSON.stringify({
    native: { glob: '*.c,User/*.h' },
    lists: { libraryDirNames: ['Libraries'] }
  }), 'utf8');
  assert.strictEqual(isSourceExt('User/a.h', dir), true);
  assert.strictEqual(isSourceExt('User/sub/a.h', dir), false);
  fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), JSON.stringify({
    native: { local: false }
  }), 'utf8');
  assert.strictEqual(filterSwitchWanted(dir), false);
  const adopted = JSON.parse(fs.readFileSync(path.join(dir, '.yt', 'settings.jsonc'), 'utf8'));
  assert.strictEqual(adopted.native.enabled, false);
  assert.ok(body.indexOf('*.uvproj') < 0);
  assert.ok(body.indexOf('Libraries/** -filter -diff !text') >= 0);
  assert.ok(body.indexOf('Libraries/** -filter -diff\n') < 0);
  assert.ok(body.indexOf('output.hex') < 0);
});

test('new settings keep an installed filter and source lists follow glob', async () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-glob-'));
  const git = (args) => spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(root, 'a.h'), 'int h;\n');
    fs.writeFileSync(path.join(root, 'a.cpp'), 'int p;\n');
    assert.strictEqual(git(['add', 'a.c', 'a.h', 'a.cpp']).status, 0);
    assert.strictEqual(git(['commit', '-q', '-m', 'add']).status, 0);
    const textconv = path.join(root, 'textconv.js');
    fs.writeFileSync(textconv, 'const fs=require("fs"); const p=process.argv[2]||""; const b=fs.readFileSync(p); process.stdout.write(String(b).indexOf("REAL")>=0?String(b):"SAME");\n');
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.c diff=demo\n*.h diff=demo\n');
    git(['config', 'diff.demo.textconv', 'node "' + textconv + '"']);
    fs.writeFileSync(path.join(root, 'a.c'), 'OTHER\n');
    fs.writeFileSync(path.join(root, 'a.h'), 'REAL\n');
    const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
    const diff = git(['diff', '--no-color', '--no-ext-diff']);
    const { encodingMismatchFrom, parseDiffPaths } = require('../src/git_status');
    assert.ok(String(status.stdout).indexOf('a.c') >= 0);
    assert.deepStrictEqual(parseDiffPaths(diff.stdout), ['a.h']);
    assert.deepStrictEqual(encodingMismatchFrom(status.stdout, parseDiffPaths(diff.stdout), [], () => false), ['a.c']);
    fs.writeFileSync(path.join(root, 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(root, 'a.h'), 'int h;\n');
    git(['config', 'filter.ytnative.process', 'node filter.js']);
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.c filter=ytnative\n');
    const { ensure, set } = require('../../shared/yt_settings');
    const { filterSwitchWanted, isInstalled } = require('../src/git_config');
    ensure(root);
    const before = JSON.parse(fs.readFileSync(path.join(root, '.yt', 'settings.jsonc'), 'utf8'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(before.native, 'enabled'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(before.native, 'local'), false);
    assert.strictEqual(isInstalled(root), true);
    assert.strictEqual(await require('../../shared/native_installed').isNativeInstalledAsync(root), true);
    assert.strictEqual(filterSwitchWanted(root), true);
    const after = JSON.parse(fs.readFileSync(path.join(root, '.yt', 'settings.jsonc'), 'utf8'));
    assert.strictEqual(after.native.enabled, true);
    set(root, 'native', 'glob', '*.c,*.cpp');
    const { listSourceFiles, indexSourcePaths } = require('../src/git_exec');
    const norm = (list) => (list || []).map((p) => String(p).replace(/\\/g, '/')).sort();
    assert.deepStrictEqual(norm(listSourceFiles(root)), ['a.c', 'a.cpp']);
    assert.deepStrictEqual(norm(indexSourcePaths(root)), ['a.c', 'a.cpp']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('encoding mismatch diffs only the named source files', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { encodingMismatchFrom, parseDiffPaths, pathBatches } = require('../src/git_status');
  const long = new Array(24002).join('a') + '.c';
  const batches = pathBatches(['z.c', long]);
  assert.strictEqual(batches.length, 2);
  assert.deepStrictEqual(batches[0], ['z.c']);
  assert.deepStrictEqual(batches[1], [long]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mismatch-'));
  const git = (args) => spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    fs.writeFileSync(path.join(root, 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(root, 'a.h'), 'int h;\n');
    git(['add', 'a.c', 'a.h']);
    git(['commit', '-q', '-m', 'add']);
    const textconv = path.join(root, 'textconv.js');
    fs.writeFileSync(textconv, 'const fs=require("fs"); const p=process.argv[2]||""; const b=fs.readFileSync(p); process.stdout.write(String(b).indexOf("REAL")>=0?String(b):"SAME");\n');
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.c diff=demo\n*.h diff=demo\n');
    git(['config', 'diff.demo.textconv', 'node "' + textconv + '"']);
    fs.writeFileSync(path.join(root, 'a.c'), 'OTHER\n');
    fs.writeFileSync(path.join(root, 'a.h'), 'REAL\n');
    const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
    const named = encodingMismatchFrom(status.stdout, [], [], () => false);
    assert.deepStrictEqual(named, ['a.c', 'a.h']);
    const diff = git(['diff', '--no-color', '--no-ext-diff', '--'].concat(named));
    assert.strictEqual(diff.status, 0);
    assert.deepStrictEqual(encodingMismatchFrom(status.stdout, parseDiffPaths(diff.stdout), [], () => false), ['a.c']);
    fs.writeFileSync(path.join(root, 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(root, 'a.h'), 'int h;\n');
    const clean = git(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
    assert.deepStrictEqual(encodingMismatchFrom(clean.stdout, [], [], () => false), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skip-worktree hides a longer local edit and pre-commit keeps the HEAD blob', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig } = require('../src/git_config');
  const { keepCommitBlob, stopLocalWatch } = require('../src/local_filter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '').trim();
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'true']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['keep.txt', 'fresh.txt'] }
    }));
    const file = path.join(root, 'keep.txt');
    fs.writeFileSync(file, 'git-version\r\n');
    git(['add', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'add']);
    const oid = git(['rev-parse', 'HEAD:keep.txt']);
    installLocalConfig(root, path.join(__dirname, '..'));
    fs.writeFileSync(file, 'git-version\r\nlocal-line\r\n');
    fs.writeFileSync(path.join(root, 'extra.txt'), 'no\n');
    fs.writeFileSync(path.join(root, 'fresh.txt'), 'new\n');
    assert.strictEqual(git(['status', '--porcelain', '--', 'keep.txt']), '');
    assert.ok(git(['ls-files', '-v', '--', 'keep.txt']).startsWith('S '));
    assert.strictEqual(git(['rev-parse', ':keep.txt']), oid);
    assert.ok(git(['status', '--porcelain', '--', 'extra.txt']).indexOf('??') >= 0);
    git(['update-index', '--no-skip-worktree', '--', 'keep.txt']);
    git(['add', '--', 'keep.txt', 'extra.txt', 'fresh.txt']);
    assert.deepStrictEqual(keepCommitBlob(root).slice().sort(), ['fresh.txt', 'keep.txt']);
    assert.strictEqual(git(['diff', '--cached', '--name-only', '--', 'keep.txt']), '');
    assert.strictEqual(git(['rev-parse', ':keep.txt']), oid);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'git-version\r\nlocal-line\r\n');
    assert.ok(git(['diff', '--cached', '--name-only', '--', 'extra.txt']).indexOf('extra.txt') >= 0);
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native.local adopts the current switch and a later false turns it off', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { applyLocalSwitch, isLocalInstalled, uninstallLocalConfig } = require('../src/git_config');
  const { stopLocalWatch } = require('../src/local_filter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-switch-'));
  const git = (args) => spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  const settingsFile = path.join(root, '.yt', 'settings.jsonc');
  try {
    assert.strictEqual(git(['init', '-q']).status, 0);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ native: { paths: ['AGENTS.md'] } }));
    git(['config', '--local', 'yt.localconfig', 'true']);
    applyLocalSwitch(root, path.join(__dirname, '..'));
    const stored = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.strictEqual(stored.native.local, true);
    assert.ok(isLocalInstalled(root));
    stored.native.local = false;
    fs.writeFileSync(settingsFile, JSON.stringify(stored));
    applyLocalSwitch(root, path.join(__dirname, '..'));
    assert.strictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).native.local, false);
    assert.ok(!isLocalInstalled(root));
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local config switch reads native.paths and leaves the encoding block', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig, isLocalInstalled } = require('../src/git_config');
  const { stopLocalWatch } = require('../src/local_filter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-attr-'));
  const git = (args) => spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
  try {
    assert.strictEqual(git(['init', '-q']).status, 0);
    assert.strictEqual(git(['config', 'user.email', 'a@b.c']).status, 0);
    assert.strictEqual(git(['config', 'user.name', 't']).status, 0);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.mkdirSync(path.join(root, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(root, '.vscode', 'settings.json'), 'local-settings\n');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'tracked\n');
    assert.strictEqual(git(['add', '--', 'AGENTS.md']).status, 0);
    assert.strictEqual(git(['commit', '-q', '-m', 'add']).status, 0);
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['.vscode', 'AGENTS.md'] }
    }));
    const info = path.join(root, '.git', 'info');
    fs.mkdirSync(info, { recursive: true });
    const attr = path.join(info, 'attributes');
    fs.writeFileSync(attr, '# >>> yt-native\n*.c filter=ytnative diff=ytnative -text\n# <<< yt-native\n# >>> yt-local\nAGENTS.md filter=ytlocal -text\n# <<< yt-local\n');
    git(['config', '--local', 'filter.ytlocal.process', 'old']);
    git(['config', '--local', 'filter.ytlocal.required', 'true']);
    installLocalConfig(root, path.join(__dirname, '..'));
    const text = fs.readFileSync(attr, 'utf8');
    assert.ok(text.indexOf('*.c filter=ytnative diff=ytnative -text') >= 0);
    assert.ok(text.indexOf('yt-local') < 0);
    assert.ok(text.indexOf('ytlocal') < 0);
    assert.ok(isLocalInstalled(root));
    assert.strictEqual(String(git(['config', '--local', '--get', 'yt.localconfig']).stdout || '').trim(), 'true');
    assert.strictEqual(git(['config', '--local', '--get', 'filter.ytlocal.process']).status, 1);
    assert.strictEqual(fs.existsSync(path.join(root, '.yt', 'local', '.vscode', 'settings.json')), false);
    assert.ok(String(git(['ls-files', '-v', '--', 'AGENTS.md']).stdout || '').startsWith('S '));
    const exclude = fs.readFileSync(path.join(info, 'exclude'), 'utf8');
    assert.ok(exclude.indexOf('.yt/local/') >= 0);
    assert.ok(exclude.indexOf('AGENTS.md') < 0);
    assert.ok(exclude.indexOf('.vscode') < 0);
    const hook = fs.readFileSync(path.join(root, '.git', 'hooks', 'pre-commit'), 'utf8');
    assert.ok(hook.indexOf('hook_runner.js') >= 0);
    uninstallLocalConfig(root);
    const left = fs.readFileSync(attr, 'utf8');
    assert.ok(left.indexOf('*.c filter=ytnative') >= 0);
    assert.ok(left.indexOf('yt-local') < 0);
    assert.ok(!isLocalInstalled(root));
    assert.ok(!String(git(['ls-files', '-v', '--', 'AGENTS.md']).stdout || '').startsWith('S '));
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shim writes back a listed file the other commit deletes', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig } = require('../src/git_config');
  const { stopLocalWatch } = require('../src/local_filter');
  const { ensureGitShim } = require('../src/git_shim');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-keep-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '').trim();
  };
  const exe = ensureGitShim(path.join(__dirname, '..'));
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['keep.txt'] }
    }));
    const file = path.join(root, 'keep.txt');
    fs.writeFileSync(file, 'git-version\n');
    git(['add', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'add']);
    git(['checkout', '-q', '-b', 'drop']);
    git(['rm', '-q', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'drop']);
    git(['checkout', '-q', '-']);
    installLocalConfig(root, path.join(__dirname, '..'));
    fs.writeFileSync(file, 'edited\n');
    const stamp = new Date('2020-01-15T08:00:00Z');
    fs.utimesSync(file, stamp, stamp);
    const switched = spawnSync(exe, ['checkout', '-q', 'drop'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(switched.status, 0, String(switched.stderr || switched.stdout));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'edited\n');
    assert.ok(Math.abs(fs.statSync(file).mtimeMs - stamp.getTime()) < 2000);
    const perf = fs.readFileSync(path.join(root, '.yt', 'run', 'performance.jsonl'), 'utf8').trim().split(/\n/).map(JSON.parse);
    const prep = perf.filter(function (row) { return row.phase === 'yt-native.localConfig' && row.step === 'prepare'; });
    const back = perf.filter(function (row) { return row.phase === 'yt-native.localConfig' && row.step === 'restore'; });
    assert.strictEqual(prep.length, 1);
    assert.strictEqual(back.length, 1);
    assert.strictEqual(prep[0].command, 'checkout');
    assert.strictEqual(prep[0].moved, 1);
    assert.strictEqual(prep[0].copied, 0);
    assert.strictEqual(back[0].moved, 1);
    assert.strictEqual(back[0].fallback, 0);
    assert.ok(prep[0].ms >= 0 && back[0].ms >= 0);
    assert.ok(prep[0].timings && typeof prep[0].timings.parkMs === 'number');
    assert.ok(back[0].timings && typeof back[0].timings.movedMs === 'number');
    assert.strictEqual(git(['ls-files', '--', 'keep.txt']), '');
    assert.ok(git(['status', '--porcelain', '--', 'keep.txt']).indexOf('??') >= 0);
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shim drops listed files that only exist on the other branch', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig } = require('../src/git_config');
  const { stopLocalWatch } = require('../src/local_filter');
  const { ensureGitShim } = require('../src/git_shim');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-extra-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '').trim();
  };
  const exe = ensureGitShim(path.join(__dirname, '..'));
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['keep'] }
    }));
    fs.mkdirSync(path.join(root, 'keep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'keep', 'a.txt'), 'local-a\n');
    git(['add', '--', 'keep/a.txt']);
    git(['commit', '-q', '-m', 'a']);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(path.join(root, 'keep', 'a.txt'), 'other-a\n');
    fs.writeFileSync(path.join(root, 'keep', 'b.txt'), 'other-b\n');
    fs.writeFileSync(path.join(root, 'keep', 'c.txt'), 'other-c\n');
    fs.mkdirSync(path.join(root, 'keep', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'keep', 'sub', 'from-other.md'), 'branch\n');
    git(['add', '--', 'keep/a.txt', 'keep/b.txt', 'keep/c.txt', 'keep/sub/from-other.md']);
    git(['commit', '-q', '-m', 'b']);
    git(['checkout', '-q', '-']);
    installLocalConfig(root, path.join(__dirname, '..'));
    fs.writeFileSync(path.join(root, 'keep', 'a.txt'), 'edited-a\n');
    fs.writeFileSync(path.join(root, 'keep', 'mine.txt'), 'untracked\n');
    fs.writeFileSync(path.join(root, 'keep', 'c.txt'), 'mine-c\n');
    fs.mkdirSync(path.join(root, 'keep', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'keep', 'sub', 'gitkeep'), '');
    fs.writeFileSync(path.join(root, 'keep', 'sub', 'note.txt'), 'local-note\n');
    const switched = spawnSync(exe, ['checkout', '-q', 'other'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(switched.status, 0, String(switched.stderr || switched.stdout));
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'a.txt'), 'utf8'), 'edited-a\n');
    assert.strictEqual(fs.existsSync(path.join(root, 'keep', 'b.txt')), false);
    assert.strictEqual(fs.existsSync(path.join(root, 'keep', 'sub', 'from-other.md')), false);
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'sub', 'gitkeep'), 'utf8'), '');
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'sub', 'note.txt'), 'utf8'), 'local-note\n');
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'mine.txt'), 'utf8'), 'untracked\n');
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'c.txt'), 'utf8'), 'mine-c\n');
    const status = git(['status', '--porcelain', '--', 'keep']);
    assert.ok(status.indexOf('?? keep/mine.txt') >= 0, status);
    assert.ok(status.indexOf('?? keep/sub/note.txt') >= 0, status);
    assert.ok(status.indexOf('from-other') < 0, status);
    assert.ok(status.indexOf('b.txt') < 0, status);
    assert.strictEqual(fs.existsSync(path.join(root, '.yt', 'local', 'keep', 'a.txt')), false);
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('busy local directory is not treated as empty and is not deleted', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { shimPrepare, shimRestore } = require('../src/local_filter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-busy-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
  };
  const rename = fs.renameSync;
  const readdir = fs.readdirSync;
  const slash = (p) => String(p).replace(/\\/g, '/');
  process.env.YT_SHIM_TOKEN = 'busy-local';
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    git(['config', 'yt.localconfig', 'true']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['keep'] }
    }));
    fs.mkdirSync(path.join(root, 'keep', 'locked'), { recursive: true });
    fs.writeFileSync(path.join(root, 'keep', 'a.txt'), 'tracked\n');
    fs.writeFileSync(path.join(root, 'keep', 'locked', 'b.txt'), 'local-secret\n');
    git(['add', '--', 'keep/a.txt']);
    git(['commit', '-q', '-m', 'a']);
    fs.renameSync = function (from, to) {
      if (slash(from).endsWith('/keep') && slash(from).indexOf('/.yt/local/') < 0) {
        const err = new Error('busy');
        err.code = 'EPERM';
        throw err;
      }
      return rename(from, to);
    };
    fs.readdirSync = function (p, ...args) {
      if (slash(p).endsWith('/keep/locked')) {
        const err = new Error('busy');
        err.code = 'EPERM';
        throw err;
      }
      return readdir(p, ...args);
    };
    const argv = ['-C', root, 'checkout', 'other'];
    let threw = false;
    try { shimPrepare(argv); } catch (e) {
      threw = true;
      assert.ok(String(e && e.message).indexOf('没有完整副本') >= 0, String(e && e.message));
    }
    assert.strictEqual(threw, true);
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'a.txt'), 'utf8'), 'tracked\n');
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'locked', 'b.txt'), 'utf8'), 'local-secret\n');
    fs.renameSync = rename;
    fs.readdirSync = readdir;
    shimPrepare(argv);
    fs.mkdirSync(path.join(root, 'keep', 'locked'), { recursive: true });
    fs.writeFileSync(path.join(root, 'keep', 'locked', 'b.txt'), 'wiped-if-bug\n');
    fs.readdirSync = function (p, ...args) {
      if (slash(p).endsWith('/.yt/local/keep')) {
        const err = new Error('busy');
        err.code = 'EPERM';
        throw err;
      }
      return readdir(p, ...args);
    };
    shimRestore(argv);
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'locked', 'b.txt'), 'utf8'), 'wiped-if-bug\n');
    assert.strictEqual(fs.readFileSync(path.join(root, '.yt', 'local', 'keep', 'locked', 'b.txt'), 'utf8'), 'local-secret\n');
    fs.readdirSync = readdir;
    shimRestore(argv);
    assert.strictEqual(fs.readFileSync(path.join(root, 'keep', 'locked', 'b.txt'), 'utf8'), 'local-secret\n');
    assert.strictEqual(fs.existsSync(path.join(root, '.yt', 'local', 'keep', 'locked', 'b.txt')), false);
  } finally {
    fs.renameSync = rename;
    fs.readdirSync = readdir;
    delete process.env.YT_SHIM_TOKEN;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reapplying skip-worktree does not write the sidecar over a checkout', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig } = require('../src/git_config');
  const { applySkipWorktree, stopLocalWatch } = require('../src/local_filter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-co-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '').trim();
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['keep.txt'] }
    }));
    const file = path.join(root, 'keep.txt');
    fs.writeFileSync(file, 'branch-a\n');
    git(['add', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'a']);
    const baseName = git(['branch', '--show-current']);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(file, 'branch-b\n');
    git(['add', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'b']);
    installLocalConfig(root, path.join(__dirname, '..'));
    git(['checkout', '-q', baseName]);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'branch-a\n');
    applySkipWorktree(root);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'branch-a\n');
    assert.ok(git(['ls-files', '-v', '--', 'keep.txt']).startsWith('S '));
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shim path detector matches any installed extension bin', () => {
  const { isShimGitExe, isShimBin } = require('../src/git_shim');
  assert.strictEqual(isShimGitExe('C:/Users/Administrator/.cursor/extensions/yt.yt-native-0.0.83/bin/git.exe'), true);
  assert.strictEqual(isShimGitExe('C:\\Users\\Administrator\\.cursor\\extensions\\yt.yt-native-0.0.84\\bin\\git.exe'), true);
  assert.strictEqual(isShimGitExe('D:/ruanjian/Git/cmd/git.exe'), false);
  assert.strictEqual(isShimBin('C:/Users/Administrator/.cursor/extensions/yt.yt-native-0.0.83/bin'), true);
  assert.strictEqual(isShimBin('C:/Users/Administrator/.cursor/extensions/yt.yt-native-0.0.83/bin/'), true);
  assert.strictEqual(isShimBin('D:/ruanjian/Git/cmd'), false);
});

test('git invocation parser skips global options', () => {
  const { parseGitInvocation, wrapsCommand, wrapsInvocation } = require('../src/git_shim');
  const parsed = parseGitInvocation(['-c', 'a.b=c', '-C', 'repo', 'checkout', 'main']);
  assert.strictEqual(parsed.command, 'checkout');
  assert.strictEqual(parsed.cdir, 'repo');
  assert.strictEqual(wrapsCommand('status'), false);
  assert.strictEqual(wrapsCommand('pull'), true);
  assert.strictEqual(wrapsCommand('rebase'), true);
  assert.strictEqual(wrapsCommand('cherry-pick'), true);
  assert.strictEqual(wrapsCommand('revert'), true);
  assert.strictEqual(wrapsCommand('reset'), false);
  assert.strictEqual(wrapsInvocation(['reset']), false);
  assert.strictEqual(wrapsInvocation(['reset', '--soft', 'HEAD']), false);
  assert.strictEqual(wrapsInvocation(['reset', 'HEAD']), false);
  assert.strictEqual(wrapsInvocation(['-C', 'repo', 'reset', '-q', '--hard']), true);
  assert.strictEqual(wrapsInvocation(['reset', '--merge', 'other']), true);
  assert.strictEqual(wrapsInvocation(['reset', '--keep']), true);
  assert.strictEqual(wrapsInvocation(['reset', '--', 'keep.txt']), false);
  assert.strictEqual(wrapsInvocation(['restore', '--worktree', '--', 'keep.txt']), false);
  assert.strictEqual(wrapsInvocation(['commit', '-m', 'x']), false);
});

test('shim forces textconv on show diff blame log', () => {
  const { forceTextconvArgs } = require('../src/git_shim');
  assert.deepStrictEqual(
    forceTextconvArgs(['-c', 'diff.ytnative.textconv=', '-c', 'core.quotepath=false', '-C', 'repo', 'diff', '--no-textconv', '--', 'a.c']),
    ['-c', 'core.quotepath=false', '-C', 'repo', 'diff', '--textconv', '--', 'a.c']
  );
  assert.deepStrictEqual(
    forceTextconvArgs(['-cdiff.ytnative.textconv=""', 'blame', '--no-textconv', '-L', '1,1']),
    ['blame', '--textconv', '-L', '1,1']
  );
  assert.deepStrictEqual(
    forceTextconvArgs(['show', '--textconv', 'HEAD:a.c']),
    ['show', '--textconv', 'HEAD:a.c']
  );
  assert.deepStrictEqual(
    forceTextconvArgs(['log', '-c', '--no-textconv']),
    ['log', '--textconv', '-c']
  );
  assert.deepStrictEqual(
    forceTextconvArgs(['-c', 'diff.ytnative.textconv=node x.js', 'diff']),
    ['-c', 'diff.ytnative.textconv=node x.js', 'diff', '--textconv']
  );
  assert.deepStrictEqual(
    forceTextconvArgs(['status', '--porcelain']),
    ['status', '--porcelain']
  );
  assert.deepStrictEqual(
    forceTextconvArgs(['diff', '--', '--no-textconv']),
    ['diff', '--textconv', '--', '--no-textconv']
  );
});

test('git shim exe adds textconv and drops a blank driver override', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { ensureGitShim } = require('../src/git_shim');
  const root = path.join(__dirname, '..');
  const exe = ensureGitShim(root);
  const windir = process.env.WINDIR || 'C:\\Windows';
  const cscCandidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  let csc = '';
  for (let i = 0; i < cscCandidates.length; i++) if (fs.existsSync(cscCandidates[i])) csc = cscCandidates[i];
  assert.ok(csc, '找不到 csc.exe');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-shim-textconv-'));
  const recorder = path.join(tmp, 'git-recorder.exe');
  const log = path.join(tmp, 'args.txt');
  const jsonPath = path.join(root, 'bin', 'git-shim.json');
  const src = 'class R { static int Main(string[] a) {'
    + 'string p = System.Environment.GetEnvironmentVariable("YT_ARGV_LOG");'
    + 'string n = System.Environment.GetEnvironmentVariable("GIT_CONFIG_COUNT") ?? "";'
    + 'string k0 = System.Environment.GetEnvironmentVariable("GIT_CONFIG_KEY_0") ?? "";'
    + 'string v0 = System.Environment.GetEnvironmentVariable("GIT_CONFIG_VALUE_0") ?? "";'
    + 'string k1 = System.Environment.GetEnvironmentVariable("GIT_CONFIG_KEY_1") ?? "";'
    + 'System.IO.File.WriteAllText(p, string.Join("\\n", a) + "\\n--\\n" + n + "\\n" + k0 + "\\n" + v0 + "\\n" + k1);'
    + 'return 0; } }';
  const cs = path.join(tmp, 'rec.cs');
  fs.writeFileSync(cs, src);
  try {
    const compiled = spawnSync(csc, ['/nologo', '/out:' + recorder, cs], { encoding: 'utf8', windowsHide: true });
    assert.strictEqual(compiled.status, 0, String(compiled.stderr || compiled.stdout));
    const spec = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    spec.realGit = recorder.replace(/\\/g, '/');
    fs.writeFileSync(jsonPath, JSON.stringify(spec));
    const env = Object.assign({}, process.env, {
      YT_ARGV_LOG: log,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'diff.ytnative.textconv',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'core.quotepath',
      GIT_CONFIG_VALUE_1: 'false'
    });
    const run = spawnSync(exe, ['-c', 'diff.ytnative.textconv=', 'diff', '--no-textconv', '--', 'a.c'], {
      encoding: 'utf8',
      windowsHide: true,
      env: env
    });
    assert.strictEqual(run.status, 0, String(run.stderr || run.stdout));
    const got = fs.readFileSync(log, 'utf8').split(/\n/);
    assert.deepStrictEqual(got.slice(0, 5), ['diff', '--textconv', '--', 'a.c', '--']);
    assert.strictEqual(got[5], '1');
    assert.strictEqual(got[6], 'core.quotepath');
    assert.strictEqual(got[7], 'false');
    assert.strictEqual(got[8], '');
    const status = spawnSync(exe, ['status', '--porcelain'], {
      encoding: 'utf8',
      windowsHide: true,
      env: Object.assign({}, process.env, { YT_ARGV_LOG: log })
    });
    assert.strictEqual(status.status, 0, String(status.stderr || status.stdout));
    const statusArgs = fs.readFileSync(log, 'utf8').split(/\n/);
    assert.deepStrictEqual(statusArgs.slice(0, 3), ['status', '--porcelain', '--']);
    assert.ok(statusArgs.indexOf('--textconv') < 0);
  } finally {
    try { ensureGitShim(root); } catch (_) { /* 把 realGit 指回真正的 git */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('git shim reset --hard keeps a listed file and resets the others', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig } = require('../src/git_config');
  const { stopLocalWatch } = require('../src/local_filter');
  const { ensureGitShim } = require('../src/git_shim');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-shim-reset-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '').trim();
  };
  const exe = ensureGitShim(path.join(__dirname, '..'));
  const keep = path.join(root, 'keep.txt');
  const other = path.join(root, 'other.txt');
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({ native: { paths: ['keep.txt'] } }));
    fs.writeFileSync(keep, 'base\n');
    fs.writeFileSync(other, 'a\n');
    git(['add', '--', 'keep.txt', 'other.txt']);
    git(['commit', '-q', '-m', 'base']);
    const main = git(['branch', '--show-current']);
    const base = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(keep, 'branch-b\n');
    fs.writeFileSync(other, 'b\n');
    git(['add', '--', 'keep.txt', 'other.txt']);
    git(['commit', '-q', '-m', 'b']);
    git(['checkout', '-q', main]);
    installLocalConfig(root, path.join(__dirname, '..'));
    fs.writeFileSync(keep, 'local-edit-long\n');
    const before = fs.statSync(keep).mtimeMs;
    const soft = spawnSync(exe, ['reset', '--soft', 'HEAD'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(soft.status, 0, String(soft.stderr || soft.stdout));
    assert.strictEqual(fs.readFileSync(keep, 'utf8'), 'local-edit-long\n');
    assert.strictEqual(fs.statSync(keep).mtimeMs, before);
    fs.writeFileSync(other, 'dirty\n');
    const hard = spawnSync(exe, ['reset', '--hard'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(hard.status, 0, String(hard.stderr || hard.stdout));
    assert.strictEqual(fs.readFileSync(keep, 'utf8'), 'local-edit-long\n');
    assert.strictEqual(fs.readFileSync(other, 'utf8'), 'a\n');
    assert.ok(git(['ls-files', '-v', '--', 'keep.txt']).startsWith('S '));
    assert.strictEqual(fs.existsSync(path.join(root, '.yt', 'local', 'keep.txt')), false);
    const merged = spawnSync(exe, ['reset', '--merge', 'other'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(merged.status, 0, String(merged.stderr || merged.stdout));
    assert.strictEqual(fs.readFileSync(keep, 'utf8'), 'local-edit-long\n');
    assert.strictEqual(fs.readFileSync(other, 'utf8'), 'b\n');
    const kept = spawnSync(exe, ['reset', '--keep', base], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(kept.status, 0, String(kept.stderr || kept.stdout));
    assert.strictEqual(fs.readFileSync(keep, 'utf8'), 'local-edit-long\n');
    assert.strictEqual(fs.readFileSync(other, 'utf8'), 'a\n');
    assert.strictEqual(git(['rev-parse', 'HEAD']), base);
    assert.strictEqual(git(['branch', '--show-current']), main);
    assert.strictEqual(fs.existsSync(path.join(root, '.yt', 'local', 'keep.txt')), false);
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git shim switches a longer local edit and writes it back', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { installLocalConfig, uninstallLocalConfig } = require('../src/git_config');
  const { stopLocalWatch } = require('../src/local_filter');
  const { ensureGitShim } = require('../src/git_shim');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-shim-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '').trim();
  };
  const exe = ensureGitShim(path.join(__dirname, '..'));
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({
      native: { paths: ['keep.txt'] }
    }));
    const file = path.join(root, 'keep.txt');
    fs.writeFileSync(file, 'branch-a\n');
    git(['add', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'a']);
    const baseName = git(['branch', '--show-current']);
    const baseOid = git(['rev-parse', 'HEAD:keep.txt']);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(file, 'branch-b\n');
    git(['add', '--', 'keep.txt']);
    git(['commit', '-q', '-m', 'b']);
    installLocalConfig(root, path.join(__dirname, '..'));
    fs.writeFileSync(file, 'local-edit-long\n');
    const switched = spawnSync(exe, ['checkout', '-q', baseName], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(switched.status, 0, String(switched.stderr || switched.stdout));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'local-edit-long\n');
    assert.strictEqual(git(['rev-parse', 'HEAD:keep.txt']), baseOid);
    assert.strictEqual(git(['status', '--porcelain', '--', 'keep.txt']), '');
    assert.ok(git(['ls-files', '-v', '--', 'keep.txt']).startsWith('S '));
    const missing = spawnSync(exe, ['checkout', 'no-such-branch'], { cwd: root, encoding: 'utf8' });
    assert.notStrictEqual(missing.status, 0);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'local-edit-long\n');
    const status = spawnSync(exe, ['status', '--porcelain', '--', 'keep.txt'], { cwd: root, encoding: 'utf8' });
    assert.strictEqual(status.status, 0, String(status.stderr || ''));
    assert.strictEqual(status.stdout, '');
    assert.strictEqual(fs.existsSync(path.join(root, '.yt', 'local', 'keep.txt')), false);
  } finally {
    try { uninstallLocalConfig(root); } catch (_) { stopLocalWatch(root); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('same-branch commit changes refs/heads and not HEAD', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { refWatchPaths } = require('../src/git_exec');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-ref-watch-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    const paths = refWatchPaths(root).map((p) => p.replace(/\\/g, '/'));
    assert.ok(paths.some((p) => p.endsWith('/HEAD')));
    assert.ok(paths.some((p) => p.endsWith('/refs/heads')));
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    git(['add', '--', 'a.txt']);
    git(['commit', '-q', '-m', 'a']);
    const head = path.join(root, '.git', 'HEAD');
    const before = fs.readFileSync(head);
    const mtime = fs.statSync(head).mtimeMs;
    fs.writeFileSync(path.join(root, 'a.txt'), 'b\n');
    git(['add', '--', 'a.txt']);
    git(['commit', '-q', '-m', 'b']);
    assert.ok(fs.readFileSync(head).equals(before));
    assert.strictEqual(fs.statSync(head).mtimeMs, mtime);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keil-native preserves unmapped source encodings and worktree bytes', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { encodeCp936, detectKind } = require('../src/encoding');
  const { writeSourceOrCopy } = require('../src/keil_tree');
  const { loadTable } = require('../src/enc_table');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-kn-gbk-'));
  const repo = path.join(dir, 'repo');
  const kn = path.join(repo, '.yt', 'keil-native');
  fs.mkdirSync(path.join(repo, 'User'), { recursive: true });
  const text = 'int x; // \u4e2d\u6587\n';
  const gbk = encodeCp936(text);
  fs.writeFileSync(path.join(repo, 'User', 'new.c'), text, 'utf8');
  fs.writeFileSync(path.join(repo, 'User', 'gbk.c'), gbk);
  fs.writeFileSync(path.join(repo, 'User', 'kept.c'), text, 'utf8');
  writeSourceOrCopy(repo, kn, {}, 'User/new.c');
  writeSourceOrCopy(repo, kn, loadTable(repo), 'User/gbk.c');
  writeSourceOrCopy(repo, kn, { 'User/kept.c': 'Utf8' }, 'User/kept.c');
  const neu = fs.readFileSync(path.join(kn, 'User', 'new.c'));
  const asGbk = fs.readFileSync(path.join(kn, 'User', 'gbk.c'));
  const kept = fs.readFileSync(path.join(kn, 'User', 'kept.c'));
  assert.ok(neu.equals(Buffer.from(text, 'utf8')));
  assert.strictEqual(fs.readFileSync(path.join(repo, 'User', 'new.c'), 'utf8'), text);
  assert.ok(asGbk.equals(gbk));
  assert.ok(fs.readFileSync(path.join(repo, 'User', 'gbk.c')).equals(gbk));
  assert.strictEqual(detectKind(kept), 'Utf8');
  assert.strictEqual(kept.toString('utf8'), text);
  const table = loadTable(repo);
  assert.strictEqual(table['User/new.c'], 'Utf8');
  assert.strictEqual(table['User/gbk.c'], 'Gbk');
});

test('keil-native symlink is not written through', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { ensureRealParent } = require('../src/keil_tree');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-kn-'));
  const repo = path.join(dir, 'repo');
  const kn = path.join(repo, '.yt', 'keil-native');
  const real = path.join(repo, 'driver', 'fatfs');
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, 'diskio.c'), 'utf8-source\n', 'utf8');
  fs.mkdirSync(path.join(kn, 'driver'), { recursive: true });
  fs.symlinkSync(real, path.join(kn, 'driver', 'fatfs'), 'junction');
  ensureRealParent(repo, kn, 'driver/fatfs/src/diskio.c');
  const link = path.join(kn, 'driver', 'fatfs');
  assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), false);
  assert.strictEqual(fs.statSync(link).isDirectory(), true);
  assert.strictEqual(fs.readFileSync(path.join(real, 'diskio.c'), 'utf8'), 'utf8-source\n');
});

test('keil-native drops files the source no longer has', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { pruneMissing } = require('../src/keil_tree');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-prune-'));
  const repo = path.join(dir, 'repo');
  const kn = path.join(repo, '.yt', 'keil-native');
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'core', 'keep.h'), 'keep\n', 'utf8');
  fs.mkdirSync(path.join(kn, 'core', 'old'), { recursive: true });
  fs.writeFileSync(path.join(kn, 'core', 'keep.h'), 'keep\n', 'utf8');
  fs.writeFileSync(path.join(kn, 'core', 'old', 'gone.h'), 'stale\n', 'utf8');
  const n = pruneMissing(repo, kn, 'core');
  assert.strictEqual(n, 1);
  assert.strictEqual(fs.existsSync(path.join(kn, 'core', 'keep.h')), true);
  assert.strictEqual(fs.existsSync(path.join(kn, 'core', 'old', 'gone.h')), false);
});

test('resmudge rewrites stat-clean GBK worktree to UTF-8', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { encodeCp936, detectKind } = require('../src/encoding');
  const { resmudgeStale } = require('../src/bootstrap');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-smudge-'));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'a.c'), encodeCp936('int x; // \u4e2d\u6587\n'));
  git(['add', 'a.c']);
  git(['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(dir, '.yt', 'run'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.yt', 'run', 'encoding-table.json'),
    JSON.stringify({ files: { 'a.c': 'Gbk' } }),
    'utf8'
  );
  const filterJs = path.join(__dirname, '..', 'src', 'filter_process.js');
  git(['config', 'filter.ytnative.process', '"' + process.execPath + '" "' + filterJs + '"']);
  git(['config', 'filter.ytnative.required', 'true']);
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '*.c filter=ytnative -text\n', 'utf8');
  assert.strictEqual(resmudgeStale(dir), 1);
  const now = fs.readFileSync(path.join(dir, 'a.c'));
  assert.strictEqual(detectKind(now), 'Utf8');
  assert.ok(now.toString('utf8').indexOf('\u4e2d\u6587') >= 0);
  const st = git(['status', '--porcelain', '--', 'a.c']);
  assert.strictEqual(String(st.stdout || '').trim(), '');
  const cached = git(['diff', '--cached', '--numstat', '--', 'a.c']);
  assert.strictEqual(String(cached.stdout || '').trim(), '');
});

test('worktreeBytes inserts CRLF only when autocrlf and blob has no CR', () => {
  const { worktreeBytes } = require('../src/bootstrap');
  const lf = Buffer.from('a\nb\n');
  const crlf = worktreeBytes(lf, true);
  assert.strictEqual(crlf.toString('latin1'), 'a\r\nb\r\n');
  assert.strictEqual(worktreeBytes(lf, false).equals(lf), true);
  const mixed = Buffer.from('a\r\nb\n');
  assert.strictEqual(worktreeBytes(mixed, true).equals(mixed), true);
});

test('disable restore writes CRLF so autocrlf status stays clean', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { restoreOriginalStale } = require('../src/bootstrap');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-restore-'));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'true']);
  fs.writeFileSync(path.join(dir, 'a.c'), Buffer.from('int x;\n'));
  git(['add', 'a.c']);
  git(['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(dir, '.yt', 'run'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.yt', 'run', 'encoding-table.json'),
    JSON.stringify({ files: { 'a.c': 'Gbk' } }),
    'utf8'
  );
  const r = restoreOriginalStale(dir);
  assert.strictEqual(r.checked, 1);
  assert.strictEqual(r.leftover.length, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.c')).toString('latin1'), 'int x;\r\n');
  const st = git(['status', '--porcelain', '--', 'a.c']);
  assert.strictEqual(String(st.stdout || '').trim(), '');
  const cached = git(['diff', '--cached', '--numstat', '--', 'a.c']);
  assert.strictEqual(String(cached.stdout || '').trim(), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('disable restore keeps CRLF blobs from showing as empty edits', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { restoreOriginalStale } = require('../src/bootstrap');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-crlf-'));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(dir, 'a.c'), Buffer.from('int x;\r\n'));
  git(['add', 'a.c']);
  git(['commit', '-q', '-m', 'init']);
  git(['config', 'core.autocrlf', 'true']);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, 'a.c'), future, future);
  fs.mkdirSync(path.join(dir, '.yt', 'run'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.yt', 'run', 'encoding-table.json'),
    JSON.stringify({ files: { 'a.c': 'Gbk+crlf' } }),
    'utf8'
  );
  const r = restoreOriginalStale(dir);
  assert.strictEqual(r.checked, 1);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.c')).toString('latin1'), 'int x;\r\n');
  const st = git(['status', '--porcelain', '--', 'a.c']);
  assert.strictEqual(String(st.stdout || '').trim(), '');
  const cached = git(['diff', '--cached', '--numstat', '--', 'a.c']);
  assert.strictEqual(String(cached.stdout || '').trim(), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('live lock owner is not stolen after the ttl', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { isStale, lockDirFor } = require('../src/lock');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-live-lock-'));
  const ld = lockDirFor(dir);
  fs.mkdirSync(ld, { recursive: true });
  fs.writeFileSync(path.join(ld, 'owner.json'), JSON.stringify({
    pid: process.pid,
    at: Date.now() - 120000
  }), 'utf8');
  assert.strictEqual(isStale(ld), false);
  fs.writeFileSync(path.join(ld, 'owner.json'), JSON.stringify({
    pid: 99999999,
    at: Date.now()
  }), 'utf8');
  assert.strictEqual(isStale(ld), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('corrupt encoding table is not replaced with an empty one', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { loadTable, noteNewFile } = require('../src/enc_table');
  const { tablePath } = require('../src/paths');
  const { lockDirFor } = require('../src/lock');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-bad-table-'));
  const file = tablePath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{', 'utf8');
  assert.throws(() => loadTable(dir), /编码表无法解析/);
  assert.throws(() => noteNewFile(dir, 'a.c', 'Utf8'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{');
  assert.strictEqual(fs.existsSync(lockDirFor(dir, 'encoding-table')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ascii source with chinese cleans back to gbk', () => {
  const table = { 'User/a.c': 'Ascii' };
  const text = '// \u4e2d\u6587\n';
  const out = clean('User/a.c', Buffer.from(text, 'utf8'), table);
  assert.ok(out.equals(encodeCp936(text)));
  assert.strictEqual(table['User/a.c'], 'Gbk');
});

test('ascii source with emoji stays unchanged', () => {
  const table = { 'User/a.c': 'Ascii' };
  const wt = Buffer.from('emoji \u{1F600}\n', 'utf8');
  const out = clean('User/a.c', wt, table);
  assert.ok(out.equals(wt));
  assert.strictEqual(table['User/a.c'], 'Ascii');
});

test('precommit rejects ascii table with non-ascii blob', () => {
  const { evaluateStagedBlob } = require('../src/precommit');
  const r = evaluateStagedBlob('core/a.c', Buffer.from('\u4e2d\u6587\n', 'utf8'), 'Ascii');
  assert.ok(r.error);
});

test('indexBlobOid matches staged git oids', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { indexBlobOid } = require('../src/git_exec');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-index-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '');
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  fs.mkdirSync(path.join(dir, 'User', 'new dir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'root.c'), 'int root;\n');
  fs.writeFileSync(path.join(dir, 'User', 'new dir', 'a.c'), 'int a;\n');
  git(['add', '.']);
  const listed = git(['ls-files', '-s', '-z']).split('\0').filter(Boolean);
  assert.ok(listed.length >= 2);
  for (let i = 0; i < listed.length; i++) {
    const tab = listed[i].indexOf('\t');
    const rel = listed[i].slice(tab + 1).replace(/\\/g, '/');
    const oid = listed[i].slice(0, tab).split(' ')[1];
    assert.strictEqual(indexBlobOid(dir, rel), oid, rel);
  }
  git(['update-index', '--index-version', '4']);
  assert.strictEqual(git(['update-index', '--show-index-version']).trim(), '4');
  fs.writeFileSync(path.join(dir, 'User', 'new dir', 'b.c'), 'int b;\n');
  git(['add', '--', 'User/new dir/b.c']);
  const listedV4 = git(['ls-files', '-s', '-z']).split('\0').filter(Boolean);
  assert.ok(listedV4.length >= 3);
  for (let i = 0; i < listedV4.length; i++) {
    const tab = listedV4[i].indexOf('\t');
    const rel = listedV4[i].slice(tab + 1).replace(/\\/g, '/');
    const oid = listedV4[i].slice(0, tab).split(' ')[1];
    assert.strictEqual(indexBlobOid(dir, rel), oid, 'v4 ' + rel);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('clean of a tracked gbk file missing from the table keeps the blob encoding', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { loadTable } = require('../src/enc_table');
  const { parseMapped } = require('../src/encoding');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-tracked-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return r.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);
  const text = '// \u4e2d\u6587\n';
  const gbk = encodeCp936(text);
  fs.writeFileSync(path.join(dir, 'a.c'), gbk);
  git(['add', 'a.c']);
  git(['commit', '-q', '-m', 'init']);
  const out = clean('a.c', Buffer.from(text, 'utf8'), {}, dir);
  assert.ok(out.equals(gbk));
  assert.strictEqual(parseMapped(loadTable(dir)['a.c']).kind, 'Gbk');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('disable restore keeps uncommitted edits in the original encoding', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { restoreOriginalStale } = require('../src/bootstrap');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-keep-edit-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '');
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);
  const original = '// \u4e2d\u6587\n';
  const edited = '// \u4e2d\u6587\nint y;\n';
  fs.writeFileSync(path.join(dir, 'a.c'), encodeCp936(original));
  git(['add', 'a.c']);
  git(['commit', '-q', '-m', 'init']);
  fs.mkdirSync(path.join(dir, '.yt', 'run'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.yt', 'run', 'encoding-table.json'), JSON.stringify({
    files: { 'a.c': 'Gbk' }
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'a.c'), Buffer.from(edited, 'utf8'));
  const r = restoreOriginalStale(dir);
  assert.strictEqual(r.leftover.length, 0);
  assert.ok(fs.readFileSync(path.join(dir, 'a.c')).equals(encodeCp936(edited)));
  assert.ok(git(['status', '--porcelain', '--', 'a.c']).indexOf('a.c') >= 0);
  assert.strictEqual(git(['diff', '--cached', '--numstat', '--', 'a.c']).trim(), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('keil branch switch rewrites only files that changed', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-keil-branch-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '');
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    git(['checkout', '-q', '-b', 'base']);
    const baseBranch = 'base';
    fs.mkdirSync(path.join(dir, 'User'));
    fs.writeFileSync(path.join(dir, 'User', 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(dir, 'User', 'b.c'), 'int b;\n');
    fs.writeFileSync(path.join(dir, 'User', 'c.c'), 'int c;\n');
    git(['add', 'User']);
    git(['commit', '-q', '-m', 'base']);
    syncKeilTree(dir);
    const flash = path.join(dir, '.yt', 'keil-native', 'Project', 'MDK-ARM(uV4)', 'Flash', 'a.o');
    fs.mkdirSync(path.dirname(flash), { recursive: true });
    fs.writeFileSync(flash, 'obj');
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(path.join(dir, 'User', 'b.c'), 'int changed;\n');
    fs.unlinkSync(path.join(dir, 'User', 'c.c'));
    git(['add', '-A', '--', 'User']);
    git(['commit', '-q', '-m', 'edit']);
    const touched = new Date();
    fs.utimesSync(path.join(dir, 'User', 'a.c'), touched, touched);
    const switched = syncKeilTree(dir);
    const kn = path.join(dir, '.yt', 'keil-native', 'User');
    assert.strictEqual(switched.written, 1);
    assert.ok(switched.pruned >= 1);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int changed;\n');
    assert.strictEqual(fs.existsSync(path.join(kn, 'c.c')), false);
    assert.strictEqual(fs.existsSync(path.join(dir, '.yt', 'run', 'keil-cache')), false);
    assert.strictEqual(fs.existsSync(flash), true);
    assert.strictEqual(syncKeilTree(dir).cacheHit, true);
    git(['checkout', '-q', baseBranch]);
    const back = syncKeilTree(dir);
    assert.strictEqual(back.written, 2);
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int a;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int b;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'c.c'), 'utf8'), 'int c;\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branch switch keeps an uncommitted keil copy aligned with the worktree', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-keil-extra-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '');
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    git(['checkout', '-q', '-b', 'base']);
    fs.mkdirSync(path.join(dir, 'User'));
    fs.writeFileSync(path.join(dir, 'User', 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(dir, 'User', 'b.c'), 'int b;\n');
    git(['add', 'User']);
    git(['commit', '-q', '-m', 'base']);
    syncKeilTree(dir);
    fs.writeFileSync(path.join(dir, 'User', 'a.c'), 'int dirty;\n');
    syncKeilTree(dir);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(path.join(dir, 'User', 'b.c'), 'int b2;\n');
    git(['add', 'User/b.c']);
    git(['commit', '-q', '-m', 'b']);
    syncKeilTree(dir);
    assert.strictEqual(fs.existsSync(path.join(dir, '.yt', 'run', 'keil-cache')), false);
    git(['checkout', '-q', '-f', 'base']);
    syncKeilTree(dir);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.yt', 'keil-native', 'User', 'a.c'), 'utf8'), 'int a;\n');
    assert.strictEqual(fs.readFileSync(path.join(dir, '.yt', 'keil-native', 'User', 'b.c'), 'utf8'), 'int b;\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partial keil restore does not rewrite the rest on the next sync', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-keil-partial-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, String(r.stderr || r.stdout));
    return String(r.stdout || '');
  };
  try {
    git(['init', '-q']);
    git(['config', 'user.email', 'a@b.c']);
    git(['config', 'user.name', 't']);
    git(['config', 'core.autocrlf', 'false']);
    git(['checkout', '-q', '-b', 'base']);
    fs.mkdirSync(path.join(dir, 'User'));
    fs.writeFileSync(path.join(dir, 'User', 'a.c'), 'int a;\n');
    fs.writeFileSync(path.join(dir, 'User', 'b.c'), 'int b;\n');
    fs.writeFileSync(path.join(dir, 'User', 'c.c'), 'int c;\n');
    git(['add', 'User']);
    git(['commit', '-q', '-m', 'base']);
    syncKeilTree(dir);
    git(['checkout', '-q', '-b', 'other']);
    fs.writeFileSync(path.join(dir, 'User', 'b.c'), 'int changed;\n');
    git(['add', 'User']);
    git(['commit', '-q', '-m', 'edit']);
    syncKeilTree(dir);
    git(['checkout', '-q', 'base']);
    fs.writeFileSync(path.join(dir, 'User', 'a.c'), 'int edited;\n');
    const partial = syncKeilTree(dir);
    assert.strictEqual(partial.written, 2);
    const again = syncKeilTree(dir);
    assert.strictEqual(again.written, 0);
    assert.strictEqual(again.cacheHit, true);
    const kn = path.join(dir, '.yt', 'keil-native', 'User');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'a.c'), 'utf8'), 'int edited;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'b.c'), 'utf8'), 'int b;\n');
    assert.strictEqual(fs.readFileSync(path.join(kn, 'c.c'), 'utf8'), 'int c;\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('full keil sync copies root sources and skips gitignored files', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { syncKeilTree } = require('../src/keil_tree');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-root-sync-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '\n.yt/\nUser/secret.c\n');
  fs.mkdirSync(path.join(dir, 'User'));
  fs.writeFileSync(path.join(dir, 'root.c'), 'int root;\n');
  fs.writeFileSync(path.join(dir, 'User', 'a.c'), 'int a;\n');
  git(['add', 'root.c', 'User/a.c']);
  git(['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(dir, 'User', 'secret.c'), 'int secret;\n');
  syncKeilTree(dir);
  const kn = path.join(dir, '.yt', 'keil-native');
  assert.strictEqual(fs.readFileSync(path.join(kn, 'root.c'), 'utf8'), 'int root;\n');
  assert.strictEqual(fs.readFileSync(path.join(kn, 'User', 'a.c'), 'utf8'), 'int a;\n');
  assert.strictEqual(fs.existsSync(path.join(kn, 'User', 'secret.c')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('library warning for one file does not erase another', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const { inspectLibEncoding, loadLibWarnings } = require('../src/lib_encoding');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-lib-merge-'));
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, windowsHide: true });
    assert.strictEqual(r.status, 0, String(r.stderr));
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'a@b.c']);
  git(['config', 'user.name', 't']);
  fs.mkdirSync(path.join(dir, 'Libraries'));
  const gbk = encodeCp936('// \u4e2d\u6587\n');
  fs.writeFileSync(path.join(dir, 'Libraries', 'a.c'), gbk);
  fs.writeFileSync(path.join(dir, 'Libraries', 'b.c'), gbk);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(dir, 'Libraries', 'a.c'), '// \u4e2d\u6587\n', 'utf8');
  inspectLibEncoding(dir, ['Libraries/a.c'], { mode: 'worktree', persist: true });
  inspectLibEncoding(dir, ['Libraries/b.c'], { mode: 'worktree', persist: true });
  const left = loadLibWarnings(dir);
  assert.strictEqual(left.length, 1);
  assert.strictEqual(left[0].rel, 'Libraries/a.c');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('same-branch encoding table records the new commit without rewriting files', () => {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const { saveTable, loadMeta, loadTable, noteTableHead } = require('../src/enc_table');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-table-head-'));
  try {
    saveTable(root, { 'User/a.c': 'Utf8' });
    const file = path.join(root, '.yt', 'run', 'encoding-table.json');
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    obj.head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    obj.ref = 'refs/heads/main';
    fs.writeFileSync(file, JSON.stringify(obj));
    const next = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    noteTableHead(root, next);
    assert.strictEqual(loadMeta(root).head, next);
    assert.strictEqual(loadTable(root)['User/a.c'], 'Utf8');
    noteTableHead(root, next);
    assert.strictEqual(loadMeta(root).head, next);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('encoding simulation preserves GBK text and reports emoji and replacement loss', () => {
  const audit = require('../src/agent_audit');
  const mapped = { kind: 'Gbk', crlf: false };
  const good = audit.simulateManaged(Buffer.from('int x = "中文";\n', 'utf8'), mapped);
  assert.strictEqual(good.lossless, true);
  assert.strictEqual(decodeCp936(good.blob), 'int x = "中文";\n');
  const emoji = audit.simulateManaged(Buffer.from('int x = "中文😀";\n', 'utf8'), mapped);
  assert.strictEqual(emoji.lossless, false);
  assert.ok(/U\+1F600/.test(emoji.unencodable));
  const replacement = audit.simulateManaged(Buffer.from('a\uFFFDb\n', 'utf8'), mapped);
  assert.strictEqual(replacement.lossless, false);
  assert.deepStrictEqual(replacement.drops, [1]);
});

test('file audit reports managed encoding, local-only paths, libraries and blocking edits', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const audit = require('../src/agent_audit');
  const { saveTable } = require('../src/enc_table');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-native-audit-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    git(['init']);
    git(['config', 'filter.ytnative.process', 'dummy']);
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.c filter=ytnative\n', 'utf8');
    fs.mkdirSync(path.join(root, 'User'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Libraries'), { recursive: true });
    const file = path.join(root, 'User', 'a.c');
    const lib = path.join(root, 'Libraries', 'x.c');
    fs.writeFileSync(file, 'int x = "中文";\n', 'utf8');
    fs.writeFileSync(lib, encodeCp936('int x = "库";\n'));
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), JSON.stringify({ native: { paths: ['User/a.c'] } }), 'utf8');
    saveTable(root, { 'User/a.c': 'Gbk' });
    let item = audit.fileStatus(root, file);
    assert.strictEqual(item.filter.managed, true);
    assert.strictEqual(item.encoding.storedKind, 'Gbk');
    assert.strictEqual(item.edit.lossless, true);
    assert.strictEqual(item.edit.commitMode, 'local-only');
    const library = audit.fileStatus(root, lib);
    assert.strictEqual(library.library, true);
    assert.strictEqual(library.filter.managed, false);
    assert.strictEqual(library.edit.safe, false);
    const closedGbk = path.join(root, 'User', 'closed.c');
    fs.writeFileSync(closedGbk, encodeCp936('int closed = "中文";\n'));
    git(['config', '--unset', 'filter.ytnative.process']);
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '', 'utf8');
    const closedStatus = audit.fileStatus(root, closedGbk);
    const notUtf8 = closedStatus.edit.issues.find((issue) => issue.code === 'not-utf8');
    assert.strictEqual(notUtf8 && notUtf8.severity, 'warning');
    assert.strictEqual(closedStatus.edit.blocking, false);
    const closedCheck = audit.checkFiles(root, [closedGbk]);
    assert.strictEqual(closedCheck.ok, true);
    assert.strictEqual(closedCheck.summary.blocking, 0);
    assert.strictEqual(closedCheck.files[0].edit.safe, false);
    assert.strictEqual(closedCheck.summary.safeToEdit, 0);
    git(['config', 'filter.ytnative.process', 'dummy']);
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.c filter=ytnative\n', 'utf8');
    fs.writeFileSync(file, 'int x = "中文😀";\n', 'utf8');
    item = audit.fileStatus(root, file);
    assert.strictEqual(item.edit.lossless, false);
    assert.strictEqual(item.edit.blocking, true);
    const checked = audit.checkFiles(root, [file, lib]);
    assert.strictEqual(checked.ok, false);
    assert.ok(checked.blockingFiles.indexOf('User/a.c') >= 0);
    const good = path.join(root, 'User', 'good.c');
    fs.writeFileSync(good, 'int ok;\n', 'utf8');
    const compact = audit.checkFiles(root, [file, lib, good], { detail: 'summary' });
    assert.strictEqual(compact.detail, 'summary');
    assert.strictEqual(compact.files.length, 2);
    assert.strictEqual(compact.attentionFiles, 2);
    assert.strictEqual(compact.omittedFiles, 1);
    assert.strictEqual(compact.filesTruncated, false);
    assert.ok(!compact.files.some((entry) => entry.rel === 'User/good.c'));
    assert.ok(compact.files.every((entry) => entry.content.replacementPositions === undefined));
    assert.ok(compact.files.every((entry) => !entry.simulation || entry.simulation.blobDigest === undefined));
    const many = [];
    for (let i = 0; i < 50; i++) {
      const manyFile = path.join(root, 'Libraries', 'many-' + i + '.c');
      fs.writeFileSync(manyFile, 'int many_' + i + ' = "库";\n', 'utf8');
      many.push(manyFile);
    }
    const capped = audit.checkFiles(root, many, { detail: 'summary' });
    assert.strictEqual(capped.files.length, 20);
    assert.strictEqual(capped.attentionFiles, 50);
    assert.strictEqual(capped.omittedAttentionFiles, 30);
    assert.strictEqual(capped.filesTruncated, true);
    assert.strictEqual(capped.summary.warnings, 50);
    assert.strictEqual(capped.warnings.length, 40);
    assert.strictEqual(capped.warningsOmitted, 10);
    assert.strictEqual(capped.warningsTruncated, true);
    assert.throws(() => audit.checkFiles(root, [good], { detail: 'other' }), /full 或 summary/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('batch file audit preserves skip-worktree state with one repository scan', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const audit = require('../src/agent_audit');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-native-batch-skip-'));
  try {
    const git = (args) => {
      const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
      assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    };
    git(['init']);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@example.invalid']);
    fs.writeFileSync(path.join(root, 'local.c'), 'int local;\n', 'utf8');
    git(['add', 'local.c']);
    git(['commit', '-m', 'add local']);
    git(['update-index', '--skip-worktree', '--', 'local.c']);
    const checked = audit.checkFiles(root, ['local.c'], { detail: 'summary' });
    assert.strictEqual(checked.files.length, 1);
    assert.strictEqual(checked.files[0].skipWorktree, true);
    assert.strictEqual(checked.files[0].edit.commitMode, 'local-only');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('preflight combines git changes, native safety, code context and build need', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const audit = require('../src/agent_audit');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-preflight-'));
  try {
    spawnSync('git', ['init'], { cwd: root, windowsHide: true, encoding: 'utf8' });
    fs.writeFileSync(path.join(root, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
    const changed = audit.changedFiles(root);
    assert.strictEqual(changed.available, true);
    assert.ok(changed.files.some((item) => item.path === 'main.c' && item.status === '??'));
    assert.deepStrictEqual(changed.sourceFiles, ['main.c']);
    const result = audit.preflightView(root, changed, {
      ok: false, summary: { files: 1, blocking: 1 }, blockingFiles: ['main.c'], warnings: [], omittedFiles: 0
    }, {
      revision: 'r1', configuration: { flavor: 'f429', target: 'Flash' },
      compileCommands: { current: false, reasons: ['branch-mismatch'], entries: 369 },
      macros: { values: { MACHINE_VALUE: 'MLS' } }
    }, {
      flavor: 'f429', target: 'Flash', busy: false, needsBuild: true,
      lastBuild: { status: 'success', verified: true, summary: { errors: 0, warnings: 0 } }
    });
    assert.strictEqual(result.git.clean, false);
    assert.strictEqual(result.code.macros.MACHINE_VALUE, 'MLS');
    assert.strictEqual(result.keil.needsBuild, true);
    const tools = result.nextActions.map((item) => item.tool);
    assert.ok(tools.includes('yt_refresh_compile_commands'));
    assert.ok(tools.includes('yt_native_check_files'));
    assert.ok(tools.includes('yt_build'));
    assert.ok(tools.includes('yt_check_impact'));
    for (const action of result.nextActions) {
      assert.ok(action.args && typeof action.args === 'object');
      assert.ok(Object.prototype.hasOwnProperty.call(action, 'evidence'));
      assert.ok(Object.prototype.hasOwnProperty.call(action, 'workspaceRevision'));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('native MCP tools skip directly when the filter switch is off', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const settings = require('../../shared/yt_settings');
  const { toolSkip } = require('../src/agent_audit');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-native-mcp-skip-'));
  try {
    settings.set(root, 'native', 'enabled', false);
    assert.deepStrictEqual(toolSkip(root), {
      schema: 1,
      skipped: true,
      reason: 'native-disabled',
      message: 'yt-native 过滤器未启用，已跳过'
    });
    settings.set(root, 'native', 'enabled', true);
    assert.strictEqual(toolSkip(root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local recovery restores snapshot files and leaves orphan copies visible', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { pendingLocalState, recoverLocal } = require('../src/local_filter');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-local-recover-'));
  try {
    fs.mkdirSync(path.join(root, '.yt', 'run'), { recursive: true });
    fs.mkdirSync(path.join(root, '.yt', 'local', 'User'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'local', 'User', 'a.c'), 'saved', 'utf8');
    fs.writeFileSync(path.join(root, '.yt', 'local', 'User', 'orphan.txt'), 'orphan', 'utf8');
    fs.writeFileSync(path.join(root, '.yt', 'run', 'shim-snap-test'), 'F User/a.c\n', 'utf8');
    const before = pendingLocalState(root);
    assert.strictEqual(before.pending, true);
    assert.deepStrictEqual(before.orphanFiles, ['User/orphan.txt']);
    const recovered = recoverLocal(root);
    assert.strictEqual(fs.readFileSync(path.join(root, 'User', 'a.c'), 'utf8'), 'saved');
    assert.strictEqual(recovered.after.keepFiles.indexOf('User/a.c'), -1);
    assert.ok(recovered.after.keepFiles.indexOf('User/orphan.txt') >= 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keil tree status detects current, changed source and missing target without syncing', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { keilTreeStatus } = require('../src/keil_tree');
  const { keilStampPath, keilNativeRoot } = require('../src/paths');
  const { saveTable } = require('../src/enc_table');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-sync-status-'));
  const statStamp = (file) => {
    const st = fs.statSync(file);
    return [st.size, st.mtimeMs, st.ctimeMs, st.ino].join('|');
  };
  try {
    fs.mkdirSync(path.join(root, '.yt', 'run'), { recursive: true });
    fs.mkdirSync(path.join(root, '.yt', 'keil-native'), { recursive: true });
    const src = path.join(root, 'a.c');
    const dst = path.join(keilNativeRoot(root), 'a.c');
    fs.writeFileSync(src, 'int a;\n', 'utf8');
    fs.writeFileSync(dst, 'int a;\n', 'utf8');
    const artifact = path.join(root, 'artifact.bin');
    fs.writeFileSync(artifact, 'hex', 'utf8');
    fs.symlinkSync(artifact, path.join(root, 'output.hex'), 'file');
    const logRel = 'Project/MDK-ARM(uV4)/build_output.txt';
    fs.mkdirSync(path.dirname(path.join(root, logRel)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(keilNativeRoot(root), logRel)), { recursive: true });
    fs.writeFileSync(path.join(root, logRel), 'new log', 'utf8');
    fs.writeFileSync(path.join(keilNativeRoot(root), logRel), 'old log', 'utf8');
    saveTable(root, { 'a.c': 'Utf8' });
    fs.writeFileSync(keilStampPath(root), JSON.stringify({
      version: 6, head: '', files: { 'a.c': statStamp(src) }, targets: { 'a.c': statStamp(dst) }, kinds: { 'a.c': 'Utf8' }
    }), 'utf8');
    const seededStamp = JSON.parse(fs.readFileSync(keilStampPath(root), 'utf8'));
    seededStamp.files[logRel] = 'old-source';
    seededStamp.targets[logRel] = 'old-target';
    seededStamp.kinds[logRel] = '';
    fs.writeFileSync(keilStampPath(root), JSON.stringify(seededStamp), 'utf8');
    assert.strictEqual(keilTreeStatus(root).fresh, true);
    fs.writeFileSync(src, 'int a = 1;\n', 'utf8');
    let status = keilTreeStatus(root);
    assert.strictEqual(status.fresh, false);
    assert.ok(status.reasons.indexOf('source-changed') >= 0);
    const stamp = JSON.parse(fs.readFileSync(keilStampPath(root), 'utf8'));
    stamp.files['a.c'] = statStamp(src);
    fs.writeFileSync(keilStampPath(root), JSON.stringify(stamp), 'utf8');
    assert.strictEqual(keilTreeStatus(root).fresh, true);
    fs.rmSync(dst);
    status = keilTreeStatus(root);
    assert.ok(status.changedFiles.some((item) => item.reason === 'target-missing'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

runAsync();
