'use strict';

const { modelMaxLimit } = require('./cat-swr-guard');
const { ICOM_VD, ICOM_VD_7610 } = require('./supply-voltage'); // civVdCal: the Vd meter's scale from the model's own manual; no scale = never asked
const { YAESU_RX_DSP_CAPS, YAESU_FTDX101_DSP_MENUS } = require('./codecs/yaesu-rx-dsp'); // which models have contour, notch and IF shift, and why by ID
const { YAESU_PREAMP_IPO_AMP1_AMP2, YAESU_ATT_6_12_18, ICOM_PREAMP_1_2 } = require('./rig-gain-steps');

// Yaesu RM5 (PO meter, raw 0-255) -> percent of rated power (#581). Measured
// on an FT-710 by its owner (KF0VRP, 2026-11-15, 14.300 MHz RTTY into a dummy
// load, raw from "RM5;"): 5 W = 049, 10 W = 066, 25 W = 099-100, 50 W = 140,
// 75 W = 171, 100 W = 201-202. The FTDX10 and FTDX101 share the FT-710's CAT
// set and RM format (CAT references 2308-F p. 21 and 2308-L p. 21) but nobody
// has measured them yet: they borrow this table, scaled to their rated power.
const YAESU_PO_CAL_FT710 = [[0, 0], [4, 0], [49, 5], [66, 10], [100, 25], [140, 50], [171, 75], [202, 100]];

/**
 * Radio model database — maps model name to capabilities, CW config,
 * CI-V addresses, ATU commands, filter tables, and quirks.
 *
 * Each entry:
 *   brand       — manufacturer name (for grouping in UI)
 *   protocol    — 'kenwood' | 'civ' | 'smartsdr' | 'rigctld' | 'commander'
 *   civAddr     — default CI-V address (Icom only, hex)
 *   connectDelay— ms to wait after serial port open before first command
 *   caps        — capability flags for rig control panel. caps.power = the
 *                 radio can be switched over CAT; caps.powerOn: false = off
 *                 only, no CAT power-on (absent means it can, #485)
 *   cw          — CW keying configuration for remote CW
 *   atuCmd      — ATU command variant: 'standard' | 'ac111' | 'ft891' | 'ft450' | false
 *   filterType  — 'indexed' (Yaesu SH0) | 'direct' (Kenwood FW) | 'arbitrary' (Flex) | 'civ' | 'passband' | false
 *   filterSlots — OPTIONAL {SSB,CW,RTTY,AM,FM: [Hz | {hz,value,note?}, ...]}
 *     — a bare number means the radio takes the width itself; {hz,value}
 *     means the width the operator wants (hz) is selected by sending a
 *     different number (value), e.g. a slot index. The discrete IF
 *                 filter widths a rig actually has. Kenwood FW (and friends)
 *                 select a SLOT: a width the radio doesn't own is ignored
 *                 silently, so the codec snaps to the nearest listed value.
 *                 Populate ONLY from a verified source (hamlib dump_caps or
 *                 the manual) — a wrong list sends the radio a bad passband.
 *                 Absent = send the requested width verbatim (old behaviour).
 *   maxPower    — max TX power in watts (for slider scaling)
 *   powerStep   — UI TX-power step in watts (defaults to 1)
 *   powerScale  — CAT PC unit scale; 10 means PC100 represents 10.0 W
 *   powerMap    — displayed watt value -> raw CAT PC value
 *   pollIntervalMs — OPTIONAL CAT poll period (default 1000 ms, rigctld 500)
 *   pollDuringTx   — false = send no CAT at all while transmitting
 *   preampSteps — preamp ladder (lib/rig-gain-steps); omit for on/off rigs
 *   attSteps    — attenuator ladder; omit for on/off rigs
 *
 * On preamp/att ladders: these radios have 3-4 positions, not a switch, and
 * POTACAT's boolean could only ever reach the first one (KB2UXB's FT-710:
 * "goes off, or 6dB, but does not go to 12 or 18", 2026-08-04). Declaring a
 * ladder turns the control into a cycle; declaring nothing keeps the plain
 * on/off behavior, so only models whose CAT surface is known are listed.
 * Wrong values here are self-limiting — the radio answers "?;" and ignores
 * the step — but do not guess: check the model's CAT reference first.
 */

// Elecraft K3/KX DATA modes: MD6 then DT0 (see the K3/K3S entry).
const ELECRAFT_HF_MODES = {
  'LSB': { md: 1 }, 'USB': { md: 2 }, 'FM': { md: 4 }, 'AM': { md: 5 },
  'DIGU': { md: 6, sub: 0 }, 'DIGL': { md: 9, sub: 0 },
  'PKTUSB': { md: 6, sub: 0 }, 'PKTLSB': { md: 9, sub: 0 },
  'FT8': { md: 6, sub: 0 }, 'FT4': { md: 6, sub: 0 }, 'FT2': { md: 6, sub: 0 }, 'MSK144': { md: 6, sub: 0 },
};

// FTDX101D (100 W) and FTDX101MP (200 W): one CAT set, two power ratings.
// They were one row, 'FTDX101D/MP', at 200 W, so the PO meter (a fraction of
// rated power) read a 100 W D at double (#744). The radio says which it is
// (ID; answers 0681 FTDX101D, 0682 FTDX101MP: CAT reference 2308-L p.14, PDF
// p.15). A fresh object per row, so the two never share caps or tables.
function ftdx101Row(maxPower) {
  return {
    rxHz: [[30e3, 75e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    // Hamlib 4.7.0 FTDX10/FT710/FTDX101D_SWR_CAL (RM6 raw -> ratio).
    rmSwrCal: [[0, 1.0], [26, 1.2], [52, 1.5], [89, 2.0], [126, 3.0], [173, 4.0], [236, 5.0], [255, 5.25]],
    rmPo: 5, rmPoCal: YAESU_PO_CAL_FT710,   // forward power meter (#581)
    sdFormat: 'index2',   // SD P1 P1 = 00-33 index, CW break-in delay (see kenwood-codec setBreakInDelay)
    brand: 'Yaesu', protocol: 'kenwood',
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2, attSteps: YAESU_ATT_6_12_18,
    rxDsp: { shift: 'fixed', byId: { '0681': YAESU_FTDX101_DSP_MENUS, '0682': YAESU_FTDX101_DSP_MENUS } },
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true, ...YAESU_RX_DSP_CAPS },
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true, kyMode: 'km' },
    // ATU: the FTDX101D/MP CAT manual is the FT-991A's word for word — P1 and
    // P2 fixed at 0, P3 = 0 OFF / 1 ON / 2 tuning start — so the Kenwood
    // AC011 the 'standard' variant sent was never defined here either
    // (corrected with the FT-991A, 2026-10-04; not yet confirmed on a radio).
    // PC is watts on both: 005-100 on the FTDX101D, 005-200 on the MP (CAT
    // reference 2308-L p.18, PDF p.19). Only the top differs, so each row
    // passes its own maxPower (#744).
    atuCmd: 'ft891', minPower: 5, maxPower,
    // Checked against the CAT reference 2308-L (Yaesu CAT audit, 2026-11-15).
    // Manual-only: not yet confirmed on an FTDX101. Each matches what the
    // FT-710, which shares this CAT generation, does on the air.
    //
    // SH P1 P2 P3: P1 0 MAIN, P2 0 fixed, P3 00-21 (p.21, PDF p.22), so
    // SH00nn for the main receiver. The Yaesu default SH01nn puts 1 in the
    // fixed field; the FT-710 refuses that form with ?;. Table 3 here has 21
    // SSB widths (2200 and 2300 where the FT-710 has 2250 and 2450, no 3500
    // or 4000) and 18 for CW, RTTY and PSK (top 3000).
    commands: { setFilter: 'SH00{val:pad2};' },
    filterTables: {
      ssb: [300, 400, 600, 850, 1100, 1200, 1500, 1650, 1800, 1950, 2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000, 3200],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800, 1200, 1400, 1700, 2000, 2400, 3000],
    },
    // GT0 P2: 0 OFF, 1 FAST, 2 MID, 3 SLOW, 4 AUTO (p.13, PDF p.14). The
    // default map sent OFF as GT04; (AUTO) and AUTO as GT00; (OFF).
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    // MD0 P2: 9 RTTY-U, E PSK, F DATA-FM-N (p.15, PDF p.16); the Yaesu table
    // reads 9 as DIGU, E as FM and F as nothing.
    modesParse: { 0x9: 'RTTY', 0xE: 'PSK', 0xF: 'FM' },
  };
}

