'use strict';
/**
 * The Hunt status line (plan docs/plan-jtcat-hunt-priorities.md): what was
 * heard this period, why nobody was answered, or who is answered next. To the
 * JTCAT window and every ECHOCAT client; {off: true} when Hunt stops.
 *
 * send(status) puts it on every surface; log writes the CAT log.
 */
const HuntFilters = require('./jtcat-hunt-filters');

function createHuntStatus({ send, log }) {
  let last = null;
  const show = (status) => { last = status; send(status); };

  /** One period's pick: counts by reason, and the station answered next. */
  function push(candidates, best, priority) {
    const r = (candidates && candidates.reasons) || {};
    const status = {
      heard: r.heard || 0, below: r.below || 0, worked: r.worked || 0, ownSlot: r.ownSlot || 0, notTarget: r.notTarget || 0,
      ignored: r.ignored || 0, skipped: r.skipped || 0, notForUs: r.notForUs || 0,
      floor: candidates ? candidates.floor : null,
      next: best ? { call: best.call, why: HuntFilters.nextWhy(best, priority) } : null,
      priority: HuntFilters.normalizePriority(priority),
    };
    status.text = HuntFilters.quietReasonText(status);
    show(status);
  }

  // During a QSO the picker does not run, so the line said "answering K4POT
  // next" for the whole QSO (review of the hunt filters). It says who is being
  // worked instead, and the normal line returns with the next pick.
  function working(call) {
    if (call) show({ working: call, text: `Hunt: working ${call}` });
  }

  /** The operator turned TX off: said each cycle, so a device that joins later
   *  hears it too; logged once, until txOn. */
  function txOff(hunting) {
    if (!(last && last.txOff)) log('[JTCAT] TX is off: nothing is sent by itself until TX is turned on');
    show({ txOff: true, text: hunting ? 'Hunt: waiting, TX is off. Turn TX on to go on.' : 'TX is off: nothing is sent by itself until you turn TX on or call a station.' });
  }

  function clear() {
    if (!last) return;
    last = null;
    send({ off: true });
  }

  /** TX is on again: that line, and only that line, goes at once. */
  function txOn() { if (last && last.txOff) clear(); }

  return { push, working, txOff, txOn, clear };
}

module.exports = { createHuntStatus };
