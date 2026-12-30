// One CAT meter scale for the rig editor and the shack. Flex and TCI use
// their own ratio streams, power checks and sustained-reading policy.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./rig-family'), require('./swr-display'));
  else root.CatSwrGuard = factory(root.RigFamily, root.SwrDisplay);
})(typeof self !== 'undefined' ? self : this, function (family, meter) {
  'use strict';

  const DEFAULT = 2.5;
  // The wire saturates at 255 (5.25:1). A limit above it could never trip.
  const supported = kind => ['icom', 'icom-network', 'yaesu-lan', 'serial', 'hamlib', 'rigctld', 'flrig', 'generic'].includes(kind);
  const valid = n => Number.isFinite(n) && n >= 1.5 && n <= 5 && Number.isInteger(n * 10);

  function config(rig) {
    const saved = rig && rig.catSwrGuard;
    return { enabled: !!saved && saved.enabled === true && supported(family.rigFamily(rig)),
      limit: saved && valid(saved.limit) ? saved.limit : DEFAULT };
  }

  // Only called on a new sample from the current CAT connection. No mode
  // filter: microphone audio over ECHOCAT and modem audio share the same PTT.
  function tripReading(rig, wire, keyed, tuning) {
    if (!keyed || tuning || !Number.isFinite(wire) || wire <= 0 || wire > 255) return null;
    const { enabled, limit } = config(rig);
    const swr = meter.ratio(wire, true);
    return enabled && swr > limit ? { swr, limit } : null;
  }

  function message(swr, limit) {
    const value = swr.toFixed(1) === limit.toFixed(1) ? swr.toFixed(2) : swr.toFixed(1);
    return `TX halted — SWR ${value}:1 exceeded the ${limit.toFixed(1)}:1 limit. Check the antenna and feed line. TX is blocked until you retune the ATU, change bands or select Override in the VFO window.`;
  }

  function editor(doc) {
    const row = doc.getElementById('rig-cat-swr');
    const on = doc.getElementById('set-cat-swr-guard');
    const field = doc.getElementById('set-cat-swr-limit');
    const sync = () => { field.disabled = !on.checked || row.hidden; };
    on.addEventListener('change', sync);
    return {
      show(type, model, groups = []) {
        const kind = family.familyFromRadioType(type);
        row.hidden = !supported(kind) || (kind === 'serial' && groups.some(g => g.noSwr?.includes(model)));
        sync();
      },
      load(rig) {
        const saved = config(rig);
        on.checked = saved.enabled;
        field.value = saved.limit.toFixed(1);
        sync();
      },
      read() {
        if (row.hidden) return undefined;
        const limit = field.valueAsNumber;
        if (on.checked && !valid(limit)) { field.reportValidity(); return null; }
        return { enabled: on.checked, limit: valid(limit) ? limit : DEFAULT };
      },
    };
  }
  return { config, tripReading, message, editor };
});