const RIG_MODELS = {
  // ── Icom ──────────────────────────────────────────────
  'IC-705': {
    rxHz: [[30e3, 200e6], [400e6, 470e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Icom', protocol: 'civ', civAddr: 0xA4,
    wfm: true, // Wideband FM (broadcast receive), CI-V mode 06
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: true, rts: false }, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 10,
  },
  'IC-706MKII': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x4E, connectDelay: 200,
    // 1996-era Icom — CI-V address 0x4E (the MkIIG below moved to 0x58).
    // Supports basic freq/mode set/read plus a useful chunk of the 0x16
    // function family: NB 16-22, Preamp 16-02, Comp 16-44, VOX 16-46,
    // Tone 16-42, TSQL 16-43, BK-In 16-47. Mode set requires the 2-byte
    // form [mode, filter] like the IC-7100/7200/9100 (silent-drop on
    // 1-byte) — civ-codec already does this. AGC has Fast/Slow only
    // (no Off) via 16-12 sub. Filters are 01/02/03 via the Mode response
    // (Get 04 returns mode + filter byte). No internal ATU, no CI-V
    // CW message memory (0x17 send-CW arrived on the IC-7000), no
    // 0x14 level reads (so no RF-gain / TX-power sliders), no remote
    // power on/off. Older sibling of the MkIIG which adds 6m/2m/70cm.
    // Pre-DSP era — no NR/ANF (16-40 / 16-41 weren't in the firmware yet).
    // Attenuator works but uses 0x14 for "on" instead of the codec's
    // default 0x20 — civ-codec honors `attOnByte` from this entry.
    caps: { nb: true, atu: false, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: false, txpower: false, power: false, preamp: true, att: true, comp: true, nr: false, anf: false, vox: true, agc: true, rit: true },
    attOnByte: 0x14,
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'IC-7000': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x70,
    // 2005-era mobile rig — radio-UNVALIDATED entry (KZ4ZX request,
    // 2026-08-26). The common modern CI-V set is present: 0x14 levels,
    // 0x16 functions, 0x15 meters, and 0x17 send-CW (that command DEBUTED
    // on this rig — see the notes on the older entries above). Single
    // ON/OFF preamp (no ladder — never guess one). No internal ATU;
    // atu:true drives an attached AT-180 through the rig via 1C 01, and
    // without one the rig NAKs, which is the not-supported feedback.
    // RIT is front-panel/menu only on this rig (no 0x21) — rit:false.
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: false, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: false },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: false, rts: true }, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'IC-706MKIIG': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x58, connectDelay: 200,
    // Older Icom (1999-era) — CI-V supports basic freq/mode set/read but
    // not the level/function sub-commands used by newer rigs. No internal
    // ATU (FL-100-series IF filters are mechanical, switched via the
    // front-panel FILTER button), no CI-V CW message memory (the 0x17
    // send-CW command was introduced on the IC-7000), no remote power
    // on/off. Users wanting fuller control can fall back to rigctld
    // (hamlib backend ID 311 covers this rig). Same 0x16 function family
    // as the MkII above — Preamp, Comp, VOX, AGC fast/slow all work. No
    // NR/ANF (pre-DSP). Attenuator uses 0x14 not 0x20 — per-model
    // `attOnByte` override below.
    caps: { nb: true, atu: false, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: false, txpower: false, power: false, preamp: true, att: true, comp: true, nr: false, anf: false, vox: true, agc: true, rit: true },
    attOnByte: 0x14,
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'IC-7100': {
    rxHz: [[30e3, 200e6], [400e6, 470e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Icom', protocol: 'civ', civAddr: 0x88, civVdCal: ICOM_VD,
    wfm: true, // Wideband FM (broadcast receive), CI-V mode 06
    // Two-stage preamp confirmed on hardware (K6RBJ 2026-08-14: "turns on to
    // Pre 1, will not advance to Pre 2 nor turn back off" — the boolean path
    // can only ever reach stage 1, the KB2UXB lesson on the Icom side).
    preampSteps: ICOM_PREAMP_1_2,
    caps: { nb: true, atu: false, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'IC-7200': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x76,
    // DATA mode is 1A 04 on this rig, not 1A 06 (Hamlib RIG_IS_IC7200).
    civDataModeSub: 0x04,
    // No internal ATU. Digital filter selection via CI-V. Single USB CI-V port
    // (no second virtual COM for DTR keying), so paddle-over-DTR is disabled.
    caps: { nb: true, atu: false, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'IC-7300': {
    rxHz: [[30e3, 74.8e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Icom', protocol: 'civ', civAddr: 0x94, civVdCal: ICOM_VD,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    // paddleKey 'dtr' = "key via a modem-control line on the main CAT port"; the
    // dtrPins below choose WHICH line. Default RTS — the IC-7300's documented USB
    // Keying (CW)=RTS config (fldigi/HRD/N1MM). Override per-rig via cwKeyLine.
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: false, rts: true }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 100,
  },
  'IC-7300 MK II': {
    brand: 'Icom', protocol: 'civ', civAddr: 0xB6, civVdCal: ICOM_VD,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    // Default RTS keying (documented IC-7300 USB Keying (CW)=RTS); per-rig cwKeyLine overrides.
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: false, rts: true }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 100,
  },
  'IC-7410': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x80,
    // 2011-era HF/50 MHz, 100 W, internal ATU (1C 01). From the IC-7410 CI-V
    // command reference (request 2026-10-23; radio-UNVALIDATED): Preamp 1/2
    // ladder (16 02 00/01/02), one 20 dB attenuator, DATA mode 1A 06 as
    // [data, filter] — the two-byte form civ-codec already sends — 0x17 send-CW,
    // the 0x14 level set (NR 06, NB 12, MON 15, VOX 16) and 0x16 NB/NR/ANF/
    // COMP/VOX/MON/AGC. Its table has no 0x21 RIT, so rit:false as the IC-7000.
    // USB Keying (CW) on the RTS line is Icom's documented default (IC-7300
    // pattern); per-rig cwKeyLine overrides.
    preampSteps: ICOM_PREAMP_1_2,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: false },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: false, rts: true }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 100,
  },
  'IC-7600': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x7A,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: true, rts: false }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 100,
  },
  'IC-7610': {
    rxHz: [[30e3, 60e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Icom', protocol: 'civ', civAddr: 0x98, civVdCal: ICOM_VD_7610,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: true, rts: false }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 100,
  },
  'IC-7851': {
    brand: 'Icom', protocol: 'civ', civAddr: 0x8E,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: true, rts: false }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 200,
  },
  // IC-7760 (2024): 200 W, LAN-native (the RF deck has the LAN port — the
  // controller talks to it over the same protocol), CI-V default 0xB2.
  // Three data modes with independent MOD input sources (DATA1/2/3 MOD),
  // which is what lets the LAN carry POTACAT's audio while a second program
  // owns USB. (K3FZT / W3AOK, 2026-09-14.)
  'IC-7760': {
    brand: 'Icom', protocol: 'civ', civAddr: 0xB2,
    caps: { nb: true, atu: true, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: true, rts: false }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 200,
  },
  'IC-9700': {
    rxHz: [[144e6, 148e6], [430e6, 450e6], [1240e6, 1300e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Icom', protocol: 'civ', civAddr: 0xA2, civVdCal: ICOM_VD,
    mainSubBands: true, // MAIN cannot take SUB's band: civ-codec swaps on the NAK
    caps: { nb: true, atu: false, vfo: true, split: true, filter: true, filterType: 'civ', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true },
    cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: true, rts: false }, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },

  // ── Yaesu ─────────────────────────────────────────────
  'FT-450': {
    brand: 'Yaesu', protocol: 'kenwood',
    commands: { setFreq: 'FA{freq:pad8};' }, // 8-digit FA — see FTDX3000
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: false },
    // FT-450D CAT Operation Reference Book (1710-B), p. 4: AC P1 P2 P3, P1 and P2
    // fixed at 0, P3 = 0 off / 1 on / 2 tuning start (#1365). AC011; is not defined.
    atuCmd: 'ac002', maxPower: 100,
  },
  'FT-710': {
    rxHz: [[30e3, 75e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    // Hamlib 4.7.0 FTDX10/FT710/FTDX101D_SWR_CAL (RM6 raw -> ratio).
    rmSwrCal: [[0, 1.0], [26, 1.2], [52, 1.5], [89, 2.0], [126, 3.0], [173, 4.0], [236, 5.0], [255, 5.25]],
    rmPo: 5, rmPoCal: YAESU_PO_CAL_FT710,   // forward power meter (#581)
    sdFormat: 'index2',   // SD P1 P1 = 00-33 index, CW break-in delay (see kenwood-codec setBreakInDelay)
    brand: 'Yaesu', protocol: 'kenwood', connectDelay: 300,
    // Ladders hardware-confirmed by KB2UXB 2026-08-04 (he could reach 6 dB
    // and AMP1 only, which is exactly the first ON step of each).
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2, attSteps: YAESU_ATT_6_12_18,
    // ATU remote tune works via AC003; (Tuner ACTIVATE) — confirmed to start
    // and run a full tune cycle from either OFF or ON state, with no AC001;
    // needed first (baumertjohn, issue #55, 2026-06; matches FLRIG
    // RIG_FT710::tune_rig case 2). The firmware rejects the documented AC002;
    // (Tuning Start) with "?;" and accepts AC011; without ever tuning — AC003;
    // is the correct trigger. AC000;=tuner off, AC001;=tuner on, AC003;=tune.
    // (Earlier the ATU button was hidden, v1.5.4, before AC003 was found.)
    //
    // nativeScope: the FT-710 puts its real band scope on the USB cable via an
    // FT4222 USB→SPI bridge (helpers/yaesu-scope + lib/yaesu-scope.js). The
    // value names the transport so a later Icom CI-V scope can be another
    // string; UI gates on truthiness. Only declare it for a radio somebody has
    // read the scope from — the FTDX10 may share the bridge but is UNVERIFIED.
    rxDsp: { shift: 'fixed', byId: { '0800': { contourLevel: '030205', contourWidth: '030206', notchWidth: '030201' } } },
    caps: { nb: true, nbLevel: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true, nativeScope: 'yaesu-ft4222', ...YAESU_RX_DSP_CAPS },
    // kyParam:'' produces "KY <text>;" — Yaesu's documented format where P1
    // is a SPACE character, not a digit. Default of 0 produced "KY0 <text>;"
    // which the FT-710 silently rejects. Kept for the rare case the user
    // doesn't have a CW key port wired (textMethod below is the preferred
    // path on this radio).
    //
    // textMethod:'dtr-key-port' — multiple FT-710 reports (Arch user 2026-04)
    // say the CAT KY+TX1 auto-key sequence enters TX but the internal keyer
    // never plays the buffered text, regardless of BK-IN setting / CAT
    // timeout. DTR keying via the CAT-2 port (CW SETTING -> MODE CW -> PC
    // KEYING = DTR in the radio menu) works reliably. When the user has a
    // cwKeyPort configured, sendCwTextToRadio generates morse locally and
    // pulses DTR, the same effect as a hand-key on the CW jack.
    // Without a key port the CAT fallback is the keyer memory: KM1<text>; then
    // KY01;, with BK-IN on and NO TX1; (W3MDT on air 2026-10-28: TX1; alone
    // keys a full carrier, and the radio answers "KY <text>;" with ?;). It
    // uses keyer memory 1, as Hamlib does on this radio.
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true, kyParam: '', textMethod: 'dtr-key-port', kyMode: 'km', kmMemory: 1, kmPlay: 'KY01;', kmStop: 'KY00;' },
    // kmStop: Stop ends the playing message with KY P1 P2 = 0 0 (P2 0 = STOP),
    // FT-710 CAT manual 2306-C p.14 (PDF p.15). TX0; alone is ignored while
    // the keyer plays (DA2PK, #582: 3.5 s more carrier at 25 WPM).
    // PTT stays on Yaesu's default TX1;/TX0;. An earlier patch flipped this
    // to MX1;/MX0; based on a user report claiming TX1; was rejected with
    // "?;" — that turned out to be a CAT-1 timeout artifact (10ms factory
    // default is too short, see notes below). MX1; keys the radio but does
    // not engage the CW keyer, so KY-buffered text never played out and the
    // user reported "goes into TX, no carrier". Reverted.
    //
    // PC takes 005-100; PC004; and PC101; are refused with ?; (on the radio,
    // 2026-10-22/23).
    atuCmd: 'ac003', minPower: 5, maxPower: 100,
    // SH P1 P2 P3: P1 0 (main), P2 fixed 0, P3 00-23 (CAT reference 2306-C),
    // so SH00nn. The FTDX-form SH01nn the Yaesu defaults send is refused with
    // ?;. Table 3 is this radio's own chart: 23 SSB widths, and 21 for CW,
    // DATA and PSK. RTTY is not in Table 3; the radio takes 01-21 there and
    // uses the same 21. Every index matched the radio's display as the width
    // knob stepped through it (W3MDT, firmware MAIN 01-12, 2026-10-23).
    //
    // PROC (COMP) is PR0 P2 0 OFF / 1 ON on the radio. The CAT reference
    // documents 1 OFF / 2 ON, but PR02; is refused, and the default PR1;/PR0;
    // are reads (PR1 is the parametric EQ). The radio has one PROC LEVEL
    // control, OFF or 1-100, so PR01; turns PROC on at level 50 (2026-10-23).
    commands: { setFilter: 'SH00{val:pad2};', setCompOn: 'PR01;', setCompOff: 'PR00;' },
    filterTables: {
      ssb: [300, 400, 600, 850, 1100, 1200, 1500, 1650, 1800, 1950, 2100, 2250, 2400, 2450, 2500, 2600, 2700, 2800, 2900, 3000, 3200, 3500, 4000],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800, 1200, 1400, 1700, 2000, 2400, 3000, 3200, 3500, 4000],
    },
    // GT0 P2: 0 OFF, 1 FAST, 2 MID, 3 SLOW, 4 AUTO (the FTX-1 order, not the
    // default map, which sent OFF as GT04; = AUTO). The radio shows exactly
    // those labels for GT00-GT04 (2026-10-23).
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    // NB level is NL0 000-010 (NL0011; is refused) and independent of NB on/off:
    // the radio keeps NB on at level 0 (2026-10-22).
    maxNbLevel: 10,
    // MD0 answers 9 = RTTY-U, E = PSK and F = DATA-FM-N, all three read back on
    // the radio (2026-10-22); the Yaesu table reads 9 as DIGU, E as FM
    // and F as nothing. PSK has no set entry, so POTACAT shows it but never
    // selects it, and a tune that re-sends the current mode sends no MD in
    // PSK, leaving the radio there.
    modesParse: { 0x9: 'RTTY', 0xE: 'PSK', 0xF: 'FM' },
    notes: [
      '[FT-710] ATU remote tune uses AC003; (Tuner Activate) — runs a full tune cycle from either off or on. AC000; turns the tuner off.',
      '[FT-710] Set the radio menu OPERATION SETTING -> GENERAL -> CAT-1 TIME OUT TIMER to 1000 ms. The factory default of 10 ms is too short for round-trip CAT and causes spurious "?;" rejections.',
      '[FT-710] CW text-send uses DTR keying on the CAT-2 port. In Settings, set "CW Key Port" to your CAT-2 device (e.g. /dev/ttyUSB1 or COM<n+1>), and on the radio set CW SETTING -> MODE CW -> PC KEYING = DTR. Without a CW key port, POTACAT sends the text through the keyer memory of the radio, which needs BK-IN on.',
    ],
  },
  // FT-817/818/857/897 speak Yaesu's legacy 5-byte binary CAT, not the text
  // protocol (lib/codecs/yaesu-legacy-codec.js; KL4XQ FT-818, 2026-10-21).
  // 8 data bits, no parity, 2 stop bits.
  'FT-817/818': {
    brand: 'Yaesu', protocol: 'yaesu-legacy', serialStopBits: 2,
    caps: { nb: false, atu: false, vfo: true, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 5,
  },
  'FT-857': {
    brand: 'Yaesu', protocol: 'yaesu-legacy', serialStopBits: 2,
    caps: { nb: false, atu: false, vfo: true, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'FT-897': {
    brand: 'Yaesu', protocol: 'yaesu-legacy', serialStopBits: 2,
    caps: { nb: false, atu: false, vfo: true, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 100,
  },
  'FT-891': {
    rxHz: [[30e3, 56e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Yaesu', protocol: 'kenwood',
    // Preamp and ATT are both on/off on this radio. PA P1 P2: P2 0 IPO / 1 AMP
    // (Yaesu FT-891 CAT reference rev 1909-C, printed p. 14), one AMP, and
    // the operating manual's IPO key "Enable/Disable the receiver
    // preamplifier". The IPO/AMP1/AMP2 ladder it carried from 2026-08-04 sent
    // PA02;, which the radio does not define. RA P2 0 OFF / 1 ON (printed
    // p. 15), "approximately 12 dB" (operating manual).
    // No XT and no VS in the CAT command list (rev 1909-C, printed pp. 2-3):
    // XT0; on every non-CW tune and the VS; VFO probe at startup each drew
    // "? (command error)" (#1166, from #1138's log). xit:false keeps XT off the
    // wire. Over a serial link CW XIT is the clarifier with menu 05-18 on TX
    // (lib/yaesu-tx-clarifier.js, #1404); over any other link it shifts the
    // VFO. vfoSelect:false hides the A | B selector (A/B
    // swap is SV, which it has) and setVfoA/setVfoB null below stops the VS
    // probe, as the FT-991A.
    rxDsp: { shift: 'onoff', byId: { '0650': { contourLevel: '1202', contourWidth: '1203', notchWidth: '1204' } } },
    caps: { nb: true, nbLevel: true, atu: true, vfo: true, vfoSelect: false, vfoCopy: true, xit: false, filter: true, filterType: 'indexed', rfgain: true, afGain: true, txpower: true, power: true, preamp: true, attenuator: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true, ...YAESU_RX_DSP_CAPS },
    // kyParam:'' + textMethod:'dtr-key-port' — same pair of fixes the FT-710
    // needed, same firmware generation. N7BBQ 2026-07-18: macros via the KY
    // path put the rig in TX with NO Morse out ("CW write KY1 frame #1:
    // KY0 N7BBQ;") — the digit-0 P1 form is silently rejected by this
    // generation (space P1 is the documented format), and even accepted KY
    // text is unreliable here. With a cwKeyPort configured (N7BBQ keys the
    // Standard COM port, PC KEYING=RTS — the same wiring N1MM proves out),
    // text is generated locally and pulsed on the key line instead.
    //
    // With no CW Key Port, text goes through keyer memory 5: KM5<text>;
    // writes it (KM P1 1-5, up to 50 characters, printed p. 10) and KY5; plays
    // it (KY P1 1-5 = keyer memory playback, printed p. 11). KY takes no text
    // on this radio, so the "KY <text>;" fallback was not a command here.
    // Memory 5 must be a TEXT memory (menu 04-11 CW MEMORY 5, factory TEXT).
    // A configured CW Key Port still wins (main.js, textMethod).
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: false, kyParam: '', textMethod: 'dtr-key-port', kyMode: 'km', kmMemory: 5, kmPlay: 'KY5;' },
    // AGC: GT P1 P2 with P2 0 OFF, 1 FAST, 2 MID, 3 SLOW, 4 AUTO (printed
    // p. 10). The default map sent OFF as GT04; (= AUTO) and AUTO as GT00;
    // (= OFF). The FT-710's map, which is this order.
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    // MD P2 9 is RTTY (printed p. 11, its sideband from the RTTY BFO menu);
    // the Yaesu table reads 9 as DIGU, and a tune that re-sent it moved the
    // radio to DATA. As the FT-710.
    modesParse: { 0x9: 'RTTY' },
    atuCmd: 'ac002', minPower: 5, maxPower: 100, maxNbLevel: 10,
    // RF GAIN is RG P1 P2P2P2 with P2 000-030 on this radio (Yaesu FT-891 CAT
    // reference rev 1909-C, PDF p. 16), not the 000-255 of the FT-710, FTDX10,
    // FTDX101 and FT-991A. Scaled 0-255, 25% sent RG0064, past the top of the
    // range, and the readback read the real value as almost closed (kg4nweross).
    rfGainMax: 30,
    // WIDTH is SH P1 P2 P3P3: P1 0 (fixed), P2 0 OFF / 1 ON, P3P3 the width
    // index (Yaesu FT-891 CAT reference rev 1909-C, PDF p. 17). So a width
    // set is SH01nn: with P2 = 0 the radio's WIDTH stays off and the index
    // does nothing. The SH0nn POTACAT sent from 2026-10-04 (read as the
    // FT-991A's form) is malformed here: an FT-891 owner saw the width change
    // only after turning WIDTH on himself (kg4nweross, 2026-11-15).
    // PR P1 P2: P1 0 speech processor, P2 0 OFF / 1 ON (printed p. 14). The
    // default PR1;/PR0; are READS (PR1 is the parametric EQ), so PROC did nothing.
    commands: { setFilter: 'SH01{val:pad2};', setCompOn: 'PR01;', setCompOff: 'PR00;', setVfoA: null, setVfoB: null },
    // SSB chart from the same page: 01-09 the narrow column (200-1800 Hz),
    // 10-21 the wide one (1950-3200 Hz); 12-14 are 2200/2300/2400 Hz.
    filterTables: {
      ssb: [200, 400, 600, 850, 1100, 1350, 1500, 1650, 1800, 1950, 2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000, 3200],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 800, 1200, 1400, 1700, 2000, 2400, 3000],
    },
  },
  'FT-991/991A': {
    rxHz: [[30e3, 56e6], [118e6, 164e6], [420e6, 470e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Yaesu', protocol: 'kenwood',
    // ATT is one 12 dB step, on or off: RA P1 P2 with P2 0 OFF / 1 ON (Yaesu
    // FT-991A CAT reference rev 1711-D, printed p. 15) and "the incoming signal
    // level is reduced by 12dB" (FT-991A operating manual, p. 47). The 6/12/18
    // ladder it carried from 2026-08-04 sent RA02;/RA03;, which the radio does
    // not define. The preamp is IPO / AMP1 / AMP2 (CAT p. 14, PA P2 0-2).
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2,
    // vfoSelect:false — this radio has NO "select VFO A/B" CAT command (VS0;/
    // VS1; answer ?;); it has SV; (swap) and FT (which VFO transmits). The
    // A/B swap button stays, the A | B selector hides. Artemis, FT-991A,
    // 2026-10-04, from the radio and the FT-991A CAT reference.
    rxDsp: { shift: 'plain', byId: {
      '0670': { contourLevel: '112', contourWidth: '113', notchWidth: '114' },
      '0570': { contourLevel: '114', contourWidth: '115', notchWidth: '116', shiftMax: 1000 },
    } },
    caps: { nb: true, atu: true, vfo: true, vfoSelect: false, split: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true, ...YAESU_RX_DSP_CAPS },
    commands: {
      setVfoA: null, setVfoB: null,
      // TX VFO is explicitly B in split, so FB sets the TX frequency without
      // needing the VS active-VFO readback this model does not support.
      setFreqOther: 'FB{freq:pad9};', getFreqOther: 'FB;',
      // FT P1: SET 2 = transmit on VFO-A (split off), 3 = transmit on VFO-B
      // (split on); READ answers FT0/FT1. ST is not a 991A command.
      setSplit: 'FT3;', setSplitOff: 'FT2;', getSplit: 'FT;',
      // SH P1 P2: P1 0 fixed, P2 00-21 — SH0nn, not the FTDX-generation SH01nn.
      setFilter: 'SH0{val:pad2};',
      // PR P1 P2, P1 0 = speech processor. The CAT reference (printed p. 14)
      // says P2 1 OFF / 2 ON, but the same text in the FT-710's reference is
      // wrong on the radio, which takes 0 OFF / 1 ON (2026-10-23), and the
      // FT-891's reference (rev 1909-C, printed p. 14) gives 0 OFF / 1 ON. The
      // default PR1;/PR0; are READS here (PR1 is the parametric EQ), so the
      // PROC button did nothing. Not yet confirmed on an FT-991A.
      setCompOn: 'PR01;', setCompOff: 'PR00;',
    },
    // The SH chart from the FT-991A CAT reference, printed p. 16 (index =
    // position + 1). SSB 01-09 is the narrow column (200-1800 Hz) and 10-21 the
    // wide one: 1950, 2100, 2200, 2300, 2400, 2500 ... 3200 Hz. Indexes 12-14
    // were 2250/2400/2450 (the FTDX chart), so 2400 Hz sent SH013; = 2300 Hz.
    filterTables: {
      ssb: [200, 400, 600, 850, 1100, 1350, 1500, 1650, 1800, 1950, 2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000, 3200],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 800, 1200, 1400, 1700, 2000, 2400, 3000],
    },
    // CW text through keyer memory 5: KM5<text>; writes it (KM P1 1-5, up to
    // 50 characters, printed p. 10) and KY5; plays it (KY P1 1-5 = keyer memory
    // playback, printed p. 11). KY takes no text on this radio, so the
    // "KY0 <text>;" the 'ky1' default sent is not a command here (the FT-710 and
    // FT-891 key with no Morse on it). Memory 5 must be a TEXT memory (menu 022
    // CW MEMORY 5, factory default TEXT: operating manual p. 89). The manual
    // has no stop for KY, so Stop ends the message with TX0; alone.
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true, kyMode: 'km', kmMemory: 5, kmPlay: 'KY5;' },
    // AGC: GT P1 P2 with P2 0 OFF, 1 FAST, 2 MID, 3 SLOW, 4 AUTO (printed
    // p. 10). The default map sends OFF as GT04; (= AUTO) and AUTO as GT00;
    // (= OFF). The FT-710's map, which is this order.
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    // MD P2 9 is RTTY-USB (printed p. 11); the Yaesu table reads 9 as DIGU,
    // and a tune that re-sent it moved the radio to DATA-USB. As the FT-710.
    modesParse: { 0x9: 'RTTY' },
    // ATU: the FT-991A CAT manual defines AC P1 P2 P3 with P1 and P2 FIXED at
    // 0 and P3 = 0 OFF / 1 ON / 2 tuning start — the FT-891 shape, not the
    // Kenwood AC011 the 'standard' variant sends (Artemis, FT-991A, 2026-10-04:
    // "set up the default ATU cat command to AC002; instead of the AC011;").
    // 'ft891' sends AC001 (ON) then AC002 (TUNE), so it tunes from off or on.
    // PC P1 005-100 (printed p. 14): below 5 W the radio has no setting.
    atuCmd: 'ft891', minPower: 5, maxPower: 100,
  },
  'FT-2000': {
    brand: 'Yaesu', protocol: 'kenwood',
    // FA/FB take EIGHT digits on this generation (FT-450, FT-950, FT-2000,
    // FTDX1200/3000/5000); nine is the FT-891/991/FTDX10/101/710 form.
    // A nine-digit FA is refused silently: the dial reads, tunes do nothing
    // (MM0TWX, FTDX5000 as FTDX3000, 2026-10-20). Hamlib newcat: 8 here.
    commands: { setFreq: 'FA{freq:pad8};' },
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    // ATU: FT-2000 CAT Operation Reference p. 5: AC P1 P2 P3, P1 P2 fixed 0, P3 2 = tuning start (#990).
    atuCmd: 'ac002', maxPower: 200,
  },
  'FT-950': {
    brand: 'Yaesu', protocol: 'kenwood',
    // Added from #1059: an FT-950 owner ran it as the FTDX3000 model. Reported
    // working on that row by the owner: frequency, ATU (AC002;), and power in
    // plain watts (50 W and 100 W set from POTACAT matched the radio exactly).
    // Everything else below is copied from FTDX3000, unverified for FT-950
    // (no manual on file): the 8-digit FA (same generation), the preamp and
    // attenuator ladders, the caps, the CW keyer settings.
    commands: { setFreq: 'FA{freq:pad8};' },
    // copied from FTDX3000, unverified for FT-950 (no manual on file)
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2, attSteps: YAESU_ATT_6_12_18,
    // copied from FTDX3000, unverified for FT-950 (no manual on file)
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    // copied from FTDX3000, unverified for FT-950 (no manual on file)
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    // Owner-confirmed on 1.14.8: AC002; tunes, and PC is plain watts, 5-100 W.
    atuCmd: 'ac002', minPower: 5, maxPower: 100,
  },
  'FTDX3000': {
    brand: 'Yaesu', protocol: 'kenwood',
    // FA/FB take EIGHT digits on this generation (FT-450, FT-950, FT-2000,
    // FTDX1200/3000/5000); nine is the FT-891/991/FTDX10/101/710 form.
    // A nine-digit FA is refused silently: the dial reads, tunes do nothing
    // (MM0TWX, FTDX5000 as FTDX3000, 2026-10-20). Hamlib newcat: 8 here.
    commands: { setFreq: 'FA{freq:pad8};' },
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2, attSteps: YAESU_ATT_6_12_18,
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'ac002', minPower: 5, maxPower: 100,
  },
  'FTDX5000': {
    brand: 'Yaesu', protocol: 'kenwood',
    // Same CAT generation as the FTDX3000 (8-digit FA). MM0TWX 2026-10-20.
    commands: { setFreq: 'FA{freq:pad8};' },
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2, attSteps: YAESU_ATT_6_12_18,
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'ac002', minPower: 5, maxPower: 200,
    // PC is 000-255, not watts (FTDX5000 CAT Operation Reference p. 14):
    // full power (200 W) answers PC254/255. Read as watts, POTACAT showed and
    // logged 254 W and sent PC200 (about 157 W) for 200 W (nicki3fiy,
    // 2026-11-15). 255 / 200 maps the slider's watts onto the radio's scale.
    powerScale: 255 / 200, powerDecimals: 0,
  },
  'FTDX10': {
    rxHz: [[30e3, 75e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    // Hamlib 4.7.0 FTDX10/FT710/FTDX101D_SWR_CAL (RM6 raw -> ratio).
    rmSwrCal: [[0, 1.0], [26, 1.2], [52, 1.5], [89, 2.0], [126, 3.0], [173, 4.0], [236, 5.0], [255, 5.25]],
    rmPo: 5, rmPoCal: YAESU_PO_CAL_FT710,   // forward power meter (#581)
    sdFormat: 'index2',   // SD P1 P1 = 00-33 index, CW break-in delay (see kenwood-codec setBreakInDelay)
    brand: 'Yaesu', protocol: 'kenwood',
    // Same CAT generation / DSP as the FT-710 above.
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2, attSteps: YAESU_ATT_6_12_18,
    rxDsp: { shift: 'fixed', byId: { '0761': { contourLevel: '030202', contourWidth: '030203', notchWidth: '030204' } } },
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true, ...YAESU_RX_DSP_CAPS },
    // Keyer-memory CW text (KM5 + KYA), as the FTDX101 it shares its CAT set
    // with: the direct "KY0 <text>;" form is what the FT-710 answers with ?;
    // (W3MDT's on-air test), and on the FTDX10 macros keyed a steady tone or
    // nothing (kc9hekbrian 2026-10-25/31). Not yet confirmed on a radio.
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true, kyMode: 'km' },
    // PC takes 005-100 (CAT reference 2308-F p.18, PDF p.19).
    atuCmd: 'ft891', minPower: 5, maxPower: 100,
    // Checked against the CAT reference 2308-F (Yaesu CAT audit, 2026-11-15).
    // Manual-only: not yet confirmed on an FTDX10. Each matches what the
    // FT-710, which shares this CAT set, does on the air.
    //
    // SH P1 P2 P3: P1 0 fixed, P2 0 fixed, P3 00-23 (p.21, PDF p.22), so
    // SH00nn. The Yaesu default SH01nn puts 1 in a fixed field; the FT-710
    // refuses that form with ?;. Table 3 is the FT-710's chart: 23 SSB widths,
    // 21 for CW, RTTY and PSK.
    commands: { setFilter: 'SH00{val:pad2};' },
    filterTables: {
      ssb: [300, 400, 600, 850, 1100, 1200, 1500, 1650, 1800, 1950, 2100, 2250, 2400, 2450, 2500, 2600, 2700, 2800, 2900, 3000, 3200, 3500, 4000],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800, 1200, 1400, 1700, 2000, 2400, 3000, 3200, 3500, 4000],
    },
    // GT0 P2: 0 OFF, 1 FAST, 2 MID, 3 SLOW, 4 AUTO (p.13, PDF p.14). The
    // default map sent OFF as GT04; (AUTO) and AUTO as GT00; (OFF).
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    // MD0 P2: 9 RTTY-U, E PSK, F DATA-FM-N (p.15, PDF p.16); the Yaesu table
    // reads 9 as DIGU, E as FM and F as nothing.
    modesParse: { 0x9: 'RTTY', 0xE: 'PSK', 0xF: 'FM' },
  },
  'FTDX101D': ftdx101Row(100),
  'FTDX101MP': ftdx101Row(200),
  // FTM-510D (FTM-510DR/DE): C4FM/FM 144/430 MHz mobile, 50 W. NO CAT. Its
  // Advance Manual documents only the rear DATA jack — PKD (audio in), PKS
  // (PTT), RX 1200 / RX 9600 (audio out), PK SQL, and a TXD/RXD pair that
  // carries GPS output and clone data, never frequency control — so POTACAT
  // tunes nothing and keys it through an interface on that jack: a serial PTT
  // line (Digirig Mobile, RTS) or a CM108 sound card (Digirig Lite). The
  // picker selects "No CAT control" for it; `bands` makes an HF spot click say
  // "2m/70cm only". First ask 2026-10-23; not yet run against the radio.
  'FTM-510D': {
    brand: 'Yaesu', protocol: 'none', noCat: true, bands: ['2m', '70cm'],
    caps: { nb: false, atu: false, vfo: false, split: false, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 50,
  },
  // FTM-100D (FTM-100DR/DE): C4FM/FM 144/430 MHz mobile, 50/20/5 W
  // (Operating Manual EH048M204 p.32, specifications p.69: TX 144-148 and
  // 430-450 MHz). NO CAT, like the FTM-510D: the Advance Manual (1808-A,
  // pp.49-53) gives the rear 10-pin DATA jack PKD (audio in), PSK (PTT),
  // RX 1200 / RX 9600 (audio out), PK SQL, and TXD/RXD/CTS/RTS that carry GPS
  // output, waypoints, packet serial, firmware updates and cloning; COM OUTPUT
  // offers only OFF, GPS OUT, PACKET and WAYPOINT, never frequency control.
  // POTACAT tunes nothing and keys it through an interface on that jack.
  // Casey 2026-11-21 ("approve ftm-100d"); not yet run against the radio.
  'FTM-100D': {
    brand: 'Yaesu', protocol: 'none', noCat: true, bands: ['2m', '70cm'],
    caps: { nb: false, atu: false, vfo: false, split: false, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 50,
  },
  // FTX-1 Field — tested on real FTX-1s by their owners (KF4YHC, Hitman90210); K3SBP has no FTX-1.
  // Shares CAT surface with the Optima below; differs in transmit power
  // budget. Native tuner start uses AC103; for the FTX-1 external tuner path.
  // FTX-1-specific caps: clarRx/clarTx/clarOffset (CF), monLevel (ML),
  // micGain (MG), dnrLevel (RL), breakIn (BI), breakInDelay
  // (SD), preampTarget (HF/50 vs VHF vs UHF independently).
  // FTX-1 power responses are model-prefixed (PC1xxx Field, PC2xxx Optima).
  // SWR/ALC are on RM6/RM4 instead of the generic Yaesu RM4/RM2. See PC and
  // RM handling in `lib/codecs/kenwood-codec.js` constructor + parsers.
  // (KF4YHC PR #39, both verified against real FTX-1 hardware.)
  'FTX-1 Field': {
    brand: 'Yaesu', protocol: 'kenwood', connectDelay: 300,
    // Receive 30 kHz-174 MHz and 400-470 MHz: Yaesu FTX-1 operation manual
    // EH084M201 rev 2506E, Specifications (printed p.80), Field and Optima alike.
    // Without it the range was guessed from the ham bands and stopped at 450 MHz,
    // so GMRS and other listening the radio does was refused (#447).
    rxHz: [[30e3, 174e6], [400e6, 470e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    rxDsp: { shift: 'fixed', byId: { '0840': { contourLevel: '030305', contourWidth: '030306', notchWidth: '030301' } } },
    caps: {
      nb: true, nbLevel: true, atu: true, vfo: true, vfoCopy: true,
      filter: true, filterType: 'indexed', rfgain: true, afGain: true,
      txpower: true, power: true, preamp: true, attenuator: true, att: true,
      comp: false, compLevel: false, nr: true, nrLevel: false, anf: true,
      vox: true, voxLevel: true, agc: true, rit: false,
      mon: true, monLevel: true, micGain: true,
      clarRx: true, clarTx: true, clarOffset: true,
      breakIn: true, breakInDelay: true,
      preampTarget: true, dnrLevel: true,
      // Off over CAT, never on: PS has a Set form for P1=0 (POWER OFF) only
      // (Yaesu FTX-1 CAT manual rev 2508-C p.23), so Power On is hidden (#485).
      powerOn: false,
      ...YAESU_RX_DSP_CAPS,
    },
    // Keyer-memory CW text: KM5<text>; writes TEXT memory 5, KY05; plays it.
    // FTX-1 CAT manual 2508-C p.17 (KM P1 = memory 1-5) and p.18 (KY P1 0 =
    // TEXT memory, P2 1-5 = play that memory); there is no KYA form, so the
    // old KYA; played nothing (#384). Memory 5, not 1: memory 1 is where an
    // operator keeps his own CQ, and 5 is what POTACAT has always written.
    // (website/seo/rig-data/ftx-1.md, CW text rows.)
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true, kyMode: 'km', kmMemory: 5, kmPlay: 'KY05;', kmStop: 'KY00;' },
    // kmStop: KY P2 0 = STOP, FTX-1 CAT manual 2508-C p.18 (PDF p.19) (#582).
    atuCmd: 'ac103', minPower: 1, maxPower: 10, powerStep: 1,
    // Field hardware testing confirms whole-watt CAT power values:
    // PC1001 -> 1W through PC1010 -> 10W. The front panel can also show
    // 0.5W, but no CAT payload for that half-watt setpoint is confirmed yet.
    powerChoices: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    powerMap: { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10 },
    maxNbLevel: 10, maxDnrLevel: 10,
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    preampTargets: ['hf50', 'vhf', 'uhf'],
    // IPO/AMP1/AMP2 on HF and 6 m; on 2 m / 70 cm AMP1 = on (the codec picks PA0/PA1/PA2 by the dial).
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2,
    // WIDTH is SH P1 P2 P3P3 with P2 fixed at 0 and P3 00-23 (Yaesu FTX-1 CAT
    // manual rev 2508-C, PDF p. 25, Table 5), so SH00nn, as the FT-710. The
    // Yaesu default sent SH01nn (P2 = 1, not defined) through the FTDX chart,
    // whose widths stop at 3600 Hz and differ from Table 5 at every SSB index.
    // Table 5: SSB 01-23 is 300-4000 Hz, CW / DATA / RTTY / PSK 01-21 is
    // 50-4000 Hz, the FT-710's own chart. Not yet confirmed on an FTX-1.
    filterTables: {
      ssb: [300, 400, 600, 850, 1100, 1200, 1500, 1650, 1800, 1950, 2100, 2250, 2400, 2450, 2500, 2600, 2700, 2800, 2900, 3000, 3200, 3500, 4000],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800, 1200, 1400, 1700, 2000, 2400, 3000, 3200, 3500, 4000],
    },
    // MD P2 (PDF p. 20): 9 RTTY-U, E PSK, F DATA-FM-N. The Yaesu table read 9
    // as DIGU (a tune re-sent DATA-U), E as FM and F as nothing. As the FT-710.
    modesParse: { 0x9: 'RTTY', 0xE: 'PSK', 0xF: 'FM' },
    pcPrefix: 1, rmSwr: 6, rmAlc: 4, pollTxMetersAlways: true, powerPollEvery: 2,
    commands: {
      setNbOn: 'NL0001;', setNbOff: 'NL0000;', getNb: 'NL0;', setNbLevel: 'NL0{val:pad3};',
      setPower: 'PC1{val:pad3};',
      setFilter: 'SH00{val:pad2};',
      getRfGain: 'RG0;', getAgc: 'GT0;',
      setNoiseReductionOn: 'RL001;', setNoiseReductionOff: 'RL000;', getDnrLevel: 'RL0;', setDnrLevel: 'RL0{val:pad2};',
      getMicGain: 'MG;', getVox: 'VX;', getVoxLevel: 'VG;', getAutoNotch: 'BC0;',
      getMonitor: 'ML;', getClarState: 'CF000;', getClarOffset: 'CF001;',
    },
  },
  'FTX-1 Optima': {
    brand: 'Yaesu', protocol: 'kenwood', connectDelay: 300,
    // Receive 30 kHz-174 MHz and 400-470 MHz: Yaesu FTX-1 operation manual
    // EH084M201 rev 2506E, Specifications (printed p.80), Field and Optima alike.
    // Without it the range was guessed from the ham bands and stopped at 450 MHz,
    // so GMRS and other listening the radio does was refused (#447).
    rxHz: [[30e3, 174e6], [400e6, 470e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    rxDsp: { shift: 'fixed', byId: { '0840': { contourLevel: '030305', contourWidth: '030306', notchWidth: '030301' } } },
    caps: {
      nb: true, nbLevel: true, atu: true, vfo: true, vfoCopy: true,
      filter: true, filterType: 'indexed', rfgain: true, afGain: true,
      txpower: true, power: true, preamp: true, attenuator: true, att: true,
      comp: false, compLevel: false, nr: true, nrLevel: false, anf: true,
      vox: true, voxLevel: true, agc: true, rit: false,
      mon: true, monLevel: true, micGain: true,
      clarRx: true, clarTx: true, clarOffset: true,
      breakIn: true, breakInDelay: true,
      preampTarget: true, dnrLevel: true, antennaPort: true,
      powerOn: false,   // PS Set is P1=0 only (Yaesu FTX-1 CAT manual rev 2508-C p.23), #485
      ...YAESU_RX_DSP_CAPS,
    },
    // Keyer-memory CW text: KM5<text>; writes TEXT memory 5, KY05; plays it.
    // FTX-1 CAT manual 2508-C p.17 (KM P1 = memory 1-5) and p.18 (KY P1 0 =
    // TEXT memory, P2 1-5 = play that memory); there is no KYA form, so the
    // old KYA; played nothing (#384). Memory 5, not 1: memory 1 is where an
    // operator keeps his own CQ, and 5 is what POTACAT has always written.
    // (website/seo/rig-data/ftx-1.md, CW text rows.)
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true, kyMode: 'km', kmMemory: 5, kmPlay: 'KY05;', kmStop: 'KY00;' },
    // kmStop: KY P2 0 = STOP, FTX-1 CAT manual 2508-C p.18 (PDF p.19) (#582).
    atuCmd: 'ac103', minPower: 5, maxPower: 100, maxNbLevel: 10, maxDnrLevel: 10,
    agcModes: ['off', 'auto', 'fast', 'med', 'slow'],
    agcMap: { off: 0, fast: 1, med: 2, mid: 2, slow: 3, auto: 4 },
    preampTargets: ['hf50', 'vhf', 'uhf'],
    // IPO/AMP1/AMP2 on HF and 6 m; on 2 m / 70 cm AMP1 = on (the codec picks PA0/PA1/PA2 by the dial).
    preampSteps: YAESU_PREAMP_IPO_AMP1_AMP2,
    // WIDTH is SH P1 P2 P3P3 with P2 fixed at 0 and P3 00-23 (Yaesu FTX-1 CAT
    // manual rev 2508-C, PDF p. 25, Table 5), so SH00nn, as the FT-710. The
    // Yaesu default sent SH01nn (P2 = 1, not defined) through the FTDX chart,
    // whose widths stop at 3600 Hz and differ from Table 5 at every SSB index.
    // Table 5: SSB 01-23 is 300-4000 Hz, CW / DATA / RTTY / PSK 01-21 is
    // 50-4000 Hz, the FT-710's own chart. Not yet confirmed on an FTX-1.
    filterTables: {
      ssb: [300, 400, 600, 850, 1100, 1200, 1500, 1650, 1800, 1950, 2100, 2250, 2400, 2450, 2500, 2600, 2700, 2800, 2900, 3000, 3200, 3500, 4000],
      cw: [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 800, 1200, 1400, 1700, 2000, 2400, 3000, 3200, 3500, 4000],
    },
    // MD P2 (PDF p. 20): 9 RTTY-U, E PSK, F DATA-FM-N. The Yaesu table read 9
    // as DIGU (a tune re-sent DATA-U), E as FM and F as nothing. As the FT-710.
    modesParse: { 0x9: 'RTTY', 0xE: 'PSK', 0xF: 'FM' },
    pcPrefix: 2, rmSwr: 6, rmAlc: 4, pollTxMetersAlways: true, powerPollEvery: 2,
    commands: {
      setNbOn: 'NL0001;', setNbOff: 'NL0000;', getNb: 'NL0;', setNbLevel: 'NL0{val:pad3};',
      setPower: 'PC2{val:pad3};',
      setFilter: 'SH00{val:pad2};',
      getRfGain: 'RG0;', getAgc: 'GT0;',
      setNoiseReductionOn: 'RL001;', setNoiseReductionOff: 'RL000;', getDnrLevel: 'RL0;', setDnrLevel: 'RL0{val:pad2};',
      getMicGain: 'MG;', getVox: 'VX;', getVoxLevel: 'VG;', getAutoNotch: 'BC0;',
      getMonitor: 'ML;', getClarState: 'CF000;', getClarOffset: 'CF001;',
      setAntennaPort: 'EX030704{val};', getAntennaPort: 'EX030704;',
    },
  },

  // ── Kenwood ───────────────────────────────────────────
  'TS-2000': {
    brand: 'Kenwood', protocol: 'kenwood',
    // TS-2000 predates the RM1/RM2 meter-read extension that ships on the
    // TS-590 and later — polling RM1; returns ? (K4VL, 2026-04-23).
    caps: { nb: true, atu: true, vfo: true, filter: false, rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: false, breakIn: false },
    atuCmd: 'standard', maxPower: 100,
    noSwr: true,
    // Hamlib opens the TS-2000 with RTS/CTS hardware handshake (rigctld
    // -m 2014 --show-conf: serial_handshake Value: Hardware), the same as the
    // TS-590/990. With RTS forced low the radio never answers: WX4MWA's
    // 2026-10-23 log was "port open, radio not answering" every 10 s on COM6
    // at the right baud. See test/ts590-flow-control-test.js.
    serialHandshake: 'hardware',
    // The meter query takes P1 (0 = main, 1 = sub): a bare `SM;` answers
    // "?" every poll (M5DZH, #1128). Hamlib kenwood.c sends SM0 for the
    // TS-2000's main receiver and reads SM + P1 + 4 digits.
    smQuery: 'SM0;',
  },
  // Zeus (the Hermes-Lite / HPSDR program) through its TS-2000-style CAT port,
  // usually IP Radio (TCP CAT). Zeus transmits digital audio only in DIGU, and
  // the TS-2000's way to data (MD2; then DA1;) leaves it in USB: DA1; does
  // nothing there. MD9; puts it in DIGU (w5lee, Zeus with a Hermes-Lite 2,
  // GitHub #185, 2026-11-08: "MD9;" from a custom CAT button switched USB to
  // DIGU, "DA1;" did nothing). The TCI rig type does the same with
  // modulation DIGU (lib/tci-rig.js). DIGL on this port is not known, so a
  // lower-sideband data request goes out as plain LSB rather than as DIGU.
  // Everything else is the generic Kenwood a TCP CAT rig with no model gets.
  'Zeus SDR (TS-2000 CAT)': {
    brand: 'Kenwood', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'direct', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: true, breakIn: false },
    atuCmd: 'standard', maxPower: 100,
    digiMd: 9,        // CatClient (TCP path): every upper data mode (FT8, FT4, DIGU, ...) -> MD9;
    digiMdLower: 1,   // CatClient: DIGL / PKTLSB -> MD1; (plain LSB), never MD9
    commands: { setDa: null },
    // The serial codec path (lib/codecs/kenwood-codec.js), the same choices.
    modes: {
      'DIGU': { md: 9 }, 'PKTUSB': { md: 9 }, 'FT8': { md: 9 }, 'FT4': { md: 9 }, 'FT2': { md: 9 }, 'MSK144': { md: 9 },
      'DIGL': { md: 1 }, 'PKTLSB': { md: 1 },
    },
    modesParse: { 9: 'DIGU' },
    catLink: 'tcpcat', // the rig editor keeps IP Radio (TCP CAT) when this model is picked
  },
  'TS-480': {
    brand: 'Kenwood', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'direct', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: true, breakIn: false },
    // The IF filter widths this radio ACTUALLY HAS, per mode. Kenwood's FW
    // command selects a filter SLOT, not an arbitrary passband — a width the
    // rig doesn't own is simply ignored, silently. POTACAT's generic SSB
    // presets (1000/1500/1800/2000/2200/2400/2700/3000/3500/4000) contain
    // exactly ONE real TS-480 SSB slot (2400), which is why every SSB filter
    // step "did nothing at all" while CW — whose presets all land on real
    // slots — worked fine (LZ3AW 2026-08-28). With this table the codec snaps
    // a request to the nearest slot the radio can honour.
    //
    // AND the value FW carries is NOT always the width. In CW/RTTY the TS-480
    // takes the width in Hz (FW0500 = 500 Hz) — which is the whole reason CW
    // "worked" and hid this for so long. In SSB/AM/FM it takes a SLOT INDEX:
    // SSB 0=2400, 1=500 (optional NAR1 filter), 2=270 (optional NAR2). So
    // `FW2400` in SSB — what POTACAT sent, and what snapping to the nearest
    // real width still sent — names no slot this radio has, and it is ignored
    // exactly as silently as an unavailable width was (LZ3AW, still broken
    // after the first fix). { hz, value }: hz is what the operator asked for,
    // value is what goes on the wire.
    //
    // Source: hamlib's own ts480_filter_width[] table (rigs/kenwood/ts480.c)
    // read against `struct kenwood_filter_width { modes; value; width_hz; }`
    // in kenwood.h, cross-checked with the capability dump from the rigctld
    // we ship (`rigctld -m 2028 --dump-caps`, hamlib 4.7.0) — NOT guessed.
    filterSlots: {
      SSB: [
        { hz: 270, value: 2, note: 'the optional NAR2 filter — ignored if your radio has none' },
        { hz: 500, value: 1, note: 'the optional NAR1 filter — ignored if your radio has none' },
        { hz: 2400, value: 0 },
      ],
      CW: [50, 80, 100, 150, 200, 300, 400, 500, 600, 1000, 2000],
      RTTY: [250, 500, 1000, 1500],
      AM: [{ hz: 2400, value: 1 }, { hz: 6000, value: 0 }],
      FM: [{ hz: 12000, value: 0 }],
    },
    // A REAL wattmeter on the direct-serial path. During TX this radio's SM
    // reading is not the S-meter at all — it is the forward-power bar, full
    // scale 20 (hamlib reads RFPOWER_METER on the TS-480 as exactly this:
    // `SM0;` scaled raw/20.0, rigs/kenwood/ts480.c). Declared per-model and
    // absent everywhere else on purpose: the scale is this radio's, and a
    // guessed one would put confident nonsense on the wattmeter. LZ3AW got
    // the meter on the rigctld path in 1.10.13 and nothing on direct serial,
    // which is the path he actually uses.
    smTxPowerFull: 20,
    // Raw SM -> watts, MEASURED on a real TS-480 against a steady carrier
    // (LZ3AW 2026-09-28: 5 W = 2, 25 W = 7, 50 W = 11, 100 W = 14). The bar is
    // far from linear — hamlib's raw/20 read 100 W as 70 W and 5 W as 10 W —
    // so the codec interpolates between these points instead. Only add points
    // measured on a radio; never fit a curve to fill gaps.
    smTxPowerCal: [[0, 0], [2, 5], [7, 25], [11, 50], [14, 100]],
    // RX S-meter and SWR, MEASURED the same way (LZ3AW 2026-09-28, against
    // the radio's own ARCP-480 readout). The brand default assumed S9 = raw 15
    // on a linear 0-30 scale; this radio reads S9 at 11, so every S reading
    // was about three S-units low. Its SWR bar is not linear either: 1.5:1 at
    // raw 3, 2:1 at 5, 3:1 between 6 and 7 (the 0-30 = 1-3:1 default showed a
    // real 2:1 as 1.3:1).
    smRxCal: [[0, 'S0'], [3, 'S1'], [5, 'S3'], [7, 'S5'], [9, 'S7'], [11, 'S9'], [14, 'S9+20'], [17, 'S9+40'], [20, 'S9+60']],
    rmSwrCal: [[0, 1.0], [1, 1.0], [3, 1.5], [5, 2.0], [6.5, 3.0]],
    // hamlib reads this radio's meter as `SM0;` (rigs/kenwood/ts480.c,
    // RIG_LEVEL_RFPOWER_METER) — the P1 sub-receiver digit the brand default
    // `SM;` omits. The reply parser accepts both shapes.
    smQuery: 'SM0;',
    // SSB/FM passband on a TS-480 is the DSP HIGH and LOW cut (SH/SL), not FW:
    // in those modes FW can only pick between fitted IF filters, and the only
    // stock one is 2400 — so every SSB width POTACAT asked for landed on that
    // same slot and the radio never changed (LZ3AW, still broken after two FW
    // fixes). Each list is indexed by the two-digit wire value: SH07 = 2400 Hz
    // high cut. `defaultLow` is assumed until the radio's own SL; readback
    // arrives; POTACAT never MOVES the low cut, only the high cut, so the
    // operator's own low-cut choice survives every width change.
    //
    // Source: hamlib ts480_slope_filter_high[] / ts480_slope_filter_low[]
    // (rigs/kenwood/ts480.c, data_mode_filter 0 rows; AM has its own rows and
    // stays on FW here, where both of its filters are real slots). NOT guessed.
    slopeFilters: {
      modes: ['SSB', 'FM'],
      high: [1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400, 2600, 2800, 3000, 3400, 4000, 5000],
      low: [0, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000],
      defaultLow: 300,
    },
    atuCmd: 'standard', maxPower: 100,
    // Data-send PTT, as on the TS-590S/SG below: plain `TX;` keys the FRONT
    // MIC, `TX1;` keys with the rear ACC2 data input. Everything POTACAT keys
    // is computer audio, so `TX;` sent FT8 as dead air while the operator's
    // mic went out (issue #511, TS-480SAT on Linux, ACC cable; WSJT-X keys
    // the same radio with "Rear/Data", which is Hamlib's PTT_ON_DATA = TX1;).
    // The rigctld path follows this field and sends `T 3`.
    commands: { setTransmitOn: 'TX1;' },
    // Split up sets the TX VFO's mode (#1204): MD has no VFO parameter, so
    // B is reached by receiving on it for a moment (FR1; MD; FR0; FT1;,
    // lib/codecs/kenwood-codec.js copyModeToOther). No DA: this radio has no
    // DA command (TS-480HX/SAT PC Control Command Reference, FR/FT pp. 10-11,
    // MD p. 13, PDF pages).
    splitModeOther: { via: 'fr', da: false },
  },
  'TS-590S/SG': {
    brand: 'Kenwood', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'direct', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: true, breakIn: true },
    atuCmd: 'ac111', maxPower: 100, // AC111 starts a tune (PC Command Reference B5A-0316-00, p. 3; VA2PSL #635)
    // Split up sets the TX VFO's mode (#1204), as on the TS-480, with DATA
    // following the receive VFO: MD has no VFO parameter (B5A-0316-00 p. 17),
    // FR selects simplex and FT split (p. 13), DA works in LSB/USB/FM/AM only
    // (p. 7). PDF pages.
    splitModeOther: { via: 'fr', da: true },
    // Data-send PTT: plain `TX;` keys the FRONT MIC; `TX1;` keys with the
    // REAR/ACC/USB data input. POTACAT only ever keys these rigs to send
    // computer audio (FT8/SSTV/voice macros), so the front-mic form transmits
    // dead air — the radio beeps and TX is silent. `RX;` stops TX regardless of
    // which TX form started it. (KF0WXX, TS-590S/SG, serial-logger-confirmed
    // 2026-06.) Same modern-Kenwood CAT generation → TS-890S/TS-990S share the
    // TX0/TX1 data-send convention; NOT applied to TS-2000 (predates it).
    commands: { setTransmitOn: 'TX1;' },
    // The COM/USB port uses RTS/CTS hardware flow control (Kenwood; Hamlib's
    // TS-590S/SG default is Hardware, TS-480 and TS-890S are None). With
    // POTACAT's RTS forced low the radio stopped answering and the link was
    // declared down about every 30 s while parked on a frequency; the same
    // port under Hamlib was fine. (N7UVH, TS-590SG, issue #95, 2026-10-05.)
    serialHandshake: 'hardware',
    // `SM;` with no P1 is a command error on this generation; the meter
    // query is `SM0;` (hamlib ts590.c), as the TS-480 model already says.
    smQuery: 'SM0;',
    // `RM P1;` SETS the meter function here (1 SWR, 2 COMP, 3 ALC); the read
    // is a bare `RM;`, answered RM1....;RM2....;RM3....; (B5A-0316-00, p. 24).
    // RM1;/RM3; flipped the radio's meter every 2 s of TX and it beeped (#1308).
    rmReadAll: true,
    // Filter width. Kenwood's TS-590S/SG PC command guide: "The FW command
    // cannot be used in SSB or AM mode. Use the SH and SL commands" (p. 12);
    // SSB/FM: SH = high cut, SL = low cut; SSB-DATA: SH = SHIFT and SL =
    // WIDTH (p. 24). Tables from p. 24, identical to hamlib ts590.c
    // ts590_slope_filter_high/_low. POTACAT sent FW in SSB, which the radio
    // ignores (found 2026-11-01 by the website session's manual check; no
    // owner report yet). CW/FSK keep FW in Hz (p. 12), snapped to the radio's
    // own widths.
    slopeFilters: {
      modes: ['SSB', 'FM', 'AM'],
      high: [1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400, 2600, 2800, 3000, 3400, 4000, 5000],
      low: [0, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000],
      am: { high: [2500, 3000, 4000, 5000], low: [0, 100, 200, 300] },
      defaultLow: 300,
      data: 'width',
      widths: { DATA: [50, 80, 100, 150, 200, 250, 300, 400, 500, 600, 1000, 1500, 2000, 2500] },
    },
    filterSlots: {
      CW: [50, 80, 100, 150, 200, 250, 300, 400, 500, 600, 1000, 1500, 2000, 2500],
      RTTY: [250, 500, 1000, 1500],
    },
  },
  'TS-890S': {
    brand: 'Kenwood', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'direct', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: true, breakIn: true },
    atuCmd: 'ac111', maxPower: 100, // a 100 W radio (the TS-990S is the 200 W one). AC111 starts a tune (TS-890S PC Control Command Reference Guide rev1, AC, p. 3 / PDF p. 4; #1000)
    // Mode, data modes included, is OM on this radio (#850, jgedmond's TS-890S
    // went to USB, not USB-D, on an FT8 spot). Kenwood TS-890S PC Control
    // Command Reference Guide rev1 (2019-01), p. 51 (PDF p. 52): set `OM P1 P2;`
    // (P1 ignored on set), read `OM P1;`, answer `OM P1 P2;`; P2 1 LSB, 2 USB,
    // 3 CW, 4 FM, 5 AM, 6 FSK, 7 CW-R, 9 FSK-R, A PSK, B PSK-R, C LSB-D, D USB-D,
    // E FM-D, F AM-D. The guide has no MD and no DA command (MK, p. 47, is mode
    // KEY presses and says "To read the current mode, use the OM command"):
    // POTACAT sent MD2;DA1;, the radio took MD2 (USB) and answered DA1 with ?;.
    // USB-D is now OM0D; in one command, and the mode is read back with OM0;.
    commands: { setTransmitOn: 'TX1;', setMode: 'OM0{mode:hexU};', getMode: 'OM0;', setDa: null }, // data-send PTT (rear/USB audio) — see TS-590S/SG note
    modeCmd: 'om',
    modes: {
      'LSB': { md: 1 }, 'USB': { md: 2 }, 'FM': { md: 4 }, 'AM': { md: 5 }, 'RTTY': { md: 6 },
      'DIGU': { md: 0xD }, 'DIGL': { md: 0xC }, 'PKTUSB': { md: 0xD }, 'PKTLSB': { md: 0xC },
      'FT8': { md: 0xD }, 'FT4': { md: 0xD }, 'FT2': { md: 0xD }, 'MSK144': { md: 0xD },
    },
    modesParse: { 9: 'RTTY', 0xC: 'DIGL', 0xD: 'DIGU', 0xE: 'FM', 0xF: 'AM' },
    // Meter scaling: the 890/990 CAT meter is 0-70 (S9=35), unlike the 0-30
    // (S9=15) brand default the codec assumes. Per manual; not yet
    // hardware-confirmed — first 890/990 meter report validates this.
    smS9: 35, rmFull: 70,
    // RM channel 1, which POTACAT reads as SWR, is ALC here; SWR is channel 2
    // (TS-890S PC Control Command Reference Guide rev1, RM). No SWR cutoff.
    swrMeterUnsure: true,
    // Kenwood's TS-890S PC Control Command Reference Guide p. 61: read is
    // `SM;` with no P1, the answer SM + four digits 0000-0070 (S-meter in
    // RX, power meter in TX). `SM0;` was inherited from the TS-590, where a
    // bare SM; is the error. Not yet confirmed on a radio.
    smQuery: 'SM;', // Hamlib's TS-890S handshake is None, so no serialHandshake here
    // The bandscope over USB/COM at 115200: DD0 5 -> DD4, 640 points with the
    // scope's mode and range (Kenwood TS-890S PC Control Command Reference
    // Guide pp.17-19; lib/kenwood-scope.js, #397). Not on the TS-990S, whose
    // DD commands differ (no DD4).
    bandscope: 'kenwood-dd',
    // Filter width. Kenwood's TS-890S PC CONTROL COMMAND Reference Guide
    // (B5A-2944-00, 2018; rev1 2019 agrees on these IDs): FW is FM
    // normal/narrow only (p. 34). SH0nnn = high cut by ID (p. 60), SL0nn =
    // low cut by ID, or the passband WIDTH in CW/FSK/PSK and in width/shift
    // filter mode (p. 61). POTACAT sent FW in every mode, which changes
    // nothing outside FM (found 2026-11-01 by the website session's manual
    // check; no owner report yet). Tables are the guide's: SSB high 000 =
    // 600 Hz ... 024 = 3000, 025 = 3400, 026 = 4000, 027 = 5000 (018 = 2400).
    // SSB-DATA's filter can be high/low cut or width/shift (a radio menu POTACAT
    // cannot read), so the DATA width is left to the radio (data: 'none').
    slopeFilters: {
      modes: ['SSB', 'FM', 'AM'],
      cmd: { sh: 'SH0{i3};', sl: 'SL0{i2};', shRead: 'SH0;', slRead: 'SL0;', p1: true },
      high: [600, 700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000,
        2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000, 3400, 4000, 5000],
      low: [0, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500,
        1600, 1700, 1800, 1900, 2000],
      am: { high: [2000, 2100, 2200, 2300, 2400, 2500, 2600, 2700, 2800, 2900, 3000, 3500, 4000, 5000], low: [0, 100, 200, 300] },
      fm: {
        high: [1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2100, 2200, 2300, 2400,
          2500, 2600, 2700, 2800, 2900, 3000, 3400, 4000, 5000],
        low: [0, 50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000],
      },
      defaultLow: 300,
      data: 'none',
      widths: {
        CW: [50, 80, 100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 700, 800, 900, 1000, 1500, 2000, 2500],
        RTTY: [250, 300, 350, 400, 450, 500, 1000, 1500],
      },
    },
  },
  'TS-990S': {
    brand: 'Kenwood', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'direct', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: true, breakIn: true },
    atuCmd: 'ac111', maxPower: 200, // AC111 starts a tune (TS-990S PC Control Command Reference Guide rev2, AC, p. 3 / PDF p. 4; #1000)
    commands: { setTransmitOn: 'TX1;' }, // data-send PTT (rear/USB audio) — see TS-590S/SG note
    smS9: 35, rmFull: 70, // 0-70 meter — see TS-890S note
    swrMeterUnsure: true, // RM1 is ALC here too (TS-990S PC Command Reference Guide rev2, RM)
    serialHandshake: 'hardware', // Hamlib TS-990S default: Hardware — see TS-590S/SG note
    smQuery: 'SM0;',
  },

  // ── Elecraft ──────────────────────────────────────────
  'K3/K3S': {
    brand: 'Elecraft', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'bw10', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'elecraft-k3', maxPower: 100, // ATU Tune = SWT19 (Programmer's Reference rev G5, Table 7, p. 25)
    commands: { setDa: 'DT{val};', setFilter: 'BW{val:pad4};' }, // Elecraft uses DT (not DA) for DATA mode
    // Elecraft K3/K3S/KX2/KX3 (Programmer's Reference rev G5, p. 11, 16): DATA
    // is MD6; (MD9; = DATA-REV) and DT picks the sub-mode only once the radio
    // is in DATA; DT0 = DATA A, the FT8/WSPR setting. POTACAT used to send
    // MD2;DT1; (USB, then AFSK A), which leaves the radio in plain USB.
    // Voice modes send no DT at all. Found by the website's manual check
    // 2026-11-01; a KX3 WSPR report (profdbe) ran on these radios.
    modes: ELECRAFT_HF_MODES,
    modesParse: { 6: 'DIGU', 9: 'DIGL' },
  },
  'K4/K4D': {
    brand: 'Elecraft', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'bw10', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'standard', maxPower: 100,
    commands: { setDa: 'DT{val};', setFilter: 'BW{val:pad4};' }, // Elecraft K4 uses DT (not DA) for DATA sub-mode
    digiMd: 6,                       // CatClient._digiMd override for the legacy TCP/serial path
    // K4 DATA modes: MD6=DATA, MD9=DATA-REV, DT0=DATA-A (for FT8/DIGU)
    modes: {
      'DIGU': { md: 6, da: 0 }, 'DIGL': { md: 9, da: 0 },
      'PKTUSB': { md: 6, da: 0 }, 'PKTLSB': { md: 9, da: 0 },
      'FT8': { md: 6, da: 0 }, 'FT4': { md: 6, da: 0 }, 'FT2': { md: 6, da: 0 }, 'MSK144': { md: 6, da: 0 },
    },
    modesParse: { 6: 'DIGU', 9: 'DIGL' }, // K4: MD6=DATA->DIGU, MD9=DATA-REV->DIGL
    noSwr: true, // K4 doesn't support RM1; (SWR read)
  },
  'KX2/KX3': {
    brand: 'Elecraft', protocol: 'kenwood',
    caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'bw10', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true },
    cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'elecraft-kx', maxPower: 15, // KX2 SWT20 / KX3 SWT44, chosen by OM; (rev G5, pp. 21, 25-26)
    commands: { setDa: 'DT{val};', setFilter: 'BW{val:pad4};' }, // Elecraft uses DT (not DA) for DATA mode
    // Elecraft K3/K3S/KX2/KX3 (Programmer's Reference rev G5, p. 11, 16): DATA
    // is MD6; (MD9; = DATA-REV) and DT picks the sub-mode only once the radio
    // is in DATA; DT0 = DATA A, the FT8/WSPR setting. POTACAT used to send
    // MD2;DT1; (USB, then AFSK A), which leaves the radio in plain USB.
    // Voice modes send no DT at all. Found by the website's manual check
    // 2026-11-01; a KX3 WSPR report (profdbe) ran on these radios.
    modes: ELECRAFT_HF_MODES,
    modesParse: { 6: 'DIGU', 9: 'DIGL' },
  },

  // ── (tr)uSDX (DL2MAN / PE1NNZ) ────────────────────────
  // Speaks a Kenwood TS-480 CAT subset, usually through the "truSDX driver",
  // which carries the radio's AUDIO over the same USB serial link as CAT.
  // Every CAT command interrupts that stream: POTACAT's once-a-second poll
  // was a click every second on receive, visible on the waterfall, and gaps
  // in the transmitted audio (KQ4VUU 2026-09-28; its WSJT-X users poll every
  // 30-80 s). So: poll every 30 s, never while transmitting, and no meter
  // polls. A tune POTACAT makes still shows at once (tuneRadio echoes it);
  // a turn of the radio's own knob shows at the next poll.
  '(tr)uSDX': {
    brand: '(tr)uSDX', protocol: 'kenwood',
    caps: { nb: false, atu: false, vfo: false, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 5, digiMd: 2, // digital modes run in plain USB (MD2)
    pollIntervalMs: 30000,
    pollDuringTx: false,
    tune: { modeBeforeFreq: true, modeAfterFreq: false, freqAfterMode: false, alwaysResendMode: false, daCommand: false },
    commands: { setDa: null },
  },

  // ── QRP Labs ──────────────────────────────────────────
  'QMX': {
    brand: 'QRP Labs', protocol: 'kenwood',
    caps: { nb: false, atu: false, vfo: false, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: 'ky', textChunk: 80, speed: 'ks', paddleKey: 'dtr', dtrPins: { dtr: true, rts: true }, taKey: false, breakIn: true },
    atuCmd: false, maxPower: 5, digiMd: 6, // QMX uses MD6 (RTTY) for DIGI/FT8 mode
    // Digi mode sends one tone at a time; multi-tone data (ARDOP, VARA) goes
    // out in USB: "For non-FSK modes including phase shift modes like PSK31
    // and multi-tone modes like VARA, make sure you use SSB in USB mode"
    // (QMX operating manual, firmware 1_04_003, p. 3 and p. 88). Winlink HF
    // tunes this mode instead of the data mode (lib/winlink-modes.js).
    multiToneMode: 'USB',
    // QMX doesn't support DA command — override tune quirks
    tune: { modeBeforeFreq: true, modeAfterFreq: false, freqAfterMode: false, alwaysResendMode: false, daCommand: false },
    // Override commands: no DA, no VFO prefix (pure Kenwood)
    commands: { setDa: null },
  },
  'QDX': {
    brand: 'QRP Labs', protocol: 'kenwood',
    caps: { nb: false, atu: false, vfo: false, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 5, digiMd: 6,
    tune: { modeBeforeFreq: true, modeAfterFreq: false, freqAfterMode: false, alwaysResendMode: false, daCommand: false },
    commands: { setDa: null },
  },

  // ── Ham Radio Duo ─────────────────────────────────────
  // Pebble HF (pebblehf.com): open-source uSDX-based kit, 20 m only, 1 W on
  // USB-C / 5 W on 7–14 V, CW/SSB/digital. NO CAT at all — the operator
  // tunes by hand and the radio's VOX keys on the sound card's audio
  // (digital needs an external USB sound card). protocol 'none' + noCat
  // make the rig picker select "No CAT control (VOX)" by itself; `bands`
  // lets spot clicks say "20 m only" instead of a frequency it cannot reach.
  // First report: N4FFF, 2026-10-04 (the shop that sells it).
  'Pebble HF': {
    brand: 'Ham Radio Duo', protocol: 'none', noCat: true, bands: ['20m'],
    caps: { nb: false, atu: false, vfo: false, split: false, filter: false, filterType: false, rfgain: false, txpower: false, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 5,
  },

  // ── Xiegu ─────────────────────────────────────────────
  // G90: CI-V, not Kenwood text — it was 'kenwood' here and could never be
  // driven from Serial CAT. It runs through the bundled rigctld (Hamlib
  // 3088, 19200 baud, the potacat.com/remote/xiegu-g90/ setup); `hamlib`
  // makes the rig picker choose Other Rig (Hamlib) with those filled in.
  'G90': {
    rxHz: [[500e3, 30e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'Xiegu', protocol: 'rigctld', hamlib: { rigId: 3088, baudRate: 19200 },
    caps: { nb: false, atu: true, vfo: false, filter: false, filterType: false, rfgain: false, txpower: true, power: false },
    cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false },
    atuCmd: false, maxPower: 20,
    // Hamlib's RFPOWER fraction on the G90 is a fraction of 20 W, but its
    // `\power2mW` answers 100 W, so 20 W went out as 0.200 and the radio made
    // 4 W (#989). The rigctld codec uses this as full scale instead.
    hamlibFullScaleW: 20,
    // The G90 answers no CAT while transmitting, so every poll in an FT8
    // over was a Hamlib timeout, and the bundled 4.7.1 rigctld died with
    // "stack smashing detected" during G90 FT8 TX (GitHub #109, edenundo).
    // Polls also wait TX_TAIL_GRACE_MS after an over while the radio unkeys.
    // Known gap, accepted (#109 R1): VOX and the front-panel PTT key the radio
    // without POTACAT knowing, so polls carry on through those overs; on
    // Hamlib 4.7.2 that should read as a 10 s "link DOWN", not a crash.
    pollDuringTx: false,
    // No civModeAddr (#916): the mode is set by Hamlib's M alone. A real G90
    // (firmware 1.81, bundled Hamlib 4.7.2) ACKs M's CI-V 26 (FT8 = 26 with
    // the DATA flag) and NGs a raw CI-V 06 frame, and rigctld's `w` left that
    // NG in its buffer and closed the link (1.14.8 connect/drop loop).
  },
  // X6100: it does not answer Serial CAT (Kenwood / Yaesu), so picking it
  // must not switch the rig editor to Serial CAT (#1084). The proven path is
  // FLRig (user guide, Xiegu X6100 / X6200). No Hamlib mapping (3087) until an
  // X6100 owner confirms its baud rate and power scale. `protocol` stays as
  // it was: it only matters on a Serial CAT link, which the editor no longer
  // picks for this model.
  'X6100': {
    brand: 'Xiegu', protocol: 'kenwood', preferredConnection: 'flrig',
    caps: { nb: false, atu: true, vfo: true, filter: false, filterType: false, rfgain: false, txpower: true, power: false },
    cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: false },
    atuCmd: 'standard', maxPower: 10,
  },

  // ── FlexRadio ─────────────────────────────────────────
  'FLEX-6300': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, wnb: true, wnbLevel: true, rfgainSteps: [0, 20] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
  'FLEX-6500': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, wnb: true, wnbLevel: true, rfgainSteps: [-10, 0, 10, 20] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
  'FLEX-6400/6400M': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, wnb: true, wnbLevel: true, rfgainSteps: [-8, 0, 8, 16, 24, 32] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
  'FLEX-6600/6600M': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, wnb: true, wnbLevel: true, rfgainSteps: [-8, 0, 8, 16, 24, 32] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
  'FLEX-8400/8600': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    // nrl/nrs/rnn/nrf: extended firmware DSP (BigBend platform) — slice params
    // lms_nr / speex_nr / rnnoise / nrf. The 6000 series does not have them.
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, nrl: true, nrlLevel: true, nrs: true, nrsLevel: true, rnn: true, nrf: true, nrfLevel: true, wnb: true, wnbLevel: true, rfgainSteps: [-8, 0, 8, 16, 24, 32] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
  'FLEX Aurora': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    // Extended firmware DSP — same BigBend/DragonFire filter set as the 8000s.
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, nrl: true, nrlLevel: true, nrs: true, nrsLevel: true, rnn: true, nrf: true, nrfLevel: true, wnb: true, wnbLevel: true, rfgainSteps: [-8, 0, 8, 16, 24, 32] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
  'FLEX-6700': {
    rxHz: [[30e3, 54e6]],   // receive range, Hz (lib/listen-source.js decides who hears a frequency)
    brand: 'FlexRadio', protocol: 'smartsdr',
    caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true, wnb: true, wnbLevel: true, rfgainSteps: [-10, 0, 10, 20] },
    cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true },
    atuCmd: 'smartsdr', maxPower: 100,
  },
};

// Generic fallbacks for unknown models
const GENERIC_CAPS = {
  // txpower is on so RF power is polled (0x14 0x0A) for any Icom even when the
  // user picked the rig by CI-V address and we never resolved a specific model.
  // Without it, blank-power QSOs logged the default 100 W instead of the rig's
  // actual setting. Modern Icoms all answer 0x14 0x0A; a rig that can't (e.g.
  // IC-706MKIIG) is given txpower:false back via getActiveRigModel's per-model
  // power override. Other panel caps stay off — we don't claim untested Icom
  // controls from a generic fallback. (NA7C Ted)
  icom:    { brand: 'Icom',    protocol: 'civ',     civAddr: 0x94, caps: { nb: false, atu: false, vfo: false, filter: false, filterType: false, rfgain: false, txpower: true, power: true, rit: true }, cw: { text: 'civ', textChunk: 30, speed: 'civ', paddleKey: 'dtr', dtrPins: { dtr: false, rts: true }, taKey: false, breakIn: false }, atuCmd: false, maxPower: 100 }, // dtrPins default RTS: Icom's documented USB Keying (CW)=RTS. Per-rig cwKeyLine overrides. Catches the common "CI-V rig, no model selected" IC-7300 case.
  yaesu:   { brand: 'Yaesu',   protocol: 'kenwood', caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'indexed', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true }, cw: { text: 'ky1', textChunk: 50, speed: 'ks', paddleKey: 'txrx', dtrPins: null, taKey: false, breakIn: false }, atuCmd: 'standard', maxPower: 100 },
  kenwood: { brand: 'Kenwood', protocol: 'kenwood', caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'direct', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, rit: true }, cw: { text: 'ky', textChunk: 24, speed: 'ks', paddleKey: 'ta', dtrPins: null, taKey: true, breakIn: false }, atuCmd: 'standard', maxPower: 100 },
  flex:    { brand: 'FlexRadio', protocol: 'smartsdr', caps: { nb: true, atu: true, vfo: false, filter: true, filterType: 'arbitrary', rfgain: true, txpower: true, power: false, preamp: false, att: false, comp: true, nr: true, anf: true, apf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, cwSidetone: true }, cw: { text: 'smartsdr', textChunk: 64, speed: 'smartsdr', paddleKey: 'smartsdr', dtrPins: null, taKey: false, breakIn: true }, atuCmd: 'smartsdr', maxPower: 100 },
  rigctld: { brand: 'Hamlib',  protocol: 'rigctld', caps: { nb: true, atu: true, vfo: true, filter: true, filterType: 'passband', rfgain: true, txpower: true, power: true, preamp: true, att: true, comp: true, nr: true, anf: true, vox: true, agc: true, nrLevel: true, nbLevel: true, voxLevel: true, mon: true, monLevel: true, rit: true, micGain: true, compLevel: true }, cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false }, atuCmd: false, maxPower: 100 },
  // flrig holds the radio (XML-RPC client, lib/codecs/flrig-codec.js). A
  // picked Radio Model is merged over this by flrigModel(); the caps here are
  // what flrig's API offers, whatever the radio behind it.
  flrig:   { brand: 'flrig',   protocol: 'flrig',   caps: { nb: false, atu: true, vfo: true, split: true, filter: false, filterType: 'none', rfgain: true, txpower: true, power: false, afgain: true, micGain: true }, cw: { text: false, textChunk: 0, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false }, atuCmd: false, maxPower: 100 },
  // DXLab Commander over its TCP port. Its interface has frequency, mode, split,
  // PTT and CW text only, so the panel caps start empty: main merges in the
  // controls the operator mapped to Commander command sequences
  // (lib/commander-sequences.js capsFromSequences). One native mode+frequency
  // pair per tune, no band-recall resend: CmdSetFreq/CmdSetMode leave split and
  // dual alone, which CmdSetFreqMode would reset.
  commander: { brand: 'DXLab', protocol: 'commander', caps: { vfo: false, split: true, filter: false, filterType: false, rfgain: false, txpower: false, power: false }, cw: { text: 'commander', textChunk: 24, speed: false, paddleKey: false, dtrPins: null, taKey: false, breakIn: false }, atuCmd: false, maxPower: 100, noSwr: true, tune: { modeBeforeFreq: true, modeAfterFreq: false, freqAfterMode: false, alwaysResendMode: false, daCommand: false } },
};

