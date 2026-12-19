/**
 * A station's callsign as a way to its QRZ.com page, in the digital-mode
 * windows (#1343): the JTCAT map (in the JTCAT window and the JTCAT Map
 * pop-out) and the JS8 window. The spots table already opens QRZ from a call;
 * these windows now do the same.
 *
 * - popupHtml(call, grid, opts): the map popup for a station. The call is a
 *   QRZ link (class jp-popup-qrz, data-call), then the grid, then the
 *   operator's name when QRZ gave one. Our own square has no link. With
 *   opts.qsoButton, the QSO button the JTCAT window's map has always had.
 * - label(call, grid, name): the hover text, "W1AW [FN31] Hiram".
 * - nameFromQrz(data): the short name from a qrz-lookup answer.
 * - qrzUrlForTarget(el): for a right-click, the QRZ page of the nearest
 *   element carrying data-qrz-call, or '' (not a callsign: a group such as
 *   @ALLCALL, a blank cell).
 *
 * URLs come from lib/qrz-link.js (base call, '' for a non-call); the windows
 * open them through main's open-external allowlist. Colours are theme
 * variables, so the popup reads in every theme.
 *
 * Dual-mode: require() in Node/tests, window.StationQrz in the pages (after
 * jtcat-parser.js and lib/qrz-link.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./qrz-link'));
  else root.StationQrz = factory(root.QrzLink);
})(typeof self !== 'undefined' ? self : this, function (QrzLink) {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /** Title-case an all-caps name; drop a trailing initial ("John D."). */
  function cleanName(name) {
    if (!name) return '';
    name = String(name);
    if (name === name.toUpperCase()) {
      name = name.replace(/\w\S*/g, function (w) { return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(); });
    }
    name = name.replace(/\s+[A-Z]\.?$/, '');
    return name.trim();
  }

  /** Nickname, else first name, else first + last, else last. */
  function nameFromQrz(data) {
    if (!data) return '';
    var name = cleanName(data.nickname || data.fname || '');
    if (!name && data.name) name = cleanName(data.fname ? data.fname + ' ' + data.name : data.name);
    return name;
  }

  function qrzUrl(call) {
    return QrzLink && QrzLink.qrzUrl ? QrzLink.qrzUrl(call) : '';
  }

  function label(call, grid, name) {
    var s = String(call || '');
    if (grid) s += ' [' + grid + ']';
    if (name) s += ' ' + name;
    return s;
  }

  function popupHtml(call, grid, opts) {
    opts = opts || {};
    var link = !opts.isMe && qrzUrl(call);
    var callHtml = link
      ? '<a href="#" class="jp-popup-qrz" data-call="' + esc(call) + '" title="Open ' + esc(call) +
        ' on QRZ.com" style="color:var(--accent-blue, #4fc3f7);font-weight:700;text-decoration:underline;cursor:pointer;">' + esc(call) + '</a>'
      : '<b style="color:var(--text-primary);">' + esc(call) + '</b>';
    var nameLine = opts.name ? '<div style="color:var(--text-secondary);font-size:11px;">' + esc(opts.name) + '</div>' : '';
    var qsoBtn = opts.qsoButton && !opts.isMe
      ? '<button class="jp-popup-qso" data-call="' + esc(call) + '" data-grid="' + esc(grid) +
        '" style="margin-top:4px;padding:3px 10px;border-radius:4px;border:1px solid #4ecca3;background:#4ecca3;color:#000;font-size:11px;font-weight:600;cursor:pointer;">QSO</button>'
      : '';
    return '<div style="font-family:monospace;font-size:12px;line-height:1.5;">' +
      callHtml + (grid ? ' <span style="color:var(--text-dim);">[' + esc(grid) + ']</span>' : '') +
      nameLine + qsoBtn + '</div>';
  }

  function qrzUrlForTarget(el) {
    var hit = el && el.closest ? el.closest('[data-qrz-call]') : null;
    return hit ? qrzUrl(hit.getAttribute('data-qrz-call')) : '';
  }

  return { popupHtml: popupHtml, label: label, nameFromQrz: nameFromQrz, cleanName: cleanName, qrzUrlForTarget: qrzUrlForTarget };
});
