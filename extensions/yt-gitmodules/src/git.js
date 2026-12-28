'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

/** 执行一条 Git 命令并返回标准输出和标准错误；异步调用，不阻塞扩展宿主线程。 */
function runGit(cwd, args, options) {
  const opts = options || {};
  const execOptions = {
    cwd: cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024
  };
  if (Number.isFinite(opts.timeout) && opts.timeout > 0) execOptions.timeout = opts.timeout;
  if (opts.env && typeof opts.env === 'object') execOptions.env = Object.assign({}, process.env, opts.env);
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd].concat(args), execOptions, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') });
        return;
      }
      const wrapped = new Error(String(stderr || error.message || error).trim());
      wrapped.code = error.code;
      wrapped.stdout = String(stdout || '');
      wrapped.stderr = String(stderr || '');
      wrapped.args = args.slice();
      if (opts.allowFailure) resolve({ ok: false, error: wrapped, stdout: wrapped.stdout, stderr: wrapped.stderr });
      else reject(wrapped);
    });
  });
}

/** 执行 Git 命令并返回去掉首尾空白的文本；命令层和扩展宿主均可异步调用。 */
async function gitText(cwd, args) {
  const result = await runGit(cwd, args);
  return result.stdout.trim();
}

/** 允许失败地执行 Git 命令并返回是否成功及输出；异步调用，不阻塞扩展宿主线程。 */
async function tryGit(cwd, args, options) {
  return runGit(cwd, args, Object.assign({ allowFailure: true }, options || {}));
}

/** 把目录解析成 Git 仓库顶层目录，失败返回空值；异步调用，不阻塞扩展宿主线程。 */
async function findGitRoot(dir) {
  if (!dir) return '';
  let resolvedDir;
  try {
    if (!fs.statSync(dir).isDirectory()) return '';
    resolvedDir = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
  } catch (_) {
    return '';
  }
  const result = await tryGit(resolvedDir, ['rev-parse', '--show-toplevel']);
  if (!result.ok) return '';
  const root = result.stdout.trim();
  return root ? path.resolve(root) : '';
}

/** 判断路径是否位于指定根目录内，并返回对应绝对路径；扩展宿主和命令层调用。 */
function inside(root, relative) {
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('路径必须位于产品仓内: ' + relative);
  return target;
}

/** 规范化两个路径并判断是否指向同一目录，避免把外层仓库误认成子模块根。 */
function samePath(left, right) {
  if (!left || !right) return false;
  const normalize = (value) => {
    let resolved = path.resolve(value);
    try { resolved = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(value) : fs.realpathSync(value); } catch (_) { /* 路径不存在时仍按字面值比较 */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

module.exports = { runGit, gitText, tryGit, findGitRoot, inside, samePath };