/**
 * Rows that were renamed or split: the name a saved rig may still carry -> the
 * row it means now. 'FTDX101D/MP' was one 200 W row for both radios (#744); a
 * saved one becomes the FTDX101D, the 100 W radio, because the PO meter and
 * the power slider then never claim more than a D can make. An MP owner picks
 * FTDX101MP once in Settings > Radio.
 */
const RENAMED_MODELS = Object.freeze({ 'FTDX101D/MP': 'FTDX101D' });

/** The current row name for a saved model name (unchanged when not renamed). */
function currentModelName(name) {
  return (typeof name === 'string' && Object.prototype.hasOwnProperty.call(RENAMED_MODELS, name)) ? RENAMED_MODELS[name] : name;
}

// Yaesu ID; answer -> model row. FTDX101: 0681 FTDX101D, 0682 FTDX101MP
// (CAT reference 2308-L p.14, PDF p.15). FT-991 0570 (1612-D0 PDF p.11),
// FT-991A 0670 (1711-D PDF p.11), FTDX10 0761 (2308-F PDF p.14), FT-710 0800
// (2306-C PDF p.14).
const YAESU_RADIO_IDS = Object.freeze({ '0570': 'FT-991/991A', '0670': 'FT-991/991A', '0761': 'FTDX10', '0681': 'FTDX101D', '0682': 'FTDX101MP', '0800': 'FT-710' });

