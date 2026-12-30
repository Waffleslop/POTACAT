// The SWR cutoff for radios read over CAT, opt-in per radio: the limits the
// rig editor may offer, and when a reading stops the transmission. It trips
// the one latch in main.js (tripSwrGuard), as the Flex and TCI guards do.
// Flex and TCI have their own meter streams and rules (lib/swr-guard.js).
//
// Dual-mode: require() in main, window.CatSwrGuard in the rig editor.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rig-family'), require('./swr-display'));
  else root.CatSwrGuard = factory(root.RigFamily, root.SwrDisplay);
})(typeof self !== 'undefined' ? self : this, function (family, meter) {
  'use strict';

  const DEFAULT = 2.5;
  const MIN = 1.5;
  const MAX = 5; // the wire saturates at 255 (5.25:1): a limit above it could never trip
  // POTACAT asks the radio itself, by the model's own table.
  const BY_MODEL = ['serial', 'generic'];
  const supported = kind => BY_MODEL.concat('icom', 'icom-network', 'yaesu-lan', 'hamlib', 'rigctld', 'flrig').includes(kind);
  const valid = (n, max) => Number.isFinite(n) && n >= MIN && n <= max && Number.isInteger(Math.round(n * 1000) / 100);

  /**
   * The highest limit a model's own SWR reading can pass, or 0 when POTACAT
   * has no SWR reading from it to trust. The scales are lib/codecs/kenwood-codec.js's
   * (test/cat-swr-guard-test.js feeds each codec its full scale and compares).
   */
  function modelMaxLimit(model) {
    const m = model || {};
    if (m.noSwr || m.swrMeterUnsure || m.pollDuringTx === false) return 0;
    if (m.protocol === 'civ') return MAX;
    if (m.protocol !== 'kenwood') return 0; // yaesu-legacy and the rest: no SWR command
    let top = 0;
    if (Array.isArray(m.rmSwrCal)) top /* as far as it was measured */ = m.rmSwrCal[m.rmSwrCal.length - 1][1];
    else if (m.brand === 'Yaesu') top = 5.25;
    else if (m.brand === 'Kenwood') top = 3; // full scale is drawn as 3:1
    return Math.min(MAX, Math.max(0, Math.round((top - 0.1) * 10) / 10)); // it has to read above the limit
  }

  /** The highest limit for a radio on this kind of connection; 0: no guard here. */
  function kindMaxLimit(kind, modelMax) {
    if (!supported(kind)) return 0;
    return BY_MODEL.includes(kind) ? modelMax || 0 : MAX;
  }
  // Kenwood's TS-890S and TS-990S answer ALC where SWR is read (lib/rig-models.js
  // swrMeterUnsure). Through Hamlib or flrig they are not trusted either: known by
  // the picked model, the Hamlib number, or the name flrig gives.
  const UNSURE_NAME = /TS-?[89]90S?\b/i;
  const UNSURE_HAMLIB = [2039, 2041]; // rigctld -l: TS-990S, TS-890S
  const unsureRadio = (names, hamlibIds) => names.some(n => UNSURE_NAME.test(String(n || '')))
    || hamlibIds.some(id => UNSURE_HAMLIB.includes(Number(id)));
  /** codec: the live link's, which may know the radio when the rig record does not. */
  function maxLimit(rig, model, codec) {
    const c = codec || {}, target = (rig && rig.catTarget) || {};
    if (unsureRadio([rig && rig.model, c._xcvr], [target.rigId, c._hamlibRigId])) return 0;
    return kindMaxLimit(family.rigFamily(rig), modelMaxLimit(model));
  }

  function config(rig, max) {
    const saved = rig && rig.catSwrGuard;
    return { enabled: !!saved && saved.enabled === true && max > 0,
      limit: Math.min(max || MAX, saved && valid(saved.limit, MAX) ? saved.limit : DEFAULT) };
  }

  // Two over in a row, no further apart than this. Short overs count together:
  // a radio is read about every two seconds, and a CW exchange can be shorter.
  const NEEDED = 2;
  const APART_MS = 30000;

  /**
   * The readings of the current radio. reading() is called for each new sample
   * from the live CAT connection and returns { swr, limit } when it trips.
   *   keyed   POTACAT or ECHOCAT is transmitting    tuning  a tuner's own carrier
   *   cw      it is CW: between elements the radio reads no SWR, which is not a
   *           good reading and does not start the count again
   * No mode filter: microphone audio over ECHOCAT and modem audio share PTT.
   */
  const OFF_TEXT = 'High SWR cutoff is off for this radio: POTACAT cannot trust its SWR reading over this connection.';

  function createWatch(notice) {
    let over = null; // { key, at, count }
    const said = new Set(); // rig ids told that their cutoff is off
    return {
      /**
       * The operator turned the cutoff on, but this radio gives no reading to
       * trust: say so, once. Asked with every frequency read (flrig and Hamlib
       * may name the radio some seconds after they connect) and after a rig save.
       */
      check(rig, getModel, cat) {
        if (!rig || !notice) return;
        if (!config(rig, MAX).enabled) { said.delete(rig.id); return; }
        if (said.has(rig.id) || !cat || !cat.connected || !supported(family.rigFamily(rig))) return;
        if (maxLimit(rig, getModel(), cat._codec)) return;
        said.add(rig.id);
        notice(OFF_TEXT);
      },
      reading({ rig, max, wire, keyed, cw, tuning, band, now }) {
        if (tuning) { over = null; return null; }
        if (!keyed || !Number.isFinite(wire) || wire < 0 || wire > 255) return null;
        if (cw && wire <= 1) return null;
        const { enabled, limit } = config(rig, max);
        const swr = meter.ratio(wire, true);
        if (!enabled || !(swr > limit)) { over = null; return null; }
        const key = `${rig.id || ''}|${band || ''}`;
        const run = over && over.key === key && now - over.at <= APART_MS;
        over = { key, at: now, count: run ? over.count + 1 : 1 };
        if (over.count < NEEDED) return null;
        over = null;
        return { swr, limit };
      },
    };
  }

  function message(swr, limit) {
    const value = swr.toFixed(1) === limit.toFixed(1) ? swr.toFixed(2) : swr.toFixed(1);
    return `TX halted — SWR ${value}:1 exceeded the ${limit.toFixed(1)}:1 limit. Check the antenna and feed line. TX is blocked until you retune the ATU, change bands or select Override in the VFO window.`;
  }

  function editor(doc) {
    const row = doc.getElementById('rig-cat-swr');
    const on = doc.getElementById('set-cat-swr-guard');
    const field = doc.getElementById('set-cat-swr-limit');
    const range = doc.getElementById('cat-swr-range');
    const hamlib = doc.getElementById('set-rig-model'); // Other Rig (Hamlib): its number
    let max = MAX, shown = null, savedId = 0;
    const sync = () => { field.disabled = !on.checked || row.hidden; };
    on.addEventListener('change', sync);
    // The Hamlib list fills in after the editor opens, so read() looks again.
    const again = () => { if (shown) show(...shown); };
    if (hamlib) hamlib.addEventListener('change', again);
    function show(type, model, groups = []) {
      shown = [type, model, groups];
      const group = groups.find(g => g.swrLimit && model in g.swrLimit);
      const id = type === 'hamlib' ? (hamlib && Number(hamlib.value)) || savedId : 0;
      const top = unsureRadio([model], [id]) ? 0
        : kindMaxLimit(family.familyFromRadioType(type), group ? group.swrLimit[model] : 0);
      row.hidden = !top;
      max = top || MAX;
      field.max = String(max);
      if (Number(field.value) > max) field.value = max.toFixed(1);
      range.textContent = max < MAX ? `This radio's meter reads no higher, so the limit can be ${MIN} to ${max.toFixed(1)}.` : '';
      sync();
    }
    return {
      show,
      load(rig) {
        savedId = Number(rig && rig.catTarget && rig.catTarget.rigId) || 0;
        const saved = config(rig, MAX);
        on.checked = !!(rig && rig.catSwrGuard && rig.catSwrGuard.enabled === true);
        field.value = saved.limit.toFixed(1);
        sync();
      },
      read() {
        again();
        if (row.hidden) return undefined;
        const limit = field.valueAsNumber;
        if (on.checked && !valid(limit, max)) { field.reportValidity(); return null; }
        return { enabled: on.checked, limit: valid(limit, max) ? limit : Math.min(DEFAULT, max) };
      },
    };
  }
  return { config, modelMaxLimit, maxLimit, createWatch, message, editor, OFF_TEXT };
});
