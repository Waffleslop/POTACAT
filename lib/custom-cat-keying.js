// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// A custom CAT button that keys the radio.
//
// A custom button sends whatever the operator typed, as typed. When that is
// the radio's own transmit command, it is a key-down like any other: main.js
// asks the licence class, the SWR guard, a Guest Pass and "POTACAT is
// closing" before it is sent, and the stuck-transmit limit runs until the
// matching un-key or the radio's own report of receive.
//
// This module only recognises such a command, and keeps the limit. main.js
// asks the checks and sends the command unchanged.
//
// What counts as keying is the PTT command of each link, taken from the
// codecs (their setTransmit and "PTT On" / "PTT Off" table entries):
//
//   Icom CI-V (lib/codecs/civ-codec.js)        1C 00 01 keys, 1C 00 00 un-keys
//   Yaesu text (kenwood-codec.js YAESU_DEFAULTS) TX1; keys, TX0; un-keys
//                                              (TX2; is counted as keying too,
//                                              as main.js already did; TX; is a read)
//                                              MX1; (MOX on) keys, MX0; un-keys:
//                                              the MX command of Yaesu's CAT
//                                              reference manuals, Yaesu only
//   Kenwood text (KENWOOD_DEFAULTS, and the    TX; and TX1; key, RX; un-keys
//   TX1; data-send models in rig-models.js)    (TX0; and TX2; are the same
//                                              command with another argument)
//   FT-817/818/857 (yaesu-legacy-codec.js)     opcode 08 keys, 88 un-keys
//   rigctld (rigctld-codec.js)                 "+T 1", "+T 3", "\set_ptt 1" key,
//                                              "... 0" un-keys; anything else
//                                              goes to the radio and is read as
//                                              that radio's own command
//   Flex SmartSDR API (lib/smartsdr.js)        xmit 1 keys, xmit 0 un-keys
//   DXLab Commander (commander-codec.js)       CmdTX keys, CmdRX un-keys
//   flrig                                      custom commands are not sent
//
// Text typed as spaced hex ("54 58 31 3B" is TX1;) reaches the radio as that
// text and is read as it.
//
// Not counted: commands that send a CW message (KY...;, CI-V 17, cwx send,
// rigctld "+b" / "\send_morse"), a voice memory (rigctld "\send_voice_mem"),
// tuner starts (AC...;, CI-V 1C 01, atu start) and a Flex's "transmit tune" and
// "cw key". They transmit, but they are not the PTT command, and the release
// the limit sends would not be their matching stop.
//
// The limit outlives a dropped link: it is cleared by the radio's report of
// receive only while the link is up, and by a reconnect (which sends receive).
//
// An un-key is never refused, so a command is only called keying when it
// cannot be this radio's un-key: where the text style is not known (a rigctld
// radio of an unlisted make), TX; and TX0; are left alone.
'use strict';

const { rawCatBytes, rigctldPassthrough } = require('./raw-cat-command');

/** The stuck-transmit limit's kind for a custom button (lib/tx-limit.js). */
const LIMIT_KIND = 'custom';

const KENWOOD_STYLE_BRANDS = new Set(['Kenwood', 'Elecraft', 'FlexRadio']);

/**
 * Which text PTT commands this link's radio uses: 'yaesu' (TX1; / TX0;),
 * 'kenwood' (TX; / RX;) or null when not known.
 * @param {object} link { table: [{key, value}] from getCommandTable(), brand, yaesu }
 */
function textStyle(link) {
  const l = link || {};
  const off = Array.isArray(l.table) ? (l.table.find((e) => e && e.key === 'setTransmitOff') || {}).value : null;
  if (off === 'TX0;') return 'yaesu';
  if (off === 'RX;') return 'kenwood';
  if (l.yaesu === true || l.brand === 'Yaesu') return 'yaesu';
  if (KENWOOD_STYLE_BRANDS.has(l.brand)) return 'kenwood';
  return null;
}

/** 'key' / 'unkey' for each PTT command in an ASCII string of ;-separated commands. */
function textEdges(cmd, style) {
  const out = [];
  for (const raw of String(cmd).split(';')) {
    const t = raw.replace(/\s+/g, '').toUpperCase();
    if (!t) continue;
    if (t === 'TX1' || t === 'TX2') out.push('key');
    else if (t === 'RX' && style !== 'yaesu') out.push('unkey');
    else if (t === 'TX0') { if (style === 'yaesu') out.push('unkey'); else if (style === 'kenwood') out.push('key'); }
    else if (t === 'TX' && style === 'kenwood') out.push('key');
    else if (style === 'yaesu' && (t === 'MX1' || t === 'MX0')) out.push(t === 'MX1' ? 'key' : 'unkey'); // MOX
  }
  return out;
}