/** The model row a Yaesu ID; answer names ('0681' or 'ID0681;'), or null. */
function modelFromYaesuId(id) {
  const m = /^(?:ID)?(\d{4});?$/.exec(String(id == null ? '' : id).trim());
  return m && Object.prototype.hasOwnProperty.call(YAESU_RADIO_IDS, m[1]) ? YAESU_RADIO_IDS[m[1]] : null;
}

/**
 * Rewrite renamed models in a loaded settings object's rig list, in place.
 * Pure apart from that: returns one log line per rig changed (empty: nothing to save).
 */
function migrateRigModelNames(s) {
  const lines = [];
  if (!s || !Array.isArray(s.rigs)) return lines;
  for (const rig of s.rigs) {
    if (!rig || typeof rig.model !== 'string') continue;
    const now = currentModelName(rig.model);
    if (now === rig.model) continue;
    lines.push(`[Rig] "${rig.name || rig.id || 'rig'}": Radio Model ${rig.model} is now ${now}; if that is not this radio, pick the right one in Settings > Radio (#744).`);
    rig.model = now;
  }
  return lines;
}

/**
 * Look up a radio model. Returns the model entry or a generic fallback.
 * @param {string} modelName — e.g. 'IC-7300', 'FT-891', etc.
 * @param {string} [fallbackType] — 'icom'|'yaesu'|'kenwood'|'flex'|'rigctld'|'commander' for generic fallback
 */
