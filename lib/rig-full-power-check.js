/**
 * lib/rig-full-power-check.js - the question under "Full power (W)" in the rig
 * editor (#1433).
 *
 * Full power (W) says what a radio makes at full drive. Entered too low (12 on
 * a 100 W radio), every power POTACAT asks for comes out too high: 12 W asked
 * for is full power. So a number below what the model makes shows a warning
 * and a tick box, and until the box is ticked the amplifier drive limit is
 * counted on the model's own power (lib/amp-drive-limit.js). The tick is
 * stored as the number it was given for (rig.fullPowerConfirmedW), so a later
 * change of Full power asks again.
 *
 * Dual-mode: `require()` in main and tests, `window.RigFullPowerCheck` in the renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RigFullPowerCheck = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // What lib/rig-models.js assumes for a radio with no model picked.
  const GENERIC_W = 100;
  // Links that take watts themselves: Full power (W) changes nothing there (lib/rig-full-power.js).
  const NOT_USED = new Set(['flrig', 'dxlab-commander', 'commander', 'none', 'nocat']);

  const pos = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };

  /** Did the operator say this Full power is really all the radio makes? */
  function isConfirmed(rig) {
    const full = pos(rig && rig.fullPowerW);
    return full > 0 && Math.abs(pos(rig.fullPowerConfirmedW) - full) < 1e-9;
  }

  /** The model's power in the list main hands the renderer (get-rig-models), or the generic one. */
  function modelMaxW(groups, model) {
    for (const g of groups || []) if (g && g.maxW && pos(g.maxW[model])) return pos(g.maxW[model]);
    return GENERIC_W;
  }

  /** The warning's words, or null when there is nothing to ask. */
  function question({ fullW, maxW, model, type } = {}) {
    const full = pos(fullW), max = pos(maxW) || GENERIC_W;
    if (!full || full >= max || NOT_USED.has(type)) return null;
    const who = model ? 'The ' + model + ' makes up to ' + max + ' W.' : 'POTACAT expects up to ' + max + ' W from this radio.';
    return {
      text: who + ' If this number is too low, the radio sends more than POTACAT shows: ' + full + ' W asked for is full power. '
        + 'Leave Full power blank unless ' + full + ' W is really all your radio makes.',
      tick: 'My radio makes ' + full + ' W at most',
      amp: 'Until you tick this, the amplifier limit is counted as if the radio made ' + max + ' W, so the amplifier is safe either way.',
    };
  }

  /** One line for a rig whose amplifier limit is held on the model's scale, or ''. */
  function heldNotice(settings, groups) {
    const s = settings || {};
    const rig = (s.rigs || []).find((r) => r && r.id === s.activeRigId);
    if (!rig || !pos(rig.ampDriveLimitW) || isConfirmed(rig)) return '';
    const t = rig.catTarget || {};
    const model = rig.model || t.civModel || '';
    const q = question({ fullW: rig.fullPowerW, maxW: modelMaxW(groups, model), model, type: t.type });
    if (!q) return '';
    return (rig.name || model || 'Your radio') + ': Full power is set to ' + pos(rig.fullPowerW) + ' W, less than POTACAT expects. '
      + 'To protect your amplifier, its power is held low until you check that number. Click to open Settings.';
  }

  // ── The renderer's side ────────────────────────────────────────────────
  let ui = null; // { input, box, text, tick, tickText, amp, confirmedW, env }

  function value() {
    const v = ui ? parseFloat(ui.input.value) : NaN;
    return Number.isFinite(v) && v > 0 && v <= 2000 ? Math.round(v * 10) / 10 : null;
  }
  async function refresh() {
    if (!ui) return;
    const groups = await ui.env.models();
    const model = ui.env.modelName();
    const q = question({ fullW: value(), maxW: modelMaxW(groups, model), model, type: ui.env.type() });
    ui.box.hidden = !q;
    if (!q) return;
    ui.text.textContent = q.text;
    ui.tickText.textContent = q.tick;
    ui.amp.textContent = q.amp;
    ui.tick.checked = ui.confirmedW != null && ui.confirmedW === value();
  }
  /** env: { models(), modelName(), type() }. Builds the warning under the field. */
  function attach(input, env) {
    if (!input) return;
    const d = input.ownerDocument;
    const el = (tag, cls) => { const e = d.createElement(tag); if (cls) e.className = cls; return e; };
    const box = el('div', 'full-power-check');
    const text = el('div'), label = el('label', 'checkbox-label'), tick = el('input'), tickText = el('span'), amp = el('div', 'help-text');
    tick.type = 'checkbox';
    tick.id = 'set-rig-full-power-sure';
    label.append(tick, ' ', tickText);
    box.append(text, label, amp);
    box.hidden = true;
    input.closest('label').after(box);
    ui = { input, box, text, tick, tickText, amp, confirmedW: null, env };
    input.addEventListener('input', refresh);
    tick.addEventListener('change', () => { ui.confirmedW = tick.checked ? value() : null; });
    // Another radio or connection is another question: the tick was for the old one.
    input.closest('#rig-editor').addEventListener('change', (e) => {
      if (e.target === tick || e.target === input || !e.isTrusted) return;
      if (e.target.name === 'radio-type' || e.target.tagName === 'SELECT') {
        if (e.target.id === 'set-rig-model-select') ui.confirmedW = null;
        refresh();
      }
    });
  }
  /** The editor opens on a rig (or a new one). */
  function load(rig) {
    if (!ui) return;
    ui.confirmedW = isConfirmed(rig) ? pos(rig.fullPowerW) : null;
    refresh();
  }
  /** What to store: the confirmed number, or null. */
  function read() { const v = value(); return ui && v != null && ui.confirmedW === v ? v : null; }

  return { GENERIC_W, isConfirmed, modelMaxW, question, heldNotice, attach, load, read, refresh };
}));
