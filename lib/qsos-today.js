/**
 * QSOs today (#1239, a port of ECHOCAT's header count, ECHOCAT #214): how many
 * contacts are in the log for the current UTC day, and the Today panel's
 * totals. The phone's src/utils/qsosToday.ts is the reference; the rules here
 * match it so the desktop toolbar and the phone header show the same number.
 *
 * - "Today" is the UTC date in QSO_DATE, so the count starts over at 0000z,
 *   whatever the local time zone.
 * - The whole log counts: every record, dupes included, contacts made before
 *   POTACAT started included. It is the log file the Logbook and the phone's
 *   all-qsos read.
 * - A record with no CALL is not a contact and is not counted (the worked
 *   list the toolbar counts drops it too, so the label and the panel agree).
 *
 * Dual-mode: require() in Node/tests, window.QsosToday in the main window and
 * the JTCAT window (its QSO logged card).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QsosToday = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function str(v) { return v == null ? '' : String(v).trim(); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** UTC date of `ms` as ADIF QSO_DATE ("YYYYMMDD"). */
  function utcDateKey(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  }

  /** "YYYYMMDD" to the date input's "YYYY-MM-DD" (the Logbook's From/To). */
  function dateInputValue(key) {
    return /^\d{8}$/.test(key) ? key.slice(0, 4) + '-' + key.slice(4, 6) + '-' + key.slice(6, 8) : '';
  }

  /** Milliseconds from `ms` to the next 0000z. Always > 0. */
  function msUntilUtcMidnight(ms) {
    var d = new Date(ms);
    var next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    return Math.max(1, next - ms);
  }

  /** "5 h 13 m" until 0000z; "12 m" in the last hour. */
  function rolloverText(ms) {
    var mins = Math.max(1, Math.ceil(msUntilUtcMidnight(ms) / 60000));
    var h = Math.floor(mins / 60);
    var m = mins % 60;
    return h > 0 ? h + ' h ' + m + ' m' : m + ' m';
  }

  /** "YYYYMMDD" to "5 Dec 2026". */
  function dateKeyLabel(key) {
    if (!/^\d{8}$/.test(key)) return String(key || '');
    var month = MONTHS[Number(key.slice(4, 6)) - 1] || key.slice(4, 6);
    return Number(key.slice(6, 8)) + ' ' + month + ' ' + key.slice(0, 4);
  }

  /**
   * Today's count from the worked list (callsign -> [{ date }]), the list the
   * main window already holds and refreshes on every log write, edit, delete,
   * import and sync. Takes a Map or its entries array.
   */
  function countWorked(worked, dateKey) {
    if (!worked) return 0;
    var lists = typeof worked.values === 'function' && !Array.isArray(worked)
      ? Array.from(worked.values())
      : worked.map(function (kv) { return kv && kv[1]; });
    var n = 0;
    for (var i = 0; i < lists.length; i++) {
      var entries = lists[i] || [];
      for (var j = 0; j < entries.length; j++) {
        if (entries[j] && entries[j].date === dateKey) n++;
      }
    }
    return n;
  }

  /** The toolbar's number: "999+" past 999, so it fits a three-digit slot. */
  function countText(total) {
    var n = Math.max(0, Math.floor(Number(total) || 0));
    return n > 999 ? '999+' : String(n);
  }

  /** "37 contacts today, UTC. Open today's log." (one: "contact"). */
  function accessibleLabel(total) {
    var n = Math.max(0, Math.floor(Number(total) || 0));
    return n + (n === 1 ? ' contact' : ' contacts') + " today, UTC. Open today's log.";
  }

  /**
   * The JTCAT "QSO logged" card's count (Casey 2026-12-10, design A): the
   * notice gets `todayCount`, counted by countWorked from the same worked list
   * the toolbar counts, after the record has joined it, so the card and the
   * TODAY pill show the same number and the card counts the QSO just logged.
   * Returns a new object; `logged` is not changed.
   */
  function withTodayCount(logged, worked, nowMs) {
    var out = {};
    for (var k in logged) if (Object.prototype.hasOwnProperty.call(logged, k)) out[k] = logged[k];
    out.todayCount = countWorked(worked, utcDateKey(nowMs));
    return out;
  }

  /** The card's count from a notice, or null (an older shack sent none: no band). */
  function cardCount(data) {
    var n = data ? data.todayCount : undefined;
    if (typeof n !== 'number' || !isFinite(n) || n < 0) return null;
    return Math.floor(n);
  }

  /** The words after the card's number: "QSO today" for one, else "QSOs today". */
  function cardLabel(total) {
    return Math.floor(Number(total) || 0) === 1 ? 'QSO today' : 'QSOs today';
  }

  /** The band as one line: "1 QSO today", "17 QSOs today" (the number as countText). */
  function cardText(total) {
    return countText(total) + ' ' + cardLabel(total);
  }

  /** Records (raw ADIF field maps) logged on `dateKey`. */
  function todayRecords(records, dateKey) {
    var out = [];
    for (var i = 0; i < (records || []).length; i++) {
      var q = records[i];
      if (q && str(q.CALL) && str(q.QSO_DATE) === dateKey) out.push(q);
    }
    return out;
  }

  function tally(values) {
    var counts = new Map();
    values.forEach(function (v) { if (v) counts.set(v, (counts.get(v) || 0) + 1); });
    return Array.from(counts.entries())
      .map(function (kv) { return { label: kv[0], count: kv[1] }; })
      .sort(function (a, b) { return b.count - a.count || a.label.localeCompare(b.label); });
  }

  function timeKey(q) { return (str(q.TIME_ON) + '000000').slice(0, 6); }

  /**
   * Totals for the Today panel. `records` are today's (todayRecords).
   * opts.freqToBand(mhz) -> "20m" names a BAND-less record's band; opts.mode(rec)
   * -> the app mode name (lib/adif-mode.js recordMode: MFSK/JS8 reads JS8).
   */
  function summarize(records, dateKey, opts) {
    var o = opts || {};
    var modeOf = typeof o.mode === 'function' ? o.mode : function (q) { return str(q.MODE).toUpperCase(); };
    var bandOf = function (q) {
      var b = str(q.BAND).toLowerCase();
      if (b) return b;
      var mhz = parseFloat(str(q.FREQ));
      if (!(mhz > 0) || typeof o.freqToBand !== 'function') return '';
      return String(o.freqToBand(mhz) || '').toLowerCase();
    };
    var latest = records.slice()
      .sort(function (a, b) { return timeKey(b).localeCompare(timeKey(a)); })
      .slice(0, o.latestCount || 4)
      .map(function (q) {
        var t = timeKey(q);
        return {
          time: /^\d{4}/.test(t) ? t.slice(0, 4) + 'z' : '',
          call: str(q.CALL).toUpperCase(),
          where: str(q.SIG_INFO) || str(q.POTA_REF) || str(q.GRIDSQUARE).slice(0, 4),
          bandMode: [bandOf(q), modeOf(q)].filter(Boolean).join(' '),
        };
      });
    return {
      dateKey: dateKey,
      total: records.length,
      byMode: tally(records.map(function (q) { return modeOf(q); })),
      byBand: tally(records.map(bandOf)),
      latest: latest,
    };
  }

  return {
    utcDateKey: utcDateKey,
    dateInputValue: dateInputValue,
    msUntilUtcMidnight: msUntilUtcMidnight,
    rolloverText: rolloverText,
    dateKeyLabel: dateKeyLabel,
    countWorked: countWorked,
    countText: countText,
    accessibleLabel: accessibleLabel,
    withTodayCount: withTodayCount,
    cardCount: cardCount,
    cardLabel: cardLabel,
    cardText: cardText,
    todayRecords: todayRecords,
    summarize: summarize,
  };
});
