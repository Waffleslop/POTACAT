'use strict';

const path = require('node:path');
const { readSettingsFile, writeSettingsFile } = require('./settings-file');
const { DEFAULTS, planRetention } = require('./logbook-retention');
const { logbookBackups } = require('./logbook-backup');

// Keep the location pointer on this machine, even when the archive lives
// on removable storage. Only a native folder picker can change it.
function validatePolicy(value) {
  const { enabled, days, intervalMinutes, thin, maxBytes } = value;
  if (typeof enabled !== 'boolean' || ![15, 30, 60, 360, 1440].includes(intervalMinutes)
      || !Number.isSafeInteger(days) || days < 1 || days > 36500
      || !Number.isInteger(maxBytes / 1000000) || maxBytes < 1000000 || maxBytes > 1000000000000
      || typeof thin !== 'boolean') throw new Error('Check the backup interval, days and storage limit.');
  const policy = { enabled, days, intervalMinutes, thin, maxBytes };
  planRetention([], policy);
  return policy;
}

function backupSettings(root) {
  const cache = new Map();
  const key = file => logbookBackups(root, file).dir + '.json';
  function get(file) {
    const name = key(file);
    if (!cache.has(name)) {
      const { data, status } = readSettingsFile(name, { keepCorrupt: false });
      if (status === 'missing') cache.set(name, { ...DEFAULTS, enabled: true, location: root });
      else {
        if (!data || !path.isAbsolute(data.location || '')) throw new Error('Cannot read local backup settings.');
        cache.set(name, { ...validatePolicy(data), location: data.location });
      }
    }
    return cache.get(name);
  }
  function save(file, policy, location = get(file).location) {
    const next = { ...validatePolicy(policy), location };
    if (!path.isAbsolute(location)) throw new Error('Select a backup folder.');
    writeSettingsFile(key(file), next);
    cache.set(key(file), next);
  }
  function store(file) {
    const { location } = get(file);
    return logbookBackups(location, file, { requireRoot: location !== root });
  }
  return { get, save, store };
}

module.exports = { backupSettings, validatePolicy };
