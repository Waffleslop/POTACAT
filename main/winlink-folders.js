const WinlinkDeleted = require('../lib/winlink-deleted'); // POTACAT's Deleted folder inside Pat's mailbox, and its purge (#475)
const WinlinkMailActions = require('../lib/winlink-mail-actions'); // Archive, Deleted, Reply all: which moves and buttons (#462, #475)
const WinlinkStateLib = require('../lib/winlink-state');

module.exports = function startWinlinkFolders({
  ipcMain, patOwner, settingsOwner, winlinkPaths, winlinkLog, winlinkState, winlinkPushMailbox, winlinkRefreshMailboxes, winlinkPush,
}) {
let settings = null;
let patClient = null;
patOwner.watch((p) => { patClient = p; });
settingsOwner.watch((s) => { settings = s; });

// ── Folders (#462, #475): Archive, the Deleted folder, Restore ───────────
// Which moves exist is lib/winlink-mail-actions.js; the Deleted folder's
// files, paths and purge are lib/winlink-deleted.js. Every move but one is
// Pat's own (POST /api/mailbox/<to> + X-Pat-SourcePath): Pat cannot move a
// message INTO the Outbox, so a deleted Outbox message is put back with the
// same rename, done here.

/** Pat's mailbox directory for this station (<mbox>/<MYCALL>), or null with no callsign. */
function winlinkMailboxDir() {
  return WinlinkDeleted.mailboxDir(winlinkPaths().mbox, settings.myCallsign);
}

async function winlinkRefreshDeleted() {
  let list = [];
  try { list = (await WinlinkDeleted.readAll(winlinkMailboxDir())).map(WinlinkDeleted.listEntry); }
  catch (e) { winlinkLog(`could not list Deleted: ${e.message}`); }
  winlinkState.applyMailbox(WinlinkDeleted.DELETED, list);
  winlinkPushMailbox(WinlinkDeleted.DELETED);
}

const _wlName = (b) => WinlinkMailActions.folderName(b);

/**
 * Move one message. box 'deleted' is a Restore (to = the folder to go back
 * to; '' = where it came from); to 'deleted' is Delete. Archive and back are
 * plain Pat moves.
 */
async function winlinkMove(box, mid, to) {
  box = String(box || ''); mid = String(mid || ''); to = String(to || '');
  if (box === WinlinkDeleted.DELETED) return winlinkRestore(mid, to);
  if (to === WinlinkDeleted.DELETED) return winlinkDelete(box, mid);
  if (!WinlinkMailActions.canMove(box, to)) return { ok: false, error: `A message cannot be moved from ${_wlName(box)} to ${_wlName(to)}.` };
  if (!WinlinkDeleted.validMid(mid)) return { ok: false, error: 'That is not a message id.' };
  if (!patClient) return { ok: false, error: 'Pat is not running' };
  try {
    await patClient.move(box, mid, to);
  } catch (e) {
    return { ok: false, error: `Could not move the message to ${_wlName(to)}: ${e.message}` };
  }
  winlinkLog(`moved message ${mid} from ${_wlName(box)} to ${_wlName(to)}`);
  winlinkState.remove(box, mid);
  await winlinkRefreshMailboxes([box, to]);
  return { ok: true };
}

/**
 * Delete = move to the Deleted folder (#475). Pat's copy of the message (body
 * included) is saved first as deleted/<mid>.json with where it came from, so
 * the folder can be listed and read without Pat; then Pat moves the file.
 * In the Deleted folder itself, Delete is for good.
 */
async function winlinkDelete(box, mid) {
  box = String(box || ''); mid = String(mid || '');
  if (box === WinlinkDeleted.DELETED) return winlinkDeleteForGood(mid);
  if (!WinlinkStateLib.BOXES.includes(box)) return { ok: false, error: 'There is no such folder.' };
  if (!WinlinkDeleted.validMid(mid)) return { ok: false, error: 'That is not a message id.' };
  if (!patClient) return { ok: false, error: 'Pat is not running' };
  const dir = winlinkMailboxDir();
  if (!WinlinkDeleted.paths(dir, mid)) return { ok: false, error: 'Set your callsign in Settings first' };
  let msg;
  try { msg = await patClient.message(box, mid); }
  catch (e) { return { ok: false, error: `Could not read the message to keep a copy in Deleted: ${e.message}` }; }
  try {
    await WinlinkDeleted.save(dir, WinlinkDeleted.makeRecord(msg, box, Date.now()));
    await patClient.move(box, mid, WinlinkDeleted.DELETED);
  } catch (e) {
    await WinlinkDeleted.forget(dir, mid).catch(() => {});
    return { ok: false, error: `Could not move the message to Deleted: ${e.message}` };
  }
  winlinkLog(`moved message ${mid} from ${_wlName(box)} to Deleted`);
  winlinkState.remove(box, mid);
  winlinkPushMailbox(box);
  await winlinkRefreshDeleted();
  winlinkPush();
  return { ok: true };
}

/** Restore from Deleted: back where it came from, or to the folder asked for. */
async function winlinkRestore(mid, to) {
  const dir = winlinkMailboxDir();
  const rec = WinlinkDeleted.validMid(mid) ? await WinlinkDeleted.readOne(dir, mid) : null;
  if (!rec) return { ok: false, error: 'That message is no longer in Deleted.' };
  const target = to || rec.fromBox;
  if (!WinlinkMailActions.canMove(WinlinkDeleted.DELETED, target)) return { ok: false, error: `A message cannot be restored to ${_wlName(target)}.` };
  try {
    if (target === 'out') await WinlinkDeleted.restoreToOutbox(dir, mid);
    else {
      if (!patClient) return { ok: false, error: 'Pat is not running' };
      await patClient.move(WinlinkDeleted.DELETED, mid, target);
    }
    await WinlinkDeleted.forget(dir, mid);
  } catch (e) {
    return { ok: false, error: e && e.code === 'ENOENT' ? 'The message file is no longer in the Deleted folder.' : `Could not restore the message: ${e.message}` };
  }
  winlinkLog(`restored message ${mid} from Deleted to ${_wlName(target)}`);
  await winlinkRefreshMailboxes([WinlinkDeleted.DELETED, target]);
  return { ok: true };
}

async function winlinkDeleteForGood(mid) {
  if (!WinlinkDeleted.validMid(mid)) return { ok: false, error: 'That is not a message id.' };
  try { await WinlinkDeleted.removeForGood(winlinkMailboxDir(), mid); }
  catch (e) { return { ok: false, error: `Could not delete the message: ${e.message}` }; }
  winlinkLog(`deleted message ${mid} for good`);
  await winlinkRefreshDeleted();
  winlinkPush();
  return { ok: true };
}

/** Remove for good what has been in Deleted longer than the setting (winlinkDeletedDays; 0 = never). */
async function winlinkPurgeDeleted(why) {
  const days = WinlinkMailActions.deletedDays(settings.winlinkDeletedDays);
  if (!days) return;
  let removed = [];
  try { removed = await WinlinkDeleted.purge(winlinkMailboxDir(), days, Date.now()); }
  catch (e) { winlinkLog(`Deleted folder: could not empty it (${why}): ${e.message}`); return; }
  if (!removed.length) return;
  winlinkLog(`Deleted folder (${why}): removed ${removed.length} message${removed.length === 1 ? '' : 's'} deleted more than ${days} days ago`);
  await winlinkRefreshDeleted();
  winlinkPush();
}

// At Winlink start and once a day after that.
let _winlinkPurgeTimer = null;
function winlinkArmDeletedPurge() {
  winlinkPurgeDeleted('Winlink start');
  if (_winlinkPurgeTimer) return;
  _winlinkPurgeTimer = setInterval(() => winlinkPurgeDeleted('daily'), 24 * 3600 * 1000);
  if (_winlinkPurgeTimer.unref) _winlinkPurgeTimer.unref();
}

async function winlinkAttachment(box, mid, name) {
  if (!patClient) return { ok: false, error: 'Pat is not running' };
  try { return { ok: true, data: await patClient.attachment(box, mid, name) }; }
  catch (e) { return { ok: false, error: e.message }; }
}

// The mail window's own messages, answered here. Called by main.js at start.
function register() {
  ipcMain.handle('winlink-cmd-list', async (_e, box) => {
    const b = WinlinkStateLib.FOLDERS.includes(box) ? box : 'in';
    await winlinkRefreshMailboxes([b]);
    return { ok: true, box: b, messages: winlinkState.list(b) };
  });
  ipcMain.handle('winlink-cmd-delete', (_e, /** @type {any} */ { box, mid } = {}) => winlinkDelete(String(box), String(mid)));
  ipcMain.handle('winlink-cmd-move', (_e, /** @type {any} */ { box, mid, to } = {}) => winlinkMove(String(box || ''), String(mid || ''), String(to || '')));
}

return {
  register,
  winlinkRefreshDeleted, winlinkArmDeletedPurge, winlinkMailboxDir, winlinkAttachment, winlinkDelete,
  winlinkMove, winlinkPurgeDeleted,
};
};
