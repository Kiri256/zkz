'use strict';

const { slashRel, isSourceExt } = require('./paths');

/** git diff --name-status -z：状态与路径分字段，以 NUL 结尾。R/C 为 status\\0old\\0new\\0，其余为 status\\0path\\0。 */
function parseNameStatusZ(out) {
  const added = [];
  const removed = [];
  const records = [];
  const parts = String(out || '').split('\0');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const code = rec.charAt(0);
    if (code === 'R' || code === 'C') {
      const oldPath = slashRel(parts[i + 1] || '');
      const newPath = slashRel(parts[i + 2] || '');
      if (oldPath) removed.push(oldPath);
      if (newPath) added.push(newPath);
      records.push({ status: code, oldPath: oldPath, path: newPath });
      i += 2;
    } else {
      const p = slashRel(parts[i + 1] || '');
      i += 1;
      if (!p) continue;
      if (code === 'D') {
        removed.push(p);
        records.push({ status: 'D', path: p, oldPath: p });
      } else {
        added.push(p);
        records.push({ status: code, path: p, oldPath: '' });
      }
    }
  }
  return { added: added, removed: removed, records: records };
}

function parsePorcelainZ(out) {
  const set = new Set();
  const parts = String(out || '').split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    const status = rec.slice(0, 2);
    const pathname = rec.slice(3);
    if (pathname) set.add(slashRel(pathname));
    // Porcelain -z puts the destination first, then the unprefixed origin.
    if (/[RC]/.test(status) && i + 1 < parts.length) set.add(slashRel(parts[++i]));
  }
  return set;
}

function parseNameOnlyZ(out) {
  const names = [];
  const parts = String(out || '').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rel = slashRel(parts[i]);
    if (rel) names.push(rel);
  }
  return names;
}

function unquoteGitPath(token) {
  if (!token || token.charAt(0) !== '"') return token;
  const bytes = [];
  for (let i = 1; i < token.length; i++) {
    const c = token.charAt(i);
    if (c === '"') break;
    if (c !== '\\') {
      bytes.push(token.charCodeAt(i) & 0xff);
      continue;
    }
    const n = token.charAt(++i);
    if (n === 'n') bytes.push(10);
    else if (n === 't') bytes.push(9);
    else if (n === 'r') bytes.push(13);
    else if (n === '\\' || n === '"') bytes.push(n.charCodeAt(0));
    else if (n === 'a') bytes.push(7);
    else if (n === 'b') bytes.push(8);
    else if (n === 'v') bytes.push(11);
    else if (n === 'f') bytes.push(12);
    else if (n >= '0' && n <= '7') {
      let oct = n;
      for (let k = 0; k < 2 && i + 1 < token.length; k++) {
        const d = token.charAt(i + 1);
        if (d < '0' || d > '7') break;
        oct += d;
        i += 1;
      }
      bytes.push(parseInt(oct, 8));
    } else if (n) bytes.push(n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

function gitBPath(header) {
  const line = String(header || '').trim();
  if (!line) return '';
  if (line.charAt(0) === '"') {
    const tokens = [];
    let i = 0;
    while (i < line.length) {
      if (line.charAt(i) === '"') {
        let j = i + 1;
        let token = '"';
        while (j < line.length) {
          const c = line.charAt(j);
          token += c;
          if (c === '\\') {
            j += 1;
            if (j < line.length) token += line.charAt(j);
            j += 1;
            continue;
          }
          j += 1;
          if (c === '"') break;
        }
        tokens.push(unquoteGitPath(token));
        i = j;
        continue;
      }
      if (line.charAt(i) === ' ') { i += 1; continue; }
      let j = i;
      while (j < line.length && line.charAt(j) !== ' ') j += 1;
      tokens.push(line.slice(i, j));
      i = j;
    }
    const b = tokens.length >= 2 ? tokens[1] : '';
    return slashRel(b.indexOf('b/') === 0 ? b.slice(2) : b);
  }
  const idx = line.lastIndexOf(' b/');
  if (idx < 0) return '';
  return slashRel(line.slice(idx + 3));
}

// 把路径分成几段，避免命令行过长。返回路径数组的数组。扩展宿主调用。
function pathBatches(paths) {
  const batches = [];
  let batch = [];
  let size = 0;
  for (let i = 0; i < paths.length; i++) {
    const rel = paths[i];
    const extra = String(rel).length + 1;
    if (batch.length && size + extra > 24000) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(rel);
    size += extra;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

// 补丁里真正出现的路径。textconv 把两边变成一样时，git 不会写出这一段。返回相对路径。扩展宿主调用。
function parseDiffPaths(text) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const out = [];
  const re = /^diff --git (.*)$/gm;
  let m;
  while ((m = re.exec(src))) {
    const rel = gitBPath(m[1]);
    if (rel) out.push(rel);
  }
  return out;
}

// 工作区或索引标成已改、但补丁里没有的源文件。返回这些路径。扩展宿主调用。
function encodingMismatchFrom(porcelain, unstagedNames, stagedNames, skip, repoRoot) {
  const changed = new Set();
  (unstagedNames || []).forEach((rel) => { if (rel) changed.add(slashRel(rel)); });
  (stagedNames || []).forEach((rel) => { if (rel) changed.add(slashRel(rel)); });
  const parts = String(porcelain || '').split('\0');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    if (/[RC]/.test(xy)) {
      i += 1;
      continue;
    }
    const rel = slashRel(rec.slice(3));
    if (!rel || !isSourceExt(rel, repoRoot)) continue;
    if (xy.charAt(0) !== 'M' && xy.charAt(1) !== 'M') continue;
    if (changed.has(rel)) continue;
    if (typeof skip === 'function' && skip(rel)) continue;
    out.push(rel);
  }
  return out;
}

module.exports = { parseNameStatusZ, parsePorcelainZ, parseNameOnlyZ, parseDiffPaths, pathBatches, encodingMismatchFrom };
