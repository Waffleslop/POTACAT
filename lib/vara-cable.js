// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// The two virtual cables VARA uses, as kept on a radio (rig.modemCable): the
// device ids POTACAT opens, and what "Set up VARA for me" stored with them
// (their labels, and the names VARA knows them by). Loaded by main and by the
// Settings page.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VaraCable = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** The same two devices? No cable, empty ids and null are all "none". */
  function same(a, b) {
    const end = (c, k) => String((c && c[k]) || '');
    return end(a, 'inputId') === end(b, 'inputId') && end(a, 'outputId') === end(b, 'outputId');
  }

  /**
   * What a save of Settings puts on the radio: the cables picked there. The
   * ones the radio has already stay as they are, names included.
   */
  function picked(saved, inputId, outputId) {
    if (!inputId && !outputId) return null;
    return same(saved, { inputId, outputId }) ? saved : { inputId: inputId || '', outputId: outputId || '' };
  }

  return { same, picked };
});
