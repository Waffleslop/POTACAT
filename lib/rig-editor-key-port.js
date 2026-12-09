/**
 * lib/rig-editor-key-port.js — what the CW Key Port box holds while the rig
 * editor is open, and after it closes (#1247).
 *
 * The box is shared: Settings saves it as the active key port, and the rig
 * editor saves it into the rig being edited. Opening the editor only wrote
 * the box when the rig had a port, so editing a rig without one showed (and
 * saved into it) the last rig's port. Closing the editor left the edited
 * rig's port in the box, so the next Settings save could make it the active
 * key port.
 *
 * Dual-mode: `require()` in tests, `window.RigEditorKeyPort` in the renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RigEditorKeyPort = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * The box value when the editor opens: the edited rig's own port, or empty
   * for a rig without one and for a new rig.
   * @param {'add'|'edit'} mode
   * @param {{cwKeyPort?: string}|null} rig
   */
  function keyPortForEditor(mode, rig) {
    if (mode !== 'edit' || !rig) return '';
    return typeof rig.cwKeyPort === 'string' ? rig.cwKeyPort : '';
  }

  /**
   * The box value when the editor closes.
   * @param {object} o
   * @param {string|null} o.prior       the box before the editor opened (null: no editor was open)
   * @param {string} o.current          the box now
   * @param {boolean} o.saved           the edit was saved
   * @param {string|null} o.editedRigId the rig edited (null for a new rig)
   * @param {string|null} o.activeRigId the rig in use
   * @returns {string}
   */
  function keyPortAfterEditor({ prior, current, saved, editedRigId, activeRigId } = {}) {
    const cur = typeof current === 'string' ? current : '';
    if (typeof prior !== 'string') return cur;
    // A saved edit of the rig in use: its port is the active key port now.
    if (saved && editedRigId && editedRigId === activeRigId) return cur;
    return prior;
  }

  return { keyPortForEditor, keyPortAfterEditor };
}));