function getModel(modelName, fallbackType) {
  modelName = currentModelName(modelName);
  if (modelName && RIG_MODELS[modelName]) return RIG_MODELS[modelName];
  if (fallbackType && GENERIC_CAPS[fallbackType]) return GENERIC_CAPS[fallbackType];
  return null;
}

/**
 * The Vd meter scale for a CI-V model answering at `addr`, or null: no voltage
 * is read. A radio at another model's factory address may BE that model (the
 * wrong Radio Model picked), whose scale differs: then it is not trusted.
 */
function supplyVoltageCal(model, addr) {
  const cal = (model && model.civVdCal) || null;
  if (!cal) return null;
  const there = Object.values(RIG_MODELS).filter((m) => m.protocol === 'civ' && m.civAddr === addr);
  return !there.length || there.some((m) => m.civVdCal === cal) ? cal : null;
}

/** Get sorted list of all model names, grouped by brand */
function getModelList() {
  const byBrand = {};
  for (const [name, info] of Object.entries(RIG_MODELS)) {
    const brand = info.brand || 'Other';
    if (!byBrand[brand]) byBrand[brand] = [];
    byBrand[brand].push(name);
  }
  // Sort brands, then models within each brand
  const sorted = [];
  for (const brand of Object.keys(byBrand).sort()) {
    byBrand[brand].sort();
    // noCat: the models with no CAT at all (VOX-keyed kits) — the rig
    // editor picks "No CAT control (VOX)" for them instead of Serial CAT.
    const noCat = byBrand[brand].filter((m) => RIG_MODELS[m].noCat === true);
    const entry = noCat.length ? { brand, models: byBrand[brand], noCat } : { brand, models: byBrand[brand] };
    // rtsCts: the models whose "Auto" RTS line is RTS/CTS flow control, so the
    // rig editor can say when PTT on RTS cannot work with it (#544).
    const rtsCts = byBrand[brand].filter((m) => RIG_MODELS[m].serialHandshake === 'hardware');
    if (rtsCts.length) entry.rtsCts = rtsCts;
    // The highest SWR limit each model's meter can pass, for the rig editor.
    entry.swrLimit = Object.fromEntries(byBrand[brand].map((m) => [m, modelMaxLimit(RIG_MODELS[m])]));
    // tcpcat: the models reached over IP Radio (TCP CAT) (Zeus's CAT port);
    // the editor picks that connection for them instead of Serial CAT.
    const tcpcat = byBrand[brand].filter((m) => RIG_MODELS[m].catLink === 'tcpcat');
    if (tcpcat.length) entry.tcpcat = tcpcat;
    // hamlib: the models driven through rigctld — the editor picks Other Rig
    // (Hamlib) with this Hamlib model and baud rate (Xiegu G90).
    for (const m of byBrand[brand]) {
      if (RIG_MODELS[m].hamlib) (entry.hamlib = entry.hamlib || {})[m] = { ...RIG_MODELS[m].hamlib };
    }
    // preferred: the models whose rig-editor connection is fixed by the model
    // (preferredConnection), kept only when the operator already chose a
    // connection that can reach the radio (lib/rig-model-connection.js; X6100
    // to FLRig, #1084).
    for (const m of byBrand[brand]) {
      if (RIG_MODELS[m].preferredConnection) (entry.preferred = entry.preferred || {})[m] = RIG_MODELS[m].preferredConnection;
    }
    // maxW: what each model makes, for the rig editor's Full power question (lib/rig-full-power-check.js, #1433).
    for (const m of byBrand[brand]) if (RIG_MODELS[m].maxPower > 0) (entry.maxW = entry.maxW || {})[m] = RIG_MODELS[m].maxPower;
    // civ: each CI-V model's default address, so the first run's "which
    // radio" step fills it in from the model (lib/rig-quick-setup.js).
    for (const m of byBrand[brand]) {
      if (RIG_MODELS[m].protocol === 'civ' && Number.isInteger(RIG_MODELS[m].civAddr)) (entry.civ = entry.civ || {})[m] = RIG_MODELS[m].civAddr;
    }
    sorted.push(entry);
  }
  return sorted;
}

