// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// CW XIT on a Yaesu with no XT command: the FT-891 (GitHub #1404).
//
// The FT-891's one clarifier moves receive, transmit or both, as menu 05-18
// CLAR SELECT says, so the CW XIT offset is that clarifier with 05-18 on TX.
// Before this, the offset was added to the VFO, which moved receive too.
//
// Commands (FT-891 CAT Operation Reference Book rev 1909-C):
//   EX0518;            read; answers EX0518<P2>;  0 RX, 1 TX, 2 TRX
//   EX0518<P2>;        set
//   CF000; / CF010;    clarifier off / on
//   RC;                offset to zero
//   RUnnnn; RDnnnn;    offset up / down, Hz
//   IF;                answers P1 (3) VFO-A Hz (9) P3 (+/- and 4 digits, the
//                      clarifier offset) P4 (0 off / 1 on) ...
//   Factory 05-18 is RX (Operating Manual 1611A, printed p. 33).
//
// Rules:
//   - Nothing is written until the radio has answered EX0518; and IF;. With no
//     answer the offset is NOT applied: receive and transmit stay on the
//     spot's frequency, and the operator is told. No restore guess.
//   - The clarifier is turned on only after 05-18 reads back as TX; on RX the
//     same offset would move receive.
//   - The operator's own menu value, offset and on/off go back on a tune out
//     of CW, on the offset set to 0, when the radio leaves CW, on disconnect
//     and on quit. They are also remembered on disk while changed, so a crash
//     is put right on the next connect, if the radio is still as POTACAT left
//     it.
//
// Only the direct serial link, as lib/yaesu-tx-audio-input.js. Pure.
'use strict';

const SPECS = Object.freeze({
  'FT-891': Object.freeze({ display: 'FT-891', menu: '0518', item: '05-18', label: 'CLAR SELECT', TX: '1', names: Object.freeze({ 0: 'RX', 1: 'TX', 2: 'TRX' }) }),
});
const MAX_HZ = 9999;
// The radio's mode polls are about a second apart. One stale answer after a
// tune is not the operator leaving CW; two in a row are.
const NON_CW_READS = 2;

function specFor(modelName) {
  const k = String(modelName || '');
  return Object.prototype.hasOwnProperty.call(SPECS, k) ? SPECS[k] : null;
}
function appliesToLink(catType) { return catType === 'serial'; }

/** The value in the answer to EX<menu>;, or null. */
function parseMenu(spec, reply) {
  const m = /^EX(\d{4})(\d);?$/.exec(String(reply == null ? '' : reply).trim());
  return m && m[1] === spec.menu && spec.names[m[2]] ? m[2] : null;
}

/** { offset, on } from the answer to IF;, or null. */
function parseClarifier(reply) {
  const m = /^IF.{3}\d{9}([+-])(\d{4})([01])/.exec(String(reply == null ? '' : reply).trim());
  if (!m) return null;
  const n = Number(m[2]);
  return { offset: m[1] === '-' && n ? -n : n, on: m[3] === '1' };
}

function offsetCommands(hz) {
  const n = Math.max(-MAX_HZ, Math.min(MAX_HZ, Math.round(Number(hz) || 0)));
  const out = ['RC;'];
  if (n) out.push((n > 0 ? 'RU' : 'RD') + String(Math.abs(n)).padStart(4, '0') + ';');
  return out;
}

/** The writes that give the operator back what `held` says. Clarifier off first, so nothing in between moves receive. */
function restoreCommands(spec, held) {
  return ['CF000;', ...offsetCommands(held.offset), 'EX' + spec.menu + held.menu + ';', ...(held.on ? ['CF010;'] : [])];
}

function validHeld(spec, h) {
  return !!(h && spec.names[h.menu] && Number.isInteger(h.offset) && Math.abs(h.offset) <= MAX_HZ
    && typeof h.on === 'boolean' && Number.isInteger(h.ours) && h.ours !== 0);
}

/**
 * One serial connection's transmit offset.
 * deps:
 *   query(cmd) -> Promise<string|null>   send a read, resolve with the reply
 *   send(cmd)                            write a command
 *   remember(held | null)                keep on disk what must go back
 *   recall() -> held | null              what an earlier run left
 *   log(line), notice(sentence)
 */
