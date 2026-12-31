'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { recoveryProfile } = require('../lib/logbook-recovery-plan');
const { recoveryBlock } = require('../lib/logbook-recovery-guard');
const Receipts = require('../lib/logbook-receipts');
const Recovery = require('../lib/logbook-recovery');
const { startComparison } = require('../lib/logbook-compare-session');
const { startBackups } = require('../lib/logbook-backup-manager');
const { backupSettings, validatePolicy } = require('../lib/logbook-backup-settings');
const { openFolder } = require('../lib/open-folder');
const { isSqliteFile } = require('../lib/adif');

module.exports = function startLogbookBackups({ app, Notification, getLogPath, sendCatLog, canNotify,
  ipcMain, dialog, getWin, shell, getSettings, getRecoveryState, afterRecovery, recount }) {
  let nextNotice = 0;
  const root = path.join(app.getPath('userData'), 'backups', 'logbooks');
  const prefs = backupSettings(root);
  const profile = () => recoveryProfile(getSettings?.());
  const block = session => recoveryBlock(getSettings?.(), getRecoveryState?.(), session.profile);
  let manager;
  function start() {
    manager = startBackups({
      root, getLogPath, getPolicy: prefs.get, storeFor: (_, file) => prefs.store(file),
      recoveryBlock: block,
      report(action, err) {
        sendCatLog(`[Logbook backup] WARNING (${action}): ${err.message}`);
        if (action === 'receipt cleanup') return; // Shown in history, independent of backup success.
        if (Date.now() < nextNotice || !canNotify() || !Notification.isSupported()) return;
        nextNotice = Date.now() + 3600000;
        const interrupted = action === 'interrupted recovery';
        new Notification({ title: interrupted ? 'POTACAT — review interrupted recovery' : 'POTACAT — logbook backup failed',
          silent: true, body: interrupted ? 'Open Settings → Logging → Backup & Recovery.' :
            'Check the backup drive and available space. See the CAT log for details.' }).show();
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
    const interruption = await Recovery.interruption(root, file);
    let receipts = [];
    try { receipts = Receipts.list(root, file); }
    catch (err) { warning = [warning, err.message].filter(Boolean).join(' '); }
    return { file, interruption, receipts, policy, dir: store.dir, custom: policy.location !== root,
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
        comparison = startComparison({ file, root: prefs.get(file).location, id, profile: profile() }, event.sender);
        return { token: comparison.token };
      }
      if (['compare-status', 'compare-page', 'compare-export', 'compare-all', 'compare-recover', 'compare-fill', 'compare-replace'].includes(action)) {
        if (!comparison || comparison.token !== request.token || comparison.file !== active ||
            comparison.root !== prefs.get(active).location) throw new Error('Comparison expired. Compare again.');
        function checkProfile() {
          check();
          if (JSON.stringify(comparison.profile) !== JSON.stringify(profile())) {
            comparison.close();
            comparison = null;
            throw new Error('Operator settings changed. Compare again.');
          }
        }
        checkProfile();
        if (action === 'compare-status') return comparison.status();
        if (action === 'compare-page') {
          const { group, offset, candidate } = request;
          const page = await comparison.request({ group, offset, candidate });
          checkProfile();
          return page;
        }
        if (action === 'compare-all') {
          const result = await comparison.request({ selection: 'all' });
          checkProfile();
          return result.error ? result : { indices: result.plan.indices };
        }
        if (['compare-recover', 'compare-fill', 'compare-replace'].includes(action)) {
          const session = comparison;
          const replace = action === 'compare-replace';
          const fieldEdit = replace || action === 'compare-fill';
          if (!fieldEdit && !Array.isArray(request.indices)) throw new Error('Select contacts to recover.');
          // The renderer supplies only a backup index and field names. Values,
          // live index and identity come from the verified worker snapshot.
          const proposal = await session.request(fieldEdit
            ? { fieldRequest: { index: request.index, names: request.names, replace } }
            : { selection: request.indices });
          if (proposal.error) return proposal;
          checkProfile();
          Recovery.assertClear(root, file);
          const reason = block(session);
          if (reason) throw new Error(reason);
          const { plan, edit } = proposal;
          const names = fieldEdit ? Object.keys(edit.values) : [];
          const selected = fieldEdit ? names.length : plan.selected;
          const count = selected.toLocaleString();
          const total = fieldEdit ? session.status().contacts : plan.expected;
          const totalText = total.toLocaleString() + (total === 1 ? ' contact' : ' contacts');
          const detail = [
            'Operator ' + session.profile.operator + ' · Backup from ' + new Date(session.status().created).toLocaleString(),
            file,
          ];
          let title, button;
          if (fieldEdit) {
            detail.push(proposal.date + ' · ' + proposal.time + ' UTC · ' + totalText + ' (unchanged)');
            if (replace) {
              const { name, previous } = edit.replace;
              title = 'Replace ' + name + ' for ' + proposal.call + '?';
              button = 'Replace ' + name + ' locally';
              detail.push('Current ' + name + '\n' + JSON.stringify(previous),
                'Backup ' + name + '\n' + JSON.stringify(edit.values[name]),
                'This overwrites the active value, which may be newer. POTACAT will verify a protected copy first.');
            } else {
              title = 'Fill ' + count + ' blank field' + (selected === 1 ? '' : 's') + ' for ' + proposal.call + '?';
              button = 'Fill blanks locally';
              detail.push(names.map(name => name + ' → ' + JSON.stringify(edit.values[name])).join('\n'),
                'POTACAT will verify a protected copy first. Only the selected blanks and the contact version will change.');
            }
            detail.push('Automatic LoTW uploads and Cloud catch-up will skip this contact. A manual upload or later edit while signed in can still sync it.');
          } else {
            title = 'Recover ' + count + ' missing contact' + (selected === 1 ? '' : 's') + '?';
            button = 'Recover locally';
            detail.push(plan.current.toLocaleString() + ' existing + ' + count + ' missing = ' + totalText,
              'POTACAT will verify a protected copy first. Existing contacts will stay unchanged.',
              'Recovery stays local. A later manual upload or edit while signed in can sync these contacts.');
          }
          if (!await confirm(title, detail.join('\n\n'), button)) return { canceled: true };
          checkProfile();
          const result = fieldEdit ? null : await session.request({ recover: true, indices: plan.indices });
          if (result?.error) return result;
          let outcome;
          try {
            outcome = await manager.recover({ comparison: session,
              eligible: () => comparison === session && getWin() === win && !win.isDestroyed(),
              edit, mutate: fieldEdit ? undefined : rows => rows.concat(result.additions),
              sink(changes) {
                if (fieldEdit ? changes.length !== 1 || changes[0].action !== 'update' || changes[0].fields.APP_POTACAT_UUID !== edit.uuid
                  : changes.length !== selected || changes.some(c => c.action !== 'create')) {
                  throw new Error('Unexpected recovery changes. Review the logbook.');
                }
              } });
          } catch (err) {
            if (await Recovery.interruption(root, file)) return { interrupted: true, message: err.message };
            if (err.code === 'ENOENT') {
              return { error: 'The logbook or backup is unavailable. Check the drive, reopen history and compare again.' };
            }
            throw err;
          }
          session.close();
          comparison = null;
          const change = fieldEdit
            ? (replace ? 'Replaced ' : 'Filled ') + names.join(', ') + ' for ' + proposal.call
            : 'Recovered ' + count + ' locally';
          const message = change + '. ' + totalText + ' in the log. Protected copy saved.';
          const warnings = [outcome.receiptWarning];
          try {
            recount();
            await afterRecovery();
          } catch (err) {
            sendCatLog('[Logbook recovery] Refresh failed: ' + err.message);
            warnings.push('Restart POTACAT to refresh the displays.');
          }
          return { recovered: fieldEdit ? 1 : selected, replaced: replace ? 1 : undefined,
            filled: action === 'compare-fill' ? selected : undefined, warning: warnings.some(Boolean),
            message: [message, ...warnings].filter(Boolean).join(' ') };
        }
        const choice = await dialog.showSaveDialog(win, { title: 'Export selected backup contacts to a new file',
          defaultPath: 'POTACAT-selected.adi', filters: [{ name: 'ADIF', extensions: ['adi', 'adif'] }] });
        if (choice.canceled) return { canceled: true };
        checkProfile();
        return await comparison.request({ indices: request.indices, destination: choice.filePath });
      }
      let message = '';
      if (action === 'manual') {
        await run(() => store.create({ kind: 'manual' }));
        message = 'Manual backup saved. Use Verify to check whether it can be compared.';
      } else if (action === 'check-receipt') {
        const match = await run(() => Receipts.matches(root, file, id));
        check();
        return { message: match ? 'The active log matches the verified recovery result exactly.' :
          'The active log differs from the recovery result. Later contacts or edits can explain this.' };
      } else if (action === 'verify') {
        await run(() => store.verify(id));
        return { verified: true };
      } else if (action === 'export') {
        const version = await run(() => store.verifyArchive(id));
        const stamp = new Date(version.created).toISOString().slice(0, 19).replace(/:/g, '-');
        const choice = await dialog.showSaveDialog(win, { title: 'Export backup to a new ADIF file',
          defaultPath: 'POTACAT-' + stamp + '.adi', filters: [{ name: 'ADIF', extensions: ['adi', 'adif'] }] });
        if (choice.canceled) return { canceled: true };
        await run(() => store.exportAdif(id, choice.filePath));
        return { message: 'Archive integrity checked. Original ADIF exported to ' + choice.filePath };
      } else if (action === 'open') {
        const { location } = prefs.get(active);
        if (location !== root) await fs.promises.access(location);
        const result = await openFolder(store.dir, { fsp: fs.promises, shell, label: 'backup folder' });
        if (!result.ok) throw new Error(result.error);
        return { message: 'Opened the backup folder.' };
      } else if (action === 'delete') {
        const v = await run(() => store.verifyArchive(id));
        if (v.kind !== 'manual') throw new Error('Only manual backups can be deleted individually.');
        if (!await confirm('Delete this manual backup?', new Date(v.created).toLocaleString() +
          ' · ' + v.contacts.toLocaleString() + ' contacts. The active logbook will stay unchanged.', 'Delete backup')) return { canceled: true };
        await run(() => store.deleteManual(id));
        message = 'Manual backup deleted.';
      } else if (action === 'acknowledge') {
        const notice = await run(() => Recovery.interruption(root, file));
        if (!notice?.token || notice.token !== request.token) throw new Error('Review the recovery notice again.');
        if (!await confirm('Dismiss this recovery notice?', notice.message +
          '\n\nThis clears the interruption record. The protected copy and active log will stay unchanged.', 'Dismiss notice')) {
          return { canceled: true };
        }
        await run(() => Recovery.acknowledge(root, file, store, notice, check));
        message = 'Recovery notice dismissed. The protected copy is still available.';
      } else if (action === 'delete-safety') {
        const v = await run(async () => {
          Recovery.assertClear(root, file);
          return store.verify(id);
        });
        if (v.kind !== 'safety') throw new Error('Select a protected copy.');
        if (!await confirm('Permanently delete this protected copy?', new Date(v.created).toLocaleString() +
          ' · ' + v.contacts.toLocaleString() + ' contacts. This removes the snapshot from before recovery. This cannot be undone.',
          'Delete protected copy')) return { canceled: true };
        await run(() => {
          Recovery.assertClear(root, file);
          return store.deleteSafety(id);
        });
        message = 'Protected copy deleted.';
      } else if (action === 'folder' || action === 'default') {
        Recovery.assertClear(root, file);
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
        const first = action === 'save' && next.enabled && !plan.survivors.length &&
          (!prefs.get(active).enabled || plan.remove.length > 0);
        const remove = next.enabled || action === 'cleanup' ? plan.remove : [];
        if (remove.length) {
          const count = remove.filter(v => v.kind === 'recovery').length;
          const size = remove.reduce((sum, v) => sum + v.compressedBytes, 0);
          const detail = `${remove.length - count} automatic and ${count} recovery copies · ${size.toLocaleString()} bytes.\n` +
            (first ? 'POTACAT will first create and verify an automatic backup. An empty log defers cleanup.\n' : '') +
            'Manual backups and the active logbook will stay unchanged. This cannot be undone.';
          if (!await confirm(`Remove ${remove.length} backup(s)?`, detail,
            action === 'save' ? 'Save and clean up' : 'Clean up')) return { canceled: true };
        }
        // Persist only after verifying the survivor and candidate set. A
        // failed settings write must not remove any versions.
        let saved = false, captured = false;
        const persist = () => {
          check();
          if (action !== 'save') return;
          prefs.save(active, next);
          saved = true;
        };
        try {
          await run(async () => {
            if (first) {
              captured = await manager.firstAutomatic(active, store);
              if (!captured) {
                message = 'Backup schedule enabled. Cleanup deferred until an automatic copy can be verified.';
                return persist();
              }
            }
            if (!remove.length) return persist();
            await store.rotate(next, new Set(remove.map(v => v.id)), persist);
          });
        } finally {
          if (saved) await manager.reconfigure(active, captured);
        }
        message ||= action === 'save' ? 'Backup settings saved.' : remove.length ? 'Cleanup complete.' : 'No backups are due for cleanup.';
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