/**
 * Build tune quirk flags for a model based on brand/protocol.
 * Models can override these with an explicit `tune` property.
 */
function getTuneQuirks(model) {
  if (model.tune) return model.tune;
  const brand = (model.brand || '').toLowerCase();
  const proto = model.protocol;
  if (proto === 'civ') {
    // Icom: mode before + after freq (band stacking registers)
    return { modeBeforeFreq: true, modeAfterFreq: true, freqAfterMode: false, alwaysResendMode: false, daCommand: false };
  }
  if (proto === 'rigctld') {
    // rigctld: M,F,M,F sandwich (handles band-recall + CW pitch offset)
    return { modeBeforeFreq: true, modeAfterFreq: true, freqAfterMode: true, alwaysResendMode: false, daCommand: false };
  }
  if (brand === 'yaesu') {
    // Yaesu serial: always re-send mode after freq (band-recall), no DA command
    return { modeBeforeFreq: true, modeAfterFreq: true, freqAfterMode: false, alwaysResendMode: true, daCommand: false };
  }
  if (brand === 'elecraft') {
    // Elecraft: mode before + after freq (KX2/KX3/K3/K4 have per-band memory recall)
    return { modeBeforeFreq: true, modeAfterFreq: true, freqAfterMode: false, alwaysResendMode: false, daCommand: true };
  }
  // Kenwood/Xiegu: mode before freq, no post-freq re-send, DA for digital
  return { modeBeforeFreq: true, modeAfterFreq: false, freqAfterMode: false, alwaysResendMode: false, daCommand: true };
}

