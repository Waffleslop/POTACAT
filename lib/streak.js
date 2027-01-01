/**
 * The daily streak: how many days the operator has been on the air, and when the two reminders of a day come.
 * Version 1 of the rule agreed with ECHOCAT, which runs the same cases (test/fixtures/streak/streak-rule-v1.cases.json,
 * copied unchanged). Change both apps or neither.
 *
 * - A day counts with one contact dated that UTC day (QSO_DATE), the day TODAY uses (lib/qsos-today.js).
 * - One missed day in any seven is forgiven. It keeps the streak going and adds nothing to the count.
 * - So a streak is the longest run of days, ending now, in which no seven days in a row hold two missed ones. A second
 *   miss within seven days ends the run before the first of the two: the days after that first miss still count.
 * - Today is not missed until it is over.
 *
 * It is worked out from the log's dates every time, so an import, an edit or a deleted contact needs no special case.
 * Dual-mode: require() in Node and tests, window.Streak in a page.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Streak = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DAY = 86400000;
  var FORGIVEN_EVERY = 7;        // days: one missed day in any this many
  var QUIET_FROM = 22 * 60;      // 22:00 on the operator's clock
  var QUIET_TO = 8 * 60;         // 08:00
  var EVENING = 21 * 60 + 45;    // 21:45: where a second reminder goes that is due in the quiet hours
  var BEFORE_END = 2 * 3600000;  // the second reminder: two hours before the UTC day ends

  /** "20261231" as a day number, or null when it is no date. */
  function dayNumber(date) {
    var m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(date == null ? '' : date).trim());
    if (!m) return null;
    var t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    var back = new Date(t);
    if (back.getUTCFullYear() !== +m[1] || back.getUTCMonth() !== +m[2] - 1 || back.getUTCDate() !== +m[3]) return null;
    return t / DAY;
  }

  /** A day number as "20261231". */
  function dateOf(day) {
    return new Date(day * DAY).toISOString().slice(0, 10).replace(/-/g, '');
  }

  /**
   * @param {Iterable<unknown>} dates  the contacts' dates, in any order, repeats and all; one that is no date is left out
   * @param {unknown} today  the UTC date now. A later date (a clock set wrong) is left out.
   * @returns {{ current: number, best: number, doneToday: boolean, lastDay: string, forgivenDay: string } | null}
   *   lastDay: the last day with a contact, '' when there is none. forgivenDay: the latest missed day inside the
   *   current streak, or ''. null: today is no date.
   */
  function count(dates, today) {
    var now = dayNumber(today);
    if (now == null) return null;
    var seen = new Set();
    Array.from(dates || []).forEach(function (d) {
      var n = dayNumber(d);
      if (n != null && n <= now) seen.add(n);
    });
    var days = Array.from(seen).sort(function (a, b) { return a - b; });
    var start = 0;      // index of the run's first day
    var missed = null;  // the latest forgiven day in the run
    var best = 0;
    // Days missed between the last day on the air and `day`: the run goes on, or starts again.
    function step(i, day) {
      var gap = day - days[i - 1] - 1;
      if (gap === 0) return;
      if (gap > 1) { start = i; missed = null; return; }
      var miss = day - 1;
      if (missed != null && miss - missed < FORGIVEN_EVERY) while (days[start] < missed) start++;
      missed = miss;
    }
    for (var i = 0; i < days.length; i++) {
      if (i) step(i, days[i]);
      best = Math.max(best, i - start + 1);
    }
    if (days.length && days[days.length - 1] < now) step(days.length, now);
    return {
      current: days.length - start,
      best: best,
      doneToday: seen.has(now),
      lastDay: days.length ? dateOf(days[days.length - 1]) : '',
      forgivenDay: missed == null ? '' : dateOf(missed),
    };
  }

  /**
   * The two reminders of a UTC day, in milliseconds: when the day starts and two hours before it ends. Nothing comes
   * from 22:00 to 08:00 on the operator's own clock: the first waits for 08:00, the second comes at 21:45,
   * the last one before it was due; `moved` says so, for its words.
   * @param {unknown} date  the UTC day
   * @param {(ms: number) => number} offsetAt  minutes the operator's clock is ahead of UTC at that moment
   * @returns {{ start: number, end: number, moved: boolean } | null}
   */
  function reminders(date, offsetAt) {
    var day = dayNumber(date);
    if (day == null) return null;
    var start = day * DAY;
    var end = start + DAY - BEFORE_END;
    function local(ms) { return (((ms / 60000 + offsetAt(ms)) % 1440) + 1440) % 1440; }
    // The moment near `ms` when the clock reads `want`, also when the clocks change on the way there.
    function at(ms, minutes, want) {
      var t = ms + minutes * 60000;
      return t + (want - local(t)) * 60000;
    }
    var a = local(start);
    if (a >= QUIET_FROM) start = at(start, 1440 - a + QUIET_TO, QUIET_TO);
    else if (a < QUIET_TO) start = at(start, QUIET_TO - a, QUIET_TO);
    var b = local(end);
    if (b >= QUIET_FROM) end = at(end, EVENING - b, EVENING);
    else if (b < QUIET_TO) end = at(end, EVENING - 1440 - b, EVENING);
    return { start: start, end: end, moved: b >= QUIET_FROM || b < QUIET_TO };
  }

  /** The UTC date at `ms`, as QSO_DATE has it. */
  function utcDate(ms) { return dateOf(Math.floor(ms / DAY)); }

  /** The streak from the worked list (callsign -> [{ date }]; a Map or its entries): the list TODAY is counted from. */
  function ofWorked(worked, today) {
    var dates = new Set();
    Array.from(worked || []).forEach(function (kv) {
      (kv[1] || []).forEach(function (q) { if (q) dates.add(q.date); });
    });
    return count(dates, today);
  }

  /**
   * Is a phone paired that can do the reminding? Its pairing has not run out, and it was here in the last two weeks:
   * ECHOCAT plans its reminders two weeks ahead, so a phone left in a drawer does not silence this computer for good.
   */
  function phonePaired(devices, now) {
    return (Array.isArray(devices) ? devices : []).some(function (d) {
      if (!d || !/^(ios|android)/i.test(String(d.platform || '')) || (d.expiresAt != null && d.expiresAt <= now)) return false;
      var seen = Date.parse(d.lastSeen || d.addedAt || '');
      return !(now - seen > 14 * DAY);
    });
  }

  /** "12 days in a row", "1 day". */
  function daysText(n) { return n === 1 ? '1 day' : n + ' days in a row'; }

  /** The two reminders' words. Always true, and never "you have no contacts today": the app may not know of one. */
  function words(which, endMs, now, clock) {
    var left = (endMs - now) / 60000;
    return {
      title: which === 'start' ? 'A new UTC day has started'
        : 'The UTC day ends ' + (left > 115 && left <= 120 ? 'in 2 hours' : 'at ' + clock(endMs)),
      body: 'One contact counts toward your streak.',
    };
  }

  /**
   * Shows a UTC day's two reminders. Call check(ms) often, also while nothing is wanted: a moment that passes then is
   * gone. After a sleep the latest one still to show is shown, if its day is not over; in the quiet hours it waits.
   * Each comes once a day, also when the clock is corrected or the computer changes its time zone.
   * @param {{ wanted: () => boolean, done: () => boolean, offsetAt: (ms: number) => number,
   *   clock: (ms: number) => string, show: (words: { title: string, body: string }) => void }} o
   */
  function createReminder(o) {
    var seen = null;                   // every moment up to here is dealt with
    var last = { day: '', which: '' }; // the latest one shown
    function check(now) {
      if (seen == null || now < seen || !o.wanted()) { seen = now; return; }
      var day = utcDate(now), r = reminders(day, o.offsetAt);
      var which = r.end > seen && r.end <= now ? 'end' : r.start > seen && r.start <= now ? 'start' : '';
      if (!which) { seen = now; return; }
      var clockMin = (((now / 60000 + o.offsetAt(now)) % 1440) + 1440) % 1440;
      if (clockMin >= QUIET_FROM || clockMin < QUIET_TO) return; // woken in the quiet hours: later, if the day lasts
      seen = now;
      if (last.day === day && (last.which === 'end' || which === 'start')) return;
      if (which === 'start' && r.end - now < 3 * 3600000) return; // woken late in the day: the other one is near
      if (o.done()) return;
      last = { day: day, which: which };
      o.show(words(which, (Math.floor(now / DAY) + 1) * DAY, now, o.clock));
    }
    return { check: check };
  }

  return {
    dayNumber: dayNumber, dateOf: dateOf, count: count, reminders: reminders, utcDate: utcDate, ofWorked: ofWorked,
    phonePaired: phonePaired, daysText: daysText, words: words, createReminder: createReminder,
  };
});