function createTxClarifier(modelName, deps) {
  const spec = specFor(modelName);
  if (!spec) throw new Error('no transmit clarifier rule for ' + modelName);
  const d = deps || {};
  const log = d.log || (() => {});
  const notice = d.notice || (() => {});
  const remember = d.remember || (() => {});
  const recall = d.recall || (() => null);
  let held = null;       // { menu, offset, on, ours }: the operator's values, and the offset POTACAT set
  let want = 0;          // the offset last asked for
  let gen = 0;           // a newer ask, a release or the end overtakes one still waiting for replies
  let stopped = false;
  let nonCw = 0;
  let said = false;      // the "could not" notice, once per connection
  let chain = Promise.resolve();

  const ask = async (cmd) => { try { return await d.query(cmd); } catch { return null; } };
  const send = (cmds) => { for (const c of cmds) d.send(c); };
  const signed = (hz) => (hz > 0 ? '+' : '') + hz + ' Hz';

  function cannot(hz, why) {
    want = 0;
    log(`CW XIT ${signed(hz)} not applied: ${why}. Transmit is on the spot's own frequency.`);
    if (!said) {
      said = true;
      notice(`POTACAT could not set the CW XIT offset on the ${spec.display}, so transmit is on the same frequency as receive.`);
    }
    return { action: 'failed' };
  }

  async function engage(hz, g) {
    const stale = () => stopped || g !== gen;
    if (stale()) return { action: 'overtaken' };
    const menuNow = parseMenu(spec, await ask('EX' + spec.menu + ';'));
    if (stale()) return { action: 'overtaken' };
    const ifReply = await ask('IF;');
    if (stale()) return { action: 'overtaken' };
    const clar = parseClarifier(ifReply);
    if (menuNow == null || !clar) {
      // Already ours and the radio went quiet: take it off rather than leave an unknown offset on.
      if (held) release('the radio stopped answering');
      return cannot(hz, menuNow == null ? `the radio did not answer EX${spec.menu};` : 'the radio\'s IF; answer has no clarifier in it');
    }
    if (held && menuNow === spec.TX && clar.on && clar.offset === hz) return { action: 'already' };

    if (!held) held = { menu: menuNow, offset: clar.offset, on: clar.on, ours: hz };
    else held.ours = hz;
    remember(Object.assign({}, held));
    if (menuNow !== spec.TX) {
      send(['CF000;', 'EX' + spec.menu + spec.TX + ';']);
      const back = parseMenu(spec, await ask('EX' + spec.menu + ';'));
      if (stale()) return { action: 'overtaken' };   // release() or restore() has already put everything back
      if (back !== spec.TX) {
        release('the menu change was not taken');
        return cannot(hz, `${spec.item} ${spec.label} did not change to TX`);
      }
    }
    send([...offsetCommands(hz), 'CF010;']);
    log(`transmit ${signed(hz)}, receive unchanged (clarifier on, ${spec.item} ${spec.label} TX; yours was ${spec.names[held.menu]}, ${signed(held.offset)}, ${held.on ? 'on' : 'off'}, and goes back afterwards)`);
    const after = parseClarifier(await ask('IF;'));
    if (!stale() && after && !(after.on && after.offset === hz)) {
      log(`the radio reads back clarifier ${after.on ? 'on' : 'off'}, ${signed(after.offset)}, not ${signed(hz)}`);
    }
    return { action: 'set' };
  }

  /** Give the operator's values back now. Synchronous: the port may close right after. */
  function release(why) {
    gen++;
    want = 0;
    nonCw = 0;
    if (!held) return { action: 'none' };
    const h = held;
    held = null;
    send(restoreCommands(spec, h));
    remember(null);
    log(`transmit offset off; the clarifier is back to ${signed(h.offset)}, ${h.on ? 'on' : 'off'}, ${spec.item} ${spec.label} ${spec.names[h.menu]} (${why})`);
    return { action: 'restored' };
  }

  async function recover() {
    if (stopped || held) return { action: 'none' };
    const left = recall();
    if (!left) return { action: 'none' };
    if (!validHeld(spec, left)) { remember(null); return { action: 'none' }; }
    const g = gen;
    const menuNow = parseMenu(spec, await ask('EX' + spec.menu + ';'));
    const clar = parseClarifier(await ask('IF;'));
    if (stopped || g !== gen || held) return { action: 'overtaken' };
    if (menuNow == null || !clar) return { action: 'unread' };   // kept for the next connection
    if (menuNow === spec.TX && clar.on && clar.offset === left.ours) {
      held = left;
      return release('left on by an earlier POTACAT that did not close normally');
    }
    // The operator, or a power cycle, changed something since. The offset is
    // no longer ours to judge; the menu is, if nobody has moved it.
    if (menuNow === spec.TX && !clar.on && left.menu !== spec.TX) {
      send(['EX' + spec.menu + left.menu + ';']);
      log(`${spec.item} ${spec.label} put back to ${spec.names[left.menu]} (left by an earlier POTACAT that did not close normally)`);
    }
    remember(null);
    return { action: 'forgotten' };
  }

  const queue = (fn) => { chain = chain.then(fn, fn); return chain; };

  return {
    get engaged() { return !!held || want !== 0; },
    get held() { return held ? Object.assign({}, held) : null; },
    /** The CW XIT offset for this tune, in Hz; 0 takes it off. */
    set(hz) {
      const n = Math.max(-MAX_HZ, Math.min(MAX_HZ, Math.round(Number(hz) || 0)));
      if (stopped) return Promise.resolve({ action: 'stopped' });
      if (!n) return Promise.resolve(release('CW XIT is off'));
      want = n;
      nonCw = 0;
      const g = ++gen;
      return queue(() => engage(n, g));
    },
    /** A mode the radio reported. Out of CW (the operator turned the knob), the offset comes off. */
    noteMode(mode) {
      if (!held) { nonCw = 0; return; }
      if (/^CW/i.test(String(mode || ''))) { nonCw = 0; return; }
      if (!mode || ++nonCw < NON_CW_READS) return;
      release('the radio left CW');
    },
    /** The link is up: put right what a crash left. */
    recover() { return queue(recover); },
    /** Disconnect, quit, rig change: everything back, and nothing more set. */
    restore(why) { const r = release(why || 'disconnect'); stopped = true; return r; },
  };
}

module.exports = { specFor, appliesToLink, parseMenu, parseClarifier, offsetCommands, restoreCommands, createTxClarifier };
