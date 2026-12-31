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

async function applyBackupPolicy({ action, policy, file, store, prefs, manager, run, check, confirm }) {
  const saving = action === 'save';
  const next = saving ? validatePolicy(policy) : prefs.get(file);
  const resume = saving && next.enabled && !prefs.get(file).enabled;
  const plan = await run(() => store.preview(next));
  const protect = resume || (saving && next.enabled && !plan.survivors.length && plan.remove.length > 0);
  let remove = next.enabled || !saving ? plan.remove : [];
  let current, saved = false;

  async function approve(updated = false) {
    if (!remove.length) return true;
    const count = remove.filter(v => v.kind === 'recovery').length;
    const size = remove.reduce((sum, v) => sum + v.compressedBytes, 0);
    const detail = `${remove.length - count} automatic and ${count} recovery copies · ${size.toLocaleString()} bytes.\n` +
      (updated ? 'The new backup changed this list. Cancel keeps the backup and your previous settings.\n' :
        protect ? 'POTACAT will first verify a backup of the current log. An empty log defers cleanup.\n' : '') +
      'Manual backups and the active logbook will stay unchanged. This cannot be undone.';
    return confirm(`Remove ${remove.length} backup(s)?`, detail, saving ? 'Save and clean up' : 'Clean up');
  }

  function persist() {
    check();
    if (!saving) return;
    prefs.save(file, next);
    saved = true;
  }

  if (!await approve()) return { canceled: true };
  try {
    if (protect) {
      const revised = await run(async () => {
        current = await manager.captureForSettings(file, store);
        if (!current) return;
        return store.preview(next);
      });
      if (!current) {
        await run(persist);
        return { message: 'Backup schedule enabled. Cleanup deferred until an automatic copy can be verified.' };
      }
      // Only the capture itself may change history between the two previews.
      const ids = new Set([...plan.keep, ...plan.remove, current].map(v => v.id));
      const history = [...revised.keep, ...revised.remove];
      if (history.length !== ids.size || history.some(v => !ids.has(v.id))) {
        throw new Error('Backup history changed. Review cleanup again.');
      }
      const previous = new Set(remove.map(v => v.id));
      remove = revised.remove;
      if ((previous.size !== remove.length || remove.some(v => !previous.has(v.id))) && !await approve(true)) {
        return { canceled: true };
      }
    }
    if (!remove.length) await run(persist);
    else {
      // Rotation rechecks the approved IDs and verifies every required
      // survivor before persisting settings and removing the first copy.
      const expected = new Set(remove.map(v => v.id));
      try {
        await run(() => store.rotate(next, expected, persist, current));
      } catch (err) {
        if (!resume || err.code !== 'OLDER_SURVIVOR_INVALID') throw err;
        if (!await confirm('Enable automatic backups without cleanup?', err.message +
          '\nAll copies will be kept. Scheduled cleanup will retry later.', 'Enable without cleanup')) {
          return { canceled: true };
        }
        await run(async () => {
          await store.checkCurrent(current);
          persist();
        });
        return { message: 'Backup schedule enabled. Cleanup deferred. All copies kept.' };
      }
    }
    return { message: saving ? 'Backup settings saved.' : remove.length ? 'Cleanup complete.' : 'No backups are due for cleanup.' };
  } catch (err) {
    if (!resume || saved) throw err;
    throw new Error('Automatic backups remain paused. Check the logbook and backup drive. ' + err.message, { cause: err });
  } finally {
    if (saved) await manager.reconfigure(file, !!current);
  }
}

module.exports = { backupSettings, validatePolicy, applyBackupPolicy };
