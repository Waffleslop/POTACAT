// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Showing a remote shack's Custom CAT buttons, CW macros and watchlist on the
// desktop that is driving it. Idea and first version: yancmo1 (PR #1405).
//
// The shack's values are held HERE and nowhere else. They are never put into
// this computer's settings, its window's local storage or its settings file,
// so there is nothing to restore when the link ends or POTACAT quits. The
// window draws view() while there is one; Settings always holds this
// computer's own values, except the CW macro editor, which says so.
//
// Edits go to the shack as the messages a phone already sends:
//   save-custom-cat-buttons, save-cw-macros (the Hunter bank) and
//   watchlist-edit. There is no message for the Activator (Run) bank or the
//   watchlist groups, so those two are shown and cannot be changed here.
// An edit names the shack it was made against. If that shack is no longer the
// one linked, it is refused and the operator is told; it never lands on
// another shack or on this computer.
//
// Off unless the operator turns it on for that shack. Never on a Guest Pass.
// Left out on purpose: Enter Sends Message (it would change what Enter does on
// this computer), the licence class, and split and filter widths (the shack
// applies its own when it tunes).
//
// Pure. main.js owns the link.
'use strict';

const CwBanks = require('./cw-banks');
const CustomCatFollow = require('./custom-cat-follow');
const WatchlistEdit = require('./watchlist-edit');

const has = (o, k) => !!o && typeof o === 'object' && o[k] !== undefined;
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** Is the switch on for this saved shack? */
function mirrorOn(target) {
  return !!(target && target.kind !== 'pass' && target.mirrorSettings === true);
}
/** May the switch be shown for it? */
function mirrorOffered(target) { return !!(target && target.kind !== 'pass'); }

function createShackMirror() {
  let shack = null;    // { targetId, name }
  let linked = false;
  let watchSync = false;
  let blob = {};       // the shack's settings as last sent; kept while the switch is off so turning it on works at once
  let rigs = { list: [], activeRigId: null };
  let on = false;

  const cwKnown = () => has(blob, 'remoteCwBanks') || has(blob, 'remoteCwMacros');
  function cwBanks() {
    const b = blob.remoteCwBanks && typeof blob.remoteCwBanks === 'object' ? blob.remoteCwBanks : {};
    const sp = Array.isArray(b.sp) ? b.sp : blob.remoteCwMacros;
    // The shack's own rule fills what it has never saved, not this computer's macros.
    const r = CwBanks.banksFromSettings({ cwMacros: sp, ...(Array.isArray(b.run) ? { cwMacrosRun: b.run } : {}) });
    return { run: r.run, sp: r.sp };
  }

  return {
    /** The link is up: a fresh start, so nothing of an earlier shack shows. */
    connected(target, settingsBlob, serverCapabilities) {
      if (!shack || shack.targetId !== target.id) rigs = { list: [], activeRigId: null };
      shack = { targetId: target.id, name: String(target.name || 'the shack') };
      blob = clone(settingsBlob && typeof settingsBlob === 'object' ? settingsBlob : {});
      watchSync = Array.isArray(serverCapabilities) && serverCapabilities.includes('watchlist-sync');
      on = mirrorOn(target);
      linked = true;
    },
    /** The link dropped and is being retried: keep showing the shack's, take no edits. */
    linkDown() { linked = false; },
    settingsUpdate(patch) { if (shack && patch && typeof patch === 'object') Object.assign(blob, clone(patch)); },
    rigsUpdate(list, activeRigId) {
      rigs = { list: (Array.isArray(list) ? list : []).map((r) => ({ id: String((r && r.id) || ''), name: String((r && r.name) || 'Radio') })).filter((r) => r.id), activeRigId: activeRigId || null };
    },
    setOn(target) { if (shack && target && target.id === shack.targetId) on = mirrorOn(target); },
    rename(target) { if (shack && target && target.id === shack.targetId) shack.name = String(target.name || 'the shack'); },
    clear() { shack = null; linked = false; on = false; blob = {}; rigs = { list: [], activeRigId: null }; },

    /**
     * What the window shows instead of this computer's own, or null.
     * A part the shack never sent (an older POTACAT) is null: this computer's
     * own stays. A part the shack sent as empty is empty.
     */
    view() {
      if (!shack || !on) return null;
      return {
        targetId: shack.targetId,
        name: shack.name,
        linked,
        customCatButtons: has(blob, 'customCatButtons') ? CustomCatFollow.capSlots(clone(blob.customCatButtons)) : null,
        rigs: clone(rigs.list),
        activeRigId: rigs.activeRigId,
        cwBanks: cwKnown() ? cwBanks() : null,
        watchlist: has(blob, 'watchlist') ? String(blob.watchlist || '') : null,
        watchlistGroups: has(blob, 'watchlistGroups') ? (Array.isArray(blob.watchlistGroups) ? clone(blob.watchlistGroups) : []) : null,
        canEditWatchlist: watchSync,
      };
    },

    /**
     * An edit made here. { ok, message } with the message to send, or
     * { ok: false, error } in words for the operator.
     */
    edit(kind, targetId, payload) {
      if (!shack || !on || shack.targetId !== targetId) return { ok: false, error: 'Not saved: this computer is no longer showing that shack’s setup.' };
      if (!linked) return { ok: false, error: `Not saved: the link to ${shack.name} is down.` };
      if (kind === 'custom-cat' && Array.isArray(payload) && has(blob, 'customCatButtons')) {
        const buttons = CustomCatFollow.capSlots(clone(payload));
        blob.customCatButtons = clone(buttons);
        return { ok: true, message: { type: 'save-custom-cat-buttons', buttons } };
      }
      if (kind === 'cw-hunter' && Array.isArray(payload) && cwKnown()) {
        const { run } = cwBanks();
        const macros = CwBanks.banksFromSettings({ cwMacros: payload }).sp;
        blob.remoteCwMacros = clone(macros);
        blob.remoteCwBanks = { ...(blob.remoteCwBanks || {}), sp: clone(macros), run };
        return { ok: true, message: { type: 'save-cw-macros', macros } };
      }
      if (kind === 'watchlist' && payload && has(blob, 'watchlist')) {
        if (!watchSync) return { ok: false, error: `Not saved: ${shack.name} runs an older POTACAT that cannot change its watchlist from here.` };
        // By operation, on the shack's list as it is then: two edits at once both land.
        const op = { add: Array.isArray(payload.add) ? payload.add : [], remove: Array.isArray(payload.remove) ? payload.remove : [] };
        const r = WatchlistEdit.applyWatchlistEdit(blob.watchlist, op);
        if (r.rejected.length) return { ok: false, error: 'Not a watchlist entry: ' + r.rejected.join(', ') };
        blob.watchlist = r.next;
        return { ok: true, message: { type: 'watchlist-edit', ...op } };
      }
      return { ok: false, error: `Not saved: ${shack.name} did not send that part of its setup.` };
    },
  };
}

module.exports = { mirrorOn, mirrorOffered, createShackMirror };
