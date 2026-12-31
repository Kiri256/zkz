'use strict';

const assert = require('assert');
const { evalPpExpr, evalPpExprResult, parseCInt } = require('../src/pp_expr');

let failed = 0;
const asyncTests = [];
function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      asyncTests.push(Promise.resolve(result).then(() => {
        console.log('ok  ' + name);
      }, (e) => {
        failed += 1;
        console.log('FAIL ' + name);
        console.log('  ' + (e && e.stack ? e.stack : e));
      }));
    } else {
      console.log('ok  ' + name);
    }
  } catch (e) {
    failed += 1;
    console.log('FAIL ' + name);
    console.log('  ' + (e && e.stack ? e.stack : e));
  }
}

test('parseCInt hex octal decimal', () => {
  assert.strictEqual(parseCInt('0x10'), 16);
  assert.strictEqual(parseCInt('0x1Fu'), 31);
  assert.strictEqual(parseCInt('010'), 8);
  assert.strictEqual(parseCInt('10'), 10);
});

test('hex compare VER >= 0x10', () => {
  assert.strictEqual(evalPpExpr('VER >= 0x10', { VER: '16' }), true);
  assert.strictEqual(evalPpExpr('VER >= 0x10', { VER: '15' }), false);
});

test('bitwise FLAGS & 0x2', () => {
  assert.strictEqual(evalPpExpr('(FLAGS & 0x2)', { FLAGS: '2' }), true);
  assert.strictEqual(evalPpExpr('(FLAGS & 0x2)', { FLAGS: '1' }), false);
  assert.strictEqual(evalPpExpr('FLAGS | 0x4', { FLAGS: '1' }), true);
  assert.strictEqual(evalPpExpr('FLAGS ^ 0x2', { FLAGS: '2' }), false);
});

test('shift and not', () => {
  assert.strictEqual(evalPpExpr('1 << 3', {}), true);
  assert.strictEqual(evalPpExpr('(1 << 3) == 8', {}), true);
  assert.strictEqual(evalPpExpr('~0', {}), true);
  assert.strictEqual(evalPpExpr('(1 << 31) > 0', {}), true);
  assert.strictEqual(evalPpExpr('(1 << 40) == 256', {}), false);
  assert.strictEqual(evalPpExpr('(1 << 40) == 1099511627776', {}), true);
});

test('ternary A ? B : C', () => {
  assert.strictEqual(evalPpExpr('A ? B : C', { A: '1', B: '1', C: '0' }), true);
  assert.strictEqual(evalPpExpr('A ? B : C', { A: '0', B: '1', C: '0' }), false);
  assert.strictEqual(evalPpExpr('A ? 0 : 1', { A: '1' }), false);
});

test('logical or and and skip the dead side', () => {
  assert.strictEqual(evalPpExpr('1 || 0', {}), true);
  assert.strictEqual(evalPpExpr('0 || 1', {}), true);
  assert.strictEqual(evalPpExpr('0 || 0', {}), false);
  assert.strictEqual(evalPpExpr('0 && 1', {}), false);
  assert.strictEqual(evalPpExpr('1 && 0', {}), false);
  assert.strictEqual(evalPpExpr('(0 && 1) || 1', {}), true);
  assert.strictEqual(evalPpExpr('MLS_610 || MLS_510', { MLS_610: '1', MLS_510: '0' }), true);
  assert.strictEqual(evalPpExpr('A || B', { A: '0', B: '0' }), false);
  assert.strictEqual(evalPpExprResult("0 && (FLAGS == 'x')", { FLAGS: '1' }).ok, true);
  assert.strictEqual(evalPpExpr("0 && (FLAGS == 'x')", { FLAGS: '1' }), false);
  assert.strictEqual(evalPpExpr("1 || (FLAGS == 'x')", { FLAGS: '1' }), true);
  assert.strictEqual(evalPpExpr("0 ? (FLAGS == 'x') : 1", { FLAGS: '1' }), true);
  assert.strictEqual(evalPpExpr("1 ? 1 : (FLAGS == 'x')", { FLAGS: '1' }), true);
  assert.strictEqual(evalPpExpr('0 && (1 << 80)', {}), false);
  assert.strictEqual(evalPpExpr('1 || (1 << 80)', {}), true);
  assert.strictEqual(evalPpExprResult("1 && (FLAGS == 'x')", { FLAGS: '1' }).ok, false);
});

test('existing equality and defined', () => {
  assert.strictEqual(evalPpExpr('GROUP_MACHINE == GROUP_MACHINE_COMSTOM_9001', {
    GROUP_MACHINE: 'GROUP_MACHINE_COMSTOM_9001',
    GROUP_MACHINE_COMSTOM_9001: '9001'
  }), true);
  assert.strictEqual(evalPpExpr('defined(FOO) && FOO', { FOO: '1' }), true);
  assert.strictEqual(evalPpExpr('defined(BAR)', {}), false);
});

test('unsupported syntax is false not a partial value', () => {
  assert.strictEqual(evalPpExpr("FLAGS == 'x'", { FLAGS: '1' }), false);
});

