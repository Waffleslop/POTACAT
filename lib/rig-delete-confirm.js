/**
 * lib/rig-delete-confirm.js — the words of the "Delete this rig?" question (#1201).
 *
 * Deleting a rig in Settings > My Rigs used to take one click on the x, with
 * no way back. The renderer now asks first, in the app's own dialog, naming
 * the rig; Cancel is the default so a stray click or Enter removes nothing.
 *
 * Dual-mode: `require()` in tests, `window.RigDeleteConfirm` in the renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RigDeleteConfirm = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * @param {{name?: string}|null} rig
   * @param {{description?: string, isActive?: boolean}} [opts]
   *   description: what the rig connects to (the row's second line).
   *   isActive: this is the radio selected now.
   */
  function rigDeleteConfirm(rig, opts) {
    const o = opts || {};
    const raw = rig && typeof rig.name === 'string' ? rig.name.trim() : '';
    const name = raw || 'Unnamed Rig';
    const lines = [];
    const desc = typeof o.description === 'string' ? o.description.trim() : '';
    lines.push((desc ? desc + '. ' : '') + 'Its connection settings are removed, and you would have to set it up again.');
    if (o.isActive) lines.push('This is the radio you are using now.');
    return {
      title: `Delete the rig "${name}"?`,
      lines,
      goLabel: 'Delete rig',
      cancelLabel: 'Cancel',
      defaultChoice: 'cancel',
    };
  }

  return { rigDeleteConfirm };
}));
