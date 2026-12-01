'use strict';

const loadShared = require('./load_shared');
const { resolveKeilLayout: resolveShared, layoutOptionsFromGet } = loadShared('keil_layout');
const cfg = require('./keil_config');
const settings = loadShared('zkz_settings');

function resolveKeilLayout(root) {
  return resolveShared(root, layoutOptionsFromGet(function (key, fallback) {
    if (key === 'flavor') return settings.get(root, '', 'flavor', fallback);
    return cfg.get(root, key, fallback);
  }));
}

function discoverFlavor(root) {
  return resolveKeilLayout(root).flavor;
}

module.exports = { resolveKeilLayout, discoverFlavor };
