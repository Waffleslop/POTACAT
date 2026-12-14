/**
 * Checklist event score (#1298): how many of an event's stations are worked,
 * with bonus stations counted apart, and which award tiers that earns.
 *
 * The 12 Days of Christmas has 12 stations and 2 bonus stations: a Clean
 * Sweep is all 12, a Clean Sweep Plus is all 12 and 1 bonus. A plain "worked
 * N of 14" would call 12 of the main ones "12 of 14" and never say "Clean
 * Sweep". The event definition says it instead:
 *
 * - a checklist item with `bonus: true` is a bonus station;
 * - `tracking.awards` (optional) lists the tiers in order, each
 *   `{ label, main, bonus }`: how many main stations it needs (a number, or
 *   "all") and how many bonus stations (default 0).
 *
 * Both fields are additive: an older client ignores them and counts every
 * item, as before. An event with neither (WRTC, Route 66) scores exactly as
 * it always did: every item is a main station and no tiers are shown.
 *
 * `progress` is the board's map of item id -> worked entry. Keys that are not
 * items of this event are ignored.
 *
 * Dual-mode: require() in Node/tests, window.EventChecklistScore in the main
 * window.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.EventChecklistScore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function itemsOf(ev) {
    const items = ev && ev.tracking && Array.isArray(ev.tracking.items) ? ev.tracking.items : [];
    return items.filter(function (it) { return it && typeof it.id === 'string' && it.id; });
  }

  function isBonus(item) {
    return !!(item && item.bonus === true);
  }

  function need(n, total) {
    if (n === 'all') return total;
    const v = Number(n);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  }

  /**
   * @returns {{ worked:number, total:number, bonusWorked:number, bonusTotal:number,
   *   awards: Array<{label:string, needMain:number, needBonus:number, earned:boolean,
   *   mainToGo:number, bonusToGo:number}>, next: object|null, best: object|null }}
   */
  function score(ev, progress) {
    const p = progress && typeof progress === 'object' ? progress : {};
    const items = itemsOf(ev);
    let worked = 0, total = 0, bonusWorked = 0, bonusTotal = 0;
    for (const it of items) {
      const done = !!p[it.id];
      if (isBonus(it)) { bonusTotal++; if (done) bonusWorked++; }
      else { total++; if (done) worked++; }
    }
    // A definition with items but no tracking.items (a counter or regions
    // board) never reaches here with a meaningful total; fall back to the
    // declared total so callers can use one function for every checklist.
    if (!items.length && ev && ev.tracking && Number.isInteger(ev.tracking.total)) {
      total = ev.tracking.total;
      worked = Object.keys(p).length;
    }
    const tiers = ev && ev.tracking && Array.isArray(ev.tracking.awards) ? ev.tracking.awards : [];
    const awards = [];
    for (const t of tiers) {
      if (!t || typeof t.label !== 'string' || !t.label) continue;
      const needMain = Math.min(need(t.main, total), total);
      const needBonus = Math.min(need(t.bonus, bonusTotal), bonusTotal);
      const mainToGo = Math.max(0, needMain - worked);
      const bonusToGo = Math.max(0, needBonus - bonusWorked);
      awards.push({
        label: t.label,
        needMain: needMain,
        needBonus: needBonus,
        earned: mainToGo === 0 && bonusToGo === 0,
        mainToGo: mainToGo,
        bonusToGo: bonusToGo,
      });
    }
    let best = null, next = null;
    for (const a of awards) {
      if (a.earned) best = a;
      else if (!next) next = a;
    }
    return { worked: worked, total: total, bonusWorked: bonusWorked, bonusTotal: bonusTotal, awards: awards, next: next, best: best };
  }

  /** "7/12", with " +1 bonus" once a bonus station is worked. */
  function countText(s) {
    if (!s) return '';
    let t = s.total > 0 ? (s.worked + '/' + s.total) : String(s.worked);
    if (s.bonusTotal > 0 && s.bonusWorked > 0) t += ' +' + s.bonusWorked + ' bonus';
    return t;
  }

  /** What the next tier still needs, in words: "5 more stations", "1 bonus station". */
  function toGoText(a, label) {
    if (!a) return '';
    const noun = (label || 'stations').toLowerCase();
    const one = noun.replace(/s$/, '');
    const parts = [];
    if (a.mainToGo > 0) parts.push(a.mainToGo + ' more ' + (a.mainToGo === 1 ? one : noun));
    if (a.bonusToGo > 0) parts.push(a.bonusToGo + ' bonus ' + (a.bonusToGo === 1 ? one : noun));
    return parts.join(' and ');
  }

  return { score: score, countText: countText, toGoText: toGoText, isBonus: isBonus };
});
