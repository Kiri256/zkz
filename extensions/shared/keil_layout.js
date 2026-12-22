'use strict';

const fs = require('fs');
const path = require('path');

// 归一化机型名，f429 返回该值，缺省或其它值返回 h750。扩展宿主线程调用。
function normalizeFlavor(flavor) {
  return String(flavor || '').trim().toLowerCase() === 'f429' ? 'f429' : 'h750';
}

// 状态栏上的机型文字。返回 zkz-keil F429 或 zkz-keil H750。扩展宿主调用。
function flavorBarText(flavor) {
  return 'zkz-keil ' + (normalizeFlavor(flavor) === 'h750' ? 'H750' : 'F429');
}

// 从设置读取函数组装机型参数，返回 flavor 和 target。扩展宿主线程调用。
function layoutOptionsFromGet(get) {
  const read = typeof get === 'function' ? get : function (_key, fallback) { return fallback; };
  const flavor = normalizeFlavor(read('flavor', 'h750'));
  const target = read(
    flavor === 'h750' ? 'h750.target' : 'f429.target',
    flavor === 'h750' ? 'H750_N' : 'Flash'
  );
  return { flavor: flavor, target: target };
}

function resolveKeilLayout(root, options) {
  const opts = options || {};
  const flavor = normalizeFlavor(opts.flavor);
  const target = String(opts.target || '').trim() || (flavor === 'h750' ? 'H750_N' : 'Flash');
  if (flavor === 'h750') {
    const projectFile = path.join(root, 'H750', 'Projects', 'MDK-ARM', 'H750_N.uvprojx');
    const mdk = path.dirname(projectFile);
    return {
      flavor: 'h750',
      mdk: mdk,
      uvproj: 'H750_N.uvprojx',
      projectDir: mdk,
      projectFile: projectFile,
      defaultTarget: target,
      relAxf: path.join('H750', 'Projects', 'MDK-ARM', 'Flash', 'Obj', 'output.axf'),
      relHex: path.join('H750', 'Projects', 'MDK-ARM', 'Flash', 'Obj', 'output.hex')
    };
  }
  const mdk = path.join(root, 'Project', 'MDK-ARM(uV4)');
  let uvproj = 'b_01.uvproj';
  if (!fs.existsSync(path.join(mdk, uvproj))) uvproj = 'b_01.uvprojx';
  const projectFile = path.join(mdk, uvproj);
  return {
    flavor: 'f429',
    mdk: mdk,
    uvproj: uvproj,
    projectDir: mdk,
    projectFile: projectFile,
    defaultTarget: target,
    relAxf: path.join('Project', 'MDK-ARM(uV4)', 'Flash', 'Obj', 'output.axf'),
    relHex: path.join('Project', 'MDK-ARM(uV4)', 'Flash', 'Obj', 'output.hex')
  };
}

module.exports = { normalizeFlavor, flavorBarText, layoutOptionsFromGet, resolveKeilLayout };
