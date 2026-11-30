'use strict';

// Decide whether a remote CW paddle / straight-key press will actually key CW
// on the current rig, or would only dead-key the PTT line (transmitter on, but
// ZERO CW output and no rig sidetone). Pure so it can be evaluated proactively
// at rig-connect — so the ECHOCAT phone learns the truth from auth-ok BEFORE its
// first key-down — and reused as the per-press keying guard.
//
// Returns { available, reason }. The reason strings are the contract with the
// phone's toast mapping:
//   'txrx-ptt-only'            Yaesu/Kenwood serial: paddle route is bare PTT
//                              (TX1;/TX0; or TX;/RX;) — no RF CW, no sidetone.
//   'rigctld-no-per-element-cw' hamlib has no per-element CW key; T 1/T 0 is PTT.
//   'flrig-no-per-element-cw'  flrig's API has no per-element CW key; set_ptt is PTT.
//
// A dedicated CW Key Port (external USB-serial DTR, or a QMX second port) keys
// CW for real regardless of the rig's own protocol, so it always wins. Icom rigs
// key CW via the DTR/RTS control line ('dtr' route) or CW *text* (CI-V 0x17) —
// there is NO per-element CW key command in the Icom CI-V set (0x1C 0x01 is the
// antenna tuner). The Icom 'txrx' route here is only a PTT dead-key, but it's not
// treated as unavailable because the real Icom path is 'dtr', not 'txrx'. Only
// Kenwood-protocol rigs (every Yaesu + Kenwood serial model, protocol: 'kenwood')
// are flagged dead on 'txrx'. DTR/RTS routes stay optimistic here — a Linux
// 'pin-unsupported' failure is caught lazily on first key and drops availability then.
//
// A Kenwood 'ta' route keys per element only when the model says it can
// (cw.taKey). The TS-2000 row has taKey false, so its paddle route is the same
// bare PTT as 'txrx' and is flagged dead too, at connect rather than on the
// first press (#1170).

/**
 * @param {object} o
 * @param {string} [o.transportType] - settings.catTarget.type (e.g. 'rigctld')
 * @param {string} [o.paddleKey]     - rig model cw.paddleKey ('txrx'|'dtr'|'ta'|false)
 * @param {string} [o.protocol]      - rig model protocol ('kenwood'|'civ'|'smartsdr'|…)
 * @param {boolean} [o.hasKeyPort]   - a dedicated CW Key Port is configured
 * @param {boolean} [o.taKey]        - rig model cw.taKey (the 'ta' route can key per element)
 * @returns {{ available: boolean, reason: string|null }}
 */
function cwPaddleAvailability({ transportType, paddleKey, protocol, hasKeyPort, taKey } = {}) {
  if (hasKeyPort) return { available: true, reason: null };
  // flrig has no per-element CW key either: a paddle press over that link
  // would be rig.set_ptt, a dead key. (CW text is flrig's own cwio keyer,
  // not wired here.) The phone shows flrig wording for this reason.
  if (transportType === 'flrig' || protocol === 'flrig') {
    return { available: false, reason: 'flrig-no-per-element-cw' };
  }
  // DXLab Commander's TCP interface keys only PTT (CmdTX/CmdRX); CW goes out
  // as cwchars text. A paddle press there is bare PTT, which is what the
  // existing 'txrx-ptt-only' reason already tells the phone.
  if (transportType === 'dxlab-commander' || protocol === 'commander') {
    return { available: false, reason: 'txrx-ptt-only' };
  }
  // Bundled rigctld (type 'rigctld') and a remote one (type 'rigctldnet',
  // whose generic model is protocol 'rigctld'): T 1/T 0 is PTT, not CW.
  if (transportType === 'rigctld' || transportType === 'rigctldnet' || protocol === 'rigctld') {
    return { available: false, reason: 'rigctld-no-per-element-cw' };
  }
  const method = paddleKey || 'txrx';
  const ptOnly = method === 'txrx' || (method === 'ta' && !taKey);
  if (ptOnly && (protocol === 'kenwood' || protocol === 'yaesu-legacy')) {
    return { available: false, reason: 'txrx-ptt-only' };
  }
  return { available: true, reason: null };
}

module.exports = { cwPaddleAvailability };