/**
 * RTS/CTS flow control for a direct-serial rig: 'hardware', 'none', or
 * 'asserted' (RTS held HIGH with flow control off). The rig's own setting
 * (catTarget.serialHandshake 'hardware' | 'none' | 'asserted') wins;
 * 'auto' or nothing follows the model. A radio that EMULATES a TS-590 (the
 * FX4CR on F5BUD firmware) can key PTT on RTS, and under flow control the
 * driver holds RTS asserted, so the model default transmits the moment the
 * port opens (SP5GB, 1.11.7). `source` says which side decided.
 */
function resolveSerialHandshake(model, target) {
  const own = target && target.serialHandshake;
  // 'asserted' is only ever the operator's choice (no model defaults to it):
  // a pass-through on the CAT line, like an LDG YT-1200's PC port, never
  // drives CTS, so RTS/CTS sends nothing, while the radio's CAT RTS menu still
  // wants RTS high and "Held low" gets no answer (#136).
  if (own === 'hardware' || own === 'none' || own === 'asserted') return { handshake: own, source: 'rig' };
  return { handshake: model && model.serialHandshake === 'hardware' ? 'hardware' : 'none', source: 'model' };
}

/**
 * Drop DTR and RTS right after the serial port opens? Windows asserts both
 * lines when a port is opened, and they stayed up unless "Disable DTR/RTS on
 * connect" was ticked, so a Yaesu whose PTT or keying menu uses RTS/DTR went
 * into TX as POTACAT connected (stein FTDX10 2026-11-01, Gavin G5HOW FTDX10
 * 2026-11-03). Every Yaesu now drops them by default; under RTS/CTS flow
 * control RTS stays asserted (the radio needs it to answer) and only DTR
 * drops. The operator's tick still applies to every other brand.
 */
