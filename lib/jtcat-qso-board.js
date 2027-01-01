/**
 * JTCAT QSO board: My Activity as a kanban board. One card per station, in
 * the column of the step its QSO has reached:
 *
 *   Calling       a call went one way or the other, no report yet
 *   Report        one report has gone out or come in
 *   Both reports  each side has the other's report; an RR73 or 73 is due
 *   Complete      an RR73, RRR or 73 went out or came in, or it was logged
 *   Stopped       it ended before that, or nothing for STALL_MS
 *
 * The step is read from the messages on the air, never from the engine's QSO
 * object: that object is filled in ahead (sentReport is set while we are still
 * sending our grid), there is one of it, and it forgets a station as soon as
 * the next QSO starts. The messages cover every station and every path (window,
 * ECHOCAT, Hunt, Run). The QSO state says only who is being worked now, and
 * when a QSO was given up.
 *
 * "Complete" is not "Logged": the card says Logged only after main reports
 * the write (jtcat-qso-logged).
 *
 * Attempts: `tries` counts our transmissions at the current step, `txCount`
 * all of them, `heard` the station's messages to us.
 *
 * Pure: no DOM. renderer/jtcat-qso-board-view.js puts it on the page.
 * Dual-mode: require() in Node/tests, window.JtcatQsoBoard in the page.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../renderer/jtcat-parser'));
  else root.JtcatQsoBoard = factory(root.JtcatParser);
})(typeof self !== 'undefined' ? self : this, function (JtcatParser) {
  'use strict';

  var STALL_MS = 3 * 60000;    // no message either way: the QSO has stopped
  var AFTER_MS = 60000;        // repeats this soon after Complete belong to the same QSO
  var FRESH_MS = 10 * 60000;   // a call after this long starts a new QSO
  var MAX_CARDS = 200;

  var COLUMNS = [
    { id: 'calling', title: 'Calling' },
    { id: 'report', title: 'Report' },
    { id: 'both', title: 'Both reports' },
    { id: 'complete', title: 'Complete' },
    { id: 'stopped', title: 'Stopped' },
  ];
  var STEPS = 4; // Stopped is not a step

  function create() { return { cards: {}, active: '', txCall: '' }; }
  function clear(b) { b.cards = {}; }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  function words(text) {
    return String(text || '').toUpperCase().replace(/[<>]/g, '').trim().split(/\s+/).filter(Boolean);
  }

  /**
   * What follows the two calls: { kind, value }.
   *   call    nothing, or a grid (value)
   *   report  a dB report, an RST or a Field Day exchange (value)
   *   roger   the same with an R
   *   bye     RR73, RRR or 73
   *   other   anything else
   */
  function payloadOf(parts) {
    var p = parts.slice();
    if (!p.length) return { kind: 'call', value: '' };
    var one = p.length === 1 ? p[0] : '';
    // Before the grid test: RR73 has the shape of a grid.
    if (/^(RR73|RRR|73)$/.test(one)) return { kind: 'bye', value: one };
    if (/^[A-R]{2}\d{2}$/.test(one)) return { kind: 'call', value: one };
    var roger = false;
    if (p[0] === 'R' && p.length > 1) { roger = true; p.shift(); }
    else if (/^R[+-]\d{2}$/.test(p[0])) { roger = true; p[0] = p[0].slice(1); }
    var rest = p.join(' ');
    var isReport = /^[+-]\d{2}$/.test(rest) || /^\d{1,2}[A-F] [A-Z]{2,3}$/.test(rest) ||
      /^5[1-9]9( [A-Z0-9]+)?$/.test(rest) || (roger && /^[A-R]{2}\d{2}$/.test(rest));
    return isReport ? { kind: roger ? 'roger' : 'report', value: rest } : { kind: 'other', value: '' };
  }

  function sameCall(a, b) { return !!a && JtcatParser.normalizeCall(a) === JtcatParser.normalizeCall(b); }

  /** "MYCALL THEIRCALL ..." heard on the air: { call, kind, value }, or null when it is not to us. */
  function parseHeard(text, myCall) {
    if (!myCall) return null;
    // A DXpedition message holds two QSOs: "MYCALL RR73; OTHER <SENDER> -14".
    // The sender's call is in the second half.
    var halves = String(text || '').split(';');
    for (var i = 0; i < halves.length; i++) {
      var w = words(halves[i]);
      if (!sameCall(w[0], myCall)) continue;
      var call = w[1], rest = w.slice(2);
      if (halves.length === 2 && i === 0 && !JtcatParser.looksLikeCallsign(call)) { call = words(halves[1])[1]; rest = w.slice(1); }
      if (!JtcatParser.looksLikeCallsign(call) || sameCall(call, myCall)) return null;
      var p = payloadOf(rest);
      return { call: call, kind: p.kind, value: p.value };
    }
    return null;
  }

  /** "THEIRCALL MYCALL ..." that we transmit: { call, kind, value }, or null for a CQ or free text. */
  function parseSent(text, myCall) {
    var w = words(text);
    if (!myCall || !JtcatParser.looksLikeCallsign(w[0]) || !sameCall(w[1], myCall) || sameCall(w[0], myCall)) return null;
    var p = payloadOf(w.slice(2));
    return { call: w[0], kind: p.kind, value: p.value };
  }

  // -------------------------------------------------------------------------
  // Cards
  // -------------------------------------------------------------------------

  function newCard(call, now) {
    return { call: call, grid: '', entity: '', sent: '', rcvd: '', rogered: false,
      completeAt: 0, loggedAt: 0, beforeAt: 0, ended: '', txCount: 0, tries: 0, txKind: '', heard: 0,
      db: null, lastAt: now, lastDir: '', lastText: '', decode: null };
  }

  function prune(b) {
    var keys = Object.keys(b.cards);
    if (keys.length <= MAX_CARDS) return;
    keys.sort(function (x, y) { return b.cards[x].lastAt - b.cards[y].lastAt; });
    keys.slice(0, keys.length - MAX_CARDS).forEach(function (k) { if (k !== b.active) delete b.cards[k]; });
  }

  function cardFor(b, call, now) {
    var c = b.cards[call];
    if (!c) { c = b.cards[call] = newCard(call, now); prune(b); }
    return c;
  }

  /** The card a message belongs to; a new QSO with a station already on the board starts its card again. */
  function cardForMessage(b, m, now) {
    var c = cardFor(b, m.call, now);
    var again = c.completeAt
      ? m.kind !== 'bye' && now - c.completeAt > AFTER_MS
      : now - c.lastAt > FRESH_MS;
    if (!again) return c;
    var n = newCard(m.call, now);
    n.grid = c.grid; n.entity = c.entity;
    n.beforeAt = c.loggedAt || c.beforeAt;
    b.cards[m.call] = n;
    return n;
  }

  function touch(c, dir, text, kind, now) {
    c.lastAt = now; c.lastDir = dir; c.lastText = String(text || ''); c.ended = '';
    if (kind === 'roger') c.rogered = true;
    if (kind === 'bye' && !c.completeAt) c.completeAt = now;
  }

  /** One decode. Returns its card, or null when it is not addressed to us. */
  function noteDecode(b, d, myCall, now) {
    var m = d && parseHeard(d.text, myCall);
    if (!m) return null;
    var c = cardForMessage(b, m, now);
    if (m.kind === 'report' || m.kind === 'roger') c.rcvd = m.value;
    if (m.kind === 'call' && m.value) c.grid = m.value;
    else if (!c.grid && d.grid) c.grid = String(d.grid).toUpperCase();
    if (d.entity) c.entity = String(d.entity);
    if (d.db != null && isFinite(d.db)) c.db = Math.round(Number(d.db));
    c.heard++;
    c.decode = d;
    touch(c, 'rx', d.text, m.kind, now);
    return c;
  }

  /** A transmission starting. Returns its card, or null for a CQ. */
  function noteTx(b, text, myCall, now) {
    var m = parseSent(text, myCall);
    b.txCall = m ? m.call : '';
    if (!m) return null;
    var c = cardForMessage(b, m, now);
    if (m.kind === 'report' || m.kind === 'roger') c.sent = m.value;
    c.tries = m.kind === c.txKind ? c.tries + 1 : 1;
    c.txKind = m.kind;
    c.txCount++;
    touch(c, 'tx', text, m.kind, now);
    return c;
  }

  function noteRx(b) { b.txCall = ''; }

  function end(b, why) {
    var c = b.active && b.cards[b.active];
    if (c && !c.completeAt) c.ended = why;
  }

  /** The engine's QSO state (jtcat-qso-state): who is being worked, and a QSO given up. */
  function noteState(b, q, now) {
    var phase = q ? q.phase : 'idle';
    if (phase === 'error') { end(b, String(q.error || 'Stopped')); b.active = ''; return; }
    var call = q && q.call && phase !== 'idle' && phase !== 'done' ? words(q.call)[0] || '' : '';
    if (call !== b.active) end(b, 'Stopped');
    b.active = call;
    if (!call) return;
    var c = cardFor(b, call, now);
    c.ended = '';
    if (!c.grid && q.grid) c.grid = String(q.grid).toUpperCase();
  }

  /** The QSO is in the log (jtcat-qso-logged). */
  function noteLogged(b, data, now) {
    var call = words(data && data.callsign)[0];
    if (!call) return null;
    var c = cardFor(b, call, now);
    c.loggedAt = now;
    if (!c.completeAt) c.completeAt = now;
    if (!c.sent && data.rstSent) c.sent = String(data.rstSent);
    if (!c.rcvd && data.rstRcvd) c.rcvd = String(data.rstRcvd);
    if (!c.grid && data.grid) c.grid = String(data.grid).toUpperCase();
    return c;
  }

  /** How far the QSO got, 1 to STEPS. */
  function stepOf(c) {
    if (c.completeAt) return 4;
    if (c.rogered || (c.sent && c.rcvd)) return 3;
    return c.sent || c.rcvd ? 2 : 1;
  }

  function columnOf(b, c, now) {
    if (!c.completeAt && (c.ended || (c.call !== b.active && now - c.lastAt >= STALL_MS))) return 'stopped';
    return COLUMNS[stepOf(c) - 1].id;
  }

  /** [{ id, title, cards }]: the station being worked first, then the latest message. */
  function columns(b, now) {
    var by = {};
    var out = COLUMNS.map(function (col) { return (by[col.id] = { id: col.id, title: col.title, cards: [] }); });
    Object.keys(b.cards).forEach(function (k) { by[columnOf(b, b.cards[k], now)].cards.push(b.cards[k]); });
    out.forEach(function (col) {
      col.cards.sort(function (x, y) {
        return (y.call === b.active) - (x.call === b.active) || y.lastAt - x.lastAt || (x.call < y.call ? -1 : 1);
      });
    });
    return out;
  }

  /** Which card is in which column; when it changes the board is drawn again. */
  function layoutKey(b, now) {
    return Object.keys(b.cards).map(function (k) { return k + ':' + columnOf(b, b.cards[k], now); }).join(' ');
  }

  // -------------------------------------------------------------------------
  // HTML
  // -------------------------------------------------------------------------

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function ageText(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : Math.floor(s / 3600) + 'h';
  }
  function utc(ms) { return new Date(ms).toISOString().slice(11, 16) + 'Z'; }

  function attemptsText(c) {
    if (!c.txCount) return 'Not answered · RX ' + c.heard;
    return (c.completeAt ? '' : 'Try ' + c.tries + ' · ') + 'TX ' + c.txCount + ' · RX ' + c.heard;
  }

  function cardHtml(b, c, now) {
    var step = stepOf(c), col = columnOf(b, c, now), bar = '';
    for (var i = 1; i <= STEPS; i++) bar += '<i' + (i <= step ? ' class="on"' : '') + '></i>';
    var where = [c.grid, c.entity].filter(Boolean).join(' · ');
    var note = c.loggedAt ? 'Logged ' + utc(c.loggedAt)
      : c.completeAt ? 'Not logged'
      : col === 'stopped' ? (c.ended && c.ended !== 'Stopped' ? c.ended : '')
      : c.beforeAt ? 'Also logged ' + utc(c.beforeAt) : '';
    var cls = 'jp-kb-card' + (c.call === b.active ? ' jp-kb-now' : '') + (c.call === b.txCall ? ' jp-kb-tx' : '');
    return '<div class="' + cls + '" data-call="' + esc(c.call) + '"' +
      (c.lastText ? ' title="Last ' + (c.lastDir === 'tx' ? 'sent' : 'heard') + ': ' + esc(c.lastText) + '"' : '') + '>' +
      '<div class="jp-kb-top"><span class="jp-kb-call">' + esc(c.call) + '</span>' +
        '<span class="jp-kb-age" title="Time since the last message">' + ageText(now - c.lastAt) + '</span></div>' +
      '<div class="jp-kb-bar" role="img" aria-label="Step ' + step + ' of ' + STEPS + '">' + bar + '</div>' +
      '<div class="jp-kb-rpt"><span title="The report you sent">Sent <b>' + esc(c.sent || '--') + '</b></span>' +
        '<span title="The report you received">Rcvd <b>' + esc(c.rcvd || '--') + '</b></span></div>' +
      '<div class="jp-kb-try" title="Try: transmissions at this step. TX: all your transmissions to this station. RX: its messages to you.">' +
        esc(attemptsText(c)) + '</div>' +
      (note ? '<div class="jp-kb-note' + (c.loggedAt ? ' jp-kb-logged' : '') + '" title="' + esc(note) + '">' + esc(note) + '</div>' : '') +
      (where ? '<div class="jp-kb-where">' + esc(where) + '</div>' : '') +
      '</div>';
  }

  function boardHtml(b, now) {
    return columns(b, now).map(function (col) {
      return '<section class="jp-kb-col jp-kb-' + col.id + (col.cards.length ? '' : ' jp-kb-none') + '" data-col="' + col.id + '">' +
        '<div class="jp-kb-head">' + col.title + ' <b>' + col.cards.length + '</b></div>' +
        '<div class="jp-kb-cards">' + col.cards.map(function (c) { return cardHtml(b, c, now); }).join('') + '</div></section>';
    }).join('');
  }

  return {
    STALL_MS: STALL_MS, AFTER_MS: AFTER_MS, FRESH_MS: FRESH_MS, MAX_CARDS: MAX_CARDS, COLUMNS: COLUMNS,
    create: create, clear: clear, payloadOf: payloadOf, parseHeard: parseHeard, parseSent: parseSent,
    noteDecode: noteDecode, noteTx: noteTx, noteRx: noteRx, noteState: noteState, noteLogged: noteLogged,
    stepOf: stepOf, columnOf: columnOf, columns: columns, layoutKey: layoutKey,
    ageText: ageText, attemptsText: attemptsText, cardHtml: cardHtml, boardHtml: boardHtml,
  };
});