test('loadMacroTable reuses disk cache until mtime changes', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { loadMacroTable, invalidateMacroTable } = require('../src/macros');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-mac-'));
  const ver = path.join(dir, 'core', 'yt_version.h');
  try {
    fs.mkdirSync(path.dirname(ver), { recursive: true });
    fs.writeFileSync(ver, '#define MACHINE_VALUE 0\n#define MDJ 0\n', 'utf8');
    invalidateMacroTable();
    const a = loadMacroTable({ workspaceRoot: dir, filePath: ver });
    const b = loadMacroTable({ workspaceRoot: dir, filePath: ver });
    assert.strictEqual(a, b);
    assert.strictEqual(a.macros.MACHINE_VALUE, '0');
    fs.writeFileSync(ver, '#define MACHINE_VALUE 1\n#define MLS 1\n', 'utf8');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(ver, later, later);
    const c = loadMacroTable({ workspaceRoot: dir, filePath: ver });
    assert.notStrictEqual(c, a);
    assert.strictEqual(c.macros.MACHINE_VALUE, '1');
    assert.strictEqual(c.macros.MLS, '1');
    assert.strictEqual(fs.existsSync(path.join(dir, '.yt', 'run', 'macro-table.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('yt_version.h is discovered dynamically when its directory moves', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { findYtVersion, isYtVersionPath, invalidateMacroTable, loadMacroTable } = require('../src/macros');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-version-move-'));
  const first = path.join(root, 'product_config', 'include', 'yt_version.h');
  const ignored = path.join(root, '.yt', 'keil-native', 'yt_version.h');
  const moved = path.join(root, 'firmware', 'common', 'yt_version.h');
  try {
    fs.mkdirSync(path.dirname(first), { recursive: true });
    fs.mkdirSync(path.dirname(ignored), { recursive: true });
    fs.writeFileSync(first, '#define MACHINE_VALUE 11\n', 'utf8');
    fs.writeFileSync(ignored, '#define MACHINE_VALUE 99\n', 'utf8');
    invalidateMacroTable();
    assert.strictEqual(findYtVersion(root), first);
    const initial = loadMacroTable({ workspaceRoot: root });
    assert.strictEqual(initial.filePath, first);
    assert.strictEqual(initial.macros.MACHINE_VALUE, '11');
    assert.strictEqual(isYtVersionPath(root, first), true);
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.renameSync(first, moved);
    fs.writeFileSync(moved, '#define MACHINE_VALUE 22\n', 'utf8');
    assert.strictEqual(findYtVersion(root), moved);
    const next = loadMacroTable({ workspaceRoot: root });
    assert.strictEqual(next.filePath, moved);
    assert.strictEqual(next.macros.MACHINE_VALUE, '22');
    assert.strictEqual(isYtVersionPath(root, moved), true);
    assert.strictEqual(isYtVersionPath(root, path.join(os.tmpdir(), 'outside', 'yt_version.h')), false);
  } finally {
    invalidateMacroTable();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('uvproj target becomes compile_commands', () => {
  const path = require('path');
  const { buildCompileCommands } = require('../src/compile_commands');
  const mdk = path.join('E:', 'proj', 'Project', 'MDK-ARM(uV4)');
  const xml = [
    '<Project><Targets>',
    '<Target><TargetName>Other</TargetName><TargetOption><Cads><VariousControls>',
    '<Define>NOPE</Define><IncludePath>.\\nope</IncludePath>',
    '</VariousControls></Cads></TargetOption><Groups><Group><Files>',
    '<File><FileType>1</FileType><FilePath>..\\nope.c</FilePath></File>',
    '</Files></Group></Groups></Target>',
    '<Target><TargetName>Flash</TargetName><TargetOption>',
    '<DebugOption><Target><UseTarget>1</UseTarget></Target></DebugOption>',
    '<Cads><VariousControls>',
    '<Define>FOO,BAR=1</Define><Undefine>OLD</Undefine>',
    '<IncludePath>..\\..\\inc;..\\..\\lib</IncludePath>',
    '</VariousControls></Cads></TargetOption><Groups><Group><Files>',
    '<File><FileName>main.c</FileName><FileType>1</FileType><FilePath>..\\..\\app\\main.c</FilePath></File>',
    '<File><FileName>skip.s</FileName><FileType>2</FileType><FilePath>..\\..\\app\\skip.s</FilePath></File>',
    '<File><FileName>off.c</FileName><FileType>1</FileType><FilePath>..\\..\\app\\off.c</FilePath>',
    '<FileOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty></FileOption></File>',
    '<File><FileName>note.h</FileName><FileType>5</FileType><FilePath>..\\..\\app\\note.h</FilePath></File>',
    '</Files></Group></Groups></Target>',
    '</Targets></Project>'
  ].join('');
  const built = buildCompileCommands(xml, mdk, 'Flash');
  assert.strictEqual(built.target, 'Flash');
  assert.strictEqual(built.entries.length, 1);
  const e = built.entries[0];
  assert.strictEqual(e.file, 'E:\\proj\\app\\main.c');
  assert.strictEqual(e.directory, 'E:\\proj\\Project\\MDK-ARM(uV4)');
  assert.deepStrictEqual(e.arguments, [
    'clang',
    '-IE:\\proj\\inc',
    '-IE:\\proj\\lib',
    '-UOLD',
    '-DFOO',
    '-DBAR=1'
  ]);
});

test('ARMCC target arguments use the accepted FPv5-D16 spelling', () => {
  const path = require('path');
  const { buildCompileCommands } = require('../src/compile_commands');
  const mdk = path.resolve('m7-project');
  const xml = '<Project><Targets><Target><TargetName>Flash</TargetName>' +
    '<pCCUsed>5060750::V5.06 update 6::ARMCC</pCCUsed><uAC6>0</uAC6>' +
    '<TargetOption><TargetArmAds><ArmAdsMisc><AdsCpuType>"Cortex-M7"</AdsCpuType>' +
    '<RvdsVP>3</RvdsVP></ArmAdsMisc></TargetArmAds></TargetOption><Groups><Group><Files>' +
    '<File><FileType>1</FileType><FilePath>main.c</FilePath></File>' +
    '</Files></Group></Groups></Target></Targets></Project>';
  const built = buildCompileCommands(xml, mdk, 'Flash');
  const args = built.details[0].armccArguments;
  assert.ok(args.includes('--fpu=fpv5_d16'));
  assert.ok(!args.includes('--fpu=fpv5-d16'));
});

test('Keil misc controls keep mapped flags and report unsupported options', () => {
  const path = require('path');
  const { buildCompileCommands } = require('../src/compile_commands');
  const mdk = path.resolve('misc-project');
  const xml = '<Project><Targets><Target><TargetName>Flash</TargetName><uAC6>0</uAC6>' +
    '<TargetOption><TargetArmAds><Cads><uC99>1</uC99><uGnu>1</uGnu><VariousControls>' +
    '<MiscControls>-DMISC=1 --preinclude=pre.h --diag_suppress=1 -Iextra --cpu Cortex-M4</MiscControls>' +
    '<Define>BASE=1</Define><Undefine>OLD</Undefine><IncludePath>.\.inc</IncludePath>' +
    '</VariousControls></Cads></TargetArmAds></TargetOption><Groups><Group><Files><File><FileType>1</FileType>' +
    '<FilePath>main.c</FilePath><FileOption><FileArmAds><Cads><VariousControls>' +
    '<MiscControls></MiscControls><Define>FILE_DEF=2</Define><Undefine></Undefine><IncludePath></IncludePath>' +
    '</VariousControls></Cads></FileArmAds></FileOption></File></Files></Group></Groups></Target></Targets></Project>';
  const built = buildCompileCommands(xml, mdk, 'Flash');
  assert.ok(built.targetFlags.defines.includes('MISC=1'));
  assert.ok(built.targetFlags.preincludes[0].endsWith('pre.h'));
  assert.ok(built.targetFlags.includes.some((p) => p.endsWith('extra')));
  assert.ok(built.targetFlags.standard.includes('-std=gnu99'));
  assert.ok(built.ignored.some((x) => x.option === '--diag_suppress=1'));
  assert.ok(built.unsupported.some((x) => x.option === '--cpu'));
  assert.ok(built.unsupported.some((x) => /ARMCC/.test(x.option)));
  assert.ok(built.details[0].fileFlags.defines.includes('FILE_DEF=2'));
  const args = built.entries[0].arguments;
  assert.ok(args.includes('-DMISC=1'));
  assert.ok(args.includes('-DFILE_DEF=2'));
  assert.ok(args.includes('-std=gnu99'));
  assert.ok(args.includes('-include'));
});

test('compile_commands walks nested groups and appends file defines', () => {
  const path = require('path');
  const { buildCompileCommands } = require('../src/compile_commands');
  const mdk = path.join('E:', 'proj', 'MDK');
  const xml = [
    '<Project><Targets><Target><TargetName>Flash</TargetName>',
    '<TargetOption><Cads><VariousControls>',
    '<Define>BASE</Define><IncludePath>..\\inc</IncludePath>',
    '</VariousControls></Cads></TargetOption>',
    '<Groups><Group><GroupName>app</GroupName><Files>',
    '<File><FileType>1</FileType><FilePath>top.c</FilePath></File>',
    '</Files><Groups><Group><GroupName>sub</GroupName><Files>',
    '<File><FileType>1</FileType><FilePath>nested.c</FilePath>',
    '<FileOption><FileArmAds><Cads><VariousControls>',
    '<Define>FILE_ONLY=1</Define><Undefine>OLDFILE</Undefine>',
    '<IncludePath>..\\fileinc</IncludePath>',
    '</VariousControls></Cads></FileArmAds></FileOption></File>',
    '<File><FileType>1</FileType><FilePath>off.c</FilePath>',
    '<FileOption><CommonProperty><IncludeInBuild>0</IncludeInBuild></CommonProperty></FileOption></File>',
    '</Files></Group></Groups></Group></Groups></Target></Targets></Project>'
  ].join('');
  const built = buildCompileCommands(xml, mdk, 'Flash');
  assert.strictEqual(built.entries.length, 2);
  assert.strictEqual(built.entries[0].file, 'E:\\proj\\MDK\\top.c');
  assert.deepStrictEqual(built.entries[0].arguments, ['clang', '-IE:\\proj\\inc', '-DBASE']);
  assert.strictEqual(built.entries[1].file, 'E:\\proj\\MDK\\nested.c');
  assert.deepStrictEqual(built.entries[1].arguments, [
    'clang',
    '-IE:\\proj\\inc',
    '-DBASE',
    '-IE:\\proj\\fileinc',
    '-UOLDFILE',
    '-DFILE_ONLY=1'
  ]);
});

test('Keil XML supports attributes, comments, CDATA, numeric entities and nested targets', () => {
  const { buildCompileCommands } = require('../src/compile_commands');
  const xml = '<Project><Targets><Target id="flash"><TargetName>Fl&#97;sh</TargetName>' +
    '<TargetOption><DebugOption><Target><TargetName>Debug</TargetName></Target></DebugOption>' +
    '<TargetArmAds><Cads><VariousControls><Define><![CDATA[VALUE=1,FLAG]]></Define>' +
    '<IncludePath/></VariousControls></Cads></TargetArmAds></TargetOption>' +
    '<Groups><Group><Files><!-- <File><FileType>1</FileType><FilePath>fake.c</FilePath></File> -->' +
    '<File id="main"><FileType>1</FileType><FilePath>main&#46;c</FilePath></File>' +
    '</Files></Group></Groups></Target></Targets></Project>';
  const result = buildCompileCommands(xml, 'C:\\project', 'Flash');
  assert.strictEqual(result.entries.length, 1);
  assert.strictEqual(result.entries[0].file, 'C:\\project\\main.c');
  assert.deepStrictEqual(result.entries[0].arguments, ['clang', '-DVALUE=1', '-DFLAG']);
  assert.throws(() => buildCompileCommands(xml.replace('</Files>', '</Broken>'), 'C:\\project', 'Flash'),
    (err) => err.code === 'YT_INVALID_XML');
  assert.throws(() => buildCompileCommands(xml, 'C:\\project', 'Debug'),
    (err) => err.code === 'YT_NO_TARGET');
});

test('compile_commands reparses and skips identical writes', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { spawnSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cc-cache-'));
  const script = async function () {
    const assert = require('assert');
    const fs = require('fs');
    const path = require('path');
    const root = process.argv[1];
    const modulePath = process.argv[2];
    const cc = require(modulePath);
    const mdk = path.join(root, 'Project', 'MDK-ARM(uV4)');
    fs.mkdirSync(mdk, { recursive: true });
    fs.mkdirSync(path.join(root, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(root, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    const project = path.join(mdk, 'b_01.uvproj');
    const xml = '<Project><Targets><Target><TargetName>Flash</TargetName><Groups><Group><Files><File><FileType>1</FileType><FilePath>../../User/main.c</FilePath></File></Files></Group></Groups></Target></Targets></Project>';
    fs.writeFileSync(project, xml);
    const cachePath = path.join(root, '.yt', 'run', 'compile-commands-cache.json');
    await cc.refreshCompileCommands(root, { force: true });
    const saved = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.strictEqual(saved.version, 2);
    assert.strictEqual(saved.entries.length, 1);
    assert.strictEqual(saved.entries[0].target, 'Flash');
    const slot = JSON.parse(fs.readFileSync(path.join(root, '.yt', 'run', 'compile-commands-cache', saved.entries[0].key + '.json'), 'utf8'));
    assert.strictEqual(JSON.parse(slot.text)[0].file, path.join(root, 'User', 'main.c'));
    const originalWrite = fs.writeFileSync;
    let outputWrites = 0;
    fs.writeFileSync = function (p, ...args) {
      if (path.basename(p) === 'compile_commands.json') outputWrites++;
      return originalWrite.call(this, p, ...args);
    };
    await cc.refreshCompileCommands(root, { force: true });
    fs.writeFileSync = originalWrite;
    assert.strictEqual(outputWrites, 0);
    const persisted = fs.readFileSync(cachePath, 'utf8');
    delete require.cache[require.resolve(modulePath)];
    const reloaded = require(modulePath);
    await reloaded.refreshCompileCommands(root, { force: true });
    assert.strictEqual(fs.readFileSync(cachePath, 'utf8'), persisted);
    const output = path.join(root, 'compile_commands.json');
    fs.writeFileSync(output, 'corrupted');
    await cc.refreshCompileCommands(root, { force: true });
    assert.strictEqual(JSON.parse(fs.readFileSync(output))[0].file, path.join(root, 'User', 'main.c'));
    fs.unlinkSync(output);
    await cc.refreshCompileCommands(root, { force: true });
    assert.ok(fs.existsSync(output));
    const moved = path.join(root, 'moved');
    const movedMdk = path.join(moved, 'Project', 'MDK-ARM(uV4)');
    fs.mkdirSync(movedMdk, { recursive: true });
    fs.mkdirSync(path.join(moved, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(moved, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(path.join(movedMdk, 'b_01.uvproj'), xml);
    await cc.refreshCompileCommands(moved, { force: true });
    let entries = JSON.parse(fs.readFileSync(path.join(moved, 'compile_commands.json')));
    assert.strictEqual(entries[0].directory, movedMdk);
    assert.strictEqual(entries[0].file, path.join(moved, 'User', 'main.c'));
    const empty = path.join(root, 'empty-proj');
    fs.mkdirSync(empty);
    let missing = null;
    try { await cc.refreshCompileCommands(empty, { force: true }); }
    catch (e) { missing = e; }
    assert.ok(missing && missing.code === 'YT_NO_PROJECT');
    fs.writeFileSync(project, xml.replace('main.c', 'changed.c'));
    const changed = await cc.refreshCompileCommands(root, { force: true });
    assert.strictEqual(changed.memoryHit, false);
    entries = JSON.parse(fs.readFileSync(path.join(root, 'compile_commands.json')));
    assert.strictEqual(entries[0].file, path.join(root, 'User', 'changed.c'));
    fs.writeFileSync(project, xml);
    const restored = await cc.refreshCompileCommands(root, { force: true });
    assert.strictEqual(restored.cacheHit, true);
    assert.strictEqual(restored.memoryHit, true);
    delete require.cache[require.resolve(modulePath)];
    const diskReload = require(modulePath);
    const fromDisk = await diskReload.refreshCompileCommands(root, { force: true });
    assert.strictEqual(fromDisk.cacheHit, true);
    assert.strictEqual(fromDisk.memoryHit, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')).entries.length, 2);
  };
  try {
    const r = spawnSync(process.execPath, ['-e', '(' + script.toString() + ')().catch(e => { console.error(e); process.exitCode = 1; })', root, require.resolve('../src/compile_commands')], { windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function installVscodeStub() {
  const Module = require('module');
  if (Module._load && Module._load.__ytStub) return;
  const origLoad = Module._load;
  const stub = function (request, parent, isMain) {
    if (request === 'vscode') {
      return stub.__ytVscode || (stub.__ytVscode = {
        window: {
          createOutputChannel() {
            return { appendLine() { }, show() { }, dispose() { } };
          }
        },
        workspace: {
          workspaceFolders: [],
          getConfiguration: () => ({ get: (_k, d) => d })
        },
        commands: { getCommands: async () => [], executeCommand: async () => undefined },
        ProgressLocation: { Notification: 1 }
      });
    }
    return origLoad.apply(this, arguments);
  };
  stub.__ytStub = true;
  Module._load = stub;
}

test('collectPpBranches if ifdef ifndef elif else nested unknown', () => {
  installVscodeStub();
  const { collectPpBranches } = require('../src/ifdef_fold');
  const brief = (text, macros) => collectPpBranches(text, macros).map((b) => ({
    kind: b.kind,
    start: b.startLine,
    end: b.endLine,
    active: b.active,
    unknown: b.unknown
  }));

  assert.deepStrictEqual(brief('#if 0\ndead\n#endif\n', {}), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: false }
  ]);
  assert.deepStrictEqual(brief('#ifdef FOO\nyes\n#endif\n', { FOO: '1' }), [
    { kind: 'ifdef', start: 0, end: 1, active: true, unknown: false }
  ]);
  assert.deepStrictEqual(brief('#ifndef FOO\nyes\n#endif\n', { FOO: '1' }), [
    { kind: 'ifndef', start: 0, end: 1, active: false, unknown: false }
  ]);
  assert.deepStrictEqual(brief('#if 0\na\n#elif 1\nb\n#else\nc\n#endif\n', {}), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: false },
    { kind: 'elif', start: 2, end: 3, active: true, unknown: false },
    { kind: 'else', start: 4, end: 5, active: false, unknown: false }
  ]);
  assert.deepStrictEqual(brief('#if 1\n#if 0\ninner\n#endif\nouter\n#endif\n', {}), [
    { kind: 'if', start: 1, end: 2, active: false, unknown: false },
    { kind: 'if', start: 0, end: 4, active: true, unknown: false }
  ]);
  assert.deepStrictEqual(brief('#if UNKNOWN_MACRO\nx\n#endif\n', { FOO: '1' }), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: true }
  ]);
  assert.deepStrictEqual(brief('#if UNKNOWN\na\n#elif 0\nb\n#else\nc\n#endif\n', {}), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: true },
    { kind: 'elif', start: 2, end: 3, active: false, unknown: false },
    { kind: 'else', start: 4, end: 5, active: false, unknown: true }
  ]);
  assert.deepStrictEqual(brief("#if FLAGS == 'x'\na\n#else\nb\n#endif\n", { FLAGS: '1' }), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: true },
    { kind: 'else', start: 2, end: 3, active: false, unknown: true }
  ]);
  assert.deepStrictEqual(brief('#define FOO 0\n#if FOO\ny\n#endif\n', {}), [
    { kind: 'if', start: 1, end: 2, active: false, unknown: false }
  ]);
  assert.deepStrictEqual(brief('#if UNKNOWN\n#define FOO 0\n#endif\n#if FOO\nx\n#endif\n', { FOO: '1' }), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: true },
    { kind: 'if', start: 3, end: 4, active: false, unknown: true }
  ]);
  assert.deepStrictEqual(brief('#if 0\n#define FOO 0\n#endif\n#if FOO\nx\n#endif\n', { FOO: '1' }), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: false },
    { kind: 'if', start: 3, end: 4, active: true, unknown: false }
  ]);
  assert.deepStrictEqual(brief("#if 0 && (FLAGS == 'x')\na\n#else\nb\n#endif\n", { FLAGS: '1' }), [
    { kind: 'if', start: 0, end: 1, active: false, unknown: false },
    { kind: 'else', start: 2, end: 3, active: true, unknown: false }
  ]);
  assert.deepStrictEqual(brief('/*\n#if 0\n*/\nint live;\n#if 0\nint dead;\n#endif\n', {}), [
    { kind: 'if', start: 4, end: 5, active: false, unknown: false }
  ]);
  assert.deepStrictEqual(brief('// #if 0\nint live;\n#if 0\nint dead;\n#endif\n', {}), [
    { kind: 'if', start: 2, end: 3, active: false, unknown: false }
  ]);

  const { selectFoldTargets, foldDelta } = require('../src/ifdef_fold');
  const wide = '#if 0\n' + 'a\n'.repeat(20) + '#endif\n';
  const wideTargets = selectFoldTargets(collectPpBranches(wide, {}));
  assert.deepStrictEqual(wideTargets.inactive, [0]);
  assert.deepStrictEqual(foldDelta(null, [0, 4], false), { reopen: [], toFold: [0, 4] });
  assert.deepStrictEqual(foldDelta([0, 4], [0, 9], false), { reopen: [4], toFold: [9] });
  assert.deepStrictEqual(foldDelta([0, 4], [0, 9], true), { reopen: [4], toFold: [0, 9] });
});

test('shiftFoldLines follows inserts and drops deleted anchors', () => {
  installVscodeStub();
  const { shiftFoldLines } = require('../src/ifdef_fold');
  const at = (line, ch) => ({ line: line, character: ch });
  const change = (start, end, text) => ({ range: { start: at(start, 0), end: at(end, 0) }, text: text });
  assert.deepStrictEqual(shiftFoldLines([10], [change(0, 0, 'a\nb\nc\n')]), [13]);
  assert.deepStrictEqual(shiftFoldLines([10], [change(0, 3, '')]), [7]);
  assert.deepStrictEqual(shiftFoldLines([1], [change(0, 3, '')]), []);
  assert.deepStrictEqual(shiftFoldLines([10], [{
    range: { start: at(10, 0), end: at(10, 0) },
    text: '\n'
  }]), [11]);
  assert.deepStrictEqual(shiftFoldLines([10], [{
    range: { start: at(10, 2), end: at(10, 4) },
    text: 'z'
  }]), [10]);
  assert.deepStrictEqual(shiftFoldLines([10], [change(0, 0, '\n\n'), change(8, 8, '\n')]), [13]);
});

test('macro table keeps failed #if off both arms and records the define line', () => {
  const { parseFullMacroTable, parseClangdCompileDefines } = require('../src/macros');
  const bad = parseFullMacroTable("#if FLAGS == 'x'\n#define FOO 1\n#elif 1\n#define FOO 2\n#else\n#define FOO 3\n#endif\n");
  assert.ok(!('FOO' in bad.macros));
  const taken = parseFullMacroTable('#if 0\n#define FOO 1\n#else\n#define FOO 2\n#endif\n');
  assert.strictEqual(taken.macros.FOO, '2');
  const deadSide = parseFullMacroTable("#if 0 && (FLAGS == 'x')\n#define FOO 1\n#else\n#define FOO 2\n#endif\n");
  assert.strictEqual(deadSide.macros.FOO, '2');
  const commented = parseFullMacroTable('/*\n#define FOO 1\n*/\n#define BAR 2\n');
  assert.ok(!('FOO' in commented.macros));
  assert.strictEqual(commented.macros.BAR, '2');
  const loc = parseFullMacroTable('#define FOO \\\n1\n');
  assert.strictEqual(loc.locs.FOO, 1);
  assert.strictEqual(loc.macros.FOO, '1');
  assert.deepStrictEqual(parseClangdCompileDefines([
    'CompileFlags:',
    '  Add:',
    '    - -DFOO=1 # keep name only',
    '    - "-DBAR=2" # quoted',
    '    - -UFOO',
    '  Remove:',
    '    - -DNO'
  ].join('\n')), { BAR: '2' });
});

test('clear clangd index leaves the preamble', () => {
  installVscodeStub();
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { wipeClangdIndex } = require('../src/macro_impact');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-idx-'));
  const indexDir = path.join(root, '.cache', 'clangd', 'index');
  const preamble = path.join(root, '.cache', 'clangd', 'preamble', 'keep');
  try {
    fs.mkdirSync(indexDir, { recursive: true });
    fs.mkdirSync(path.dirname(preamble), { recursive: true });
    fs.writeFileSync(path.join(indexDir, 'a.c.ABCD.idx'), 'x');
    fs.writeFileSync(path.join(indexDir, 'b.h.10.idx'), 'y');
    fs.writeFileSync(preamble, 'z');
    const wiped = wipeClangdIndex(root);
    assert.strictEqual(wiped.removed, 2);
    assert.strictEqual(wiped.wiped, true);
    assert.strictEqual(fs.existsSync(indexDir), false);
    assert.strictEqual(fs.readFileSync(preamble, 'utf8'), 'z');
    const blocked = path.join(root, '.cache', 'clangd', 'index');
    fs.writeFileSync(blocked, 'not-a-directory');
    const held = wipeClangdIndex(root);
    assert.strictEqual(held.wiped, false);
    assert.strictEqual(fs.existsSync(blocked), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeUvproj(root, name) {
  const fs = require('fs');
  const path = require('path');
  const file = name === 'h750'
    ? path.join(root, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx')
    : path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvprojx');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '<Project/>', 'utf8');
  return file;
}

test('findProjectRoot requires a Keil project among workspace folders', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { findProjectRoot, folderForRoot } = require('../../shared/project_root');
  const { isNativeInstalled } = require('../../shared/native_installed');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-root-'));
  const nested = path.join(root, 'a', 'b');
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-ext-'));
  const fw = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-fw-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-fw2-'));
  try {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    assert.strictEqual(findProjectRoot([nested]), '');
    assert.strictEqual(findProjectRoot([]), '');
    assert.strictEqual(isNativeInstalled(root), false);

    fs.mkdirSync(path.join(ext, '.git'), { recursive: true });
    fs.mkdirSync(path.join(fw, 'Project'), { recursive: true });
    fs.mkdirSync(path.join(fw, 'User'), { recursive: true });
    fs.mkdirSync(path.join(fw, '.git'), { recursive: true });
    assert.strictEqual(findProjectRoot([ext, fw]), '');
    writeUvproj(fw);
    assert.strictEqual(findProjectRoot([ext, fw]), fw);
    assert.strictEqual(findProjectRoot([fw, ext]), fw);
    fs.writeFileSync(path.join(ext, 'readme.md'), 'x\n');
    assert.strictEqual(findProjectRoot([ext, fw], path.join(ext, 'readme.md')), fw);
    assert.strictEqual(findProjectRoot([nested]), '');
    writeUvproj(root);
    assert.strictEqual(findProjectRoot([nested]), root);

    const nativeTree = path.join(fw, '.yt', 'keil-native');
    writeUvproj(nativeTree);
    assert.strictEqual(findProjectRoot([nativeTree, ext]), fw);

    fs.mkdirSync(path.join(other, 'User'), { recursive: true });
    fs.mkdirSync(path.join(other, 'core'), { recursive: true });
    const inOther = path.join(other, 'User', 'a.c');
    fs.writeFileSync(inOther, 'int x;\n');
    assert.strictEqual(findProjectRoot([fw, other], inOther), fw);
    writeUvproj(other, 'h750');
    assert.strictEqual(findProjectRoot([fw, other]), fw);
    assert.strictEqual(findProjectRoot([fw, other], inOther), other);
    assert.strictEqual(folderForRoot([ext, fw], fw), fw);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(ext, { recursive: true, force: true });
    fs.rmSync(fw, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('keil layout defaults to h750 when both projects exist', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { resolveKeilLayout } = require('../src/compile_commands');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-layout-'));
  const h750 = path.join(root, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx');
  const f429 = path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvprojx');
  try {
    fs.mkdirSync(path.dirname(h750), { recursive: true });
    fs.writeFileSync(h750, '<Project/>', 'utf8');
    fs.mkdirSync(path.dirname(f429), { recursive: true });
    fs.writeFileSync(f429, '<Project/>', 'utf8');
    const layout = resolveKeilLayout(root);
    assert.strictEqual(layout.flavor, 'h750');
    assert.strictEqual(layout.projectFile, h750);
    assert.strictEqual(layout.defaultTarget, 'H750_N');
    const { set } = require('../../shared/yt_settings');
    set(root, '', 'flavor', 'f429');
    const f = resolveKeilLayout(root);
    assert.strictEqual(f.flavor, 'f429');
    assert.strictEqual(f.projectFile, f429);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('compile_commands stamp follows layout without reading Git branches', () => {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const { writeCompileCommandsStamp, isCompileCommandsLayoutStale } = require('../src/cc_stamp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cc-'));
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'H750', 'Projects', 'MDK-ARM'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '<Project/>', 'utf8');
    fs.writeFileSync(path.join(dir, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx'), '<Project/>', 'utf8');
    fs.writeFileSync(path.join(dir, 'compile_commands.json'), '[]\n', 'utf8');
    const { set } = require('../../shared/yt_settings');
    set(dir, '', 'flavor', 'f429');
    writeCompileCommandsStamp(dir, { flavor: 'f429', target: 'Flash' });
    const stamp = JSON.parse(fs.readFileSync(path.join(dir, '.yt', 'run', 'compile-commands-stamp.json'), 'utf8'));
    assert.ok(!Object.prototype.hasOwnProperty.call(stamp, 'branch'));
    assert.ok(!Object.prototype.hasOwnProperty.call(stamp, 'head'));
    assert.ok(!isCompileCommandsLayoutStale(dir));
    writeCompileCommandsStamp(dir, { flavor: 'h750', target: 'H750_N' });
    assert.ok(isCompileCommandsLayoutStale(dir));
    writeCompileCommandsStamp(dir, { flavor: 'f429', target: 'Flash' });
    assert.ok(!isCompileCommandsLayoutStale(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('request queue serializes work and keeps the latest pending request', async () => {
  const { createRequestQueue } = require('../src/request_queue');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  let running = 0;
  let maxRunning = 0;
  const queue = createRequestQueue(async (task) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    seen.push(task.id);
    if (task.gate) await gate;
    running -= 1;
    return task.id;
  });
  const first = queue.request('same-root', { id: 1, gate: true });
  await new Promise((resolve) => setImmediate(resolve));
  const second = queue.request('same-root', { id: 2 });
  const third = queue.request('same-root', { id: 3 });
  release();
  assert.deepStrictEqual(await Promise.all([first, second, third]), [1, 3, 3]);
  assert.deepStrictEqual(seen, [1, 3]);
  assert.strictEqual(maxRunning, 1);
});

test('preprocessor explanation keeps nested and unknown conditions explicit', () => {
  const { explainPreprocessor } = require('../src/preprocessor');
  const text = [
    '#if OUTER',
    '#if INNER',
    'chosen',
    '#else',
    'other',
    '#endif',
    '#elif ALT',
    'fallback',
    '#else',
    'final',
    '#endif'
  ].join('\n');
  const result = explainPreprocessor(text, { OUTER: '1' }, {
    startLine: 3,
    endLine: 8,
    sources: { OUTER: { kind: 'yt_version', file: 'yt_version.h', line: 7 } }
  });
  assert.strictEqual(result.segments[0].state, 'unknown');
  assert.deepStrictEqual(result.segments[0].frames.map((f) => f.group), [1, 2]);
  assert.strictEqual(result.segments[0].frames[0].state, 'true');
  assert.strictEqual(result.segments[0].frames[0].macros[0].source.line, 7);
  assert.strictEqual(result.segments[0].frames[1].reason, 'condition-unknown');
  assert.deepStrictEqual(result.segments[0].unknownMacros, ['INNER']);
  const later = result.segments.find((s) => s.startLine <= 8 && s.endLine >= 8);
  assert.strictEqual(later.state, 'inactive');
  assert.strictEqual(later.frames[0].reason, 'prior-branch-selected');
  const unknownElse = explainPreprocessor('#if MISSING\na\n#else\nb\n#endif', {}, { startLine: 4 });
  assert.strictEqual(unknownElse.state, 'unknown');
  assert.deepStrictEqual(unknownElse.segments[0].unknownMacros, ['MISSING']);
  assert.strictEqual(unknownElse.segments[0].frames[0].uncertainFrom[0].name, 'MISSING');
});

test('code context records macro origins and changes revision with compile_commands', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { buildCodeContext } = require('../src/code_context');
  const { refreshCompileCommands } = require('../src/compile_commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-code-context-'));
  try {
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    const projectFile = path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj');
    const xml = '<Project><Targets><Target><TargetName>Flash</TargetName><TargetOption><Cads><VariousControls>' +
      '<Define>FOO=1</Define><Undefine></Undefine><IncludePath></IncludePath>' +
      '</VariousControls></Cads></TargetOption><Groups><Group><Files><File><FileName>main.c</FileName>' +
      '<FileType>1</FileType><FilePath>../../app/main.c</FilePath></File></Files></Group></Groups>' +
      '</Target></Targets></Project>';
    fs.writeFileSync(projectFile, xml, 'utf8');
    fs.writeFileSync(path.join(dir, '.clangd'), 'CompileFlags:\n  Add:\n    - -DFOO=1\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'User', 'common', 'yt_version.h'), '#define BAR 2\n', 'utf8');
    const cc = path.join(dir, 'compile_commands.json');
    await refreshCompileCommands(dir, { force: true });
    const first = buildCodeContext(dir);
    assert.strictEqual(first.compileCommands.current, true);
    assert.strictEqual(first.compileCommands.status, 'current');
    assert.ok(/^yt-context-v1:configuration:[0-9a-f]{40}$/.test(first.revision));
    assert.strictEqual(first.revisionInfo.sourceControl, false);
    assert.strictEqual(first.revisionInfo.includesEditableSource, false);
    assert.strictEqual(first.compileVerification.status, 'unverified');
    assert.strictEqual(first.compileVerification.verified, false);
    assert.strictEqual(first.macros.values.FOO, '1');
    assert.strictEqual(first.macros.sources.FOO.kind, 'clangd');
    assert.strictEqual(first.macros.values.BAR, '2');
    assert.strictEqual(first.macros.sources.BAR.kind, 'yt_version');
    assert.strictEqual(first.macros.sources.BAR.line, 1);
    fs.writeFileSync(cc, JSON.stringify([{ file: path.join(dir, 'other.c'), directory: dir, arguments: ['clang', 'other.c'] }]), 'utf8');
    const second = buildCodeContext(dir);
    assert.notStrictEqual(second.revision, first.revision);
    fs.writeFileSync(projectFile, '<Project><Changed /></Project>', 'utf8');
    const third = buildCodeContext(dir);
    assert.strictEqual(third.compileCommands.current, false);
    assert.strictEqual(third.compileCommands.status, 'stale');
    assert.ok(third.compileCommands.reasons.indexOf('project-changed') >= 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('variant context combines target, file, clangd and yt_version macros', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { listConfigurations } = require('../src/compile_commands');
  const { buildVariantContext } = require('../src/variant_context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-variant-'));
  const xml = (target, fileDefine) => '<Project><Targets><Target><TargetName>' + target + '</TargetName>' +
    '<TargetOption><Cads><VariousControls><MiscControls></MiscControls><Define>FEATURE=0</Define>' +
    '<Undefine></Undefine><IncludePath></IncludePath></VariousControls></Cads></TargetOption>' +
    '<Groups><Group><Files><File><FileName>main.c</FileName><FileType>1</FileType><FilePath>../../app/main.c</FilePath>' +
    '<FileOption><FileArmAds><Cads><VariousControls><MiscControls></MiscControls>' +
    '<Define>' + fileDefine + '</Define><Undefine></Undefine><IncludePath></IncludePath>' +
    '</VariousControls></Cads></FileArmAds></FileOption></File></Files></Group></Groups>' +
    '</Target></Targets></Project>';
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'H750', 'Projects', 'MDK-ARM'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    const file = path.join(dir, 'app', 'main.c');
    fs.writeFileSync(file, '#if FEATURE\nint x;\n#endif\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), xml('Flash', 'FEATURE=1'), 'utf8');
    fs.writeFileSync(path.join(dir, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx'), xml('H750_N', 'FILE_ONLY=1'), 'utf8');
    fs.writeFileSync(path.join(dir, '.clangd'), 'CompileFlags:\n  Add:\n    - -U FEATURE\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'User', 'common', 'yt_version.h'),
      '#if FEATURE\n#define CHOSEN 1\n#else\n#define CHOSEN 2\n#endif\n', 'utf8');
    const listed = listConfigurations(dir);
    assert.deepStrictEqual(listed.configurations.map((x) => x.flavor), ['f429', 'h750']);
    assert.deepStrictEqual(listed.configurations[0].targets.map((x) => x.name), ['Flash']);
    const variant = buildVariantContext(dir, file, { flavor: 'F429', target: 'Flash' });
    assert.strictEqual(variant.table.macros.CHOSEN, '2');
    assert.strictEqual(variant.table.origins.CHOSEN.kind, 'yt_version');
    assert.strictEqual(variant.table.macros.FEATURE, undefined);
    assert.ok(variant.macroConflicts.some((x) => x.name === 'FEATURE'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('include graph finds affected sources and reports unresolved includes', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { affectedTranslationUnits } = require('../src/include_graph');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-include-'));
  try {
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'inc'), { recursive: true });
    const main = path.join(dir, 'app', 'main.c');
    const other = path.join(dir, 'app', 'other.c');
    const a = path.join(dir, 'app', 'a.h');
    const b = path.join(dir, 'inc', 'b.h');
    fs.writeFileSync(main, '#include "a.h"\n/* #include "b.h" */\n', 'utf8');
    fs.writeFileSync(other, 'int other;\n', 'utf8');
    fs.writeFileSync(a, '#include <b.h>\n', 'utf8');
    fs.writeFileSync(b, 'int from_b;\n', 'utf8');
    const entries = [
      { file: main, directory: path.dirname(main), arguments: ['clang', '-I' + path.join(dir, 'inc')] },
      { file: other, directory: path.dirname(other), arguments: ['clang', '-DHEADER="x.h"'] }
    ];
    const graph = affectedTranslationUnits(entries, b);
    assert.deepStrictEqual(graph.translationUnits, [main]);
    assert.strictEqual(graph.unresolved.length, 0);
    const withDeps = affectedTranslationUnits(entries, b, { collectDependencies: true });
    const unitKey = process.platform === 'win32' ? path.resolve(main).toLowerCase() : path.resolve(main);
    assert.ok(withDeps.unitFingerprints[unitKey]);
    fs.writeFileSync(b, 'int from_b = 2;\n', 'utf8');
    const changedDeps = affectedTranslationUnits(entries, b, { collectDependencies: true });
    assert.notStrictEqual(changedDeps.unitFingerprints[unitKey], withDeps.unitFingerprints[unitKey]);
    const macroEntries = [{ file: other, directory: path.dirname(other), arguments: ['clang'] }];
    fs.writeFileSync(other, '#include HEADER\n', 'utf8');
    const incomplete = affectedTranslationUnits(macroEntries, b);
    assert.ok(incomplete.unresolved.some((x) => x.macro));
    assert.strictEqual(incomplete.complete, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('include graph skips inactive includes, ignores system headers and aggregates missing names', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { affectedTranslationUnits } = require('../src/include_graph');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-include-cond-'));
  try {
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    const main = path.join(dir, 'app', 'main.c');
    const a = path.join(dir, 'app', 'a.h');
    const b = path.join(dir, 'app', 'b.h');
    fs.writeFileSync(main, '#if FEATURE\n#include "a.h"\n#else\n#include "b.h"\n#endif\n#include <stdint.h>\n', 'utf8');
    fs.writeFileSync(a, 'int a;\n', 'utf8');
    fs.writeFileSync(b, 'int b;\n', 'utf8');
    const entry = { file: main, directory: path.dirname(main), arguments: ['clang'] };
    const zero = affectedTranslationUnits([entry], a, {
      macrosForEntry: () => ({ macros: { FEATURE: '0' }, key: 'feature-0' })
    });
    assert.deepStrictEqual(zero.translationUnits, []);
    assert.strictEqual(zero.complete, true);
    assert.strictEqual(zero.ignoredUnresolved.count, 1);
    const zeroAgain = affectedTranslationUnits([entry], a, {
      macrosForEntry: () => ({ macros: { FEATURE: '0' }, key: 'feature-0' })
    });
    assert.strictEqual(zeroAgain.fingerprint, zero.fingerprint);
    const one = affectedTranslationUnits([entry], a, {
      macrosForEntry: () => ({ macros: { FEATURE: '1' }, key: 'feature-1' })
    });
    assert.deepStrictEqual(one.translationUnits, [main]);
    fs.unlinkSync(b);
    const missing = affectedTranslationUnits([
      { file: main, directory: path.dirname(main), arguments: ['clang'] }
    ], path.join(dir, 'target.h'), { macrosForEntry: () => ({ macros: {}, key: 'missing' }) });
    assert.strictEqual(missing.unresolved.length, 1);
    assert.strictEqual(missing.unresolved[0].include, 'b.h');
    assert.strictEqual(missing.complete, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent context views keep summaries small and filter requested macros', () => {
  const { codeContextView, fileContextView, cachedFileContextPage, fileContextPageCacheStatus, preprocessorHints } = require('../src/agent_context');
  const context = {
    schema: 1, readOnly: true, revision: 'r1',
    macros: {
      scope: 'test', ready: true, key: 'k', file: 'yt_version.h', count: 2,
      values: { MACHINE_VALUE: 'MLS', SCREEN_800_480: '1' },
      sources: {
        MACHINE_VALUE: { kind: 'yt_version', file: 'yt_version.h', line: 1 },
        SCREEN_800_480: { kind: 'yt_version', file: 'yt_version.h', line: 2 }
      }
    }
  };
  const summary = codeContextView(context, null);
  assert.strictEqual(summary.detail, 'summary');
  assert.strictEqual(summary.macros.omitted, 2);
  assert.strictEqual(summary.macros.values, undefined);
  const automatic = codeContextView(context, null, { defaultMacroNames: ['MACHINE_VALUE', 'MISSING'] });
  assert.strictEqual(automatic.macros.defaulted, true);
  assert.deepStrictEqual(automatic.macros.values, { MACHINE_VALUE: 'MLS' });
  assert.deepStrictEqual(automatic.macros.missingMacros, ['MISSING']);
  const selected = codeContextView(context, { macroNames: ['MACHINE_VALUE', 'MISSING'] });
  assert.deepStrictEqual(selected.macros.values, { MACHINE_VALUE: 'MLS' });
  assert.deepStrictEqual(selected.macros.missingMacros, ['MISSING']);
  const file = {
    schema: 1, readOnly: true, revision: 'r1', file: 'main.c',
    compileCommand: { arguments: ['clang', '-Ione', '-Itwo'], directory: 'app' },
    targetFlags: { includes: ['one', 'two'], preincludes: [], defines: ['FEATURE=1'], undefines: [], standard: [] },
    fileFlags: { includes: [], preincludes: [], defines: ['LOCAL=1'], undefines: [], standard: [] },
    macroSources: {
      keilTarget: { defines: { FEATURE: '1' }, undefines: [] },
      ytVersion: { defines: { FEATURE: '1', OTHER: '0' } },
      clangd: { operations: [{ name: 'FEATURE' }, { name: 'OTHER' }] }
    },
    macroConflicts: [{ name: 'FEATURE', values: [] }, { name: 'OTHER', values: [] }],
    effectiveMacros: {
      values: { FEATURE: '1', LOCAL: '1' },
      origins: { FEATURE: { kind: 'keilTarget' }, LOCAL: { kind: 'keilFile' } }
    }
  };
  const compact = fileContextView(file, null);
  assert.strictEqual(compact.compileCommand.argumentCount, 3);
  assert.strictEqual(compact.effectiveMacros, undefined);
  assert.strictEqual(compact.macroSources, undefined);
  const filtered = fileContextView(file, { macroNames: ['FEATURE'] });
  assert.deepStrictEqual(filtered.effectiveMacros.values, { FEATURE: '1' });
  assert.deepStrictEqual(filtered.macroSources, {
    keilTarget: { defines: { FEATURE: '1' }, undefines: [] },
    ytVersion: { defines: { FEATURE: '1' } },
    clangd: { operations: [{ name: 'FEATURE' }] }
  });
  assert.strictEqual(filtered.macroConflicts.length, 1);
  const large = Object.assign({}, file, {
    macroSources: { keilTarget: { value: 'x'.repeat(5000) } }
  });
  const firstPage = fileContextView(large, { detail: 'full', maxBytes: 1024 });
  assert.strictEqual(firstPage.detail, 'full');
  assert.strictEqual(firstPage.pagination.complete, false);
  assert.ok(firstPage.pagination.nextCursor);
  const cursorArgs = { detail: 'full', maxBytes: 1024 };
  const cachedSecondPage = cachedFileContextPage(firstPage.pagination.nextCursor, large.file, large.revision, cursorArgs);
  assert.strictEqual(cachedSecondPage.cacheKind, 'pagination-hit');
  assert.strictEqual(cachedSecondPage.revision, firstPage.revision);
  assert.strictEqual(cachedSecondPage.pagination.cursor, firstPage.pagination.nextCursor);
  assert.strictEqual(cachedFileContextPage(firstPage.pagination.nextCursor, 'other.c', large.revision, cursorArgs), null);
  assert.strictEqual(cachedFileContextPage(firstPage.pagination.nextCursor, large.file, 'r2', cursorArgs), null);
  const secondPage = fileContextView(large, { detail: 'full', maxBytes: 1024, cursor: firstPage.pagination.nextCursor });
  assert.strictEqual(secondPage.pagination.cursor, firstPage.pagination.nextCursor);
  const onlyCommand = fileContextView(large, {
    detail: 'full', maxBytes: 1024, sections: ['compileCommand']
  });
  assert.deepStrictEqual(onlyCommand.sections, ['compileCommand']);
  assert.strictEqual(onlyCommand.pagination.complete, true);
  assert.ok(onlyCommand.segments.some((item) => item.path[0] === 'compileCommand'
    || (item.path.length === 0 && item.value && item.value.compileCommand)));
  const macroValues = {};
  const macroOrigins = {};
  for (let i = 0; i < 240; i++) {
    const name = 'MACRO_' + String(i).padStart(3, '0');
    macroValues[name] = String(i);
    macroOrigins[name] = { kind: 'keilTarget', file: 'target.uvproj', line: i + 1 };
  }
  const dense = Object.assign({}, file, { effectiveMacros: { values: macroValues, origins: macroOrigins } });
  const densePage = fileContextView(dense, { detail: 'full', sections: ['effectiveMacros'], maxBytes: 4096 });
  assert.ok(densePage.pagination.totalSegments < 20);
  assert.ok(densePage.pagination.returnedSegments >= 1);
  assert.ok(densePage.segments.every((item) => Buffer.byteLength(JSON.stringify(item), 'utf8') <= 4096));
  const cacheLimit = fileContextPageCacheStatus().maxBytes;
  const oversized = Object.assign({}, file, { macroSources: { blob: 'x'.repeat(cacheLimit + 1024) } });
  const oversizedPage = fileContextView(oversized, {
    detail: 'full', sections: ['macroSources'], maxBytes: 65536
  });
  assert.strictEqual(oversizedPage.cacheKind, 'pagination-uncached');
  assert.strictEqual(cachedFileContextPage(oversizedPage.pagination.nextCursor,
    oversized.file, oversized.revision, { detail: 'full', sections: ['macroSources'], maxBytes: 65536 }), null);
  assert.ok(fileContextPageCacheStatus().bytes <= cacheLimit);
  assert.throws(() => fileContextView(Object.assign({}, large, { revision: 'r2' }), {
    detail: 'full', maxBytes: 1024, cursor: firstPage.pagination.nextCursor
  }), /cursor 无效/);
  const extra = preprocessorHints({ segments: [{ unknownMacros: ['FUTURE_MACRO'] }] });
  assert.deepStrictEqual(extra.unknownMacros, ['FUTURE_MACRO']);
  assert.ok(/不会按 0 处理/.test(extra.hints[0]));
  assert.throws(() => codeContextView(context, { detail: 'other' }), /summary 或 full/);
});

test('check_cpp view removes duplicate notes and applies severity and count filters', () => {
  const { checkCppView, diagnosticEntryKey } = require('../src/agent_context');
  const raw = {
    verified: true, state: 'clean', file: 'source.c', diagnostics: [
      { severity: 'error', line: 1, column: 2, code: 'E1', message: 'hard error' },
      { severity: 'warning', line: 3, column: 4, code: 'W1', message: 'first warning\n\nsource.c:3:4: note: follow up' },
      { severity: 'information', line: 3, column: 4, code: null, message: 'Follow up\n\nsource.c:3:4: warning: first warning' },
      { severity: 'warning', line: 5, column: 6, code: 'W2', message: 'second warning' }
    ], summary: { errors: 1, warnings: 2, information: 1, hints: 0, unknown: 0 }
  };
  const summary = checkCppView(raw, null);
  assert.strictEqual(summary.detail, 'summary');
  assert.strictEqual(summary.duplicateNotesRemoved, 1);
  assert.strictEqual(summary.summary.information, 0);
  assert.strictEqual(summary.diagnostics.length, 3);
  const limited = checkCppView(raw, { minSeverity: 'warning', maxDiagnostics: 1 });
  assert.strictEqual(limited.diagnostics.length, 1);
  assert.strictEqual(limited.diagnosticsTruncated, true);
  const errors = checkCppView(raw, { minSeverity: 'error' });
  assert.deepStrictEqual(errors.diagnostics.map((item) => item.code), ['E1']);
  const full = checkCppView(raw, { detail: 'full' });
  assert.strictEqual(full.detail, 'full');
  assert.strictEqual(full.duplicateNotesRemoved, 1);
  assert.equal(full.diagnosticsFilter.maxDiagnostics, null);
  const onlyNew = checkCppView(raw, { showAll: false }, {
    onlyNewKeys: new Set([diagnosticEntryKey('file', 'source.c', raw.diagnostics[3])])
  });
  assert.strictEqual(onlyNew.showingOnlyNew, true);
  assert.deepStrictEqual(onlyNew.diagnostics.map((item) => item.code), ['W2']);
});

test('check_cpp accepts bounded files batches and reports per-file failures', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  installVscodeStub();
  const tools = require('../src/agent_tools');
  const vscode = require('vscode');
  const previousFolders = vscode.workspace.workspaceFolders;
  const previousExecute = vscode.commands.executeCommand;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-check-cpp-batch-'));
  try {
    fs.mkdirSync(path.join(root, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), '', 'utf8');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: root } }];
    const a = path.join(root, 'missing-a.c');
    const b = path.join(root, 'missing-b.c');
    const result = await tools.verifyCppTool({ files: [a, b], maxFiles: 1, compiler: 'clangd' });
    assert.strictEqual(result.batch, true);
    assert.strictEqual(result.total, 1);
    assert.strictEqual(result.filesTruncated, true);
    assert.strictEqual(result.failedCount, 1);
    assert.strictEqual(result.verified, false);
    assert.strictEqual(result.files[0].verified, false);
    assert.ok(/文件不存在/.test(result.files[0].error));
    await assert.rejects(() => tools.verifyCppTool({ file: a, files: [a] }), /只能提供一种/);
    fs.writeFileSync(a, 'int a(void) { return 0; }\n', 'utf8');
    fs.writeFileSync(b, 'int b(void) { return 0; }\n', 'utf8');
    const checkedTimeouts = [];
    let activeChecks = 0;
    let maxActiveChecks = 0;
    vscode.commands.executeCommand = async (name, payload) => {
      if (name !== 'yt-keil.agentArmccCheck') return undefined;
      checkedTimeouts.push(payload.timeoutMs);
      activeChecks += 1;
      maxActiveChecks = Math.max(maxActiveChecks, activeChecks);
      try {
        await new Promise((resolve) => setTimeout(resolve, payload.timeoutMs < 80 ? payload.timeoutMs + 10 : 30));
        if (payload.timeoutMs < 80) {
          return { verified: false, state: 'timeout', error: 'armcc timeout', diagnostics: [], summary: { errors: 0, warnings: 0 } };
        }
        return { verified: true, state: 'clean', error: '', diagnostics: [], summary: { errors: 0, warnings: 0 } };
      } finally {
        activeChecks -= 1;
      }
    };
    const truncated = await tools.verifyCppTool({ files: [a, b], maxFiles: 1, compiler: 'armcc' });
    assert.strictEqual(truncated.filesTruncated, true);
    assert.strictEqual(truncated.verifiedCount, 1);
    assert.strictEqual(truncated.failedCount, 0);
    assert.strictEqual(truncated.verified, false);
    assert.strictEqual(truncated.success, false);
    assert.strictEqual(truncated.state, 'partial');
    checkedTimeouts.length = 0;
    maxActiveChecks = 0;
    const parallel = await tools.verifyCppTool({ files: [a, b], compiler: 'armcc', timeoutMs: 5000, concurrency: 2 });
    assert.strictEqual(parallel.total, 2);
    assert.strictEqual(parallel.verified, true);
    assert.strictEqual(parallel.concurrency, 2);
    assert.strictEqual(maxActiveChecks, 2);
    checkedTimeouts.length = 0;
    const timedOut = await tools.verifyCppTool({ files: [a, b], compiler: 'armcc', timeoutMs: 50, concurrency: 1 });
    assert.strictEqual(checkedTimeouts.length, 1);
    assert.ok(checkedTimeouts[0] <= 50);
    assert.strictEqual(timedOut.verified, false);
    assert.strictEqual(timedOut.timedOut, true);
    assert.strictEqual(timedOut.timeoutCount, 2);
    assert.strictEqual(timedOut.state, 'unverified');
  } finally {
    vscode.workspace.workspaceFolders = previousFolders;
    vscode.commands.executeCommand = previousExecute;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('impact views provide compact diagnostics, deltas and exact followup arguments', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const view = require('../src/agent_context');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-impact-view-'));
  try {
    const file = path.join(root, 'a.h');
    const other = path.join(root, 'b.c');
    const raw = {
      schema: 1, verified: false, state: 'errors', file: file,
      coverage: {
        complete: false, truncated: false, requestedUnits: 2, checkedUnits: 2, unchecked: [],
        discovery: {
          mode: 'static-include-graph', complete: false, translationUnits: [other],
          unresolved: [{ include: 'missing.h', count: 1 }], blockingUnresolved: [],
          ignoredUnresolved: { count: 9, unique: 9, top: Array.from({ length: 9 }, (_, i) => ({ include: 's' + i + '.h', count: 1 })) }
        }
      },
      diagnostics: { errors: 1, warnings: 1, information: 1, hints: 0, unknown: 0 },
      units: [{
        file: other, verified: true, state: 'errors',
        diagnostics: [
          { severity: 'error', line: 1, column: 1, code: 'E1', message: 'error' },
          { severity: 'information', line: 1, column: 1, code: null, message: 'note' }
        ],
        summary: { errors: 1, warnings: 0, information: 1, hints: 0, unknown: 0 }
      }],
      headerDiagnostics: [], headerChecks: [{ confirmed: true }], headerVariantsTruncated: false,
      clangd: { command: 'clangd', confirmed: true, state: 'complete', diagnostics: [], summary: { errors: 0 } }
    };
    const compact = view.impactView(raw, null, { root: root, cached: true, delta: { available: true }, followup: null });
    assert.strictEqual(compact.detail, 'summary');
    assert.strictEqual(compact.cached, true);
    assert.strictEqual(compact.coverage.discovery.translationUnits, undefined);
    assert.strictEqual(compact.coverage.discovery.translationUnitCount, 1);
    assert.strictEqual(compact.coverage.discovery.ignoredUnresolved.top.length, 5);
    assert.strictEqual(compact.headerChecks, undefined);
    assert.deepStrictEqual(compact.units[0].file, 'b.c');
    assert.deepStrictEqual(compact.units[0].diagnostics.map((item) => item.code), ['E1']);
    assert.strictEqual(compact.summary.unitsWithErrors, 1);

    const previous = view.impactDiagnosticEntries(raw);
    const next = JSON.parse(JSON.stringify(raw));
    next.units[0].diagnostics[0].code = 'E2';
    const delta = view.diagnosticDeltaView(previous, view.impactDiagnosticEntries(next), null, root);
    assert.deepStrictEqual(delta.summary, { new: 1, preexisting: 1, resolved: 1, current: 2 });
    const followup = view.makeImpactFollowup(root, file, [other], { checkDiagnostics: false }, {
      coverageComplete: true, truncated: false, discoveryComplete: true
    });
    assert.strictEqual(followup.reason, 'discovery-only');
    assert.deepStrictEqual(followup.nextArgs, {
      file: 'a.h', translationUnits: ['b.c'], maxTranslationUnits: 1, checkDiagnostics: true
    });
    const discover = view.impactView({ state: 'discovery-only', coverage: { discovery: { complete: true, translationUnits: [other] } }, units: [{ file: other }] }, null, { root: root });
    assert.deepStrictEqual(discover.units, [{ file: 'b.c' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agent store persists maps atomically and agent jobs expose progress and results', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const store = require('../src/agent_store');
  const jobs = require('../src/agent_jobs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-agent-store-'));
  try {
    const map = new Map([['a', { value: 1 }], ['b', [1, 2]]]);
    store.saveRootMap(root, 'test-cache.json', map);
    const loaded = store.loadRootMap(root, 'test-cache.json');
    assert.deepStrictEqual(loaded.get('a'), { value: 1 });
    assert.deepStrictEqual(loaded.get('b'), [1, 2]);
    fs.writeFileSync(store.stateFile(root, 'test-cache.json'), '{bad', 'utf8');
    assert.strictEqual(store.loadRootMap(root, 'test-cache.json').size, 0);
    let demoStarted = false;
    const started = jobs.startJob('demo', async (progress) => {
      demoStarted = true;
      progress({ phase: 'working', done: 1, total: 2 });
      await new Promise((resolve) => setImmediate(resolve));
      return { ok: true };
    }, { extension: 'yt-code' });
    assert.strictEqual(started.status, 'running');
    assert.strictEqual(demoStarted, false);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const done = jobs.jobStatus(started.jobId);
    assert.strictEqual(done.status, 'complete');
    assert.deepStrictEqual(done.result, { ok: true });
    const layered = jobs.startJob('layered', async () => ({ ok: true, success: true, status: 'success', payload: 'x'.repeat(10000), summary: { errors: 0 } }), {
      root: root, extension: 'yt-code'
    });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const jobRecord = JSON.parse(fs.readFileSync(jobs.jobFile(root, layered.jobId), 'utf8'));
    assert.strictEqual(jobRecord.resultStored, true);
    assert.strictEqual(jobRecord.result, undefined);
    assert.strictEqual(jobRecord.resultSummary.bytes > 10000, true);
    assert.strictEqual(jobRecord.outcome.success, true);
    assert.strictEqual(jobRecord.outcome.status, 'success');
    assert.strictEqual(fs.existsSync(jobs.jobResultFile(root, layered.jobId)), true);
    const { spawnSync } = require('child_process');
    const reloaded = spawnSync(process.execPath, ['-e',
      'const jobs=require(process.argv[1]);const value=jobs.jobStatus(process.argv[2],process.argv[3]);process.stdout.write(String(value.result.payload.length));',
      require.resolve('../src/agent_jobs'), root, layered.jobId], { windowsHide: true, encoding: 'utf8' });
    assert.strictEqual(reloaded.status, 0, reloaded.stderr);
    assert.strictEqual(reloaded.stdout, '10000');
    const jobCache = require('../src/cache_admin').cacheStatus(root);
    assert.strictEqual(jobCache.jobs.resultFiles, 1);
    assert.strictEqual(jobCache.jobs.resultBytes > 10000, true);
    const empty = jobs.startJob('empty', async () => undefined, { root: root, extension: 'yt-keil' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(jobs.jobStatus(root, empty.jobId).status, 'complete');
    assert.strictEqual(fs.existsSync(jobs.jobResultFile(root, empty.jobId)), false);
    assert.strictEqual(JSON.parse(fs.readFileSync(jobs.jobFile(root, empty.jobId), 'utf8')).status, 'complete');
    const tools = require('../src/agent_tools');
    const summary = tools.jobActionTool({ action: 'status', jobId: started.jobId }, root);
    assert.strictEqual(summary.status, 'complete');
    assert.strictEqual(summary.result, undefined);
    assert.strictEqual(summary.resultOmitted, true);
    assert.strictEqual(summary.next.tool, 'yt_job');
    assert.deepStrictEqual(tools.jobActionTool({ action: 'status', jobId: started.jobId, detail: 'full' }, root).result, { ok: true });
    assert.strictEqual(jobs.jobStatus(root, layered.jobId, 'yt-keil'), null);
    assert.strictEqual(jobs.jobStatus(root, layered.jobId, 'yt-code').status, 'complete');
    assert.strictEqual(jobs.jobStatus(root, layered.jobId, 'yt-code').outcome.status, 'success');
    const codeList = tools.jobActionTool({ action: 'list' }, root).jobs;
    assert.strictEqual(codeList.some((job) => job.jobId === layered.jobId), true);
    assert.strictEqual(codeList.some((job) => job.jobId === empty.jobId), false);
    const keilTools = require('../../shared/agent_job_tools');
    const keilJob = keilTools.jobAction({ action: 'status', jobId: empty.jobId }, root, { extension: 'yt-keil', toolName: 'yt_keil_job' });
    assert.strictEqual(keilJob.status, 'complete');
    assert.strictEqual(tools.jobActionTool({ action: 'status', jobId: empty.jobId }, root).status, 'missing');
    const keilResultJob = jobs.startJob('keil-result', async () => ({ ok: true }), { root: root, extension: 'yt-keil' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const keilSummary = keilTools.jobAction({ action: 'status', jobId: keilResultJob.jobId }, root, { extension: 'yt-keil', toolName: 'yt_keil_job' });
    assert.strictEqual(keilSummary.resultOmitted, true);
    assert.strictEqual(keilSummary.next.tool, 'yt_keil_job');
    const limitedJob = jobs.startJob('keil-limited', async () => ({
      success: false, status: 'failed',
      diagnostics: [{ code: 'E1' }, { code: 'E2' }, { code: 'E3' }],
      logTail: ['line-1', 'line-2', 'line-3']
    }), { root: root, extension: 'yt-keil' });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const limited = keilTools.jobAction({
      action: 'status', jobId: limitedJob.jobId, detail: 'full', maxDiagnostics: 1, logLines: 1
    }, root, { extension: 'yt-keil', toolName: 'yt_keil_job' });
    assert.strictEqual(limited.detailLimited, true);
    assert.strictEqual(limited.result.diagnostics.length, 1);
    assert.strictEqual(limited.result.diagnosticsTotal, 3);
    assert.strictEqual(limited.result.diagnosticsTruncated, true);
    assert.deepStrictEqual(limited.result.logTail, ['line-3']);
    assert.strictEqual(limited.result.logTailTruncated, true);
    assert.strictEqual(jobs.jobStatus('missing'), null);
    const waiting = jobs.startJob('cancel-test', (progress, control) => {
      progress({ phase: 'waiting' });
      return new Promise((resolve, reject) => {
        control.onCancel(() => {
          const error = new Error('cancelled');
          error.code = 'YT_JOB_CANCELLED';
          reject(error);
        });
      });
    }, { root: root, extension: 'yt-code' });
    assert.strictEqual(jobs.jobStatus(root, waiting.jobId).status, 'running');
    assert.strictEqual(jobs.cancelJob(root, waiting.jobId, 'yt-keil'), null);
    assert.strictEqual(jobs.cancelJob(root, waiting.jobId).cancelRequested, true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(jobs.jobStatus(root, waiting.jobId).status, 'cancelled');
    let releaseCancelled = null;
    const returnsAfterCancel = jobs.startJob('cancel-return', async (progress, control) => {
      control.onCancel(() => { });
      await new Promise((resolve) => { releaseCancelled = resolve; });
      return { success: true, status: 'success' };
    }, { root: root, extension: 'yt-code' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(typeof releaseCancelled, 'function');
    jobs.cancelJob(root, returnsAfterCancel.jobId, 'yt-code');
    releaseCancelled();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const cancelled = jobs.jobStatus(root, returnsAfterCancel.jobId, 'yt-code');
    assert.strictEqual(cancelled.status, 'cancelled');
    assert.deepStrictEqual(cancelled.outcome, { success: false, status: 'cancelled', reason: 'cancelled' });
    fs.mkdirSync(jobs.jobDir(root), { recursive: true });
    fs.writeFileSync(jobs.jobFile(root, 'dead-job'), JSON.stringify({
      id: 'dead-job', kind: 'test', status: 'running', ownerPid: 2147483000,
      startMs: Date.now(), startedAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    }), 'utf8');
    assert.strictEqual(jobs.jobStatus(root, 'dead-job').status, 'interrupted');
    fs.mkdirSync(jobs.jobResultDir(root), { recursive: true });
    fs.writeFileSync(jobs.jobResultFile(root, 'orphan-result'), '{}', 'utf8');
    jobs.pruneJobFiles(root);
    assert.strictEqual(fs.existsSync(jobs.jobResultFile(root, 'orphan-result')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cache administration reports metrics and prunes old entries', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { saveRootMap } = require('../src/agent_store');
  const admin = require('../src/cache_admin');
  const mcpMetrics = require('../../shared/mcp_metrics');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cache-admin-'));
  try {
    const impact = new Map();
    for (let i = 0; i < 10; i++) impact.set('k' + i, { i: i });
    saveRootMap(root, 'impact-cache.json', impact);
    const units = new Map([['u1', {}], ['u2', {}], ['u3', {}]]);
    saveRootMap(root, 'clangd-unit-cache.json', units);
    mcpMetrics.record(root, { extension: 'yt-code', tool: 'yt_check_impact', ms: 1000, bytes: 4000, cached: true });
    mcpMetrics.record(root, { extension: 'yt-code', tool: 'yt_check_impact', ms: 500, bytes: 2000, cached: false, ok: false, error: 'failed' });
    const status = admin.cacheStatus(root);
    const impactStatus = status.caches.find((item) => item.name === 'impact-cache');
    assert.strictEqual(impactStatus.entries, 10);
    assert.strictEqual(status.metrics.tools.yt_check_impact.calls, 2);
    assert.strictEqual(status.metrics.tools.yt_check_impact.hitRate, 0.5);
    assert.strictEqual(status.metrics.tools.yt_check_impact.errors, 1);
    assert.strictEqual(status.metrics.tools.yt_check_impact.successRate, 0.5);
    assert.strictEqual(status.metrics.tools.yt_check_impact.lastError, 'failed');
    assert.strictEqual(status.metrics.extensions['yt-code'].calls, 2);
    const pruned = admin.pruneCaches(root, { keep: 2, keepUnits: 2 });
    assert.strictEqual(pruned.caches.find((item) => item.name === 'impact-cache').removed, 8);
    assert.strictEqual(pruned.caches.find((item) => item.name === 'clangd-unit-cache').removed, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('impact planning filters modules and distributes a limited selection across modules', () => {
  const path = require('path');
  const plan = require('../src/impact_plan');
  const root = path.resolve('/tmp/impact-plan');
  const files = [
    path.join(root, 'core', 'core_motion', 'a.c'),
    path.join(root, 'core', 'core_motion', 'b.c'),
    path.join(root, 'core', 'core_process', 'c.c'),
    path.join(root, 'driver', 'motion', 'd.c'),
    path.join(root, 'application', 'custom', 'e.c')
  ];
  assert.strictEqual(plan.moduleOf(root, files[0]), 'core/core_motion');
  const picked = plan.selectImpactUnits(root, files, 3, null);
  assert.strictEqual(picked.selection.mode, 'stratified');
  assert.strictEqual(picked.selected.length, 3);
  assert.strictEqual(new Set(picked.selected.map((file) => plan.moduleOf(root, file))).size, 3);
  const filtered = plan.selectImpactUnits(root, files, 10, ['core_motion', 'driver']);
  assert.strictEqual(filtered.selection.mode, 'module-filter');
  assert.strictEqual(filtered.candidates.length, 3);
  assert.ok(filtered.candidates.every((file) => /core_motion|driver/.test(plan.relativePath(root, file))));
});

test('macro impact finds branches whose active state changes', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { scanMacroImpact } = require('../src/macro_condition_scan');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-macro-impact-'));
  try {
    fs.mkdirSync(path.join(root, 'core', 'core_motion'), { recursive: true });
    fs.writeFileSync(path.join(root, 'core', 'core_motion', 'a.c'),
      '#if MODE == 1\nint one;\n#else\nint two;\n#endif\n', 'utf8');
    const result = scanMacroImpact(root, { MODE: '0' }, { MODE: '1' }, {
      scanTops: ['core'], libraryDirs: [], maxBranches: 20
    });
    assert.deepStrictEqual(result.changedFiles, ['core/core_motion/a.c']);
    assert.strictEqual(result.changedBranches.length, 2);
    assert.ok(result.changedBranches.some((item) => item.oldState === 'inactive' && item.newState === 'active'));
    assert.ok(result.changedBranches.some((item) => item.oldState === 'active' && item.newState === 'inactive'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('symbol impact maps diff lines to containing functions and affected files', () => {
  const impact = require('../src/symbol_impact');
  const lines = impact.parseDiffChangedLines('@@ -1,2 +1,3 @@\n+x\n@@ -8 +9,0 @@\n-y\n', 20);
  assert.deepStrictEqual(lines, [1, 2, 3, 9]);
  const symbols = [
    { name: 'ns', kind: 3, line: 1, endLine: 30, children: [
      { name: 'run', kind: 12, line: 2, endLine: 10, selectionLine: 2, selectionColumn: 1 },
      { name: 'other', kind: 12, line: 12, endLine: 20, selectionLine: 12, selectionColumn: 1 }
    ] }
  ];
  const matched = impact.functionsForChangedLines(symbols, [3, 9, 25]);
  assert.strictEqual(matched.length, 1);
  assert.strictEqual(matched[0].symbol.name, 'run');
  assert.deepStrictEqual(matched[0].changedLines, [3, 9]);
  assert.deepStrictEqual(impact.affectedFiles(
    [{ file: 'a.c' }, { file: 'b.c' }], [{ file: 'a.c' }], [{ file: 'c.c' }]
  ), ['a.c', 'b.c', 'c.c']);
});

test('impact analysis uses explicit changes or unified diff without Git', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tools = require('../src/agent_tools');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-impact-input-'));
  try {
    fs.writeFileSync(path.join(root, 'a.c'), 'int a;\nint b;\nint c;\n', 'utf8');
    const explicit = tools.explicitImpactChanges(root, {
      changes: [{ file: 'a.c', ranges: [{ startLine: 2, endLine: 3 }] }]
    }, 6);
    assert.deepStrictEqual(explicit[0].lines, [2, 3]);
    const diff = 'diff --git a/a.c b/a.c\n--- a/a.c\n+++ b/a.c\n@@ -1 +1,2 @@\n+int x;\n';
    const parsed = tools.explicitImpactChanges(root, { diff: diff }, 6);
    assert.deepStrictEqual(parsed[0].lines, [1, 2]);
    fs.writeFileSync(path.join(root, '中文.c'), 'int text;\n', 'utf8');
    const quoted = 'diff --git "a/\\344\\270\\255\\346\\226\\207.c" "b/\\344\\270\\255\\346\\226\\207.c"\n' +
      '--- "a/\\344\\270\\255\\346\\226\\207.c"\n+++ "b/\\344\\270\\255\\346\\226\\207.c"\n@@ -0,0 +1 @@\n+int text;\n';
    assert.strictEqual(tools.explicitImpactChanges(root, { diff: quoted }, 6)[0].relative, '中文.c');
    assert.throws(() => tools.explicitImpactChanges(root, {}, 6), /changes 或 diff 不能为空/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('code MCP core modules do not invoke Git', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..', 'src');
  const files = ['agent_tools.js', 'code_context.js', 'component_boundary.js', 'cc_stamp.js'];
  for (const name of files) {
    const text = fs.readFileSync(path.join(root, name), 'utf8');
    assert.ok(text.indexOf('git_workspace') < 0, name + ' 不应加载 git_workspace');
    assert.ok(text.indexOf("require('child_process')") < 0, name + ' 不应启动 Git 子进程');
  }
});

test('yt-code keeps the CMSIS worktree restore command', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.contributes.commands.some((item) => item.command === 'yt-code.restoreCmsisInclude'));
  const cmsis = require('../src/cmsis');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-cmsis-'));
  try {
    assert.strictEqual(cmsis.hasFiles(root, cmsis.CMSIS_PATH), false);
    const dir = path.join(root, cmsis.CMSIS_PATH.replace(/\//g, path.sep));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'core_cm4.h'), '#pragma once\n', 'utf8');
    assert.strictEqual(cmsis.hasFiles(root, cmsis.CMSIS_PATH), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('switching flavor refreshes compile_commands and rolls back a failed target', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { switchFlavor } = require('../src/flavor_switch');
  const { buildCodeContext } = require('../src/code_context');
  const { resolveKeilLayout } = require('../src/compile_commands');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-code-flavor-'));
  const xml = (target, source) => '<Project><Targets><Target><TargetName>' + target + '</TargetName>' +
    '<TargetOption><Cads><VariousControls><Define></Define><Undefine></Undefine><IncludePath></IncludePath>' +
    '</VariousControls></Cads></TargetOption><Groups><Group><Files><File><FileName>main.c</FileName>' +
    '<FileType>1</FileType><FilePath>' + source + '</FilePath></File></Files></Group></Groups>' +
    '</Target></Targets></Project>';
  try {
    const f429 = path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj');
    const h750 = path.join(dir, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx');
    fs.mkdirSync(path.dirname(f429), { recursive: true });
    fs.mkdirSync(path.dirname(h750), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(f429, xml('Flash', '../../app/main.c'), 'utf8');
    fs.writeFileSync(h750, xml('H750_N', '../../../app/main.c'), 'utf8');
    const changed = await switchFlavor(dir, 'H750');
    assert.strictEqual(changed.changed, true);
    assert.strictEqual(changed.flavor, 'h750');
    assert.strictEqual(changed.compileCommands.current, true);
    assert.strictEqual(resolveKeilLayout(dir).flavor, 'h750');

    await switchFlavor(dir, 'F429');
    const ordered = await Promise.all([switchFlavor(dir, 'H750'), switchFlavor(dir, 'F429')]);
    assert.deepStrictEqual(ordered.map((r) => r.flavor), ['h750', 'f429']);
    assert.strictEqual(resolveKeilLayout(dir).flavor, 'f429');
    fs.writeFileSync(h750, '<Project><Targets><Broken>', 'utf8');
    await assert.rejects(() => switchFlavor(dir, 'H750'), /Invalid Keil XML/);
    assert.strictEqual(resolveKeilLayout(dir).flavor, 'f429');
    assert.strictEqual(buildCodeContext(dir).compileCommands.current, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clangd check accepts only diagnostics for the forced current version', async () => {
  const EventEmitter = require('events');
  const { PassThrough } = require('stream');
  const path = require('path');
  const { pathToFileURL } = require('url');
  const { LspMessageReader, runClangdCheck } = require('../src/clangd_check');
  const reader = new LspMessageReader();
  const framed = Buffer.from('Content-Length: 2\r\n\r\n{}', 'ascii');
  assert.deepStrictEqual(reader.push(framed.slice(0, 7)), []);
  assert.deepStrictEqual(reader.push(framed.slice(7)), [{}]);

  let didOpen = null;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    const write = (message) => {
      const body = Buffer.from(JSON.stringify(message), 'utf8');
      child.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]));
    };
    child.stdin.on('data', (chunk) => {
      const raw = Buffer.from(chunk).toString('utf8');
      const body = raw.slice(raw.indexOf('\r\n\r\n') + 4);
      const message = JSON.parse(body);
      if (message.method === 'initialize') {
        write({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
      } else if (message.method === 'textDocument/didOpen') {
        didOpen = message.params;
        write({
          jsonrpc: '2.0', method: 'textDocument/publishDiagnostics',
          params: { uri: message.params.textDocument.uri, version: 0, diagnostics: [{ severity: 1, message: 'old' }] }
        });
        write({
          jsonrpc: '2.0', method: 'textDocument/publishDiagnostics',
          params: { uri: message.params.textDocument.uri, version: 1, diagnostics: [] }
        });
      }
    });
    return child;
  };
  const result = await runClangdCheck({
    root: path.resolve('.'),
    file: path.resolve('sample.c'),
    text: 'int main(void) { return 0; }\n',
    command: 'fake-clangd',
    spawnImpl: fakeSpawn,
    timeoutMs: 2000
  });
  assert.strictEqual(didOpen.textDocument.version, 1);
  assert.strictEqual(result.state, 'clean');
  assert.strictEqual(result.confirmed, true);
  assert.strictEqual(result.summary.errors, 0);
});

test('standalone clangd timeout returns a confirmed false timeout result', async () => {
  const EventEmitter = require('events');
  const { PassThrough } = require('stream');
  const path = require('path');
  const { runClangdCheck } = require('../src/clangd_check');
  let killed = false;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false; child.kill = () => { child.killed = true; killed = true; };
    child.stdin.on('data', (chunk) => {
      const raw = Buffer.from(chunk).toString('utf8');
      const message = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4));
      if (message.method !== 'initialize') return;
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }), 'utf8');
      child.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]));
    });
    return child;
  };
  const result = await runClangdCheck({
    root: path.resolve('.'), file: path.resolve('timeout.c'), text: 'int value;\n',
    command: 'fake-clangd', spawnImpl: fakeSpawn, timeoutMs: 1000
  });
  assert.strictEqual(result.state, 'timeout');
  assert.strictEqual(result.confirmed, false);
  assert.strictEqual(result.message, 'clangd 未在 1000ms 内返回当前版本诊断');
  assert.strictEqual(killed, true);
});

test('reusable clangd session keeps one process across current-version checks', async () => {
  const EventEmitter = require('events');
  const { PassThrough } = require('stream');
  const path = require('path');
  const { LspMessageReader, runClangdCheckReusable, closeClangdSessions } = require('../src/clangd_check');
  let spawnCount = 0;
  const opened = [];
  let closed = 0;
  const fakeSpawn = () => {
    spawnCount += 1;
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false; child.kill = () => { child.killed = true; };
    const write = (message) => {
      const body = Buffer.from(JSON.stringify(message), 'utf8');
      child.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]));
    };
    const reader = new LspMessageReader();
    child.stdin.on('data', (chunk) => {
      for (const message of reader.push(chunk)) {
        if (message.method === 'initialize') write({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
        else if (message.method === 'textDocument/didOpen') {
          opened.push(message.params.textDocument.version);
          write({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
            uri: message.params.textDocument.uri, version: message.params.textDocument.version, diagnostics: []
          } });
        } else if (message.method === 'textDocument/didClose') closed += 1;
      }
    });
    return child;
  };
  const options = {
    root: path.resolve('.'), file: path.resolve('session.c'), text: 'int value;\n',
    command: 'fake-clangd', spawnImpl: fakeSpawn, timeoutMs: 2000
  };
  try {
    const first = await runClangdCheckReusable(options);
    const second = await runClangdCheckReusable(options);
    assert.strictEqual(spawnCount, 1);
    assert.deepStrictEqual(opened, [1, 2]);
    assert.strictEqual(first.reusedSession, false);
    assert.strictEqual(second.reusedSession, true);
    assert.strictEqual(second.confirmed, true);
    assert.strictEqual(closed, 2);
    const lane0 = Object.assign({}, options, { file: path.resolve('lane0.c'), sessionLane: 0 });
    const lane1 = Object.assign({}, options, { file: path.resolve('lane1.c'), sessionLane: 1 });
    const parallel = await Promise.all([runClangdCheckReusable(lane0), runClangdCheckReusable(lane1)]);
    assert.strictEqual(spawnCount, 3);
    assert.deepStrictEqual(parallel.map((item) => item.confirmed), [true, true]);
    assert.deepStrictEqual(parallel.map((item) => item.reusedSession), [false, false]);
    assert.strictEqual(closed, 4);
  } finally {
    closeClangdSessions();
  }
});

test('clangd batch check collects each file version and watched header diagnostics', async () => {
  const EventEmitter = require('events');
  const { PassThrough } = require('stream');
  const path = require('path');
  const { pathToFileURL } = require('url');
  const { runClangdChecks } = require('../src/clangd_check');
  let opened = 0;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false; child.kill = () => { child.killed = true; };
    const write = (message) => {
      const body = Buffer.from(JSON.stringify(message), 'utf8');
      child.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]));
    };
    child.stdin.on('data', (chunk) => {
      const raw = Buffer.from(chunk).toString('utf8');
      const message = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4));
      if (message.method === 'initialize') write({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } });
      if (message.method !== 'textDocument/didOpen') return;
      opened += 1;
      const uri = message.params.textDocument.uri;
      if (opened === 2) {
        write({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {
          uri: pathToFileURL(path.resolve('watch.h')).href, version: 1,
          diagnostics: [{ severity: 1, message: 'header error', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } }]
        } });
      }
      write({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: uri, version: 1, diagnostics: [] } });
    });
    return child;
  };
  const result = await runClangdChecks({
    root: path.resolve('.'), command: 'fake-clangd', spawnImpl: fakeSpawn,
    documents: [{ file: path.resolve('a.c'), text: 'int a;' }, { file: path.resolve('b.c'), text: 'int b;' }],
    watchFiles: [path.resolve('watch.h')], timeoutMs: 2000
  });
  assert.strictEqual(result.results.length, 2);
  assert.strictEqual(result.confirmed, true);
  assert.strictEqual(result.extras.length, 1);
  assert.strictEqual(result.extras[0].summary.errors, 1);
});

test('verification rejects stale source, configuration, and unconfirmed clangd results', () => {
  installVscodeStub();
  const { settleVerification } = require('../src/agent_tools');
  const checked = {
    state: 'clean', confirmed: true, message: 'done', diagnostics: [],
    summary: { errors: 0, warnings: 0, information: 0, hints: 0, unknown: 0 }
  };
  const common = { revision: 'r2', checkedRevision: 'r1' };
  assert.strictEqual(settleVerification(checked, 'f1', 'f1', 'r1', 'r1', common).verified, true);
  assert.strictEqual(settleVerification(checked, 'f1', 'f2', 'r1', 'r1', common).state, 'source-changed');
  assert.strictEqual(settleVerification(checked, 'f1', 'f1', 'r1', 'r2', common).state, 'configuration-changed');
  const timeout = Object.assign({}, checked, { state: 'timeout', confirmed: false, message: 'late' });
  const result = settleVerification(timeout, 'f1', 'f1', 'r1', 'r1', common);
  assert.strictEqual(result.verified, false);
  assert.strictEqual(result.state, 'timeout');
});

test('check_cpp with version overrides routes to the real ARMCC public command', async () => {
  installVscodeStub();
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Module = require('module');
  const state = Module._load.__ytVscode;
  const { verifyCppTool } = require('../src/agent_tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-check-armcc-route-'));
  const oldFolders = state.workspace.workspaceFolders;
  const oldExecute = state.commands.executeCommand;
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'),
      '<Project><Targets><Target><TargetName>Flash</TargetName></Target></Targets></Project>', 'utf8');
    const source = path.join(dir, 'main.c');
    fs.writeFileSync(source, '#define LOCAL 1\nint value = LOCAL;\n', 'utf8');
    state.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
    let call = null;
    state.commands.executeCommand = async (name, args) => {
      call = { name: name, args: args };
      return {
        schema: 1, verified: true, state: 'warnings', success: true, writesWorkspace: false,
        configuration: { flavor: 'f429', target: 'Flash', projectFile: path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj') },
        compiler: { family: 'armcc5', name: 'ARMCC', executable: 'armcc.exe', version: '5.06' },
        diagnostics: [{ file: source, line: 2, severity: 'warning', code: '#177-D', message: 'unused value' }],
        summary: { errors: 0, warnings: 1 }
      };
    };
    const result = await verifyCppTool({ file: source, overrides: { MODE: 1 } });
    assert.strictEqual(call.name, 'yt-keil.agentArmccCheck');
    assert.deepStrictEqual(call.args.overrides, { MODE: 1 });
    assert.strictEqual(call.args.timeoutMs, 45000);
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.state, 'warnings');
    assert.strictEqual(result.configurationMode, 'virtual');
    assert.strictEqual(result.writesWorkspace, false);
    assert.strictEqual(result.delta.available, false);
    assert.strictEqual(result.diagnostics[0].severity, 'warning');
    assert.strictEqual(fs.readFileSync(source, 'utf8'), '#define LOCAL 1\nint value = LOCAL;\n');
  } finally {
    state.workspace.workspaceFolders = oldFolders;
    state.commands.executeCommand = oldExecute;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('target input scope returns direct files and include directories without reading source bytes', () => {
  installVscodeStub();
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Module = require('module');
  const vscode = Module._load.__ytVscode;
  const { targetInputsTool } = require('../src/agent_tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-target-inputs-'));
  const oldFolders = vscode.workspace.workspaceFolders;
  try {
    const projectDir = path.join(dir, 'Project', 'MDK-ARM(uV4)');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(path.join(projectDir, 'b_01.uvproj'),
      '<Project><Targets><Target><TargetName>Flash</TargetName><TargetOption><Cads><VariousControls>' +
      '<MiscControls></MiscControls><Define></Define><Undefine></Undefine><IncludePath>..\\..\\inc</IncludePath>' +
      '</VariousControls></Cads></TargetOption><Groups><Group><Files><File><FileName>main.c</FileName>' +
      '<FileType>1</FileType><FilePath>..\\..\\app\\main.c</FilePath></File></Files></Group></Groups>' +
      '</Target></Targets></Project>', 'utf8');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
    const result = targetInputsTool({});
    assert.strictEqual(result.root, dir);
    assert.deepStrictEqual(result.files, [path.join(dir, 'app', 'main.c')]);
    assert.deepStrictEqual(result.sourceDirectories, [path.join(dir, 'app')]);
    assert.deepStrictEqual(result.includeDirectories, [path.join(dir, 'inc')]);
    assert.strictEqual(fs.existsSync(path.join(dir, 'app', 'main.c')), false);
  } finally {
    vscode.workspace.workspaceFolders = oldFolders;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branch matrix rewrites only the first yt_version definition', () => {
  const { rewriteFirstDefinitions } = require('../src/branch_matrix');
  const text = '#define MODE 0\n#if MODE\n#undef MODE\n#define MODE 1\n#endif\n';
  const result = rewriteFirstDefinitions(text, { MODE: '1' });
  assert.strictEqual(result.applied.MODE, 1);
  assert.deepStrictEqual(result.missing, []);
  assert.ok(result.text.startsWith('#define MODE 1\n'));
  assert.ok(result.text.endsWith('#define MODE 1\n#endif\n'));
});

test('unified code actions reject unknown values', async () => {
  const { codeContextTool, checkImpactTool, configAnalysisTool } = require('../src/agent_tools');
  assert.throws(() => codeContextTool({ action: 'unknown' }), /action 必须是/);
  assert.throws(() => configAnalysisTool({ action: 'unknown' }), /action 必须是/);
  await assert.rejects(() => checkImpactTool({ action: 'unknown' }), /action 必须是/);
});

test('macro impact rewrites repeated yt_version definitions before scanning', () => {
  installVscodeStub();
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Module = require('module');
  const vscode = Module._load.__ytVscode;
  const { macroImpactTool } = require('../src/agent_tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-macro-impact-'));
  const oldFolders = vscode.workspace.workspaceFolders;
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'),
      '{"flavor":"f429","lists":{"scanTops":["app"]}}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'),
      '<Project><Targets><Target><TargetName>Flash</TargetName>' +
      '<TargetOption><Cads><VariousControls><MiscControls></MiscControls>' +
      '<Define></Define><Undefine></Undefine><IncludePath></IncludePath>' +
      '</VariousControls></Cads></TargetOption><Groups><Group><Files><File>' +
      '<FileName>main.c</FileName><FileType>1</FileType><FilePath>../../app/main.c</FilePath>' +
      '</File></Files></Group></Groups></Target></Targets></Project>', 'utf8');
    fs.writeFileSync(path.join(dir, 'User', 'common', 'yt_version.h'),
      '#define MODE 0\n#if MODE\n#undef MODE\n#define MODE 1\n#endif\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'app', 'main.c'),
      '#if MODE == 2\nint two;\n#elif MODE == 1\nint one;\n#endif\n', 'utf8');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
    const result = macroImpactTool({ macro: 'MODE', value: '2' });
    assert.deepStrictEqual(result.changedFiles, ['app/main.c']);
    assert.strictEqual(result.changedBranches.length > 0, true);
  } finally {
    vscode.workspace.workspaceFolders = oldFolders;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ARMCC plan keeps version-header overrides in memory and maps target compiler controls', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { buildArmccPlan } = require('../src/armcc_plan');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-armcc-plan-'));
  const xml = '<Project><Targets><Target><TargetName>Flash</TargetName>' +
    '<pCCUsed>5060750::V5.06 update 6::ARMCC</pCCUsed><uAC6>0</uAC6><TargetOption><TargetArmAds>' +
    '<ArmAdsMisc><AdsCpuType>"Cortex-M4"</AdsCpuType><RvdsVP>2</RvdsVP><BigEnd>0</BigEnd></ArmAdsMisc>' +
    '<Cads><interw>1</interw><Optim>2</Optim><oTime>1</oTime><SplitLS>1</SplitLS><OneElfS>1</OneElfS>' +
    '<wLevel>1</wLevel><uC99>1</uC99><useXO>1</useXO>' +
    '<VariousControls><MiscControls>--diag_suppress=111 --depend=build.d --list=build.lst --via=old.rsp</MiscControls><Define>BOARD, LEVEL=2</Define>' +
    '<Undefine>OLD</Undefine><IncludePath>..\\..\\inc</IncludePath></VariousControls></Cads>' +
    '</TargetArmAds></TargetOption><Groups><Group><Files><File><FileName>main.c</FileName>' +
    '<FileType>1</FileType><FilePath>..\\..\\app\\main.c</FilePath></File></Files></Group></Groups>' +
    '</Target></Targets></Project>';
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'inc'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), xml, 'utf8');
    const version = path.join(dir, 'User', 'common', 'yt_version.h');
    const versionText = '#ifndef YT_VERSION_H\n#define YT_VERSION_H\n#define MODE 0\n#endif\n';
    fs.writeFileSync(version, versionText, 'utf8');
    const main = path.join(dir, 'app', 'main.c');
    fs.writeFileSync(main, '#include "yt_version.h"\nint value = MODE;\n', 'utf8');
    const plan = buildArmccPlan(dir, { files: [main], overrides: { MODE: 1 } });
    assert.strictEqual(plan.available, true);
    assert.strictEqual(plan.files.length, 1);
    const args = plan.files[0].arguments;
    assert.ok(args.includes('--cpu=Cortex-M4'));
    assert.ok(args.includes('--fpu=fpv4-sp'));
    assert.ok(args.includes('--c99'));
    assert.ok(args.includes('--apcs=interwork'));
    assert.ok(args.includes('-W'));
    assert.ok(args.includes('-O1'));
    assert.ok(args.includes('-Otime'));
    assert.ok(args.includes('--split_ldm'));
    assert.ok(args.includes('--split_sections'));
    assert.ok(args.includes('--execute_only'));
    assert.ok(args.includes('-DBOARD'));
    assert.ok(args.includes('-DLEVEL=2'));
    assert.ok(args.includes('-UOLD'));
    assert.ok(args.includes('--diag_suppress=111'));
    assert.ok(!args.some((item) => /build\.d|build\.lst/.test(item)));
    assert.ok(args.some((item) => item === '-I' + path.normalize(path.join(dir, 'inc'))));
    assert.strictEqual(plan.overrides.applied.MODE, 3);
    assert.strictEqual(plan.overrides.header.guard, 'YT_VERSION_H');
    assert.deepStrictEqual(plan.fidelity.omittedOptions, ['--depend=build.d', '--list=build.lst', '--via=old.rsp']);
    assert.ok(plan.overrides.header.text.includes('#define MODE 1'));
    assert.strictEqual(fs.readFileSync(version, 'utf8'), versionText);
    const again = buildArmccPlan(dir, { files: [main], overrides: { MODE: 1 } });
    const changed = buildArmccPlan(dir, { files: [main], overrides: { MODE: 0 } });
    assert.strictEqual(again.digest, plan.digest);
    assert.notStrictEqual(changed.digest, plan.digest);
    assert.throws(() => buildArmccPlan(dir, { files: [main], overrides: { MODE: '1\\\n#error injected' } }),
      /不能包含换行/);
    fs.writeFileSync(version, '#ifndef YT_VERSION_H\n#define YT_VERSION_H\n#if EXTERNAL_MODE\n#define MODE 1\n#else\n#define MODE 0\n#endif\n#endif\n', 'utf8');
    const risky = buildArmccPlan(dir, { files: [main], overrides: { MODE: 1 } });
    assert.strictEqual(risky.available, false);
    assert.strictEqual(risky.state, 'preinclude-risk');
    assert.ok(risky.preinclude.risks.some((item) => /EXTERNAL_MODE/.test(item)));
    assert.strictEqual(buildArmccPlan(dir, {
      files: [main], overrides: { MODE: 1 }, allowPreincludeRisk: true
    }).available, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branch matrix compares changed lines across virtual scenarios and target membership', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const Module = require('module');
  installVscodeStub();
  const vscode = Module._load.__ytVscode;
  const oldFolders = vscode.workspace.workspaceFolders;
  const { buildBranchMatrix } = require('../src/branch_matrix');
  const { codeContextTool, configAnalysisTool, fileContextTool } = require('../src/agent_tools');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-branch-matrix-'));
  const xml = '<Project><Targets><Target><TargetName>Flash</TargetName>' +
    '<TargetOption><Cads><VariousControls><MiscControls></MiscControls>' +
    '<Define></Define><Undefine></Undefine><IncludePath></IncludePath>' +
    '</VariousControls></Cads></TargetOption><Groups><Group><Files><File>' +
    '<FileName>main.c</FileName><FileType>1</FileType><FilePath>../../app/main.c</FilePath>' +
    '</File></Files></Group></Groups></Target></Targets></Project>';
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), xml, 'utf8');
    fs.writeFileSync(path.join(dir, 'User', 'common', 'yt_version.h'),
      '#define MACHINE_VALUE MLS\n#define MLS 1\n#define MODE 0\n' +
      '#if MODE\n#define FEATURE 1\n#else\n#define FEATURE 0\n#endif\n', 'utf8');
    const main = path.join(dir, 'app', 'main.c');
    const other = path.join(dir, 'app', 'other.c');
    fs.writeFileSync(main, '#if FEATURE\nint on;\n#else\nint off;\n#endif\n', 'utf8');
    fs.writeFileSync(other, '#if FEATURE\nint other_on;\n#else\nint other_off;\n#endif\n', 'utf8');
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: dir } }];
    const result = buildBranchMatrix(dir, [
      { file: main, lines: [2, 4] },
      { file: other, lines: [2] }
    ], {
      scenarios: [
        { name: 'current' },
        { name: 'mode-one', overrides: { MODE: '1' } }
      ],
      maxFiles: 10,
      maxLines: 20
    });
    assert.strictEqual(result.files.length, 2);
    const mainView = result.files.find((item) => item.file === 'app/main.c');
    assert.strictEqual(mainView.membership.current, 'unit');
    assert.strictEqual(mainView.ranges.length, 2);
    assert.strictEqual(mainView.ranges[0].effectiveStates.current, 'inactive');
    assert.strictEqual(mainView.ranges[0].effectiveStates['mode-one'], 'active');
    assert.strictEqual(mainView.ranges[1].effectiveStates.current, 'active');
    assert.strictEqual(mainView.ranges[1].effectiveStates['mode-one'], 'inactive');
    assert.strictEqual(mainView.ranges[0].coverage, 'partially-active');
    assert.strictEqual(mainView.summary.scenarios.current.active, 1);
    assert.strictEqual(mainView.summary.scenarios.current.inactive, 1);
    assert.strictEqual(mainView.summary.message, '改动在所有所选场景中均有生效行');
    const otherView = result.files.find((item) => item.file === 'app/other.c');
    assert.strictEqual(otherView.ranges[0].effectiveStates.current, 'not-in-target');
    assert.strictEqual(otherView.ranges[0].coverage, 'not-in-any-target');
    assert.strictEqual(otherView.summary.message, '文件未加入任何所选场景的 Target');
    assert.strictEqual(result.summary.partiallyActive, 2);
    assert.strictEqual(result.summary.notInAnyTarget, 1);
    const configurations = codeContextTool({ action: 'configurations' });
    assert.strictEqual(configurations.configurations[0].flavor, 'f429');
    const unified = configAnalysisTool({
      action: 'branch-matrix',
      changes: [{ file: main, lines: [2, 4] }],
      scenarios: [{ name: 'current' }, { name: 'mode-one', overrides: { MODE: '1' } }],
      maxFiles: 10,
      maxLines: 20
    });
    assert.strictEqual(unified.files[0].ranges[0].effectiveStates['mode-one'], 'active');
    assert.ok(/^yt-context-v1:configuration:[0-9a-f]{40}$/.test(unified.revision));
    assert.strictEqual(unified.revisionInfo.sourceControl, false);
    assert.strictEqual(unified.compileVerification.status, 'unverified');
    assert.strictEqual(unified.compileVerification.verified, false);
    assert.strictEqual(unified.compileCommands.status, 'missing');
    const firstFileContext = fileContextTool({ file: main, macroNames: ['FEATURE'] });
    assert.ok(/^yt-context-v1:file:[0-9a-f]{40}$/.test(firstFileContext.revision));
    assert.strictEqual(firstFileContext.revisionInfo.includesEditableSource, true);
    assert.strictEqual(firstFileContext.compileVerification.status, 'unverified');
    assert.strictEqual(firstFileContext.compileVerification.verified, false);
    assert.strictEqual(firstFileContext.source.kind, 'disk');
    fs.appendFileSync(main, '\nint changed_after_context;\n', 'utf8');
    const secondFileContext = fileContextTool({ file: main, macroNames: ['FEATURE'] });
    assert.notStrictEqual(secondFileContext.revision, firstFileContext.revision);
    assert.notStrictEqual(secondFileContext.source.digest, firstFileContext.source.digest);
  } finally {
    vscode.workspace.workspaceFolders = oldFolders;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branch matrix groups contiguous rows and resolves settings presets', () => {
  const { groupCoverageRows, resolveBranchScenarios } = require('../src/branch_matrix');
  const rows = [
    { line: 1, coverage: 'active-everywhere', states: { a: 'active' }, effectiveStates: { a: 'active' } },
    { line: 2, coverage: 'active-everywhere', states: { a: 'active' }, effectiveStates: { a: 'active' } },
    { line: 4, coverage: 'active-everywhere', states: { a: 'active' }, effectiveStates: { a: 'active' } }
  ];
  const ranges = groupCoverageRows(rows);
  assert.strictEqual(ranges.length, 2);
  assert.strictEqual(ranges[0].startLine, 1);
  assert.strictEqual(ranges[0].endLine, 2);
  assert.strictEqual(ranges[0].lineCount, 2);
  assert.strictEqual(ranges[1].startLine, 4);
  const fromSettings = resolveBranchScenarios(null, [{ name: 'double', overrides: { MALL_DOUBLE: 1 } }], true);
  assert.strictEqual(fromSettings.source, 'settings');
  assert.deepStrictEqual(fromSettings.scenarios.map((item) => item.name), ['current', 'double']);
  const explicit = resolveBranchScenarios([{ name: 'current' }], [{ name: 'double' }], true);
  assert.strictEqual(explicit.source, 'explicit');
  assert.deepStrictEqual(explicit.scenarios.map((item) => item.name), ['current']);
});

test('feature atlas maps targets, exclusive branches and tasks across scenarios', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { buildFeatureAtlas } = require('../src/feature_atlas');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-feature-atlas-'));
  const xml = '<Project><Targets><Target><TargetName>Flash</TargetName>' +
    '<TargetOption><Cads><VariousControls><MiscControls></MiscControls>' +
    '<Define></Define><Undefine></Undefine><IncludePath></IncludePath>' +
    '</VariousControls></Cads></TargetOption><Groups><Group><Files><File>' +
    '<FileName>main.c</FileName><FileType>1</FileType><FilePath>../../app/main.c</FilePath>' +
    '</File></Files></Group></Groups></Target></Targets></Project>';
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), xml, 'utf8');
    fs.writeFileSync(path.join(dir, 'User', 'common', 'yt_version.h'), '#define MODE 0\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'app', 'main.c'), [
      'void task_common(void) {}',
      '#if MODE',
      'void task_feature(void) {}',
      '#endif',
      'void AppTaskCreate(void) {',
      '  xTaskCreate(task_common, "common", 128, NULL, 3, NULL);',
      '#if MODE',
      '  xTaskCreate(task_feature, "feature", 128, NULL, 3, NULL);',
      '#endif',
      '}'
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'app', 'other.c'),
      '#if MODE\nint other_feature;\n#else\nint other_common;\n#endif\n', 'utf8');
    const result = buildFeatureAtlas(dir, {
      scenarios: [
        { name: 'current' },
        { name: 'enabled', overrides: { MODE: '1' } }
      ],
      scanTops: ['app', 'User'],
      libraryDirs: [],
      maxFiles: 20,
      maxBranchesPerFile: 10
    });
    const main = result.files.find((item) => item.file === 'app/main.c');
    const other = result.files.find((item) => item.file === 'app/other.c');
    assert.strictEqual(main.targetClass, 'all-targets');
    assert.deepStrictEqual(main.targetScenarios, ['current', 'enabled']);
    assert.strictEqual(main.varyingBranchCount, 2);
    assert.strictEqual(main.exclusiveBranches.length, 2);
    assert.deepStrictEqual(main.exclusiveBranches[0].activeIn, ['enabled']);
    assert.strictEqual(other.targetClass, 'never-target');
    assert.ok(other.conclusion.includes('未加入任何所选场景的 Target'));
    const commonTask = result.tasks.find((item) => item.name === 'common');
    const featureTask = result.tasks.find((item) => item.name === 'feature');
    assert.deepStrictEqual(commonTask.scenarios, ['current', 'enabled']);
    assert.deepStrictEqual(featureTask.scenarios, ['enabled']);
    assert.deepStrictEqual(featureTask.exclusiveIn, ['enabled']);
    assert.strictEqual(result.exclusiveByScenario.enabled.tasks, 1);
    assert.strictEqual(result.exclusiveByScenario.enabled.branches, 2);
    assert.strictEqual(result.summary.exclusiveTasks, 1);
    assert.strictEqual(result.summary.neverTargetFiles, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config sandbox compares macros, tasks, units and branch activation without writing', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { buildConfigSandbox } = require('../src/config_sandbox');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-config-sandbox-'));
  const xml = '<Project><Targets><Target><TargetName>Flash</TargetName>' +
    '<TargetOption><Cads><VariousControls><MiscControls></MiscControls>' +
    '<Define></Define><Undefine></Undefine><IncludePath></IncludePath>' +
    '</VariousControls></Cads></TargetOption><Groups><Group><Files><File>' +
    '<FileName>main.c</FileName><FileType>1</FileType><FilePath>../../app/main.c</FilePath>' +
    '</File></Files></Group></Groups></Target></Targets></Project>';
  try {
    fs.mkdirSync(path.join(dir, 'Project', 'MDK-ARM(uV4)'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'User', 'common'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.yt'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.yt', 'settings.jsonc'), '{"flavor":"f429"}\n');
    fs.writeFileSync(path.join(dir, 'Project', 'MDK-ARM(uV4)', 'b_01.uvproj'), xml, 'utf8');
    fs.writeFileSync(path.join(dir, 'User', 'common', 'yt_version.h'), '#define MODE 0\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'app', 'main.c'), [
      'void task_common(void) {}',
      '#if MODE',
      'void task_feature(void) {}',
      '#endif',
      'void AppTaskCreate(void) {',
      '  xTaskCreate(task_common, "common", 128, NULL, 3, NULL);',
      '#if MODE',
      '  xTaskCreate(task_feature, "feature", 128, NULL, 3, NULL);',
      '#endif',
      '}'
    ].join('\n'), 'utf8');
    const result = buildConfigSandbox(dir, {
      baseline: { name: 'baseline' },
      candidate: { name: 'candidate', overrides: { MODE: '1' } },
      macroKeys: ['MODE'],
      scanTops: ['app', 'User'],
      libraryDirs: [],
      includeRisks: false
    });
    assert.deepStrictEqual(result.delta.macros, [{ macro: 'MODE', before: '0', after: '1' }]);
    assert.deepStrictEqual(result.delta.tasks.added.map((item) => item.name), ['feature']);
    assert.deepStrictEqual(result.delta.tasks.common.map((item) => item.name), ['common']);
    assert.strictEqual(result.delta.targetUnits.addedCount, 0);
    assert.strictEqual(result.delta.targetUnits.removedCount, 0);
    assert.strictEqual(result.delta.targetUnits.commonCount, 1);
    assert.strictEqual(result.delta.branches.activatedCount, 2);
    assert.strictEqual(result.delta.branches.deactivatedCount, 0);
    assert.strictEqual(result.delta.branches.byFile['app/main.c'].activated, 2);
    assert.strictEqual(result.delta.risks.skipped, true);
    assert.strictEqual(result.analysisKind, 'source-configuration-diff');
    assert.strictEqual(result.compileVerification.status, 'unverified');
    assert.strictEqual(result.compileVerification.compilerInvoked, false);
    assert.ok(result.conclusion.includes('未执行编译验证'));
    assert.ok(result.conclusion.includes('新增任务 1 个'));
    assert.ok(result.conclusion.includes('激活分支 2 个'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config sandbox risk diff reports added, resolved and changed candidates', () => {
  const { diffRiskMaps } = require('../src/config_sandbox');
  const left = {
    summary: { risks: 2 },
    risks: [
      { stateId: 'global:e_A', state: 'e_A', code: 'isr-task-shared-state', severity: 'medium',
        owners: { tasks: ['task_deal'], isrs: ['TIM3_IRQHandler'] } },
      { stateId: 'global:e_Old', state: 'e_Old', code: 'unprotected-shared-state', severity: 'medium',
        owners: { tasks: ['task_deal'], isrs: [] } }
    ]
  };
  const right = {
    summary: { risks: 2 },
    risks: [
      { stateId: 'global:e_A', state: 'e_A', code: 'isr-task-shared-state', severity: 'high',
        owners: { tasks: ['task_deal', 'task_gui'], isrs: ['TIM3_IRQHandler'] } },
      { stateId: 'global:e_New', state: 'e_New', code: 'unprotected-shared-state', severity: 'medium',
        owners: { tasks: ['task_deal', 'task_gui'], isrs: [] } }
    ]
  };
  const diff = diffRiskMaps(left, right, 20, 'summary');
  assert.strictEqual(diff.addedCount, 1);
  assert.strictEqual(diff.resolvedCount, 1);
  assert.strictEqual(diff.changedCount, 1);
  assert.strictEqual(diff.added[0].state, 'e_New');
  assert.strictEqual(diff.resolved[0].state, 'e_Old');
  assert.strictEqual(diff.changed[0].before.severity, 'medium');
  assert.strictEqual(diff.changed[0].after.severity, 'high');
});

test('report store saves full results and returns paged array sections', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const reportStore = require('../src/report_store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-report-'));
  try {
    const value = {
      schema: 1,
      summary: { total: 5 },
      files: Array.from({ length: 5 }, (_, i) => ({ name: 'f' + (i + 1) }))
    };
    const meta = reportStore.saveReport(root, 'yt_test', value, { id: 'rpt-test-1' });
    assert.strictEqual(meta.id, 'rpt-test-1');
    assert.ok(fs.existsSync(path.join(root, meta.path)));
    const index = reportStore.readReportSlice(root, { reportId: meta.id });
    assert.strictEqual(index.report.tool, 'yt_test');
    assert.ok(index.sections.some((item) => item.name === 'files' && item.count === 5));
    const page = reportStore.readReportSlice(root, {
      reportId: meta.id, section: 'files', offset: 1, limit: 2
    });
    assert.strictEqual(page.total, 5);
    assert.strictEqual(page.returned, 2);
    assert.strictEqual(page.hasMore, true);
    assert.deepStrictEqual(page.items.map((item) => item.name), ['f2', 'f3']);
    assert.throws(() => reportStore.readReportSlice(root, { reportId: '../bad' }), /非法报告号/);
    assert.ok(reportStore.listReports(root).some((item) => item.id === meta.id));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('result compactor stores oversized results and returns a compact envelope', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { maybeCompressResult } = require('../src/result_compactor');
  const reportStore = require('../src/report_store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-compact-'));
  try {
    const files = Array.from({ length: 20 }, (_, i) => ({
      file: 'app/f' + i + '.c', summary: { varyingBranches: 2 },
      branches: Array.from({ length: 8 }, (_, j) => ({ line: j + 1, condition: 'MODE' })),
      exclusiveBranches: Array.from({ length: 3 }, (_, j) => ({ line: j + 1 }))
    }));
    const value = { schema: 1, summary: { files: 20 }, files: files };
    const compacted = maybeCompressResult(root, 'yt_feature_atlas', value, { saveReport: true });
    assert.strictEqual(compacted.compressed, true);
    const envelope = JSON.parse(compacted.text);
    assert.strictEqual(envelope.compressed, true);
    assert.strictEqual(envelope.files.length, 8);
    assert.strictEqual(envelope.files[0].branches.length, 3);
    assert.strictEqual(envelope.filesOmitted, 12);
    assert.ok(envelope.report.sections.some((item) => item.name === 'files' && item.count === 20));
    const unified = maybeCompressResult(root, 'yt_config_analysis', value, {
      action: 'feature-atlas', saveReport: true
    });
    const unifiedEnvelope = JSON.parse(unified.text);
    assert.strictEqual(unifiedEnvelope.files.length, 8);
    assert.strictEqual(unifiedEnvelope.report.tool, 'yt_config_analysis');
    const page = reportStore.readReportSlice(root, {
      reportId: envelope.report.id, section: 'files', offset: 10, limit: 3
    });
    assert.strictEqual(page.total, 20);
    assert.strictEqual(page.items.length, 3);
    assert.strictEqual(page.items[0].file, 'app/f10.c');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context brief creates a compact handoff and saves it under reports', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { buildContextMarkdown, saveContextBrief } = require('../src/context_brief');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-brief-'));
  try {
    const markdown = buildContextMarkdown({
      root: root,
      generatedAt: '2026-12-19T00:00:00.000Z',
      project: { flavor: 'f429', target: 'Flash', compileCurrent: true, entries: 369 },
      changes: [{ relative: 'core/a.c', lines: [1, 2] }],
      scenarios: [{ name: 'double', flavor: 'F429', target: 'Flash', overrides: { MALL_DOUBLE: 1 } }],
      notes: ['已完成配置沙盘', '下一步做风险增量'],
      reports: [{ id: 'rpt-1', tool: 'yt_feature_atlas', bytes: 1234, path: '.yt/run/reports/rpt-1.json' }]
    });
    assert.ok(markdown.includes('f429 / Flash'));
    assert.ok(markdown.includes('core/a.c：2 行'));
    assert.ok(markdown.includes('下一步做风险增量'));
    assert.ok(markdown.includes('rpt-1'));
    assert.ok(!markdown.includes('"schema"'));
    const saved = saveContextBrief(root, markdown);
    assert.ok(fs.existsSync(path.join(root, saved.path)));
    assert.ok(saved.bytes > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RTOS state map follows helpers, task guards and ISR blocking APIs', () => {
  const path = require('path');
  const { analyzeRtosSources } = require('../src/rtos_state_map');
  const text = [
    'volatile int e_Shared;',
    'volatile int e_Safe;',
    'volatile int e_Locked;',
    'SemaphoreHandle_t e_Mutex;',
    'void helper(void) { e_Shared++; }',
    'void client(void) { helper(); }',
    'void isr_IRQHandler(void) { e_Shared = 2; }',
    'void safeWorker(void) { taskENTER_CRITICAL(); e_Safe = 1; taskEXIT_CRITICAL(); }',
    'void safeIsr_IRQHandler(void) { e_Safe = 2; }',
    'void lockedA(void) { xSemaphoreTake(e_Mutex, 1); e_Locked = 1; xSemaphoreGive(e_Mutex); }',
    'void lockedB(void) { xSemaphoreTake(e_Mutex, 1); e_Locked++; xSemaphoreGive(e_Mutex); }',
    'void bad_IRQHandler(void) { xQueueReceive(gQueue, &x, 0); }',
    'void AppTaskCreate(void) {',
    '  xTaskCreate(client, "client", 128, NULL, 3, NULL);',
    '  xTaskCreate(safeWorker, "safe", 128, NULL, 3, NULL);',
    '  xTaskCreate(lockedA, "lockedA", 128, NULL, 3, NULL);',
    '  xTaskCreate(lockedB, "lockedB", 128, NULL, 3, NULL);',
    '}'
  ].join('\n');
  const result = analyzeRtosSources([{
    file: path.resolve('main.c'), relative: 'main.c', text: text
  }]);
  assert.deepStrictEqual(result.tasks.map((item) => item.name),
    ['client', 'safe', 'lockedA', 'lockedB']);
  const shared = result.states.find((item) => item.name === 'e_Shared');
  assert.ok(shared.owners.tasks.includes('client'));
  assert.ok(shared.owners.isrs.includes('isr_IRQHandler'));
  assert.ok(shared.risks.some((item) => item.code === 'isr-task-shared-state'));
  const safe = result.states.find((item) => item.name === 'e_Safe');
  assert.ok(!safe.risks.some((item) => item.code === 'isr-task-shared-state'));
  const locked = result.states.find((item) => item.name === 'e_Locked');
  assert.ok(locked.accesses.some((item) => item.guards.some((guard) => guard.key === 'mutex:e_Mutex')));
  assert.ok(!locked.risks.some((item) => item.code === 'unprotected-shared-state'));
  assert.ok(result.risks.some((item) => item.code === 'isr-blocking-api' &&
    item.function === 'bad_IRQHandler' && item.api === 'xQueueReceive'));
});

test('RTOS state map masks conditionally inactive branches with current macros', () => {
  const { filterInactiveLines } = require('../src/rtos_state_map');
  const text = [
    '#if MODE == 1',
    'volatile int e_Active;',
    '#else',
    'volatile int e_Inactive;',
    '#endif'
  ].join('\n');
  const masked = filterInactiveLines(text, { MODE: '1' });
  assert.strictEqual(masked.split('\n').length, 5);
  assert.ok(masked.includes('volatile int e_Active;'));
  assert.ok(!masked.includes('e_Inactive'));
});

test('RTOS state map keeps same-named file static variables separate', () => {
  const path = require('path');
  const { analyzeRtosSources } = require('../src/rtos_state_map');
  const a = 'static volatile int s_Flag;\nvoid workerA(void) { s_Flag = 1; }\n';
  const b = 'static volatile int s_Flag;\nvoid workerB(void) { s_Flag = 2; }\n';
  const main = 'void AppTaskCreate(void) {\n' +
    'xTaskCreate(workerA, "a", 128, NULL, 3, NULL);\n' +
    'xTaskCreate(workerB, "b", 128, NULL, 3, NULL);\n}\n';
  const result = analyzeRtosSources([
    { file: path.resolve('a.c'), relative: 'a.c', text: a },
    { file: path.resolve('b.c'), relative: 'b.c', text: b },
    { file: path.resolve('main.c'), relative: 'main.c', text: main }
  ]);
  const flags = result.states.filter((item) => item.name === 's_Flag');
  assert.strictEqual(flags.length, 2);
  assert.deepStrictEqual(flags.map((item) => item.owners.tasks).sort(), [['a'], ['b']]);
  assert.ok(flags.every((item) => item.risks.length === 0));
});

test('RTOS state map resolves same-named static helper functions per file', () => {
  const path = require('path');
  const { analyzeRtosSources } = require('../src/rtos_state_map');
  const a = 'volatile int e_TaskOnly;\n' +
    'static void helper(void) { e_TaskOnly = 1; }\n' +
    'void worker(void) { helper(); }\n';
  const b = 'volatile int e_IsrOnly;\n' +
    'static void helper(void) { e_IsrOnly = 2; }\n' +
    'void other_IRQHandler(void) { helper(); }\n';
  const main = 'void AppTaskCreate(void) {\n' +
    'xTaskCreate(worker, "worker", 128, NULL, 3, NULL);\n}\n';
  const result = analyzeRtosSources([
    { file: path.resolve('a.c'), relative: 'a.c', text: a },
    { file: path.resolve('b.c'), relative: 'b.c', text: b },
    { file: path.resolve('main.c'), relative: 'main.c', text: main }
  ]);
  const taskOnly = result.states.find((item) => item.name === 'e_TaskOnly');
  const isrOnly = result.states.find((item) => item.name === 'e_IsrOnly');
  assert.deepStrictEqual(taskOnly.owners, { tasks: ['worker'], isrs: [] });
  assert.deepStrictEqual(isrOnly.owners, { tasks: [], isrs: ['other_IRQHandler'] });
  assert.strictEqual(taskOnly.risks.length, 0);
  assert.strictEqual(isrOnly.risks.length, 0);
});

test('RTOS state map applies callback owners and ignored states', () => {
  const path = require('path');
  const { analyzeRtosSources } = require('../src/rtos_state_map');
  const text = [
    'volatile int e_CallbackState;',
    'volatile int e_IgnoredTimer;',
    'void gui_callback(void) { e_CallbackState = 1; e_IgnoredTimer = 2; }',
    'void gui_task(void) {}',
    'void AppTaskCreate(void) { xTaskCreate(gui_task, "task_gui", 128, NULL, 3, NULL); }'
  ].join('\n');
  const result = analyzeRtosSources([{
    file: path.resolve('gui.c'), relative: 'gui.c', text: text
  }], {
    stateConfig: {
      callbackOwners: { tasks: { task_gui: ['gui_callback'] } },
      ignoreStates: [{ name: 'e_IgnoredTimer', reason: 'timer-counter' }]
    }
  });
  const callback = result.states.find((item) => item.name === 'e_CallbackState');
  assert.ok(callback);
  assert.deepStrictEqual(callback.owners.tasks, ['task_gui']);
  assert.ok(!result.states.some((item) => item.name === 'e_IgnoredTimer'));
  assert.strictEqual(result.ignoredStates.length, 1);
  assert.strictEqual(result.ignoredStates[0].matched, true);
  assert.strictEqual(result.ignoredStates[0].reason, 'timer-counter');
});

test('RTOS state map classifies handlers and downgrades timer counter pattern', () => {
  const path = require('path');
  const { analyzeRtosSources, handlerKind } = require('../src/rtos_state_map');
  assert.strictEqual(handlerKind('HardFault_Handler'), 'system');
  assert.strictEqual(handlerKind('TIM3_IRQHandler'), 'peripheral');
  const text = [
    'volatile unsigned int e_TimerMs;',
    'void timer_task(void) { e_TimerMs = 0; while (e_TimerMs < 10) {} }',
    'void TIM3_IRQHandler(void) { e_TimerMs++; }',
    'void HardFault_Handler(void) {}',
    'void AppTaskCreate(void) { xTaskCreate(timer_task, "timer", 128, NULL, 3, NULL); }'
  ].join('\n');
  const result = analyzeRtosSources([{
    file: path.resolve('timer.c'), relative: 'timer.c', text: text
  }]);
  const timer = result.states.find((item) => item.name === 'e_TimerMs');
  assert.ok(timer.risks.some((item) => item.code === 'expected-timer-counter' &&
    item.severity === 'low'));
  assert.deepStrictEqual(result.isrs.map((item) => [item.name, item.kind]), [
    ['TIM3_IRQHandler', 'peripheral'],
    ['HardFault_Handler', 'system']
  ]);
});

Promise.all(asyncTests).then(() => require('./submodule_support')().then(() => {
    console.log('ok  code context and component boundary work without Git metadata');
}, (e) => {
  failed += 1;
    console.log('FAIL code context and component boundary work without Git metadata');
  console.log('  ' + (e && e.stack ? e.stack : e));
})).then(() => {
  if (failed) {
    console.log('\n' + failed + ' failed');
    process.exit(1);
  }
  console.log('\nall passed');
});