function holdSerialLinesLow(model, target) {
  if (target && target.dtrOff) return true;
  return !!(model && model.brand === 'Yaesu');
}

/**
 * Other Rig (Hamlib) with no Radio Model picked: a model that names the same
 * Hamlib number lends its run-time quirks to the generic rigctld model. Panel
 * caps stay generic. Lent today: pollDuringTx false (G90 no polling in TX,
 * #109) and hamlibFullScaleW (G90 RFPOWER scale, #989, #993). Returns the
 * same generic object when nothing is lent.
 */
function hamlibTwinQuirks(generic, hamlibId) {
  const id = Number(hamlibId);
  if (!generic || !id) return generic;
  const twin = Object.values(RIG_MODELS).find((m) => m && m.hamlib && m.hamlib.rigId === id);
  if (!twin) return generic;
  const lent = {};
  if (twin.pollDuringTx === false) lent.pollDuringTx = false;
  if (twin.hamlibFullScaleW > 0) lent.hamlibFullScaleW = twin.hamlibFullScaleW;
  return Object.keys(lent).length ? { ...generic, ...lent } : generic;
}

module.exports = { hamlibTwinQuirks, RIG_MODELS, GENERIC_CAPS, RENAMED_MODELS, currentModelName, migrateRigModelNames, YAESU_RADIO_IDS, modelFromYaesuId, getModel, supplyVoltageCal, getModelList, getTuneQuirks, resolveSerialHandshake, holdSerialLinesLow };
