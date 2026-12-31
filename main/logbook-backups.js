'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { startComparison } = require('../lib/logbook-compare-session');
const { startBackups } = require('../lib/logbook-backup-manager');
const { backupSettings, validatePolicy } = require('../lib/logbook-backup-settings');
const { openFolder } = require('../lib/open-folder');
const { isSqliteFile } = require('../lib/adif');

module.exports = function startLogbookBackups({ app, Notification, getLogPath, sendCatLog, canNotify,
  ipcMain, dialog, getWin, shell }) {
  let nextNotice = 0;
  const root = path.join(app.getPath('userData'), 'backups', 'logbooks');
  const prefs = backupSettings(root);
  let manager;
  function start() {
    manager = startBackups({
      root, getLogPath, getPolicy: prefs.get, storeFor: (_, file) => prefs.store(file),
      report(action, err) {
        sendCatLog(`[Logbook backup] WARNING (${action}): ${err.message}`);
        if (Date.now() < nextNotice || !canNotify() || !Notification.isSupported()) return;
        nextNotice = Date.now() + 3600000;
        new Notification({ title: 'POTACAT — logbook backup failed', silent: true,
          body: 'Check the backup drive and available space. See the CAT log for details.' }).show();
      },
    });
    if (ipcMain) ipcMain.handle('logbook-backups', handle);
    return manager;
  }

  async function confirm(message, detail, button) {
    const result = await dialog.showMessageBox(getWin(), { type: 'warning', title: 'Logbook backups',
      message, detail, buttons: ['Cancel', button], defaultId: 0, cancelId: 0 });
    return result.response === 1;
  }

  async function status(file, store) {
    const policy = prefs.get(file);
    const damaged = [];
    let versions = [], pending = [], warning = manager.failure(file);
    try {
      if (policy.location !== root) await fs.promises.access(policy.location);
      versions = await store.list(damaged);
      pending = await store.pending();
    } catch (err) {
      warning = 'Check the backup drive or change folders. ' + err.message;
    }
    return { file, policy, dir: store.dir, custom: policy.location !== root,
      damaged: damaged.length, pending: pending.length, warning,
      versions: versions.map(({ id, created, reason, kind, contacts, compressedBytes, appVersion }) =>
        ({ id, created, reason, kind, contacts, compressedBytes, appVersion })) };
  }

  // Only the native dialogs supply filesystem destinations. A request from
  // a stale settings screen cannot operate on another operator's history.
  let comparison;
  let busy = false;
  async function handle(event, request) {
    const win = getWin();
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return { error: 'Main window required.' };
    if (busy) return { error: 'A backup operation is already in progress.' };
    busy = true;
    try {
      const { action, id, file, policy } = request;
      if (action === 'compare-close') {
        if (comparison && comparison.token === request.token) {
          comparison.close();
          comparison = null;
        }
        return { canceled: true };
      }
      const active = getLogPath();
      if (isSqliteFile(active)) throw new Error('Select an ADIF logbook to use local backups.');
      const store = prefs.store(active);
      const check = () => {
        if (getLogPath() !== active || (action !== 'status' && file !== active)) {
          throw new Error('The active logbook changed. Reopen Backup & Recovery.');
        }
      };
      const run = work => manager.run(() => { check(); return work(); });
      check();
      if (action === 'compare') {
        comparison?.close();
        comparison = startComparison({ file, root: prefs.get(file).location, id }, event.sender);
        return { token: comparison.token };
      }
      if (['compare-status', 'compare-page', 'compare-export'].includes(action)) {
        if (!comparison || comparison.token !== request.token || comparison.file !== active ||
            comparison.root !== prefs.get(active).location) throw new Error('Comparison expired. Compare again.');
        if (action === 'compare-status') return comparison.status();
        if (action === 'compare-page') {
          const { group, offset, candidate } = request;
          return await comparison.request({ group, offset, candidate });
        }
        const choice = await dialog.showSaveDialog(win, { title: 'Export selected backup contacts to a new file',
          defaultPath: 'POTACAT-selected.adi', filters: [{ name: 'ADIF', extensions: ['adi', 'adif'] }] });
        if (choice.canceled) return { canceled: true };
        check();
        return await comparison.request({ indices: request.indices, destination: choice.filePath });
      }
      let message = '';
      if (action === 'manual') {
        await run(() => store.create({ kind: 'manual' }));
        message = 'Manual backup saved and verified.';
      } else if (action === 'verify') {
        await run(() => store.verify(id));
        return { verified: true };
      } else if (action === 'export') {
        const version = await run(() => store.verify(id));
        const stamp = new Date(version.created).toISOString().slice(0, 19).replace(/:/g, '-');
        const choice = await dialog.showSaveDialog(win, { title: 'Export backup to a new ADIF file',
          defaultPath: 'POTACAT-' + stamp + '.adi', filters: [{ name: 'ADIF', extensions: ['adi', 'adif'] }] });
        if (choice.canceled) return { canceled: true };
        await run(() => store.exportAdif(id, choice.filePath));
        return { message: 'Verified and exported to ' + choice.filePath };
      } else if (action === 'open') {
        const { location } = prefs.get(active);
        if (location !== root) await fs.promises.access(location);
        const result = await openFolder(store.dir, { fsp: fs.promises, shell, label: 'backup folder' });
        if (!result.ok) throw new Error(result.error);
        return { message: 'Opened the backup folder.' };
      } else if (action === 'delete') {
        const v = await run(() => store.verify(id));
        if (v.kind !== 'manual') throw new Error('Only manual backups can be deleted individually.');
        if (!await confirm('Delete this manual backup?', new Date(v.created).toLocaleString() +
          ' · ' + v.contacts.toLocaleString() + ' contacts. The active logbook will stay unchanged.', 'Delete backup')) return { canceled: true };
        await run(() => store.deleteManual(id));
        message = 'Manual backup deleted.';
      } else if (action === 'folder' || action === 'default') {
        let location = root;
        if (action === 'folder') {
          const choice = await dialog.showOpenDialog(win, { title: 'Choose a parent folder for POTACAT backups',
            properties: ['openDirectory', 'createDirectory'] });
          if (choice.canceled) return { canceled: true };
          location = path.join(choice.filePaths[0], 'POTACAT Backups');
        }
        if (!await confirm('Change the backup folder?', location +
          '\n\nExisting backups will stay in their current folder. Select that location again to view them.', 'Change folder')) return { canceled: true };
        await fs.promises.mkdir(location, { recursive: true, mode: 0o700 });
        await fs.promises.access(location, fs.constants.W_OK);
        await run(() => prefs.save(active, prefs.get(active), location));
        await manager.reconfigure(active);
        message = 'Backup folder changed.';
      } else if (action === 'save' || action === 'cleanup') {
        const next = action === 'save' ? validatePolicy(policy) : prefs.get(active);
        const plan = await run(() => store.preview(next));
        const remove = next.enabled || action === 'cleanup' ? plan.remove : [];
        if (remove.length) {
          const count = remove.filter(v => v.kind === 'recovery').length;
          const size = remove.reduce((sum, v) => sum + v.compressedBytes, 0);
          const detail = `${remove.length - count} automatic and ${count} recovery copies · ${size.toLocaleString()} bytes.\n` +
            'Manual backups and the active logbook will stay unchanged. This cannot be undone.';
          if (!await confirm(`Remove ${remove.length} backup(s)?`, detail,
            action === 'save' ? 'Save and clean up' : 'Clean up')) return { canceled: true };
        }
        // Persist only after verifying the survivor and candidate set. A
        // failed settings write must not remove any versions.
        let saved = false;
        const persist = () => {
          if (action !== 'save') return;
          prefs.save(active, next);
          saved = true;
        };
        try {
          await run(() => remove.length ? store.rotate(next, new Set(remove.map(v => v.id)), persist) : persist());
        } finally {
          if (saved) await manager.reconfigure(active);
        }
        message = action === 'save' ? 'Backup settings saved.' : remove.length ? 'Cleanup complete.' : 'No backups are due for cleanup.';
      } else if (action !== 'status') throw new Error('Unknown backup operation.');
      return await run(async () => ({ ...(await status(active, prefs.store(active))), message }));
    } catch (err) {
      if (request?.action === 'manual' && err.code === 'ENOENT') {
        return { error: 'Check that the logbook and backup drive are available. Save a contact before backing up.' };
      }
      return { error: err.code === 'EEXIST' ? 'That file already exists. Choose a new filename.' : err.message };
    } finally { busy = false; }
  }
  return { start };
};