/** 'key' / 'unkey' for each CI-V frame in a run of bytes: FE FE <to> <from> 1C 00 <01|00> FD. */
function civEdges(bytes) {
  const out = [];
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] !== 0xFE || bytes[i + 1] !== 0xFE) continue;
    let s = i + 2;
    while (bytes[s] === 0xFE) s++; // extra preamble bytes
    const end = bytes.indexOf(0xFD, s);
    if (end < 0) break;
    const body = bytes.slice(s + 2, end); // after the two address bytes
    if (body.length === 3 && body[0] === 0x1C && body[1] === 0x00) {
      if (body[2] === 0x01) out.push('key');
      else if (body[2] === 0x00) out.push('unkey');
    }
    i = end;
  }
  return out;
}

/**
 * Does this custom command key the radio, and how does it leave it?
 * @param {string} cmd   what the operator typed
 * @param {object} link  { flex: the SmartSDR API takes it, rigType: main's detectRigType(),
 *                         table: cat.getCommandTable(), brand: the rig model's brand, yaesu: bool }
 * @returns {{ keys: boolean, leaves: 'keyed'|'unkeyed'|null }}
 *   keys: it contains a key-down, so the transmit checks apply.
 *   leaves: what the last PTT command in it does; null when it has none.
 */
function classify(cmd, link) {
  const l = link || {};
  const text = String(cmd == null ? '' : cmd).replace(/[\r\n]/g, '').trim();
  let edges = [];
  if (!text) edges = [];
  else if (l.flex) {
    const m = /^xmit\s+([01])\s*$/i.exec(text);
    if (m) edges = [m[1] === '1' ? 'key' : 'unkey'];
  } else if (l.rigType === 'flrig') edges = [];
  else if (l.rigType === 'commander') {
    if (/<command:\d+>CmdTX(?![A-Za-z])/i.test(text)) edges = ['key'];
    else if (/<command:\d+>CmdRX(?![A-Za-z])/i.test(text)) edges = ['unkey'];
  } else if (l.rigType === 'rigctld' && rigctldPassthrough(text)) {
    const m = /^(?:\+T|\\set_ptt)\s+(\d)\s*$/.exec(text);
    if (m) edges = [m[1] === '0' ? 'unkey' : 'key'];
  } else {
    const bytes = rawCatBytes(text);
    const table = Array.isArray(l.table) ? l.table : [];
    const legacy = table.some((e) => e && e.key === 'setTransmitOn' && e.value === '00 00 00 00 08');
    if (bytes && legacy) {
      if (bytes.length === 5 && bytes[4] === 0x08) edges = ['key'];
      else if (bytes.length === 5 && bytes[4] === 0x88) edges = ['unkey'];
    } else if (bytes) {
      edges = civEdges(bytes);
      // Text typed as hex bytes reaches the radio as that text.
      if (!edges.length && bytes.every((b) => b >= 0x20 && b < 0x7F)) edges = textEdges(String.fromCharCode(...bytes), textStyle(l));
    } else edges = textEdges(text, textStyle(l));
  }
  const last = edges.length ? edges[edges.length - 1] : null;
  return { keys: edges.includes('key'), leaves: last === 'key' ? 'keyed' : last === 'unkey' ? 'unkeyed' : null };
}

/**
 * Keep the stuck-transmit limit for a custom command that was sent.
 * A key-down arms it, unless a limit is armed already (a PTT in progress keeps
 * its own; a second press does not restart the clock). The matching un-key
 * clears it, and only it: a PTT's own limit is the dispatcher's to clear.
 * @param {object} limit   lib/tx-limit.js TxLimit
 * @param {'keyed'|'unkeyed'|null} leaves
 * @returns {'armed'|'cleared'|null}
 */
function noteLimit(limit, leaves) {
  if (!limit || !leaves) return null;
  if (leaves === 'keyed') {
    if (limit.armed) return null;
    limit.arm(LIMIT_KIND);
    return 'armed';
  }
  if (limit.armed && limit.armed.kind === LIMIT_KIND) { limit.disarm(); return 'cleared'; }
  return null;
}

/**
 * Clear a custom button's limit when the radio is known to be on receive,
 * and only then.
 *  - The link's 'ptt' false counts while the link is up. A link that drops
 *    says "not transmitting" about POTACAT's own record; the radio may still
 *    be keyed, so the limit stays.
 *  - A reconnect sends receive (lib/rig-controller.js, on every connect), so
 *    it clears the limit. A link the no-reply watchdog called down and that
 *    answers again was sent nothing: the limit stays until a report or the
 *    un-key.
 * @param {EventEmitter} controller  a RigController ('ptt', 'status', .connected)
 * @param {() => object|null} getLimit  the TxLimit, or null when this is not the radio in use
 */
function watchLink(controller, getLimit) {
  let staleDown = false; // the last "down" was the watchdog's, not a closed link
  controller.on('ptt', (on) => { if (!on && controller.connected) noteLimit(getLimit(), 'unkeyed'); });
  controller.on('status', (s) => {
    if (!s) return;
    if (!s.connected) { staleDown = !!s.stale; return; }
    if (!staleDown) noteLimit(getLimit(), 'unkeyed');
    staleDown = false;
  });
}

module.exports = { classify, noteLimit, watchLink, textStyle, LIMIT_KIND };
