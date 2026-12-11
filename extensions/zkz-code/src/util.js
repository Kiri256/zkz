'use strict';

const vscode = require('vscode');
const loadShared = require('./load_shared');

const output = vscode.window.createOutputChannel('zkz Code');

function log(msg) {
  output.appendLine('[' + new Date().toLocaleTimeString() + '] ' + msg);
}

async function withProgress(title, fn) {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title },
    async () => fn()
  );
}

function showInfoAuto(message, ms) {
  return loadShared('notice').showNotice(message, ms);
}

module.exports = { output, log, withProgress, showInfoAuto };
