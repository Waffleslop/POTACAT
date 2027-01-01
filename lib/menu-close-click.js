// SPDX-License-Identifier: Apache-2.0
// The click that closes an open toolbar menu (Spots, Band, Mode, Presets, ...)
// or the spot history pop-up only closes it (#1569). It used to reach what was
// under it as well: a spot row tuned the radio, a column heading sorted the
// table. Esc closes the open menu, and a second click on the same spot's icon
// closes its pop-up instead of opening it again.
//
// Only clicks that land on a table or a map in the main area are held back.
// Every button elsewhere (the CW box's ESC, a macro, the toolbar) still works
// on the first click, menu open or not: a click that stops a transmission must
// never be eaten. Esc is only listened to, never taken from anyone else, for
// the same reason.
//
// Dual-mode: require() from tests, window.MenuCloseClick in the main window.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MenuCloseClick = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Where a click acts on the radio or the list.
  const HELD_AREAS = 'main table, main .leaflet-container';
  const OPEN_MENU = '.multi-dropdown.open';
  const HISTORY_ICON = '.spot-history-btn';

  /** Which spot a history icon belongs to. The rows are rebuilt on every
   *  refresh, so the icon element itself is no use for this. */
  function historyKey(icon) {
    const d = icon.dataset;
    return [d.histSource, d.histCall, d.histRef].join('|');
  }

  /**
   * @param {Document} doc
   * @param {{el: () => (HTMLElement|null), close: () => void}} popup the spot
   *   history pop-up; its element carries data-hist-key (historyKey).
   */
  function install(doc, popup) {
    const closeMenus = () => {
      const open = doc.querySelectorAll(OPEN_MENU);
      open.forEach((m) => m.classList.remove('open'));
      return open.length > 0;
    };

    doc.addEventListener('click', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      const pop = popup.el();
      if (pop && pop.contains(t)) return;
      const held = e.isTrusted && !!t.closest(HELD_AREAS);
      const closedMenu = held && closeMenus(); // elsewhere the menus close themselves
      let closedPopup = false;
      if (pop) {
        const icon = t.closest(HISTORY_ICON);
        // Another spot's icon swaps the pop-up in one click.
        const swaps = icon && !closedMenu && historyKey(icon) !== pop.dataset.histKey;
        if (!swaps) { popup.close(); closedPopup = true; }
      }
      if (!held || !(closedMenu || closedPopup)) return;
      e.preventDefault();
      e.stopPropagation();
      // To the rest of the window it was a click on nothing, so whatever else
      // closes on an outside click still does.
      doc.body.dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true }));
    }, true);

    doc.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      closeMenus();
      popup.close();
    });
  }

  return { install, historyKey };
});
