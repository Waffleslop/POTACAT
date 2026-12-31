'use strict';

// How long after an SM power query its reply may arrive (see getPowerMeter).
const SM_POWER_REPLY_MS = 1500;
// An SM reply this close to a key edge may describe either state (setTxHint).
const SM_EDGE_SETTLE_MS = 400;
/**
 * KenwoodCodec — ASCII semicolon-terminated protocol encoder/decoder.
 * Handles Kenwood, Yaesu, Elecraft, QRP Labs, Xiegu radios.
 *
 * Unlike the old CatClient, this codec has NO if(_isYaesu) branches.
 * All Yaesu vs Kenwood differences are encoded in the model's `commands`
 * and `modes` tables. The codec just expands templates.
 */
const { EventEmitter } = require('events');
const { normalizeSteps, resolveStep } = require('../rig-gain-steps');
const { YaesuRxDsp } = require('./yaesu-rx-dsp');

// Default command tables — used when model doesn't define explicit commands.
// Built from brand+protocol to provide backward compatibility.
const KENWOOD_DEFAULTS = {
  faDigits: 11,
  getFreq: 'FA;',
  setFreq: 'FA{freq:pad11};',
  getMode: 'MD;',
  setMode: 'MD{mode};',
  setTransmitOn: 'TX;',
  setTransmitOff: 'RX;',
  setNbOn: 'NB1;',
  setNbOff: 'NB0;',
  getNb: 'NB;',
  getSmeter: 'SM;',
  setRfGain: 'RG{val:pad3};',
  setSquelch: 'SQ0{val:pad3};', // FM squelch, main RX (0-100)
  getPower: 'PC;',
  setPower: 'PC{val:pad3};',
  getFilter: null,
  setFilter: 'FW{val:pad4};',
  setVfoA: 'FR0;',
  setVfoB: 'FR1;',
  swapVfo: null,
  setSplit: 'FT1;',
  setSplitOff: 'FT0;',
  setDa: 'DA{val};',
  setPowerOn: 'PS1;',
  setPowerOff: 'PS0;',
  // Extended controls
  setNbLevel: 'NL{val:pad3};',
  setAfGain: 'AG{val:pad3};',
  setPreampOn: 'PA1;',
  setPreampOff: 'PA0;',
  setAttenuatorOn: 'RA1;',
  setAttenuatorOff: 'RA0;',
  // Multi-step forms, used ONLY when the model declares preampSteps/attSteps
  // (lib/rig-gain-steps). {val} is the ladder's step value.
  setPreampStep: 'PA{val};',
  setAttenuatorStep: 'RA{val};',
  vfoCopyAB: null,           // not standard Kenwood
  vfoCopyBA: null,
};

const YAESU_DEFAULTS = {
  faDigits: 9,
  getFreq: 'FA;',
  setFreq: 'FA{freq:pad9};',
  getMode: 'MD0;',
  setMode: 'MD0{mode:hexU};',
  setTransmitOn: 'TX1;',
  setTransmitOff: 'TX0;',
  getPtt: 'TX;',
  // BK-IN state. Never defined until 2026-11-01, so POTACAT could not tell a
  // radio with break-in off (CW text plays in the sidetone only) from one on.
  getBreakIn: 'BI;',
  setNbOn: 'NB01;',
  setNbOff: 'NB00;',
  getNb: 'NB0;',
  getSmeter: 'SM0;',
  setRfGain: 'RG0{val:pad3};',
  // Read back so a rig preset's "Use current" sees the radio's knobs (FT-710, 2026-10-22).
  getRfGain: 'RG0;',
  getAfGain: 'AG0;',
  setSquelch: 'SQ0{val:pad3};', // FM squelch, P1=0 main RX (000-100)
  getPower: 'PC;',
  setPower: 'PC{val:pad3};',
  getFilter: null,
  setFilter: 'SH01{val:pad2};',
  setVfoA: 'VS0;',
  setVfoB: 'VS1;',
  swapVfo: 'SV;',
  setSplit: 'ST1;',
  setSplitOff: 'ST0;',
  setDa: null, // Yaesu uses dedicated MD codes, no DA command
  setPowerOn: 'PS1;',
  setPowerOff: 'PS0;',
  // Extended controls
  setNbLevel: 'NL0{val:pad3};',
  setAfGain: 'AG0{val:pad3};',
  setPreampOn: 'PA01;',
  setPreampOff: 'PA00;',
  setAttenuatorOn: 'RA01;',
  setAttenuatorOff: 'RA00;',
  // P1=0 is the main receiver; the second digit is the ladder step
  // (PA0{0,1,2} = IPO/AMP1/AMP2, RA0{0..3} = off/6/12/18 dB).
  setPreampStep: 'PA0{val};',
  setAttenuatorStep: 'RA0{val};',
  vfoCopyAB: 'AB;',
  vfoCopyBA: 'BA;',
};

// Default mode tables
const KENWOOD_MODES = {
  'LSB':  { md: 1, da: 0 },
  'USB':  { md: 2, da: 0 },
  'CW':   { md: 3 },
  'FM':   { md: 4, da: 0 },
  'AM':   { md: 5, da: 0 },
  'RTTY': { md: 6 },
  'DIGU': { md: 2, da: 1 },
  'DIGL': { md: 1, da: 1 },
  'PKTUSB': { md: 2, da: 1 },
  'PKTLSB': { md: 1, da: 1 },
  'FT8':  { md: 2, da: 1 },
  'FT4':  { md: 2, da: 1 },
  'FT2':  { md: 2, da: 1 },
  'MSK144': { md: 2, da: 1 },
  'SSB':  null, // resolved at runtime via ssbSideband
};

const YAESU_MODES = {
  'LSB':  { md: 1 },
  'USB':  { md: 2 },
  'CW':   { md: 3 },
  'FM':   { md: 4 },
  'AM':   { md: 5 },
  'RTTY': { md: 6 },
  'DIGU': { md: 0xC },
  'DIGL': { md: 8 },
  'PKTUSB': { md: 0xC },
  'PKTLSB': { md: 8 },
  'FT8':  { md: 0xC },
  'FT4':  { md: 0xC },
  'FT2':  { md: 0xC },
  'MSK144': { md: 0xC },
  'SSB':  null,
};

// Mode parse tables (wire value -> POTACAT mode name)
const KENWOOD_MODE_PARSE = {
  1: 'LSB', 2: 'USB', 3: 'CW', 4: 'FM', 5: 'AM', 6: 'RTTY', 7: 'CW', 9: 'DIGU',
};

const YAESU_MODE_PARSE = {
  1: 'LSB', 2: 'USB', 3: 'CW', 4: 'FM', 5: 'AM', 6: 'RTTY', 7: 'CW',
  8: 'DIGL', 9: 'DIGU',
  0xA: 'FM', 0xB: 'FM', 0xC: 'DIGU', 0xD: 'AM', 0xE: 'FM',
};

// Yaesu SH0 bandwidth tables
const YAESU_SSB_BW = [200,400,600,850,1100,1350,1500,1650,1800,1950,2100,2250,2400,2500,2600,2700,2800,2900,3000,3200,3600];
const YAESU_CW_BW  = [50,100,150,200,250,300,350,400,450,500,600,800,1000,1200,1500,2400];

// Yaesu SD P1 P1 index (model.sdFormat 'index2'): 00-05 = 30, 50, 100, 150,
// 200, 250 ms; 06-33 = 300-3000 ms in 100 ms steps.
const SD_INDEX_LO = [30, 50, 100, 150, 200, 250];
function sdIndexFromMs(ms) {
  const v = Number(ms) || 0;
  if (v >= 300) return 6 + Math.max(0, Math.min(27, Math.round((v - 300) / 100)));
  let best = 0, bestDist = Infinity;
  for (let i = 0; i < SD_INDEX_LO.length; i++) {
    const d = Math.abs(SD_INDEX_LO[i] - v);
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return best;
}
function sdMsFromIndex(i) {
  if (!Number.isInteger(i) || i < 0 || i > 33) return null;
  return i < 6 ? SD_INDEX_LO[i] : 300 + (i - 6) * 100;
}

// LSB below 10 MHz, USB from 10 MHz and on 60 m: the one rule (lib/ssb-sideband.js).
const { ssbSideband } = require('../ssb-sideband');
// CW or CW-R (CW-U or CW-L on a Yaesu): the one rule, with the rig's setting (#753).
const CwSideband = require('../cw-sideband');

function yaesuBwTable(mode, tables) {
  // Yaesu DATA modes (DIGU, DIGL, RTTY) use the same SH0 index table as CW.
  // PSK is the FT-710's mode E, which its CAT reference (Table 3) puts in the
  // CW/DATA column.
  const m = (mode || '').toUpperCase();
  const useCwTable = m === 'CW' || m === 'CW-R' || m === 'DIGU' || m === 'DIGL' ||
    m === 'RTTY' || m === 'RTTY-R' || m === 'PKTUSB' || m === 'PKTLSB' || m === 'DATA' || m === 'PSK';
  // A model may carry its own SH chart (model.filterTables {ssb, cw}) — the
  // FT-991A's differs from the FTDX generation's above index 13.
  const own = tables && (useCwTable ? tables.cw : tables.ssb);
  return Array.isArray(own) && own.length ? own : (useCwTable ? YAESU_CW_BW : YAESU_SSB_BW);
}
function yaesuBwToIndex(hz, mode, tables) {
  const table = yaesuBwTable(mode, tables);
  let best = 0, bestDist = Infinity;
  for (let i = 0; i < table.length; i++) {
    const d = Math.abs(table[i] - hz);
    if (d < bestDist) { bestDist = d; best = i + 1; } // 1-based
  }
  return best;
}

/**
 * Expand a command template with variables.
 * {freq:pad9} -> zero-pad to 9 digits
 * {val:pad3}  -> zero-pad to 3 digits
 * {mode:hexU} -> uppercase hex digit
 * {mode}      -> plain toString
 * {val}       -> plain toString
 */
function expand(template, vars) {
  if (!template) return null;
  return template.replace(/\{(\w+)(?::(\w+))?\}/g, (_, name, fmt) => {
    const v = vars[name];
    if (v == null) return '';
    if (fmt && fmt.startsWith('pad')) {
      const width = parseInt(fmt.slice(3), 10);
      return String(Math.round(v)).padStart(width, '0');
    }
    if (fmt === 'hexU') return v.toString(16).toUpperCase();
    return String(v);
  });
}

// ATU command sequences
// Different Yaesu generations interpret AC differently — keep this table in
// sync with lib/codecs/rigctld-codec.js so direct-serial and rigctld users
// behave identically.
const ATU_SEQUENCES = {
  'ft891':    [{ cmd: 'AC001;', delay: 0 }, { cmd: 'AC002;', delay: 300 }],
  'ac002':    [{ cmd: 'AC002;', delay: 0 }],
  'ac003':    [{ cmd: 'AC003;', delay: 0 }], // FT-710 Tuner Activate — tunes from off or on, no AC001 first (baumertjohn #55, 2026-06)
  'ac103':    [{ cmd: 'AC103;', delay: 0 }], // FTX-1 Optima (W9JL 2026-04-19)
  'standard': [{ cmd: 'AC011;', delay: 0 }],
  // TS-590S/SG: "To begin tuning, you must use command AC111" (PC Control
  // Command Reference B5A-0316-00, p. 3, AC). AC011 leaves an external tuner idle
  // (VA2PSL, issue #635).
  'ac111':    [{ cmd: 'AC111;', delay: 0 }],
  'ft450':    [{ cmd: 'AC011;', delay: 0 }],
  // Elecraft has no AC command (Programmer's Reference rev G5, Table 1, p. 2):
  // the tuner is started by tapping its front-panel switch with SWT (pp. 25-26).
  // K3/K3S: "ATU Tune" is SWT19 (Table 7). The KX3 and KX2 share one model row
  // but not their codes, so 'elecraft-kx' is chosen at tune time (ELECRAFT_KX_TUNE).
  'elecraft-k3': [{ cmd: 'SWT19;', delay: 0 }],
};

// Elecraft KX3 "ATU TUNE" is SWT44 (Table 8), KX2 "ATU" is SWT20 (Table 8A); the
// OM; reply ends 01 on a KX2 and 02 on a KX3 (Programmer's Reference rev G5, p. 21).
const ELECRAFT_KX_TUNE = { KX2: 'SWT20;', KX3: 'SWT44;' };
const ELECRAFT_OM_WAIT_MS = 2000;
// FT-710 (atuCmd 'ac003', #1241): AC P1 P2 P3 picks the tuner with P2, 0 the
// internal or external tuner and 2 the ATAS (CAT reference 2306-C, AC). Which
// one the radio uses is its menu TUNER TYPE SELECT, 03-01-04 (Table 2:
// 0 INT, 1 INT (FAST), 2 EXT, 3 ATAS), read with EX030104;. A tune asks it
// first: ATAS answers with AC023;, anything else (or no answer) AC003; as before.
const FT710_TUNER_TYPE_READ = 'EX030104;';
const FT710_TUNER_WAIT_MS = 800;
const ELECRAFT_ATU = new Set(['elecraft-k3', 'elecraft-kx']);

// How long a manually-sent (Custom CAT) command logs the radio's raw replies.
// Long enough to catch a slow rig, short enough that the poll doesn't bury the
// answer.
const RAW_PROBE_WINDOW_MS = 2000;

// How long an IF; readback that contradicts a just-sent VFO/split command is
// treated as a reply queued before it (see _expectVfoSplit).
const VFO_SPLIT_CONFIRM_MS = 1500;
// The longest a receive-on-the-other-VFO sequence (copyModeToOther) is
// waited on before its answers are read as normal again.
const OTHER_SEQ_MS = 1500;
// Yaesu VS; polls with no VS reply before the readback is given up (#100).
const VS_READ_GIVE_UP = 5;

/**
 * Raw SM power-bar reading -> watts through a measured [raw, watts] table:
 * linear between points, the last segment's slope past the end, never above
 * the radio's rated power and never below zero.
 */
function smPowerFromCal(raw, cal, maxPower) {
  return Math.max(0, Math.min(maxPower || Infinity, Math.round(calLookup(raw, cal))));
}

/**
 * A measured [raw, value] table: linear between points, the last segment's
 * slope past the end, the first value below the start.
 */
// Hamlib 4.7.0 rigs/yaesu/newcat.c yaesu_default_swr_cal: RM6 raw -> SWR ratio.
const YAESU_DEFAULT_SWR_CAL = [[0, 1.0], [12, 1.0], [39, 1.35], [65, 1.5], [89, 2.0], [242, 5.0], [255, 5.25]];

function calLookup(raw, cal) {
  const v = Number(raw) || 0;
  if (v <= cal[0][0]) return cal[0][1];
  let i = 1;
  while (i < cal.length - 1 && v > cal[i][0]) i++;
  const [x0, y0] = cal[i - 1];
  const [x1, y1] = cal[i];
  return y0 + (v - x0) * (y1 - y0) / (x1 - x0);
}

/**
 * An S-meter label ('S5', 'S9', 'S9+20') on the app's wire scale: 0-120 is
 * S0-S9 (13.3 per S-unit), 120-255 is S9 to S9+60 dB (2.25 per dB). The same
 * contract every meter surface reads (renderer, web, mobile meterScale.ts).
 */
function sLabelToWire(label) {
  const m = /^S(\d)(?:\+(\d+))?$/.exec(String(label).trim());
  if (!m) throw new Error(`bad S-meter label: ${label}`);
  const s = Number(m[1]);
  const over = m[2] ? Number(m[2]) : 0;
  return s < 9 ? s * 120 / 9 : 120 + over * 135 / 60;
}

class KenwoodCodec extends EventEmitter {
  /**
   * @param {object} model — rig model entry from rig-models.js
   * @param {function} writeFn — function to write data to transport
   */
  constructor(model, writeFn) {
    super();
    this._model = model;
    this._write = writeFn;

    // Resolve command table: model.commands > brand defaults
    const isYaesu = model.brand === 'Yaesu';
    const defaults = isYaesu ? YAESU_DEFAULTS : KENWOOD_DEFAULTS;
    this._cmds = Object.assign({}, defaults, model.commands || {});
    this._defaultCmds = Object.assign({}, this._cmds); // snapshot before overrides

    // Resolve mode table
    const defaultModes = isYaesu ? YAESU_MODES : KENWOOD_MODES;
    this._modes = Object.assign({}, defaultModes, model.modes || {});

    // Resolve mode parse table
    const defaultParse = isYaesu ? YAESU_MODE_PARSE : KENWOOD_MODE_PARSE;
    this._modeParse = Object.assign({}, defaultParse, model.modesParse || {});

    // Rig-model overrides for digital modes (e.g. QMX uses MD6)
    this._digiMd = model.digiMd || null;

    // Power limits
    this._minPower = model.minPower || 0;
    this._maxPower = model.maxPower || 100;
    this._powerScale = model.powerScale || 1;
    this._powerDecimals = model.powerDecimals != null
      ? model.powerDecimals
      : (this._powerScale > 1 ? 1 : 0);
    this._powerMap = model.powerMap || null;
    this._powerReverseMap = null;
    if (this._powerMap) {
      this._powerReverseMap = {};
      for (const [watts, raw] of Object.entries(this._powerMap)) {
        this._powerReverseMap[String(raw)] = Number(watts);
      }
    }

    // ATU sequence
    this._atuCmd = model.atuCmd || 'standard';
    // RG's top value: 255 on most radios, 30 on the FT-891 (lib/rig-models.js rfGainMax).
    this._rfGainMax = model.rfGainMax || 255;

    // Response parser state
    this._buf = '';
    this._lastParsedMode = null;
    this._lastRawMd = null; // raw MD code (Yaesu/Kenwood 3=CW, 7=CW-R) — the parse
                            // collapses both to 'CW', so setMode reads this to
                            // preserve the operator's CW-R (CW-L) sideband
    this._lastUnknownMd = null; // dedupe for the unrecognized-MD diagnostic
    this._rawProbeUntil = 0;   // see sendRaw: log replies after a manual command
    this._rawProbeCmd = '';
    this._rawQueries = [];     // queryRaw(): one-shot reply matchers, oldest first
    this._lastFreqHz = 0;
    // Active RX VFO from IF; readback ('A'/'B'), Kenwood family only for now.
    // Drives WHICH VFO the freq poll reads and setFrequency writes — the whole
    // stack was hardwired to FA (VFO A), so a radio parked on VFO B showed
    // VFO A's frequency forever and spot-tunes changed the inactive VFO
    // (LZ3AW, TS-480SAT, 2026-08-03). Yaesu keeps 'A' until its own readback
    // exists (VS; layout differs); behavior there is unchanged.
    this._rxVfo = 'A';
    this._faDigits = this._cmds.faDigits || (isYaesu ? 9 : 11);

    // RM meter channel assignments differ by brand:
    //   Kenwood (TS-590/890/990): RM1=SWR, RM3=ALC
    //   Yaesu (every newcat rig — FT-991A/710/891/FTDX10/101/3000/5000, FTX-1):
    //     RM4=ALC, RM5=PO, RM6=SWR — Hamlib 4.7.0 newcat.c get_level, the
    //     reference WSJT-X and every logger read through.
    // 507cab2a (April) put Yaesu SWR on RM4 and ALC on RM2: from then on the
    // "SWR" on every Yaesu was the ALC meter — 3.3:1 into a match the LDG
    // tuner and WSJT-X both read as 1.00 (two users, 2026-10-23). The FTX-1
    // override (PR #39) was already right.
    this._rmSwr = (model.rmSwr != null) ? model.rmSwr : (isYaesu ? 6 : 1);
    this._rmAlc = (model.rmAlc != null) ? model.rmAlc : (isYaesu ? 4 : 3);
    // One bare `RM;` reads all meters (TS-590S/SG, #1308): see getSwr.
    this._rmReadAll = !!model.rmReadAll;

    // Meter scaling to the app's de-facto wire scale (set by SmartSDR and the
    // Yaesu 0-255 meters): S-meter S9=120 / full≈255, SWR raw such that
    // ratio = 1 + raw/60, ALC 0-255. Real Kenwoods report SM 0-30 (S9=15)
    // and RM 0-30, which every consumer (desktop meter box, web remote,
    // phone) then renders ~8x low — the TS-480 report: "S-meter/PWR much
    // less than the original, SWR doesn't show anything". Scaling at the
    // parse fixes all three UIs at once. Per-model fields override the
    // brand default (TS-890/990 meter is 0-70, S9=35); non-Kenwood brands
    // pass through untouched unless the model opts in (Yaesu is already
    // 0-255; Elecraft et al. unmeasured).
    const isKenwood = model.brand === 'Kenwood';
    this._smS9   = (model.smS9   != null) ? model.smS9   : (isKenwood ? 15 : null);
    // Raw SM value that means "rated output" while TRANSMITTING, for radios
    // whose S-meter reply doubles as the forward-power bar (TS-480: 20).
    // Null = this rig has no verified TX scale and never reports watts here.
    this._smTxPowerFull = model.smTxPowerFull || null;
    // Radios whose forward power is a READ METER channel of its own (Yaesu
    // FT-710/FTDX10/FTDX101: RM5 = PO, 0-255), not the S-meter reply. The
    // table maps raw to percent of rated power (see rig-models.js); no table
    // = linear raw/255 of rated power.
    this._rmPo = (model.rmPo != null) ? model.rmPo : null;
    this._rmPoCal = Array.isArray(model.rmPoCal) && model.rmPoCal.length >= 2 ? model.rmPoCal : null;
    this._smTxPowerCal = Array.isArray(model.smTxPowerCal) && model.smTxPowerCal.length >= 2 ? model.smTxPowerCal : null;
    // Measured RX S-meter and SWR tables (per model). Labels become wire
    // values once, here.
    this._smRxCal = Array.isArray(model.smRxCal) && model.smRxCal.length >= 2
      ? model.smRxCal.map(([raw, label]) => [raw, sLabelToWire(label)]) : null;
    // Yaesu RM6 is not linear in SWR: a model with no table of its own gets
    // Hamlib's (yaesu_default_swr_cal; FTDX10/FT-710/FTDX101 carry the 8-point one).
    this._rmSwrCal = Array.isArray(model.rmSwrCal) && model.rmSwrCal.length >= 2 ? model.rmSwrCal
      : (isYaesu && this._rmSwr === 6 ? YAESU_DEFAULT_SWR_CAL : null);
    // Every display reads an SWR of wire 0 as "no reading" (it blanks the
    // meter). A radio whose SWR is only asked for while transmitting answers
    // 0 at a perfect match, so a real 1.0:1 read as nothing and the meter
    // started at 1.3 (LZ3AW TS-480, 2026-09-29). Wire 1 = 1.02:1, which every
    // display shows as 1.0. Models that also poll the TX meters on receive
    // keep 0 there, or they would show 1.0:1 while listening.
    this._swrTxFloor = model.pollTxMetersAlways ? 0 : 1;
    // DSP slope (high/low cut) readback, per mode family — see setFilterWidth.
    this._slopeLowHz = {};
    this._slopeHighHz = {};
    this._slopeWidthHz = {};   // width-index families (TS-890 CW/FSK, TS-590 SSB-DATA)
    this._dataOn = false;      // DATA (DA1) as last set by POTACAT or read back (DA;)
    // Set when we POLL for power, cleared by the reply or by key-up. The SM
    // reply is identical in both roles, so the question "is this an S-meter
    // or a wattmeter?" is answered by what we asked for, not by a TX flag
    // that can flip between the request and the answer.
    this._smAsked = []; // outstanding SM questions, oldest first (_smAsk)
    this._rmFull = (model.rmFull != null) ? model.rmFull : (isKenwood ? 30 : null);
    // RM payload width differs by brand: Yaesu answers 3 digits (0-255, and
    // the FTX-1 appends extra non-value fields — PR #39 added the 3-digit
    // clamp for that), but Kenwood answers 4 digits (RM10015; = 15). The
    // unconditional 3-digit clamp truncated Kenwood readings to a tenth
    // (15 -> "001") — the third reason the TS-480's SWR read as nothing.
    this._rmYaesuClamp = isYaesu;

    // Yaesu FTX-1 power responses are model-prefixed: `PC1xxx;` (Field) or
    // `PC2xxx;` (Optima). Parse strips the prefix when set. (KF4YHC PR #39)
    this._pcPrefix = model.pcPrefix != null ? String(model.pcPrefix) : null;

    // FTX-1 clarifier state — RX/TX enable flags are written together as a
    // CF state command (`CF000<rx><tx>000;`); track both so a single-side
    // toggle preserves the other side's enabled state.
    this._clarRx = false;
    this._clarTx = false;

    // Contour, manual notch, IF shift and the width read back (#570): only on a
    // model with an rxDsp block. Null = this radio is never asked.
    this._rxDsp = model.rxDsp ? new YaesuRxDsp(model.rxDsp, {
      write: (cmd) => this._write(cmd),
      emit: (patch) => this.emit('rxDsp', patch),
      keyed: () => this._keyedNow(),
      width: { ask: 'SH0', read: (msg) => this._readIndexedWidth(msg) },
    }) : null;
  }

  // --- Yaesu receive DSP (lib/codecs/yaesu-rx-dsp.js) ---

  hasRxDsp() { return !!this._rxDsp; }
  setRxDsp(key, value) { return !!this._rxDsp && this._rxDsp.set(key, value); }
  pollRxDsp() { if (this._rxDsp) this._rxDsp.poll(); }
  onLinkClosed() { if (this._rxDsp) this._rxDsp.reset(); }
  onLinkSilent() { if (this._rxDsp) this._rxDsp.forget(); }

  /**
   * SH0; answers in the form this model's width is set in (setFilter: SH00nn,
   * SH0nn, or SH01nn with the radio's WIDTH on), nn being the place in the same
   * chart. 00 is the radio's default width, which depends on its NARROW/WIDE
   * too, and AM and FM have no chart: the width is then not known, reported as
   * 0, so the last one does not stay on screen.
   */
  _readIndexedWidth(msg) {
    const head = String(this._cmds.setFilter || '').split('{')[0]; // an operator's own command may replace it
    const m = /^(\d\d)$/.exec(msg.startsWith(head) ? msg.slice(head.length) : '');
    const mode = String(this._lastParsedMode || '').toUpperCase();
    if (!mode || !head.startsWith('SH0')) return;
    const chart = m && !/^(FM|AM)/.test(mode) ? yaesuBwTable(mode, this._model.filterTables) : [];
    this.emit('passband', chart[Number(m && m[1]) - 1] || 0);
  }

  // --- Command generation ---

  setFrequency(hz) {
    let cmd = expand(this._cmds.setFreq, { freq: hz });
    if (!cmd) return;
    // Target the ACTIVE VFO: with the radio on VFO B, writing FA changes the
    // inactive VFO and the tune does nothing audible. Only the standard FA
    // template is rewritten — model command overrides are left alone.
    if (this._rxVfo === 'B' && cmd.startsWith('FA')) cmd = 'FB' + cmd.slice(2);
    this._write(cmd);
  }

  getFrequency() {
    if (!this._cmds.getFreq) return;
    // Poll the ACTIVE VFO's frequency (FB when the IF; readback says VFO B).
    const cmd = (this._rxVfo === 'B' && this._cmds.getFreq === 'FA;') ? 'FB;' : this._cmds.getFreq;
    this._write(cmd);
    // Split shows BOTH frequencies (TS-480 report): poll the other VFO too,
    // so the TX side can render under the dial. Kenwood-only (_splitOn is
    // fed by the IF; readback, which Yaesu doesn't take this path for).
    if (this._splitOn && this._cmds.getFreq === 'FA;') {
      this._write(this._rxVfo === 'B' ? 'FA;' : 'FB;');
    }
  }

  /**
   * Poll VFO + split state via IF; — Kenwood family only (the Yaesu IF;
   * layout differs; Yaesu phase 2 uses VS;/ST;). One 38-char response carries
   * the RX VFO digit (P10) and the split flag (P12); the parse uses ONLY
   * those — frequency display stays owned by the FA/FB fast poll so the
   * "IF shows the TX frequency during split TX" wrinkle never reaches the UI.
   */
  getVfoSplit() {
    if (this._isYaesu()) {
      // Yaesu: the active VFO comes from VS; (VS0/VS1), on radios that have
      // the select command at all (the FT-991A answers ?; — its model nulls
      // setVfoA). Without it every tune wrote FA while the operator listened
      // on VFO B (oity, FT-710, #100). A radio that has never answered VS
      // after VS_READ_GIVE_UP asks is not asked again this connection.
      if (!this._vsReadable()) return;
      this._vsAsks = (this._vsAsks || 0) + 1;
      if (!this._vsSeen && this._vsAsks > VS_READ_GIVE_UP) {
        this._vsRefused = true;
        this.emit('log', 'VFO: this radio does not answer VS; — the active VFO is not read back, tunes go to VFO A');
        return;
      }
      this._write('VS;');
      return;
    }
    this._write('IF;');
  }

  /** Yaesu VS; readback is possible: the model keeps the VS0;/VS1; select. */
  _vsReadable() {
    return this._isYaesu() && !this._vsRefused
      && this._cmds.setVfoA === 'VS0;' && this._cmds.setVfoB === 'VS1;';
  }

  /**
   * Set mode. Resolves SSB -> USB/LSB, handles digiMd override and DA command.
   * @returns {object|null} the resolved mode mapping (for tune sequencing)
   */
  setMode(modeName, freqHz) {
    let resolved = this.resolveMode(modeName, freqHz);
    if (!resolved) return null;

    // The CW SIDEBAND (lib/cw-sideband.js). MD03 = CW (CW-U on Yaesu), MD07 =
    // CW-R (CW-L). The parse collapses both to 'CW'. Automatic keeps a rig the
    // operator put in CW-R (raw md 7) there, so a CW spot never yanks a CW-L
    // operator to CW-U (AE4XO pattern); a rig set to Always CW-U / CW-L (#753)
    // gets that one. resolveMode already picked md 7 for a CWR request; this
    // only settles plain CW. Clone so we never mutate the shared mode table.
    // Both Yaesu and Kenwood use 3=CW / 7=CW-R.
    if ((resolved.md === 3 || resolved.md === 7) && CwSideband.isCw(modeName)) {
      const md = CwSideband.wireReverse(modeName, this._lastRawMd === 7) ? 7 : 3;
      if (md !== resolved.md) resolved = { ...resolved, md };
    }

    // Kenwood data mode: DA0 must come BEFORE MD when exiting data mode,
    // otherwise the radio stays in USB-D/LSB-D. When entering data mode,
    // MD comes first then DA1 to activate it.
    if (resolved.da === 0 && this._cmds.setDa) {
      this._write(expand(this._cmds.setDa, { val: 0 }));
    }

    const mdCmd = expand(this._cmds.setMode, { mode: resolved.md });
    if (mdCmd) this._write(mdCmd);

    if (resolved.da === 1 && this._cmds.setDa) {
      this._write(expand(this._cmds.setDa, { val: 1 }));
    }
    // A DATA sub-mode that is only accepted once the radio is IN data mode
    // (Elecraft K3/KX: MD6; then DT0; = DATA A, the FT8/WSPR setting). Sent
    // after MD, never before. Programmer's Reference rev G5 pp. 11, 16.
    if (resolved.sub != null && this._cmds.setDa) {
      this._write(expand(this._cmds.setDa, { val: resolved.sub }));
    }
    // What this set did to DATA, for the width rules (_isDataMode): a TS-590
    // in SSB-DATA takes its width as SL, not SH.
    if (resolved.da === 1) this._dataOn = true;
    else if (resolved.da === 0) this._dataOn = false;
    // A radio whose data modes are modes of their own (TS-890S OM: C/D/E/F = LSB-D,
    // USB-D, FM-D, AM-D, #850) has no DA: DATA is on exactly when one of those was set.
    else if (this._model && this._model.modeCmd === 'om') this._dataOn = resolved.md >= 0xC && resolved.md <= 0xF;
    return resolved;
  }

  /**
   * DATA readback on the slow poll (the controller calls getDataMode when a
   * codec has it), only for a model whose width rule depends on it
   * (slopeFilters.data === 'width'); every other rig is left alone.
   */
  /** Ask the radio which mode it is in now, and its DATA flag where it has
   *  one (DA;), for the SSB-over-DATA key-down's confirm. */
  askDataState() {
    if (this._cmds.setDa && !this._isYaesu()) this._write('DA;');
    this.getMode();
  }

  getDataMode() {
    const sf = this._model && this._model.slopeFilters;
    if (!sf || sf.data !== 'width' || !this._cmds.setDa || this._isYaesu()) return;
    this._write('DA;');
  }

  getMode() {
    if (this._cmds.getMode) this._write(this._cmds.getMode);
  }

  // Physical PTT poll (Yaesu `TX;`). When the rig reports >0 we emit 'ptt'
  // so the host can swap to TX-side meters even on a hand-mic / footswitch
  // / external-keyer transmit. (KF4YHC PR #39)
  getPtt() {
    if (this._cmds.getPtt) this._write(this._cmds.getPtt);
  }

  /**
   * While transmitting, the controller skips the frequency/mode/VFO polls,
   * which on a Kenwood took IF; with them, and IF; P8 is the ONLY place a
   * Kenwood-protocol radio (TS-480/590/2000/890/990, Elecraft, the Flex CAT
   * shim) reports TX: after one hand-mic over the radio was read as keyed for
   * good, frequency and mode frozen (review of 044bf10d). A codec with no PTT
   * read of its own keeps asking IF; during TX; only P8 is taken from it then.
   * Returns true when it asked.
   */
  pollPttDuringTx() {
    if (this._isYaesu() || this._cmds.getPtt) return false;
    this._write('IF;');
    return true;
  }

  /**
   * Resolve a POTACAT mode name to wire values.
   * Handles SSB -> USB/LSB, digiMd override.
   */
  resolveMode(modeName, freqHz) {
    let m = (modeName || '').toUpperCase();
    if (m === 'SSB') m = ssbSideband(freqHz);

    // CWU / CWR (lib/cw-sideband.js): the CW entry, with md 7 for the reverse.
    if (m !== 'CW' && CwSideband.isCw(m)) {
      const cw = this._modes.CW;
      if (!cw) return null;
      return CwSideband.wireReverse(m, false) && cw.md === 3 ? { ...cw, md: 7 } : cw;
    }

    let mapping = this._modes[m];
    if (!mapping) return null;

    // Rig-model override: QMX uses MD6 for all digital modes.
    // Only trigger when da=1 (data mode ON), not da=0 (data mode OFF = voice/CW).
    if (this._digiMd != null && mapping.da === 1) {
      return { md: this._digiMd };
    }

    return mapping;
  }

  /** In CW-R (CW-L) now? null until the radio has reported a mode. */
  cwReverseNow() {
    return this._lastRawMd == null ? null : this._lastRawMd === 7;
  }

  /** Get the parsed mode name for a mode mapping (for change detection) */
  modeNameForMapping(mapping) {
    if (!mapping) return null;
    return this._modeParse[mapping.md] || null;
  }

  /**
   * The controller's word on whether the radio is keyed: its own PTT, a CW
   * text hold, and paddle/key-port CW that never passes through
   * setTransmit(). Once given, SM replies are read by STATE instead of by
   * question order (LZ3AW round 12: a TS-480 holds its replies while keyed
   * and answers in bursts, so dropped questions shifted every later pairing
   * and the S-meter showed watts, or stuck, until a restart). A reply within
   * SM_EDGE_SETTLE_MS of a key edge may describe either state and is dropped.
   */
  setTxHint(on) {
    const v = !!on;
    const first = !this._txHintKnown;
    this._txHintKnown = true;
    if (v === this._txHint) return;
    this._txHint = v;
    if (first) return; // the first word is not a key edge
    this._smSettleUntil = Date.now() + SM_EDGE_SETTLE_MS;
    if (!v) this._smVoidPower();
  }

  /** The link came back and receive was sent: IF reports are compared with
   *  "receive" from here, not with the last one before the drop. A radio
   *  still keyed says so on its next report; one on receive adds no event,
   *  so a CW message started right after the reconnect keeps its hold
   *  (rig-controller.js). */
  forgetTxReport() { this._ifTx = false; }

  setTransmit(on) {
    // Key-up: a power question still unanswered is void. Its reply (or, from
    // a radio that stayed silent while keyed, the next S reply that takes its
    // place in the queue) is dropped, so no phantom watts outlive the over.
    if (!on) this._smVoidPower();
    const cmd = on ? this._cmds.setTransmitOn : this._cmds.setTransmitOff;
    if (cmd) this._write(cmd);
  }

  setNb(on) {
    const cmd = on ? this._cmds.setNbOn : this._cmds.setNbOff;
    if (cmd) this._write(cmd);
  }

  getNb() {
    if (this._cmds.getNb) this._write(this._cmds.getNb);
  }

  /** The meter query this radio answers (`SM0;` on a TS-480, per hamlib). */
  _smQuery() {
    return this._model.smQuery || this._cmds.getSmeter;
  }

  getSmeter() {
    const q = this._smQuery();
    if (!q) return;
    this._smAsk('s');
    this._write(q);
  }

  /**
   * The S-meter and the TX power bar are the SAME command (SM0;) and the
   * replies are identical in shape, so which question a reply answers is
   * only knowable from the order they were asked in. A single "power
   * wanted" flag mixed them up whenever both were in flight — an S-meter
   * query sent just before a transmission started was answered after the
   * power query flag went up: the S reading became watts and the power bar
   * became the S-meter, which is how the web and desktop showed S9+30 while
   * transmitting and the wattmeter looked "not real time" (LZ3AW round 11).
   * Serial replies come back in order, so each reply takes the oldest
   * outstanding question. Questions older than SM_POWER_REPLY_MS are
   * dropped first: a radio that stops answering while it transmits must not
   * leave a stale question to swallow a later reply.
   */
  _smAsk(kind) {
    const now = Date.now();
    if (!this._smAsked) this._smAsked = [];
    while (this._smAsked.length && now - this._smAsked[0].at > SM_POWER_REPLY_MS) this._smAsked.shift();
    if (this._smAsked.length > 16) this._smAsked.shift();
    this._smAsked.push({ kind, at: now });
  }

  _smVoidPower() {
    for (const q of this._smAsked || []) if (q.kind === 'power') q.kind = 'void';
  }

  _smTake() {
    const now = Date.now();
    if (!this._smAsked) return null;
    while (this._smAsked.length && now - this._smAsked[0].at > SM_POWER_REPLY_MS) this._smAsked.shift();
    const q = this._smAsked.shift();
    return q ? q.kind : null;
  }

  /**
   * Passband readback. On a slope-filter mode the width is SH minus SL, so
   * both are asked for; the replies land as one 'passband' event. Other
   * rigs use their own getFilter command, if the brand table has one.
   */
  getFilter() {
    if (this._widthFamily()) { this._write(this._slopeRead('L')); return; }
    if (this._slopeFamily()) { this._write(this._slopeRead('L')); this._write(this._slopeRead('H')); return; }
    if (this._widthUnknownForData()) return;
    if (this._cmds.getFilter) { this._write(this._cmds.getFilter); return; }
    // FW-slot rigs (TS-480): in CW/RTTY/AM the passband IS the FW slot, and
    // nothing read it back — the VFO pane kept showing the last SSB slope
    // width in CW (LZ3AW 2026-09-26), and a CW spot click re-sent that SSB
    // width. Only where the model's slot table says what each value means.
    if (this._fwSlotFamily() && !this._fwReadRefused) { this._fwAskedAt = Date.now(); this._write('FW;'); }
  }

  /** The filterSlots family of the current mode when it is set through FW
   *  slots this model declares ('CW' | 'RTTY' | 'AM' | …), else null. */
  _fwSlotFamily() {
    if (this._isYaesu() || this._slopeFamily() || this._widthFamily()) return null;
    const slots = this._model && this._model.filterSlots;
    if (!slots || (this._model.filterType && this._model.filterType !== 'direct')) return null;
    const m = (this._lastParsedMode || '').toUpperCase();
    const family = (m === 'CW' || m === 'CWR' || m === 'CW-R') ? 'CW'
      : (m === 'RTTY' || m === 'RTTYR' || m === 'FSK' || m === 'FSKR') ? 'RTTY'
      : (m === 'AM') ? 'AM' : (m === 'FM') ? 'FM'
      : (m === 'LSB' || m === 'USB' || m === 'SSB') ? 'SSB' : null;
    return family && Array.isArray(slots[family]) && slots[family].length ? family : null;
  }

  /**
   * Measured forward power. Same command as the S-meter — on these radios the
   * SM reading IS the power bar while transmitting — so the poll is flagged
   * and the reply is read as watts. The controller only calls this during TX.
   * A model with no verified TX scale asks nothing and reports nothing.
   * A model with a PO channel (rmPo) asks RM<n> instead (#581).
   * Returns false when nothing was sent, so the controller never counts a
   * question it did not ask as one the radio left unanswered.
   */
  getPowerMeter() {
    if (this._rmPo != null) {
      this._write(`RM${this._rmPo};`);
      return true;
    }
    const q = this._smQuery();
    if (!this._smTxPowerFull || !q) return false;
    this._smAsk('power');
    this._write(q);
    return true;
  }

  getSwr() {
    // A radio whose `RM P1;` SETS the meter (model.rmReadAll) is read with a
    // bare `RM;`, which answers every meter at once; the parser below keys on
    // the digit after RM. TS-590S/SG PC Command Reference B5A-0316-00, p. 24:
    // RM1;/RM3; switched the radio's meter to SWR then ALC every 2 s of TX,
    // and the radio beeped each time (#1308).
    if (this._rmReadAll) { this._write('RM;'); return; }
    this._write(`RM${this._rmSwr};`);
  }

  getAlc() {
    if (this._rmReadAll) return; // getSwr's RM; already asked for ALC
    this._write(`RM${this._rmAlc};`);
  }

  setRfGain(pct) {
    const max = this._rfGainMax;
    const scaled = Math.max(0, Math.min(max, Math.round((Number(pct) || 0) * max / 100)));
    const cmd = expand(this._cmds.setRfGain, { val: scaled });
    if (cmd) this._write(cmd);
  }

  getRfGain() {
    if (this._cmds.getRfGain) this._write(this._cmds.getRfGain);
  }

  setSquelch(pct) {
    // SQ takes a 0-100 value directly (three digits) — NOT the 0-255 scaling
    // RG uses. Pass the app-level percent straight through.
    const val = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    const cmd = expand(this._cmds.setSquelch, { val });
    if (cmd) this._write(cmd);
  }

  setTxPower(watts) {
    const numeric = Number(watts);
    if (!Number.isFinite(numeric)) return;
    const clamped = Math.max(this._minPower, Math.min(this._maxPower, numeric));
    const rounded = Math.round(clamped);
    const encoded = this._powerMap && this._powerMap[rounded] != null
      ? this._powerMap[rounded]
      : Math.round(clamped * this._powerScale);
    const cmd = expand(this._cmds.setPower, { val: encoded });
    if (cmd) this._write(cmd);
  }

  getPower() {
    if (this._cmds.getPower) this._write(this._cmds.getPower);
  }

  // `mode`: the mode a tune has just sent, which the radio has not reported
  // yet; only an indexed (Yaesu SH) width uses it. Without it (a width click)
  // the radio's last reported mode is used.
  setFilterWidth(hz, mode) {
    const filterType = this._model.caps?.filterType || this._cmds.filterType;
    if (filterType === 'indexed') {
      const idx = yaesuBwToIndex(hz, mode || this._lastParsedMode || '', this._model && this._model.filterTables);
      const cmd = expand(this._cmds.setFilter, { val: idx });
      if (cmd) this._write(cmd);
    } else if (filterType === 'bw10') {
      // Elecraft K2/K3/K3S/K4: BWxxxx (10 Hz units) sets DSP bandwidth and
      // the radio auto-selects the roofing filter. The old path sent
      // FW{Hz} — wrong twice over: FW takes 10 Hz units (FW2700 = 27 kHz),
      // and FWxxxxy also selects a roofing SLOT, stepping filters
      // unexpectedly; BW is consistent across the family and immune to the
      // K31 extended-mode differences. (K3 guru via a user, 2026-08-24.)
      const cmd = expand(this._cmds.setFilter, { val: Math.round(hz / 10) });
      if (cmd) this._write(cmd);
    } else if (filterType === 'direct') {
      // Modes whose passband is the DSP slope pair (TS-480/590/890 SSB, FM,
      // AM) never go through FW at all — see _setSlopeWidth. Families set by
      // one SL width index (TS-890 CW/FSK, TS-590 SSB-DATA): _setWidthIndex.
      // FW only changes FM normal/narrow on a TS-890 and "cannot be used in
      // SSB or AM" on a TS-590 (Kenwood's own guides), so those modes
      // used to do nothing at all.
      const wfam = this._widthFamily(mode);
      if (wfam) { this._setWidthIndex(hz, wfam); return; }
      if (this._slopeFamily(mode)) { this._setSlopeWidth(hz, mode); return; }
      if (this._widthUnknownForData(mode)) {
        if (!this._dataWidthNoted) {
          this._dataWidthNoted = true;
          this.emit('log', `Filter ${hz}Hz: this radio's DATA filter can be high/low cut or width/shift (a radio menu POTACAT cannot read), so POTACAT leaves the DATA width to the radio`);
        }
        return;
      }
      // Kenwood FW selects a filter SLOT, not an arbitrary passband. A width
      // the radio doesn't have is ignored with no error, which is exactly how
      // SSB filter steps could "do nothing at all" on a TS-480 while CW
      // worked (LZ3AW 2026-08-28): of POTACAT's generic SSB presets only 2400
      // is a real TS-480 slot. Snap to the nearest width the rig actually
      // owns when the model declares them; models without a verified
      // filterSlots table keep sending the request verbatim.
      const slot = this._snapFilterSlot(hz, mode);
      const cmd = expand(this._cmds.setFilter, { val: slot.value });
      if (cmd) this._write(cmd);
    }
  }

  /**
   * The slope-filter family the current mode belongs to ('SSB' | 'FM' | …),
   * or null when this rig/mode sets its passband some other way.
   */
  _slopeFamily(modeArg) {
    const sf = this._model && this._model.slopeFilters;
    if (!sf || !Array.isArray(sf.modes)) return null;
    const m = String(modeArg || this._lastParsedMode || '').toUpperCase();
    // SSB-DATA is its own case: on a TS-590 SH there is the SHIFT, not a high
    // cut, so a data mode is never treated as an SSB slope unless the model
    // says its data filter is cut-type (slopeFilters.data === 'cut').
    if (this._isDataMode(m)) return sf.data === 'cut' && sf.modes.includes('SSB') ? 'SSB' : null;
    const family = (m === 'LSB' || m === 'USB' || m === 'SSB') ? 'SSB'
      : (m === 'FM') ? 'FM' : (m === 'AM') ? 'AM' : null;
    return family && sf.modes.includes(family) ? family : null;
  }

  /** Is the radio in a DATA mode (by mode name, or USB/LSB with DATA on)? */
  _isDataMode(m) {
    if (['DIGU', 'DIGL', 'PKTUSB', 'PKTLSB', 'FT8', 'FT4', 'FT2', 'MSK144', 'DATA'].includes(m)) return true;
    return !!this._dataOn && (m === 'USB' || m === 'LSB' || m === 'SSB');
  }

  /**
   * Families whose passband is ONE width index sent with SL (TS-890 CW and
   * FSK, TS-590 SSB-DATA): slopeFilters.widths[family] is the width per
   * index. Returns the family, or null.
   */
  _widthFamily(modeArg) {
    const sf = this._model && this._model.slopeFilters;
    const w = sf && sf.widths;
    if (!w) return null;
    const m = String(modeArg || this._lastParsedMode || '').toUpperCase();
    let fam = null;
    if (this._isDataMode(m)) fam = sf.data === 'width' ? 'DATA' : null;
    else if (m === 'CW' || m === 'CWR' || m === 'CW-R') fam = 'CW';
    else if (m === 'RTTY' || m === 'RTTYR' || m === 'FSK' || m === 'FSKR') fam = 'RTTY';
    return fam && Array.isArray(w[fam]) && w[fam].length ? fam : null;
  }

  /** A data mode whose width POTACAT must not touch (slopeFilters.data === 'none'). */
  _widthUnknownForData(modeArg) {
    const sf = this._model && this._model.slopeFilters;
    if (!sf || sf.data !== 'none') return false;
    return this._isDataMode(String(modeArg || this._lastParsedMode || '').toUpperCase());
  }

  /** High/low cut tables for a slope family: slopeFilters.fm / .am, else high/low. */
  _slopeTables(fam) {
    const sf = this._model.slopeFilters;
    const own = fam && sf[fam.toLowerCase()];
    return own && Array.isArray(own.high) ? own : { high: sf.high, low: sf.low };
  }

  /** The SH/SL command for an index: slopeFilters.cmd templates, {i2}/{i3} = zero-padded. */
  _slopeCmd(which, idx) {
    const c = (this._model.slopeFilters && this._model.slopeFilters.cmd) || {};
    const tpl = which === 'H' ? (c.sh || 'SH{i2};') : (c.sl || 'SL{i2};');
    return tpl.replace(/\{i(\d)\}/, (_, n) => String(idx).padStart(Number(n), '0'));
  }

  _slopeRead(which) {
    const c = (this._model.slopeFilters && this._model.slopeFilters.cmd) || {};
    return which === 'H' ? (c.shRead || 'SH;') : (c.slRead || 'SL;');
  }

  /**
   * Set a width on a family that takes one width index (SL). Picks the
   * nearest width the radio has and reports the achieved one as 'passband'.
   */
  _setWidthIndex(hz, fam) {
    const list = this._model.slopeFilters.widths[fam];
    let idx = 0;
    for (let i = 1; i < list.length; i++) if (Math.abs(list[i] - hz) < Math.abs(list[idx] - hz)) idx = i;
    this._write(this._slopeCmd('L', idx));
    this._slopeWidthHz[fam] = list[idx];
    if (list[idx] !== hz) this.emit('log', `Filter ${hz}Hz (${fam}): nearest width this radio has is ${list[idx]}Hz`);
    this.emit('passband', list[idx]);
  }

  /**
   * Set a passband WIDTH on a radio whose SSB filter is a high cut and a low
   * cut (TS-480: SH/SL, each a two-digit index into a fixed table). The low
   * cut is the operator's — POTACAT reads it (SL;) and never moves it — so
   * the width becomes a high cut: the first table value at or above
   * low + width, the way hamlib's find_slope_filter_for_frequency picks.
   * The achieved width is reported as 'passband' so every display shows
   * what the radio is actually doing, not what was asked for.
   */
  _setSlopeWidth(hz, modeArg) {
    const fam = this._slopeFamily(modeArg);
    const sf = this._model.slopeFilters;
    const tables = this._slopeTables(fam);
    const knownLow = this._slopeLowHz[fam];
    const low = knownLow != null ? knownLow : (sf.defaultLow || 0);
    const target = low + hz;
    let idx = tables.high.findIndex((h) => h >= target);
    if (idx < 0) idx = tables.high.length - 1;
    const high = tables.high[idx];
    if (knownLow == null) this._write(this._slopeRead('L')); // learn the real low cut for next time
    this._write(this._slopeCmd('H', idx));
    this._slopeHighHz[fam] = high;
    const got = high - low;
    if (got !== hz) {
      this.emit('log', `Filter ${hz}Hz (${fam}): this radio sets a high cut, not a width — ${high}Hz over ${knownLow != null ? 'its' : 'an assumed'} ${low}Hz low cut = ${got}Hz passband`);
    }
    this.emit('passband', got);
  }

  /**
   * The filter slot to ask for, given a requested width and the current mode.
   * Returns { hz, value }: the width the radio will end up on, and the number
   * the command carries — which is NOT the same thing on every rig. The
   * TS-480 takes Hz in CW/RTTY but a slot INDEX in SSB/AM/FM (see the
   * filterSlots comment in rig-models.js). With no slot table declared, both
   * are the requested width, so an unverified rig is never altered.
   */
  _snapFilterSlot(hz, modeArg) {
    const slots = this._model && this._model.filterSlots;
    if (!slots) return { hz, value: hz };
    // The TUNED mode when the tune passes one (GitHub #113 item 5: a USB ->
    // CW tune on a TS-480 picked the slot from the SSB table, FW0001; for 500).
    const m = String(modeArg || this._lastParsedMode || '').toUpperCase();
    let family = null;
    if (m === 'CW' || m === 'CWR' || m === 'CW-R') family = 'CW';
    else if (m === 'LSB' || m === 'USB' || m === 'SSB') family = 'SSB';
    else if (m === 'RTTY' || m === 'RTTYR' || m === 'FSK' || m === 'FSKR') family = 'RTTY';
    else if (m === 'AM') family = 'AM';
    else if (m === 'FM') family = 'FM';
    const list = family && Array.isArray(slots[family]) ? slots[family] : null;
    if (!list || !list.length) return { hz, value: hz };
    // A slot is either a bare width (wire value == width) or { hz, value }.
    const norm = (s) => (typeof s === 'object' && s
      ? { hz: s.hz, value: s.value != null ? s.value : s.hz, note: s.note }
      : { hz: s, value: s });
    let best = norm(list[0]);
    for (const s of list) {
      const cand = norm(s);
      if (Math.abs(cand.hz - hz) < Math.abs(best.hz - hz)) best = cand;
    }
    if (best.hz !== hz) {
      this.emit('log', `filter: ${hz}Hz is not a ${m} filter this rig has — using its nearest slot, ${best.hz}Hz`);
    }
    // Say when the chosen slot depends on hardware we can't see. A radio
    // without the optional filter simply ignores the command, and "nothing
    // happened" with no explanation is the bug this whole path is about.
    if (best.note) {
      this.emit('log', `filter: ${best.hz}Hz ${m} is ${best.note}`);
    }
    return best;
  }

  /**
   * Kenwood split is two VFO selections: FR picks the RECEIVE VFO and FT the
   * TRANSMIT VFO, and the radio is in split exactly when they differ (IF; P12).
   * `FT1;` is "transmit on B", not "split on" — on VFO B it did nothing — and
   * FR alone left FT where it was, so switching VFOs in split collapsed it
   * (RX B + TX B). The display then fought the radio: split shown on, the
   * readback said off, the 1.5 s stale-guard held the wrong state and a later
   * poll flipped it (LZ3AW TS-480, 2026-09-29: "big visualization delay when
   * SPLIT is ON and switching VFOs"). hamlib's kenwood_set_split_vfo /
   * kenwood_set_vfo send the same pair. The Yaesu table (VS/ST) has separate
   * split and VFO commands and keeps the old path.
   */
  /**
   * Set the OTHER VFO's frequency (the TX side in split) without moving the
   * dial: FB when the radio listens on A, FA when on B. Kenwood only — the
   * Yaesu path has no trustworthy RX-VFO readback to pick the other side
   * from (see setVfo), except for models that declare a fixed TX-VFO command.
   * The readback (`frequencyOther`) updates the display.
   */
  setFrequencyOther(hz) {
    // A model can name its TX VFO directly when it is fixed (FT-991A: split
    // always transmits on B). Do not infer this from the Yaesu brand: other
    // Yaesu models need trustworthy active-VFO readback before choosing FA/FB.
    if (this._cmds.setFreqOther) {
      const cmd = expand(this._cmds.setFreqOther, { freq: hz });
      if (!cmd) return false;
      this._write(cmd);
      if (this._cmds.getFreqOther) this._write(this._cmds.getFreqOther);
      return true;
    }
    if (this._isYaesu()) return false;
    let cmd = expand(this._cmds.setFreq, { freq: hz });
    if (!cmd || !cmd.startsWith('FA')) return false;
    if (this._rxVfo !== 'B') cmd = 'FB' + cmd.slice(2);   // on A: the other VFO is B
    this._write(cmd);
    this._write(this._rxVfo === 'B' ? 'FA;' : 'FB;');     // read it straight back
    return true;
  }

  /**
   * Can setFrequencyOther() reach the radio on this model? (caps.splitFreq,
   * #689: a button that the codec would decline is a dead button.) Mirrors
   * setFrequencyOther: a model's own TX-VFO command, or FB/FA on a Kenwood.
   */
  canSetFrequencyOther() {
    if (this._cmds.setFreqOther) return true;
    if (this._isYaesu()) return false;
    return /^FA/.test(this._cmds.setFreq || '');
  }

  _usesFrFtSplit() {
    return !this._isYaesu() && /^FT[01];$/.test(this._cmds.setSplit || '') && /^FR[01];$/.test(this._cmds.setVfoB || '');
  }

  setVfo(vfo) {
    const wantB = (vfo || 'A').toUpperCase() === 'B';
    if (this._usesFrFtSplit()) {
      // Like the radio's own A/B key: in split the other VFO stays the
      // transmit VFO, so split survives the switch; otherwise TX follows RX.
      const rx = wantB ? '1' : '0';
      const tx = this._splitOn ? (wantB ? '0' : '1') : rx;
      this._write(`FR${rx};`);
      this._write(`FT${tx};`);
      this._rxVfo = wantB ? 'B' : 'A';
      this._expectVfoSplit({ vfo: this._rxVfo, split: this._splitOn });
      return;
    }
    const cmd = wantB ? this._cmds.setVfoB : this._cmds.setVfoA;
    if (cmd) {
      this._write(cmd);
      // Optimistic — retargets the very next freq poll/tune; the IF; readback
      // confirms (or corrects) within a poll cycle. Kenwood only: Yaesu has
      // no readback yet, and flipping _rxVfo there would move setFrequency
      // onto FB with nothing to ever flip it back.
      if (!this._isYaesu()) {
        this._rxVfo = wantB ? 'B' : 'A';
        this._expectVfoSplit({ vfo: this._rxVfo });
      } else if (this._vsReadable()) {
        // Yaesu with a VS; readback: same optimistic retarget, confirmed by
        // the VS; written right behind the command.
        this._rxVfo = wantB ? 'B' : 'A';
        this._pendingVfo = { vfo: this._rxVfo, at: Date.now() };
        this._write('VS;');
        this._write(this._rxVfo === 'B' ? 'FB;' : 'FA;');
      }
    } else if (this._isYaesu()) {
      // FT-991A: no VFO-select command exists (VS answers ?;) — only SV swap.
      this.emit('log', `this radio has no "select VFO ${wantB ? 'B' : 'A'}" CAT command — use A/B (swap)`);
    }
  }

  /**
   * After a VFO or split command, read the result back at once instead of
   * waiting for the poll, and distrust any readback that was already queued
   * before the command. A 1 s cycle reads the frequency BEFORE IF;, and the
   * split TX frequency only once an IF; has said split — so the display took
   * two to three cycles to follow, and an IF; sent just before the command
   * reported the old state and flipped it back first (LZ3AW TS-480 on the
   * web: "big visualization delay ... the radio executes immediately").
   * Serial replies come back in order, so the IF; written here, right behind
   * the command, is the first reply that can describe the new state.
   */
  _expectVfoSplit(expect) {
    const now = Date.now();
    // Log what the radio reports for the next 2 s, with timings, so a
    // display that lags the radio can be told apart from a radio that
    // reports late or reports something else (LZ3AW round 11).
    this._vfoSplitTraceUntil = now + 2000;
    this._vfoSplitTraceAt = now;
    this._vfoSplitTraceN = 0;
    this.emit('log', `VFO/split command: want ${expect.vfo ? 'VFO ' + expect.vfo : ''}${expect.vfo && typeof expect.split === 'boolean' ? ', ' : ''}${typeof expect.split === 'boolean' ? 'split ' + (expect.split ? 'on' : 'off') : ''}`);
    if (expect.vfo) this._pendingVfo = { vfo: expect.vfo, at: now };
    if (typeof expect.split === 'boolean') this._pendingSplit = { on: expect.split, at: now };
    this._write('IF;');
    if (this._cmds.getFreq === 'FA;') {
      this._write(this._rxVfo === 'B' ? 'FB;' : 'FA;');
      if (this._splitOn) this._write(this._rxVfo === 'B' ? 'FA;' : 'FB;');
    }
  }

  /** True when an IF; value contradicts a command sent in the last 1.5 s. */
  _staleVsPending(pending, matches) {
    if (!pending) return false;
    if (Date.now() - pending.at > VFO_SPLIT_CONFIRM_MS) return false;
    return !matches;
  }

  swapVfo() {
    if (this._cmds.swapVfo) this._write(this._cmds.swapVfo);
  }

  setSplit(on) {
    if (this._usesFrFtSplit()) {
      // Split on = transmit on the VFO we are NOT receiving on; off = on the same.
      const rxB = this._rxVfo === 'B';
      this._write(`FT${on ? (rxB ? '0' : '1') : (rxB ? '1' : '0')};`);
      this._splitOn = !!on;
      this._expectVfoSplit({ split: !!on });
      return;
    }
    const cmd = on ? this._cmds.setSplit : this._cmds.setSplitOff;
    if (cmd) {
      this._write(cmd);
      if (!this._isYaesu()) {
        // Optimistic, so the reads queued below include the TX-side VFO.
        this._splitOn = !!on;
        this._expectVfoSplit({ split: !!on });
      } else if (/^FT[23];$/.test(cmd)) {
        // FT-991A-style split (FT2 = TX on A, FT3 = TX on B): its IF; carries
        // no split flag, so the state is ours to report, confirmed by FT;.
        this._splitOn = !!on;
        this.emit('split', this._splitOn);
        if (this._cmds.getSplit) this._write(this._cmds.getSplit);
      }
    }
  }

  /**
   * Split up (#1204, the Kenwood half of #1169): in split a TS-480 or
   * TS-590S/SG transmits on the other VFO in THAT VFO's mode, so with B left
   * in USB a CW-segment split transmitted USB. MD has no VFO parameter on
   * these radios: it reads and sets the mode of the VFO the radio receives on
   * (TS-480 PC Control Command Reference p. 13; TS-590S/SG B5A-0316-00
   * p. 17). So the other VFO is reached by receiving on it for a moment:
   *   FR<other>; FR; [MD; DA;]  [DA0;] MD<mode>; [DA1;]  FR<home>; FR; FT<other>; FT;
   * The FR;/FT; reads mark where the radio is in the sequence (see
   * _startOtherSeq); the bracketed reads (opts.save) keep the other VFO's own mode for
   * restoreModeOther(). FR selects simplex on the TS-590 (p. 13), so the
   * closing FT puts split back. The mode is the receive VFO's raw MD (CW-R
   * kept apart from CW); DATA follows it only where the model has DA
   * (splitModeOther.da; the TS-480 has no DA command, and DA in CW/FSK is an
   * error on the TS-590, p. 7). Only on a model that declares
   * splitModeOther, only in split, never while transmitting. The receiver
   * hears the TX frequency for the few milliseconds the sequence takes.
   * False = nothing sent.
   */
  copyModeToOther(opts) {
    const cap = this._splitModeOtherCap();
    if (!cap) return false;
    if (!this._splitOn) return false;
    if (this._keyedNow()) { this.emit('log', 'TX VFO mode not set: the radio is transmitting'); return false; }
    const md = this._lastRawMd;
    if (md == null) { this.emit('log', 'the TX VFO mode was not set: no mode from the radio yet'); return false; }
    const save = !!(opts && opts.save);
    const data = cap.da ? !!this._dataOn : null;
    const home = this._rxVfo === 'B' ? 'B' : 'A';
    const other = home === 'B' ? 'A' : 'B';
    const out = [`FR${other === 'B' ? 1 : 0};`, 'FR;'];
    if (save) {
      this._modeOtherSaved = null;
      out.push('MD;');
      if (cap.da) out.push('DA;');
    }
    out.push(...this._modeFrames(md, data));
    out.push(`FR${home === 'B' ? 1 : 0};`, 'FR;', `FT${other === 'B' ? 1 : 0};`, 'FT;');
    this._startOtherSeq({ home, other, save, readDa: save && cap.da });
    this.emit('log', `TX VFO mode set to the receive VFO's: ${out.join(' ')}`);
    for (const w of out) this._write(w);
    this._expectVfoSplit({ vfo: home, split: true });
    return true;
  }

  /** Put the TX VFO's own mode back (Split off), when it was read before the copy. False = nothing to put back. */
  restoreModeOther() {
    const cap = this._splitModeOtherCap();
    const s = this._modeOtherSaved;
    if (!cap || !s) { this._modeOtherSaved = null; return false; }
    if (this._keyedNow()) { this.emit('log', 'TX VFO mode not put back: the radio is transmitting'); return false; }
    this._modeOtherSaved = null;
    const home = this._rxVfo === 'B' ? 'B' : 'A';
    const other = home === 'B' ? 'A' : 'B';
    if (s.vfo !== other) return false; // the VFOs were swapped since: B's mode is not ours to set now
    const out = [`FR${other === 'B' ? 1 : 0};`, 'FR;', ...this._modeFrames(s.md, cap.da ? s.data : null),
      `FR${home === 'B' ? 1 : 0};`, 'FR;', `FT${other === 'B' ? 1 : 0};`, 'FT;'];
    this._startOtherSeq({ home, other, save: false, readDa: false });
    this.emit('log', `TX VFO mode put back: ${out.join(' ')}`);
    for (const w of out) this._write(w);
    this._expectVfoSplit({ vfo: home, split: true });
    return true;
  }

  /** The model's splitModeOther capability ({ via: 'fr', da }) on an FR/FT radio, else null. */
  _splitModeOtherCap() {
    const c = this._model && this._model.splitModeOther;
    return c && c.via === 'fr' && this._usesFrFtSplit() ? c : null;
  }

  /** Keyed, by POTACAT's word or the radio's own IF; P8. */
  _keyedNow() {
    return !!(this._txHint || this._ifTx);
  }

  /** MD for a raw mode, with DATA as setMode orders it (DA0 before MD, DA1 after); DA only in LSB/USB/FM/AM. data null = no DA. */
  _modeFrames(md, data) {
    const daOk = data != null && [1, 2, 4, 5].includes(md);
    const out = [];
    if (daOk && !data) out.push('DA0;');
    out.push(`MD${md};`);
    if (daOk && data) out.push('DA1;');
    return out;
  }

  /**
   * While the radio listens on the other VFO, its answers describe that VFO.
   * Phases follow the radio's own FR answers (serial replies come in order):
   * 'pre' until FR<other> (replies queued before the sequence), 'on' until
   * FR<home>, then 'back' until FT<other> (the closing FT; read), the end. In 'on' the first MD
   * (and DA) answer is the other VFO's own mode, kept when saving; no MD, DA,
   * FR/FT or IF; VFO/split answer reaches the app. A sequence that never
   * completes ends on its own after OTHER_SEQ_MS.
   */
  _startOtherSeq({ home, other, save, readDa }) {
    this._otherSeq = {
      home, other, phase: 'pre', until: Date.now() + OTHER_SEQ_MS,
      save, readDa, md: null, data: null, gotMd: false, gotDa: false,
    };
  }

  _otherSeqNow() {
    const q = this._otherSeq;
    if (!q) return null;
    if (Date.now() > q.until) { this._otherSeq = null; return null; }
    return q;
  }

  /** Keep the other VFO's mode once its MD (and DA, where asked) answers are in. */
  _otherSeqKeep(q) {
    if (!q.save || !q.gotMd || (q.readDa && !q.gotDa)) return;
    if (this._modeOtherSaved) return;
    this._modeOtherSaved = { vfo: q.other, md: q.md, data: q.readDa ? q.data : null };
    this.emit('log', `TX VFO's own mode kept to put back at Split off (MD${q.md}${q.readDa ? ', DATA ' + (q.data ? 'on' : 'off') : ''})`);
  }

  /** FR/FT answers during the sequence move its phase and are not the VFO state. True = consumed. */
  _otherSeqFrFt(kind, vfo) {
    const q = this._otherSeqNow();
    if (!q) return false;
    if (kind === 'R') {
      if (q.phase === 'pre' && vfo === q.other) q.phase = 'on';
      else if (q.phase === 'on' && vfo === q.home) q.phase = 'back';
      return true;
    }
    if (q.phase === 'back' && vfo === q.other) { this._otherSeq = null; return false; } // the end: read as normal
    return true;
  }

  /** A "?;" while the other VFO's DATA was asked for: DA in CW/FSK is an error (TS-590 p. 7), i.e. no DATA. True = consumed. */
  _otherSeqQuestion() {
    const q = this._otherSeqNow();
    if (!q || q.phase !== 'on' || !q.readDa || q.gotDa) return false;
    q.gotDa = true; q.data = false;
    this._otherSeqKeep(q);
    return true;
  }

  /**
   * Inline tuner on/off (the ATU toggle, distinct from a tune cycle). Yaesu
   * radios whose AC command is the P1=P2=0 form — FT-891, FT-991A, FTDX10,
   * FTDX101, FTDX3000, FT-710 — take AC001; / AC000; (Artemis, FT-991A,
   * 2026-10-04). Returns false where no enable command is known so the
   * controller keeps its tune/stop fallback.
   */
  setAtuEnabled(on) {
    const cmd = on ? this._atuOnCmd() : this._atuOffCmd();
    if (!cmd) return false;
    this._write(cmd);
    return true;
  }
  /** The tuner enable/disable commands: a user override, else the Yaesu P1=P2=0 family's AC001;/AC000;. */
  _atuOnCmd() {
    if (this._cmds.setAtuOn) return this._cmds.setAtuOn;
    return this._isYaesu() && ['ft891', 'ac002', 'ac003'].includes(this._atuCmd) ? 'AC001;' : null;
  }
  _atuOffCmd() {
    if (this._cmds.setAtuOff) return this._cmds.setAtuOff;
    return this._isYaesu() && ['ft891', 'ac002', 'ac003'].includes(this._atuCmd) ? 'AC000;' : null;
  }

  /** Set TX CLAR (XIT) using native Yaesu XT/RU/RD commands.
   *  hz > 0: enable + offset up.  hz < 0: enable + offset down.  hz === 0: disable. */
  setXit(hz) {
    if (!hz) {
      this._write('XT0;'); // TX CLAR off
      return;
    }
    this._write('XT1;'); // TX CLAR on
    this._write('RC;');  // reset to zero
    const abs = String(Math.min(9999, Math.abs(Math.round(hz)))).padStart(4, '0');
    this._write((hz > 0 ? 'RU' : 'RD') + abs + ';');
  }

  setPowerState(on) {
    const cmd = on ? this._cmds.setPowerOn : this._cmds.setPowerOff;
    if (!cmd) return;
    this._write(cmd);
    // Yaesu standby-wake retry: when the rig is in standby, the CAT
    // UART is in low-power state. The first PS1; byte wakes the UART
    // buffer but is often discarded as part of the wake transition,
    // which is why a single-send Power-On worked ~50% of the time.
    // Send a second PS1; after 500ms so it lands in a now-awake
    // buffer. Hamlib's newcat backend does the same dance for the
    // FT-710 / FT-991A / FT-891 family. KB2UXB FT-710 2026-06-09.
    //
    // Only retry on power-ON. Power-OFF doesn't need it (the rig is
    // already on, UART is awake, first command always lands). Retry
    // is harmless on Kenwood (rig already on after first PS1; second
    // is a no-op).
    if (on) {
      this.emit('log', `setPowerState ON: first ${cmd} sent — waking UART…`);
      setTimeout(() => {
        if (this._write) {
          this._write(cmd);
          this.emit('log', `setPowerState ON: second ${cmd} sent (wake retry)`);
        }
      }, 500);
    }
  }

  /** Returns array of { cmd, delay } for ATU tune sequence */
  getAtuStartSequence() {
    // KX2/KX3: the code depends on which radio answers OM; (startTune asks).
    if (this._atuCmd === 'elecraft-kx') {
      const cmd = ELECRAFT_KX_TUNE[this._elecraftKx];
      return cmd ? [{ cmd, delay: 0 }] : null;
    }
    // FT-710: the tune command depends on the radio's tuner type, so the
    // codec asks the radio first (startTune, #1241).
    if (this._atuCmd === 'ac003' && this._isYaesu()) return null;
    return ATU_SEQUENCES[this._atuCmd] || ATU_SEQUENCES['standard'];
  }

  getAtuStopCmd() {
    // Elecraft has no tuner-off command; the tune ends by itself (stopTune logs it).
    if (ELECRAFT_ATU.has(this._atuCmd)) return null;
    return 'AC000;';
  }

  // Direct ATU methods (used by RigController as fallback if getAtuStartSequence returns null).
  // Honor the model's atuCmd preset rather than hardcoding AC011 — fixes FT-891-
  // family radios via direct serial (DA2PK FT-710 silent ATU report).
  startTune() {
    if (this._atuCmd === 'elecraft-kx' && !ELECRAFT_KX_TUNE[this._elecraftKx]) {
      // Not yet known whether this is a KX2 or a KX3: ask, and tune when OM; answers.
      this._elecraftTuneAskedAt = Date.now();
      this.emit('log', 'ATU start (Elecraft KX): asking OM; whether this is a KX2 or a KX3');
      this._write('OM;');
      clearTimeout(this._elecraftOmTimer);
      this._elecraftOmTimer = setTimeout(() => {
        if (!this._elecraftTuneAskedAt) return;
        this._elecraftTuneAskedAt = 0;
        this.emit('log', 'ATU start (Elecraft KX): the radio did not answer OM; — no tune sent');
      }, ELECRAFT_OM_WAIT_MS);
      return;
    }
    if (this._atuCmd === 'ac003' && this._isYaesu()) {
      // FT-710: read TUNER TYPE SELECT, then tune the tuner it names (#1241).
      this._ft710TuneAskedAt = Date.now();
      this.emit('log', `ATU start (FT-710): asking ${FT710_TUNER_TYPE_READ} which tuner the radio uses`);
      this._write(FT710_TUNER_TYPE_READ);
      clearTimeout(this._ft710TunerTimer);
      this._ft710TunerTimer = setTimeout(() => this._ft710Tune(null), FT710_TUNER_WAIT_MS);
      return;
    }
    const seq = this.getAtuStartSequence() || ATU_SEQUENCES['standard'];
    this.emit('log', `ATU start (variant=${this._atuCmd}): ${seq.map(s => s.cmd).join(' then ')}`);
    let delay = 0;
    for (const step of seq) {
      delay += step.delay || 0;
      if (delay === 0) this._write(step.cmd);
      else setTimeout(() => this._write(step.cmd), delay);
    }
  }
  /**
   * Send the FT-710 tune once the tuner type is known. `type` is TUNER TYPE
   * SELECT's value ('0'-'3'), or null when the radio did not answer in time.
   * Runs once per tune: whichever of the answer and the timer comes first.
   */
  _ft710Tune(type) {
    if (!this._ft710TuneAskedAt) return;
    this._ft710TuneAskedAt = 0;
    clearTimeout(this._ft710TunerTimer);
    const atas = type === '3';
    const cmd = atas ? 'AC023;' : 'AC003;';
    const why = type == null ? `no answer to ${FT710_TUNER_TYPE_READ}, using the built-in tuner command`
      : atas ? 'TUNER TYPE SELECT is ATAS' : `TUNER TYPE SELECT is ${({ 0: 'INT', 1: 'INT (FAST)', 2: 'EXT' })[type] || type}`;
    this.emit('log', `ATU start (FT-710): ${why}: ${cmd}`);
    this._write(cmd);
  }

  stopTune() {
    if (ELECRAFT_ATU.has(this._atuCmd)) {
      this.emit('log', 'ATU stop: an Elecraft has no tuner-off command; the tune ends by itself');
      return;
    }
    this.emit('log', 'ATU stop: AC000;');
    this._write('AC000;');
  }

  sendCwText(text, opts) {
    // Handled by rig-controller based on model.cw config
    // This is just the protocol-level send
    const live = !!(opts && opts.live);
    const clean = text.toUpperCase().replace(/[^A-Z0-9 /?.=,\-[\]_<>#%\\]/g, '');
    const cw = this._model.cw || {};
    const chunk = cw.textChunk || 24;

    if (cw.kyMode === 'km') {
      // Write keyer memory cw.kmMemory with KM, then play it with cw.kmPlay.
      // FT-710: memory 1, KY01; (W3MDT's on-air test). FTX-1: memory 5,
      // KY05; (FTX-1 CAT manual p.17-18, #384). The KM5 / KYA; default is
      // what the FTDX101D/MP and FTDX10 still use, not yet checked against
      // their CAT manuals. RigController hands this one memory's worth at a
      // time.
      const mem = cw.kmMemory != null ? cw.kmMemory : 5;
      const play = cw.kmPlay || 'KYA;';
      let frames = 0;
      for (let i = 0; i < clean.length; i += chunk) {
        const part = clean.substring(i, i + chunk);
        this.emit('log', `CW write KM frame #${++frames}: KM${mem}${part}; then ${play}`);
        this._write(`KM${mem}${part};`);
        this._write(play);
      }
    } else if (cw.text === 'ky1') {
      // Yaesu KY format: KY<P1> <text>; — no padding (spaces are transmitted as CW gaps)
      const p1 = cw.kyParam != null ? cw.kyParam : 0;
      let frames = 0;
      for (let i = 0; i < clean.length; i += 48) {
        const part = clean.substring(i, i + 48);
        this.emit('log', `CW write KY1 frame #${++frames}: KY${p1} ${part};`);
        this._write(`KY${p1} ${part};`);
      }
    } else {
      // Kenwood KY format: KY <text>;
      let frames = 0;
      for (let i = 0; i < clean.length; i += chunk) {
        // Key-as-I-type sends ONE character per frame. Padding it out to the
        // full 24-character buffer would append 23 spaces — inter-word gaps —
        // between every letter the operator types. A whole message is still
        // padded, which is the shape this path has always sent.
        const part = live
          ? clean.substring(i, i + chunk)
          : clean.substring(i, i + chunk).padEnd(chunk, ' ');
        this.emit('log', `CW write KY frame #${++frames}: KY ${part};`);
        this._write(`KY ${part};`);
      }
    }
  }

  // End a keyer-memory message the radio is playing (#582). Sent only where
  // the model's CAT manual documents a stop (model.cw.kmStop: FT-710, FTX-1).
  // The FTDX10, FTDX101, FT-991A and FT-891 manuals have none for KY, so
  // those keep TX0; alone. Returns whether a stop was sent.
  stopCwPlayback() {
    const stop = (this._model.cw || {}).kmStop;
    if (!stop) return false;
    this.emit('log', `CW stop: ${stop} ends the keyer-memory message`);
    this._write(stop);
    return true;
  }

  setCwSpeed(wpm) {
    const clamped = Math.max(4, Math.min(60, Math.round(wpm)));
    this._write(`KS${String(clamped).padStart(3, '0')};`);
  }

  // --- Extended controls ---

  setNbLevel(val) {
    const max = this._model.maxNbLevel != null ? this._model.maxNbLevel : 100;
    const level = Math.max(0, Math.min(max, Math.round(Number(val) || 0)));
    const cmd = expand(this._cmds.setNbLevel, { val: level });
    if (cmd) this._write(cmd);
  }

  setAfGain(pct) {
    const scaled = Math.max(0, Math.min(255, Math.round(pct * 2.55)));
    const cmd = expand(this._cmds.setAfGain, { val: scaled });
    if (cmd) this._write(cmd);
  }

  getAfGain() {
    if (this._cmds.getAfGain) this._write(this._cmds.getAfGain);
  }

  /**
   * Preamp. `level` is a ladder step when the model declares preampSteps
   * (0 = off/IPO), or a plain boolean on rigs with a single stage. Sending
   * only the on/off pair is what pinned KB2UXB's FT-710 at AMP1 with no way
   * to reach AMP2 (2026-08-04).
   */
  setPreamp(level) {
    const steps = normalizeSteps(this._model.preampSteps);
    // FTX-1: one preamp per front end — PA0 HF/50 (IPO/AMP1/AMP2), PA1 VHF and
    // PA2 UHF (off/on). The step lands on the band the dial is on, so a preset
    // or the Rig panel on 2 m no longer moves the HF preamp (N0KAH 2026-10-28).
    if (steps.length && Array.isArray(this._model.preampTargets) && this._model.preampTargets.length) {
      const v = resolveStep(level, steps);
      const mhz = (this._lastFreqHz || 0) / 1e6;
      const ch = mhz >= 400 ? 2 : mhz >= 100 ? 1 : 0;
      this._write(`PA${ch}${ch === 0 ? v : Math.min(1, v)};`);
      return;
    }
    if (steps.length && this._cmds.setPreampStep) {
      const v = resolveStep(level, steps);
      this._write(expand(this._cmds.setPreampStep, { val: v }));
      return;
    }
    const cmd = level ? this._cmds.setPreampOn : this._cmds.setPreampOff;
    if (cmd) this._write(cmd);
  }

  /**
   * Preamp readback, FTX-1 only (a model with preampTargets): PA P1; reads the
   * front end the dial is on, the radio answers PA P1 P2; with P2 0 IPO, 1 AMP1,
   * 2 AMP2 on HF/50 and 0 off, 1 on on VHF/UHF (Yaesu FTX-1 CAT manual rev
   * 2508-C, PA, PDF p.22). Without it the preamp was known only once POTACAT had
   * set it, so a radio already on AMP2 showed IPO (hoogskev, after #997).
   */
  getPreamp() {
    if (!Array.isArray(this._model.preampTargets) || !this._model.preampTargets.length) return;
    this._write(`PA${this._preampChannel()};`);
  }

  /** FTX-1 PA P1 for the dial: 0 HF/50, 1 VHF, 2 UHF (the setPreamp rule). */
  _preampChannel() {
    const mhz = (this._lastFreqHz || 0) / 1e6;
    return mhz >= 400 ? 2 : mhz >= 100 ? 1 : 0;
  }

  /** Attenuator — same ladder contract as setPreamp above. */
  setAttenuator(level) {
    const steps = normalizeSteps(this._model.attSteps);
    if (steps.length && this._cmds.setAttenuatorStep) {
      const v = resolveStep(level, steps);
      this._write(expand(this._cmds.setAttenuatorStep, { val: v }));
      return;
    }
    const cmd = level ? this._cmds.setAttenuatorOn : this._cmds.setAttenuatorOff;
    if (cmd) this._write(cmd);
  }

  vfoCopyAB() {
    if (this._cmds.vfoCopyAB) this._write(this._cmds.vfoCopyAB);
  }

  vfoCopyBA() {
    if (this._cmds.vfoCopyBA) this._write(this._cmds.vfoCopyBA);
  }

  // --- FTX-1-class extended controls (Yaesu raw CAT) ---
  // Only valid for Yaesu rigs whose model.caps declares the matching cap.
  // Standard Yaesu command formats; validated against the FTX-1 by K3SBP
  // 2026-05-29 (see docs/ftx1-handoff.md). Kenwood radios use rigctld
  // levels (NB/NR/MIC etc.) so these are gated on isYaesu via the cap.

  setVox(on) {
    if (!this._isYaesu()) return;
    this._write(on ? 'VX1;' : 'VX0;');
  }

  getVox() {
    if (this._cmds.getVox) this._write(this._cmds.getVox);
  }

  setVoxLevel(pct) {
    if (!this._isYaesu()) return;
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    this._write(`VG${String(v).padStart(3, '0')};`);
  }

  getVoxLevel() {
    if (this._cmds.getVoxLevel) this._write(this._cmds.getVoxLevel);
  }

  // GT0<x>; — FTX-1 / FTDX-class AGC. 0=Auto, 1=Fast, 2=Mid, 3=Slow, 4=Off.
  setAgc(mode) {
    if (!this._isYaesu()) return;
    const map = this._model.agcMap || { auto: 0, fast: 1, med: 2, mid: 2, slow: 3, off: 4 };
    const v = map[(mode || '').toLowerCase()];
    if (v == null) return;
    this._write(`GT0${v};`);
  }

  getAgc() {
    if (this._cmds.getAgc) this._write(this._cmds.getAgc);
  }

  // Speech processor on/off (Yaesu PR), distinct from level.
  setCompressor(on) {
    if (!this._isYaesu()) return;
    const cmd = on ? this._cmds.setCompOn : this._cmds.setCompOff;
    this._write(cmd || (on ? 'PR1;' : 'PR0;'));
  }

  getCompressor() {
    if (this._cmds.getComp) this._write(this._cmds.getComp);
  }

  // Speech processor level (PL on FTX-1; FTDX-class radios share this).
  setCompLevel(pct) {
    if (!this._isYaesu()) return;
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    const cmd = expand(this._cmds.setCompLevel || 'PL{val:pad3};', { val: v });
    this._write(cmd);
  }

  getCompLevel() {
    if (this._cmds.getCompLevel) this._write(this._cmds.getCompLevel);
  }

  // DSP DNR level (FTX-1 'RL' — separate from NB 'NL').
  setDnrLevel(level) {
    if (!this._isYaesu()) return;
    const max = this._model.maxDnrLevel != null ? this._model.maxDnrLevel : 15;
    const min = this._model.maxDnrLevel != null ? 0 : 1;
    const v = Math.max(min, Math.min(max, Math.round(Number(level) || 0)));
    const cmd = expand(this._cmds.setDnrLevel || 'RL0{val:pad2};', { val: v });
    this._write(cmd);
  }

  getDnrLevel() {
    if (this._cmds.getDnrLevel) this._write(this._cmds.getDnrLevel);
  }

  // Monitor split-channel format (validated against FTX-1 by KF4YHC PR #39):
  //   ML0xxx; — channel 0 carries the enable bit (xxx = 001 on / 000 off)
  //   ML1xxx; — channel 1 carries the volume level (000-100)
  // Earlier interpretation collapsed both into ML0xxx with the level
  // doubling as the enable — that mis-reads the FTX-1 spec and produces
  // a moving level setting on every toggle. Channel-1 levels are independent.
  setMonitor(on) {
    if (!this._isYaesu()) return;
    this._write(on ? 'ML0001;' : 'ML0000;');
  }

  getMonitor() {
    if (this._cmds.getMonitor) this._write(this._cmds.getMonitor);
  }

  setMonLevel(pct) {
    if (!this._isYaesu()) return;
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    this._write(`ML1${String(v).padStart(3, '0')};`);
  }

  // Mic gain (MG) — 0..100.
  setMicGain(pct) {
    if (!this._isYaesu()) return;
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    this._write(`MG${String(v).padStart(3, '0')};`);
  }

  getMicGain() {
    if (this._cmds.getMicGain) this._write(this._cmds.getMicGain);
  }

  // FTX-1 clarifier (validated against real radio by KF4YHC PR #39).
  // The FTX-1 uses ONE multiplexed CF command instead of the RT/XT/CF triple
  // that older Yaesu rigs (FT-991/FTDX10) use:
  //   CF000<rx><tx>000;   — setting mode 0 toggles RX/TX enable together
  //   CF001<sign><pad4>;  — setting mode 1 writes the shared offset
  // Both RX and TX enable are sent together because the rig's setting-mode
  // 0 reply reports both bits in one frame — toggling one preserves the
  // other's state via the codec-side _clarRx/_clarTx flags.
  //
  // Earlier RT/XT/CF{sign}{4}; sequence was tried — FTX-1 rejects it.
  setClarRx(on) {
    if (!this._isYaesu()) return;
    this._clarRx = !!on;
    this._write(`CF000${this._clarRx ? '1' : '0'}${this._clarTx ? '1' : '0'}000;`);
  }

  setClarTx(on) {
    if (!this._isYaesu()) return;
    this._clarTx = !!on;
    this._write(`CF000${this._clarRx ? '1' : '0'}${this._clarTx ? '1' : '0'}000;`);
  }

  // CF001<sign><pad4>; — sign is '+' or '-', offset 0..9999 Hz.
  setClarOffset(hz) {
    if (!this._isYaesu()) return;
    const v = Math.max(-9999, Math.min(9999, Math.round(hz || 0)));
    const sign = v < 0 ? '-' : '+';
    this._write(`CF001${sign}${String(Math.abs(v)).padStart(4, '0')};`);
  }

  // Break-in on/off (BI).
  setBreakIn(on) {
    if (!this._isYaesu()) return;
    this._write(on ? 'BI1;' : 'BI0;');
  }

  getBreakIn() {
    if (this._cmds.getBreakIn) this._write(this._cmds.getBreakIn);
  }

  // Ask the radio for its break-in delay (SD;). The reply comes back as a
  // 'breakInDelay' event in ms: the CW stuck-transmit check waits for it.
  getBreakInDelay() {
    if (!this._isYaesu()) return;
    this._write('SD;');
  }

  // Break-in delay (SD). Yaesu coded values:
  //   30ms=0001, 50ms=0002, 100ms=0003, 150ms=0004, 200ms=0005, 250ms=0006
  //   then 300..3000ms in 100ms steps mapping to 0007..0034.
  //
  // model.sdFormat 'index2': SD P1 P1, two digits, 00 = 30 ms, 01 = 50,
  // 02 = 100, 03 = 150, 04 = 200, 05 = 250, then 06-33 = 300-3000 ms in
  // 100 ms steps (FT-710 CAT reference 2306-C p.20, FTDX10 2308-F p.21,
  // FTDX101MP/D 2308-L p.21). Models without it keep the bytes above.
  setBreakInDelay(ms) {
    if (!this._isYaesu()) return;
    if (this._model.sdFormat === 'index2') {
      this._write(`SD${String(sdIndexFromMs(ms)).padStart(2, '0')};`);
      return;
    }
    const lo = [30, 50, 100, 150, 200, 250];
    let code;
    if (ms <= 30) code = 1;
    else if (ms < 300) {
      let best = 0, bestDist = Infinity;
      for (let i = 0; i < lo.length; i++) {
        const d = Math.abs(lo[i] - ms);
        if (d < bestDist) { bestDist = d; best = i + 1; }
      }
      code = best;
    } else {
      const steps = Math.max(0, Math.min(27, Math.round((ms - 300) / 100)));
      code = 7 + steps;
    }
    this._write(`SD${String(code).padStart(4, '0')};`);
  }

  // FTX-1 preamp targeting. The radio supports HF/50, VHF, UHF independently;
  // PA0/PA1/PA2 channel byte selects which front-end the command addresses.
  // PA0n; sets HF/50, PA1n; sets VHF, PA2n; sets UHF. n is 0=IPO, 1=AMP1,
  // 2=AMP2 (AMP2 only on HF/50; not yet exposed in the UI).
  setPreampTarget(target, level) {
    if (!this._isYaesu()) return;
    const chMap = { hf50: 0, vhf: 1, uhf: 2 };
    const ch = chMap[(target || '').toLowerCase()];
    if (ch == null) return;
    const maxLevel = ch === 0 ? 2 : 1;
    const v = Math.max(0, Math.min(maxLevel, Math.round(level || 0)));
    this._write(`PA${ch}${v};`);
  }

  // FTX-1 Optima HF antenna port select. Field does not declare this command.
  setAntennaPort(port) {
    if (!this._isYaesu() || !this._cmds.setAntennaPort) return;
    const val = Math.max(1, Math.min(2, Math.round(Number(port) || 1)));
    const cmd = expand(this._cmds.setAntennaPort, { val: val - 1, port: val });
    this._write(cmd);
  }

  getAntennaPort() {
    if (this._cmds.getAntennaPort) this._write(this._cmds.getAntennaPort);
  }

  // Standard RIT toggle — used independently of CLAR splits when the
  // caller treats RX clarifier as plain RIT.
  setRit(on) {
    if (!this._isYaesu()) return;
    this._write(on ? 'RT1;' : 'RT0;');
  }

  setNoiseReduction(on) {
    if (!this._isYaesu()) return;
    const cmd = on ? this._cmds.setNoiseReductionOn : this._cmds.setNoiseReductionOff;
    this._write(cmd || (on ? 'NR01;' : 'NR00;'));
  }

  setAutoNotch(on) {
    if (!this._isYaesu()) return;
    this._write(on ? 'BC01;' : 'BC00;');
  }

  getAutoNotch() {
    if (this._cmds.getAutoNotch) this._write(this._cmds.getAutoNotch);
  }

  setNrLevel(pct) {
    if (!this._isYaesu()) return;
    if (this._model.caps?.dnrLevel && !this._model.caps?.nrLevel) {
      this.setDnrLevel(pct);
      return;
    }
    // Yaesu RL: 1..15 depth scale. Map a 0..100 UI pct onto 1..15.
    const v = Math.max(1, Math.min(15, Math.round((pct / 100) * 15)));
    this._write(`RL0${String(v).padStart(2, '0')};`);
  }

  _isYaesu() {
    return this._model && this._model.brand === 'Yaesu';
  }

  sendRaw(text) {
    const cmd = text.replace(/[\r\n]/g, '').trim();
    if (!cmd) return;
    // Open a short window in which EVERY reply is logged verbatim. The parser
    // silently drops anything it doesn't recognise, so sending a command by
    // hand to find out whether a radio supports it showed the operator
    // nothing at all — which is exactly what you need when adding support for
    // a rig nobody on the project owns (K3 TX meters, jbkerkhoff 2026-08-30).
    // The poll keeps running, so a couple of freq/mode lines land in the
    // window too; that is noise worth having next to the answer.
    this._rawProbeCmd = cmd.endsWith(';') ? cmd : cmd + ';';
    this._rawProbeUntil = Date.now() + RAW_PROBE_WINDOW_MS;
    this.emit('log', `raw probe: sent ${this._rawProbeCmd} — logging replies for ${RAW_PROBE_WINDOW_MS / 1000}s`);
    this._write(this._rawProbeCmd);
    // A VFO or split command from a custom button: read the result back now
    // (a radio without auto-information never announces FR/FT itself).
    if (!this._isYaesu() && /^F[RT][01];$/.test(this._rawProbeCmd)) this._write('IF;');
  }

  /**
   * Send a command and resolve with the radio's reply to it. sendRaw() can
   * only LOG replies; a feature that must act on one (the FT-710 band scope
   * reads its span, mode and SCU-LAN10 state before it can draw an axis)
   * needs the text back. The reply is matched by prefix — a read `SS05;`
   * answers `SS0530000;`, `EX030126;` answers `EX0301261;` — so the poll's
   * own traffic cannot be mistaken for it. Still parsed normally afterwards.
   * @param {string} cmd - with or without the trailing ';'
   * @param {{prefix?: string, timeoutMs?: number}} [opts]
   * @returns {Promise<string>} the reply including its ';'
   */
  queryRaw(cmd, { prefix, timeoutMs = 1500 } = {}) {
    const c = String(cmd || '').replace(/[\r\n]/g, '').trim();
    if (!c) return Promise.reject(new Error('empty command'));
    const full = c.endsWith(';') ? c : c + ';';
    const pfx = prefix || full.slice(0, -1);
    return new Promise((resolve, reject) => {
      const q = { prefix: pfx, resolve, reject, timer: null };
      q.timer = setTimeout(() => {
        const i = this._rawQueries.indexOf(q);
        if (i !== -1) this._rawQueries.splice(i, 1);
        reject(new Error(`no reply to ${full} within ${timeoutMs} ms`));
      }, timeoutMs);
      this._rawQueries.push(q);
      this._write(full);
    });
  }

  _answerRawQuery(msg) {
    const i = this._rawQueries.findIndex((q) => msg.startsWith(q.prefix));
    if (i === -1) return false;
    const [q] = this._rawQueries.splice(i, 1);
    clearTimeout(q.timer);
    q.resolve(msg + ';');
    return true;
  }

  // --- Response parsing ---

  /**
   * Feed incoming data from transport. Parses semicolon-terminated messages.
   * Emits: 'frequency', 'mode', 'power', 'nb', 'error'
   */
  onData(chunk) {
    this._buf += chunk.toString();
    let idx;
    while ((idx = this._buf.indexOf(';')) !== -1) {
      const msg = this._buf.slice(0, idx).trim();
      this._buf = this._buf.slice(idx + 1);
      // (Not the bandscope stream: 33 lines a sweep would bury the answer.)
      if (msg && this._rawProbeUntil && Date.now() < this._rawProbeUntil && !/^DD[24]\d\d/.test(msg)) {
        this.emit('log', `raw probe (${this._rawProbeCmd}) reply: ${msg};`);
      }
      if (msg && this._rawQueries.length) this._answerRawQuery(msg);
      if (msg && !(this._rxDsp && this._rxDsp.parse(msg))) this._parseMessage(msg);
    }
    // Check for '?' error responses (no semicolon)
    while (this._buf.includes('?')) {
      const qIdx = this._buf.indexOf('?');
      const before = this._buf.slice(0, qIdx).trim();
      this._buf = this._buf.slice(qIdx + 1);
      if (this._otherSeqQuestion()) continue;
      // A radio whose firmware can't READ FW answers the CW filter poll with
      // "?" — stop asking (once, logged) rather than erroring every poll.
      if (this._fwAskedAt && Date.now() - this._fwAskedAt < 500 && !this._fwReadRefused) {
        this._fwReadRefused = true;
        this._fwAskedAt = 0;
        this.emit('log', 'filter: this radio does not answer FW; — the CW filter width is not read back');
        continue;
      }
      this.emit('error', { message: `? (command error${before ? ' for: ' + before : ''})`, raw: before });
    }
  }

  _parseMessage(msg) {
    // The TS-890S bandscope stream (DD4/DD2, lib/kenwood-scope.js, #397):
    // up to 33 lines a sweep, interleaved with the poll's replies. Handed on
    // whole and parsed nowhere else here.
    if (msg.charCodeAt(0) === 68 /* D */ && msg.charCodeAt(1) === 68 && (msg[2] === '4' || msg[2] === '2') && msg.length > 5) {
      this.emit('kenwood-scope', msg);
      return;
    }
    // "?;" right after the CW filter poll: this firmware can't read FW back.
    if (msg === '?') {
      if (this._otherSeqQuestion()) return;
      if (this._fwAskedAt && Date.now() - this._fwAskedAt < 500 && !this._fwReadRefused) {
        this._fwReadRefused = true;
        this._fwAskedAt = 0;
        this.emit('log', 'filter: this radio does not answer FW; — the CW filter width is not read back');
      }
      return;
    }
    // IF; status. The Kenwood response is 38 characters INCLUDING the ';', and
    // field-by-field that puts P10 (RX VFO: 0=A, 1=B, 2=memory) at index 30 and
    // P12 (split) at index 32:
    //
    //   idx 0  2        13    17      23 24 25 26 28 29 30 31 32 33 34 36 37
    //       IF P1(11)   P2(4) P3(6)   P4 P5 P6 P7 P8 P9 P10 P11 P12 P13 P14 P15
    //                                                     ^^^     ^^^
    //
    // These were 31 and 33 until 2026-08-05, from reading P2 as five characters
    // instead of four. Index 31 is P11 (scan status) and 33 is P13 (tone) —
    // both idle '0' on a normal radio, so the readback reported "VFO A, no
    // split" permanently. LZ3AW's TS-480: switching to B showed B's frequency
    // for about a second (the optimistic setVfo + one FB poll) and then snapped
    // back to A's, because the next IF; knocked _rxVfo back to 'A' and the poll
    // returned to FA. Yaesu's IF; layout differs — gated off.
    // Length gate is the CANONICAL frame (38 incl. ';', so 37 here after
    // onData strips it), not merely "long enough to index". Elecraft, Xiegu
    // and QRP Labs rigs also run this protocol and their emulations are
    // partial; a short or differently-packed frame must be skipped outright
    // rather than read at offsets that happen to exist. No VFO readback is a
    // recoverable disappointment — a CONFIDENTLY WRONG one is what cost
    // LZ3AW a working VFO B. The frame log below is how we learn about a
    // variant worth supporting.
    // Yaesu VS; readback (VS0 = VFO A, VS1 = VFO B) — see getVfoSplit.
    if (this._isYaesu() && /^VS[01]$/.test(msg)) {
      this._vsSeen = true;
      const vfo = msg.charAt(2) === '1' ? 'B' : 'A';
      if (!this._staleVsPending(this._pendingVfo, this._pendingVfo && this._pendingVfo.vfo === vfo)) {
        this._pendingVfo = null;
        if (vfo !== this._rxVfo) this.emit('log', `VFO: radio is on VFO ${vfo} — tunes and the dial follow it`);
        this._rxVfo = vfo;
        this.emit('vfo', vfo);
      }
      return;
    }
    if (msg.startsWith('IF') && !this._isYaesu() && msg.length >= 37 && /^\d{11}$/.test(msg.slice(2, 13))) {
      // The raw frame, once per connection. A model whose layout differs shows
      // up as a bug report we can actually read, instead of a VFO badge that
      // is quietly always wrong.
      if (!this._loggedIfFrame) {
        this._loggedIfFrame = true;
        this.emit('log', `IF; readback frame (len=${msg.length}): ${msg}`);
      }
      // Keyed: P8 only. The VFO and split fields of an IF; read while the
      // radio transmits (the TX VFO under split) are not the receive state.
      if (msg.charAt(28) === '1') {
        if (this._ifTx !== true) { this._ifTx = true; this.emit('ptt', true); }
        return;
      }
      // Listening on the other VFO for a moment (copyModeToOther): not the receive state.
      if (this._otherSeqNow()) return;
      const vfoDigit = msg.charAt(30);
      if (this._vfoSplitTraceUntil && Date.now() < this._vfoSplitTraceUntil && this._vfoSplitTraceN < 6) {
        this._vfoSplitTraceN++;
        this.emit('log', `VFO/split readback +${Date.now() - this._vfoSplitTraceAt} ms: VFO ${vfoDigit === '1' ? 'B' : vfoDigit === '0' ? 'A' : 'mem'}, split ${msg.charAt(32) === '1' ? 'on' : 'off'}, ${msg.charAt(28) === '1' ? 'TX' : 'RX'}`);
      }
      if (vfoDigit === '0' || vfoDigit === '1') {
        const vfo = vfoDigit === '1' ? 'B' : 'A';
        // A reply queued before our own VFO command still shows the old VFO:
        // skip it rather than flip the display (and the freq poll) back.
        if (!this._staleVsPending(this._pendingVfo, this._pendingVfo && this._pendingVfo.vfo === vfo)) {
          this._pendingVfo = null;
          this._rxVfo = vfo;
          this.emit('vfo', vfo);
        }
      }
      // Memory mode ('2'): leave _rxVfo as-is; freq poll keeps last VFO.
      const splitOn = msg.charAt(32) === '1';
      if (!this._staleVsPending(this._pendingSplit, this._pendingSplit && this._pendingSplit.on === splitOn)) {
        this._pendingSplit = null;
        this._splitOn = splitOn;
        this.emit('split', this._splitOn);
      }
      // P8 (idx 28): 0 = RX, 1 = TX. The radio's own word on whether it is
      // keyed — from its KY buffer, the paddle, VOX or a footswitch — none of
      // which POTACAT's own setTransmit() can see. Same field-by-field
      // layout the VFO/split indexes above were corrected to (2026-08-05).
      const txDigit = msg.charAt(28);
      if (txDigit === '0' || txDigit === '1') {
        const tx = txDigit === '1';
        if (this._ifTx !== tx) { this._ifTx = tx; if (!tx) this._smVoidPower(); this.emit('ptt', tx); }
      }
      return;
    }

    // The radio's own RX/TX VFO (FR/FT). A TS-480 on AI2 announces them the
    // moment they change, whoever changed them: POTACAT's A/B button, a custom
    // CAT button (sendRaw, which bypasses setVfo), or the front panel. Only IF;
    // was read before, and the poll asks for it rarely, so after a VFO change
    // from a custom button the poll kept reading FA and the display showed
    // VFO A for seconds (LZ3AW round 12, raw probes FR1;/FT1;). Kenwood only:
    // Yaesu uses FR/FT for other things.
    if (!this._isYaesu() && /^F[RT][01]$/.test(msg)) {
      const b = msg.charAt(2) === '1' ? 'B' : 'A';
      if (this._otherSeqFrFt(msg.charAt(1), b)) return;
      if (msg.charAt(1) === 'R') {
        this._pendingVfo = null;
        if (this._rxVfo !== b) {
          this._rxVfo = b;
          this.emit('vfo', b);
          if (this._cmds.getFreq === 'FA;') this._write(b === 'B' ? 'FB;' : 'FA;');
        }
      } else {
        this._txVfo = b;
        const split = b !== this._rxVfo;
        this._pendingSplit = null;
        if (this._splitOn !== split) {
          this._splitOn = split;
          this.emit('split', split);
          if (split && this._cmds.getFreq === 'FA;') this._write(this._rxVfo === 'B' ? 'FA;' : 'FB;');
        }
      }
      return;
    }

    // Frequency: FA followed by digits
    if (msg.startsWith('FA') && msg.length > 2) {
      const digits = msg.slice(2);
      const hz = parseInt(digits, 10);
      if (!isNaN(hz) && hz > 0) {
        // Detect FA digit count (Yaesu 8 or 9, Kenwood 11). A Yaesu answers
        // FA in the width it accepts, so a default set-frequency template
        // follows the reply: an FTDX5000 picked as another model reads its
        // dial fine and silently refuses a 9-digit FA (MM0TWX 2026-10-20).
        if (digits.length === 8 || digits.length === 9 || digits.length === 11) {
          const was = this._faDigits;
          this._faDigits = digits.length;
          const m = /^FA\{freq:pad(\d+)\};$/.exec(this._cmds.setFreq || '');
          if (this._isYaesu() && m && (digits.length === 8 || digits.length === 9) && Number(m[1]) !== digits.length
              && this._cmds.setFreq === this._defaultCmds.setFreq) {
            this._cmds.setFreq = `FA{freq:pad${digits.length}};`;
            this._defaultCmds.setFreq = this._cmds.setFreq;
            if (was !== digits.length) this.emit('log', `[CAT] The radio reports ${digits.length}-digit frequencies — sending ${digits.length}-digit FA commands`);
          }
        }
        if (this._rxVfo === 'B' && this._splitOn) {
          // Active VFO is B — this FA frame is the OTHER (TX) side.
          this.emit('frequencyOther', hz);
        } else if (this._rxVfo === 'B') {
          // On VFO B without split, VFO A is not the dial. A reply to an FA;
          // asked before the switch used to flip the display back to A
          // (LZ3AW round 12, "big delay" after A/B).
        } else {
          this._lastFreqHz = hz;
          this.emit('frequency', hz);
        }
      }
      return;
    }

    // VFO B frequency — the ACTIVE frequency when the radio is on VFO B,
    // else (split polling) the OTHER/TX side for the dual display.
    if (msg.startsWith('FB') && msg.length > 2) {
      const hz = parseInt(msg.slice(2), 10);
      if (!isNaN(hz) && hz > 0) {
        if (this._rxVfo === 'B') {
          this._lastFreqHz = hz;
          this.emit('frequency', hz);
        } else if (this._splitOn) {
          this.emit('frequencyOther', hz);
        }
      }
      return;
    }

    // Mode on a radio that reads it with OM (TS-890S, #850): OM P1 P2, P2 one
    // hex digit (Kenwood TS-890S PC Control Command Reference Guide rev1, p. 51).
    // Parsed exactly as an MD reply's value below.
    const omMode = this._model && this._model.modeCmd === 'om' && /^OM[01][0-9A-F]$/.test(msg);
    // Mode: MD followed by digits or MD0 followed by hex digit (Yaesu)
    if (msg.startsWith('MD') || omMode) {
      const payload = msg.slice(2);
      const seqQ = this._otherSeqNow();
      if (seqQ && seqQ.phase === 'on') {
        // The other VFO's mode, not the receive mode: kept (first answer) when saving, never shown.
        const v = parseInt(payload, 10);
        if (!seqQ.gotMd && /^\d$/.test(payload)) { seqQ.gotMd = true; seqQ.md = v; this._otherSeqKeep(seqQ); }
        return;
      }
      // Yaesu: MD0C (VFO selector + hex mode). Kenwood: MD2 (decimal mode)
      const mdVal = payload.length > 1
        ? parseInt(payload.slice(-1), 16)  // last char as hex
        : parseInt(payload, 10);
      const modeName = this._modeParse[mdVal];
      if (modeName) {
        this._lastRawMd = mdVal; // remember CW (3) vs CW-R (7) — both parse to 'CW'
        this._lastParsedMode = modeName;
        this.emit('mode', modeName);
      } else if (mdVal !== this._lastUnknownMd) {
        // The radio ANSWERED and we threw the answer away. Silently returning
        // here leaves _currentMode empty forever, and an empty mode reads to
        // the phone/renderer as "not a voice mode" — the PTT and HALT buttons
        // simply vanish with nothing anywhere naming the cause (KQ4DX
        // 2026-08-10: 40 min of `ignored implausible mode ""` on the mobile
        // with a healthy CAT link answering freq and S-meter every second).
        // The parse tables are deliberately conservative — seating a guessed
        // mode is worse than none — so log the raw value instead of widening
        // them blind. Deduped: this poll runs once a second.
        this._lastUnknownMd = mdVal;
        this.emit('log', `unrecognized mode reply "${msg};" (MD value ${mdVal}) — ` +
          `mode stays unknown, which hides PTT on the phone. This rig may need a ` +
          `modesParse entry in lib/rig-models.js.`);
      }
      return;
    }

    // Power: PC followed by digits. FTX-1 prefixes the value with a model
    // byte (`PC1xxx;`/`PC2xxx;`) that other Yaesu rigs don't use; when the
    // model declares `pcPrefix`, strip it before parsing. Without this,
    // FTX-1 `PC2100;` is read as 2100W instead of 100W. (KF4YHC PR #39)
    if (msg.startsWith('PC') && msg.length > 2) {
      let payload = msg.slice(2);
      if (this._pcPrefix && payload.length > 1 && payload.charAt(0) === this._pcPrefix) {
        payload = payload.slice(1);
      }
      const rawWatts = parseInt(payload, 10);
      if (!isNaN(rawWatts)) {
        const watts = this._powerReverseMap && this._powerReverseMap[String(rawWatts)] != null
          ? this._powerReverseMap[String(rawWatts)]
          : rawWatts / this._powerScale;
        this.emit('power', Number(watts.toFixed(this._powerDecimals)));
      }
      return;
    }

    // Noise blanker: NB followed by 0/1 (Kenwood) or NB0 followed by 0/1 (Yaesu)
    if (msg.startsWith('NB')) {
      const last = msg.slice(-1);
      this.emit('nb', last === '1');
      return;
    }

    // FTX-1 preamp answer PA P1 P2 (CAT manual rev 2508-C, PDF p.22). Only the
    // front end the dial is on: that is the preamp the buttons show.
    if (Array.isArray(this._model.preampTargets) && this._model.preampTargets.length && msg.startsWith('PA')) {
      const m = msg.match(/^PA([012])([012])$/);
      if (m && Number(m[1]) === this._preampChannel()) {
        const step = Number(m[2]);
        this.emit('preamp', step > 0);
        this.emit('preampStep', step);
      }
      return;
    }

    // FTX-1 noise blanker level: NL0xxx, where 000=off and 001..010=level.
    if (msg.startsWith('NL')) {
      const m = msg.match(/^NL\d?(\d{3})$/);
      if (m) {
        const level = parseInt(m[1], 10);
        if (!isNaN(level)) {
          this.emit('nbLevel', level);
          this.emit('nb', level > 0);
        }
      }
      return;
    }

    // FT-710 TUNER TYPE SELECT answer, EX030104n (#1241): only while a tune waits on it.
    if (this._ft710TuneAskedAt && msg.startsWith('EX030104')) {
      const m = /^EX030104([0-3])$/.exec(msg);
      this._ft710Tune(m ? m[1] : null);
      return;
    }

    // Elecraft KX3/KX2 OM; reply: "OM APF---TBXI0n", n = 1 KX2, 2 KX3 (rev G5 p. 21).
    if (this._atuCmd === 'elecraft-kx' && msg.startsWith('OM')) {
      const m = /0([12])$/.exec(msg);
      if (m) {
        this._elecraftKx = m[1] === '1' ? 'KX2' : 'KX3';
        if (this._elecraftTuneAskedAt && Date.now() - this._elecraftTuneAskedAt < ELECRAFT_OM_WAIT_MS) {
          this._elecraftTuneAskedAt = 0;
          clearTimeout(this._elecraftOmTimer);
          const cmd = ELECRAFT_KX_TUNE[this._elecraftKx];
          this.emit('log', `ATU start (Elecraft ${this._elecraftKx}): ${cmd}`);
          this._write(cmd);
        }
      }
      return;
    }

    // RF gain: Yaesu RG0xxx / Kenwood RGxxx, 0..rfGainMax raw (255, or 30 on
    // the FT-891). Convert to UI percent.
    if (msg.startsWith('RG')) {
      const digits = msg.replace(/^RG0?/, '');
      const raw = parseInt(digits, 10);
      if (!isNaN(raw)) this.emit('rfgain', Math.max(0, Math.min(100, Math.round(raw * 100 / this._rfGainMax))));
      return;
    }

    // AF gain: AG0xxx (0..255 raw), same scale as RG.
    if (/^AG0\d{3}$/.test(msg)) {
      const raw = parseInt(msg.slice(3), 10);
      this.emit('afgain', Math.max(0, Math.min(100, Math.round(raw / 2.55))));
      return;
    }

    // FW-slot readback (see getFilter): FWnnnn is the slot VALUE; the model's
    // table turns it into the width (a bare entry means value == width).
    if (/^FW\d{4}$/.test(msg)) {
      this._fwAskedAt = 0;
      const fam = this._fwSlotFamily();
      if (fam) {
        const value = parseInt(msg.slice(2), 10);
        for (const s of this._model.filterSlots[fam]) {
          const hz = typeof s === 'object' && s ? s.hz : s;
          const v = typeof s === 'object' && s ? (s.value != null ? s.value : s.hz) : s;
          if (v === value) { this.emit('passband', hz); break; }
        }
      }
      return;
    }

    // DSP slope readback: SLnn / SHnn, two-digit indexes into the model's
    // tables. Both known = one passband width, the radio's own number.
    // Kenwood only — the Yaesu setFilter reply is SH01nn, a different thing.
    // A model whose SH/SL carry a type digit first (TS-890: SH0018, SL010)
    // declares slopeFilters.cmd.p1; it is stripped before the index.
    if (!this._isYaesu() && /^S[HL]\d{2,4}$/.test(msg) && this._model.slopeFilters) {
      const sf = this._model.slopeFilters;
      const which = msg[1];
      let digits = msg.slice(2);
      if (sf.cmd && sf.cmd.p1) digits = digits.slice(1);
      const idx = parseInt(digits, 10);
      const wfam = this._widthFamily();
      if (wfam) {
        // SL is the width here; SH (the TS-590's SSB-DATA shift) is not a width.
        const list = sf.widths[wfam];
        if (which === 'L' && idx < list.length) {
          this._slopeWidthHz[wfam] = list[idx];
          this.emit('passband', list[idx]);
        }
        return;
      }
      const fam = this._slopeFamily();
      if (fam) {
        const tables = this._slopeTables(fam);
        const table = which === 'H' ? tables.high : tables.low;
        if (idx < table.length) {
          (which === 'H' ? this._slopeHighHz : this._slopeLowHz)[fam] = table[idx];
          const lo = this._slopeLowHz[fam], hi = this._slopeHighHz[fam];
          if (lo != null && hi != null) this.emit('passband', hi - lo);
        }
      }
      return;
    }

    // S-meter: SM followed by digits (Kenwood: SM0005, Yaesu: SM0128).
    // Rescaled to the S9=120 wire scale when the model declares a native
    // range (see constructor) — consumers assume S = val*9/120.
    if (msg.startsWith('SM')) {
      const digits = msg.replace(/^SM0?/, '');
      let val = parseInt(digits, 10) || 0;
      // A power query the radio never answered (a TS-480 mutes CAT while it
      // transmits) must not turn a LATER S-meter reply into watts. The flag
      // is cleared on unkey, but CW sent from the radio's own keyer never
      // passes through setTransmit(false) — so after a CW over the first
      // S5 reading came out as "25 W" (LZ3AW round 6). Only a reply within
      // SM_POWER_REPLY_MS of the query is the power reading.
      // Which question this reply answers (see _smAsk). An unasked reply (a
      // custom CAT button, a radio that volunteers it) reads as the S-meter
      // on receive and as nothing while the radio says it is transmitting.
      const asked = this._smTake();
      if (this._txHintKnown) {
        // By state (see setTxHint): keyed = the power bar, receiving = the
        // S-meter, and nothing from the moments around a key edge.
        if (Date.now() < (this._smSettleUntil || 0)) return;
        const keyed = this._txHint || this._ifTx;
        if (keyed && !this._smTxPowerFull) return;
        if (!keyed) {
          if (this._smRxCal) val = Math.max(0, Math.min(255, Math.round(calLookup(val, this._smRxCal))));
          else if (this._smS9) val = Math.round(val * 120 / this._smS9);
          this.emit('smeter', val);
          return;
        }
      } else if (asked === 'void') return;
      if ((this._txHintKnown && (this._txHint || this._ifTx)) || asked === 'power' || (asked == null && this._ifTx && this._smTxPowerFull)) {
        // This is the answer to getPowerMeter(): the TX power bar, not an S
        // reading. Same watts contract as the rigctld path (fraction of the
        // rig's rated output) so both paths feed the same meters.
        const cal = this._smTxPowerCal;
        const watts = cal
          ? smPowerFromCal(val, cal, this._maxPower)
          : Math.max(0, Math.round(val / this._smTxPowerFull * this._maxPower));
        // hamlib's raw / full is linear; the radio's own bar is not (a TS-480
        // at 100 W read 70 W). A model with measured points uses them. Each new
        // raw reading is logged so an owner of another model can send
        // raw-at-known-power pairs for its own table.
        if (val !== this._smLastRawLogged) {
          this._smLastRawLogged = val;
          this.emit('log', `power meter raw SM=${val} of ${this._smTxPowerFull} -> ${watts} W (${cal ? 'calibrated' : 'linear scale'})`);
        }
        this.emit('powerMeter', watts);
        return;
      }
      // While the radio itself says it is transmitting, an SM reply is the
      // power bar whatever was asked; showing it as S9+30 is a lie.
      if (this._ifTx) return;
      if (this._smRxCal) val = Math.max(0, Math.min(255, Math.round(calLookup(val, this._smRxCal))));
      else if (this._smS9) val = Math.round(val * 120 / this._smS9);
      this.emit('smeter', val);
      return;
    }

    // SWR/ALC meter — per-brand/per-model channel numbers (set in constructor).
    // Take only the first 3 digits after the channel byte; some rigs (notably
    // the FTX-1) append additional fields to a meter reply that aren't part of
    // the metered value. (KF4YHC PR #39)
    // Rescaled like SM: consumers assume SWR ratio = 1 + raw/60 (so native
    // full-scale maps to ~3:1) and ALC = raw/255.
    if (msg.startsWith('RM')) {
      const rmType = parseInt(msg.charAt(2), 10);
      // 3-digit clamp is Yaesu-only (see constructor) — Kenwood is 4-digit.
      const payload = (this._rmYaesuClamp && msg.length >= 6) ? msg.slice(3, 6) : msg.slice(3);
      const rmVal = parseInt(payload, 10) || 0;
      if (this._rmPo != null && rmType === this._rmPo) {
        // Forward power, RM P1 P2P2P2 P3P3P3 with P2 0-255 (Yaesu FT-710 CAT
        // reference rev 2306-C p. 20, FTDX10 rev 2308-F p. 21; the FTDX101
        // rev 2308-L p. 21 calls P2 the left meter and P3 the right, and P2
        // is the reading). Same watts contract as the SM power bar.
        const pct = this._rmPoCal ? calLookup(rmVal, this._rmPoCal) : rmVal * 100 / 255;
        const watts = Math.max(0, Math.min(this._maxPower, Math.round(pct * this._maxPower / 100)));
        if (rmVal !== this._rmLastPoLogged) {
          this._rmLastPoLogged = rmVal;
          this.emit('log', `power meter raw RM${rmType}=${rmVal} of 255 -> ${watts} W (${this._rmPoCal ? 'calibrated' : 'linear scale'})`);
        }
        this.emit('powerMeter', watts);
      } else if (rmType === this._rmSwr) {
        // A measured table wins; the linear 0..full = 1..3:1 default is a guess.
        // Wire contract: ratio = 1 + wire/60, capped to the 0-255 meter range.
        const wire = Math.max(this._swrTxFloor, this._rmSwrCal
          ? Math.max(0, Math.min(255, Math.round((calLookup(rmVal, this._rmSwrCal) - 1) * 60)))
          : (this._rmFull ? Math.round(rmVal * 120 / this._rmFull) : rmVal));
        // Raw reading next to what POTACAT shows, once per new value: the
        // same raw-at-known-load pairs that calibrated the TS-480 wattmeter
        // (LZ3AW) can calibrate SWR against a dummy load and known mismatches.
        if ((this._rmFull || this._rmSwrCal) && rmVal !== this._rmLastSwrLogged) {
          this._rmLastSwrLogged = rmVal;
          this.emit('log', `SWR meter raw RM${rmType}=${rmVal}${this._rmFull ? ` of ${this._rmFull}` : ''} -> ${(1 + wire / 60).toFixed(1)}:1 (${this._rmSwrCal ? 'calibrated' : 'linear scale'})`);
        }
        this.emit('swr', wire);
      } else if (rmType === this._rmAlc) {
        const wire = this._rmFull ? Math.round(rmVal * 255 / this._rmFull) : rmVal;
        if (this._rmFull && rmVal !== this._rmLastAlcLogged) {
          this._rmLastAlcLogged = rmVal;
          this.emit('log', `ALC meter raw RM${rmType}=${rmVal} of ${this._rmFull} -> ${Math.round(wire * 100 / 255)}% of the bar (linear scale)`);
        }
        this.emit('alc', wire);
      }
      return;
    }

    // Physical PTT polling — Yaesu `TX;` returns `TX<0|1|2>;` where >0 means
    // the radio is transmitting. Catches external-key / mic-PTT / footswitch
    // transmits the host didn't initiate. (KF4YHC PR #39)
    if (msg.startsWith('TX') && msg.length > 2) {
      const state = parseInt(msg.slice(2), 10);
      if (!isNaN(state)) {
        if (state === 0) this._smVoidPower(); // see setTransmit()
        this.emit('ptt', state > 0, state); // the raw TX1/TX2 for the CW stuck check's log
      }
      return;
    }

    // FTX-1 clarifier response (KF4YHC PR #39).
    //   CF000<rx><tx>000;  — setting-mode 0 reply, both enable bits
    //   CF001<sign><pad4>; — setting-mode 1 reply, signed offset
    if (msg.startsWith('CF') && msg.length > 4) {
      const setMode = msg.charAt(4);
      if (setMode === '0' && msg.length >= 10) {
        this._clarRx = msg.charAt(5) === '1';
        this._clarTx = msg.charAt(6) === '1';
        this.emit('rit', this._clarRx);
        this.emit('txClar', this._clarTx);
        return;
      }
      if (setMode === '1' && msg.length >= 10) {
        const sign = msg.charAt(5);
        const raw = parseInt(msg.slice(6), 10);
        if (!isNaN(raw)) this.emit('clarFreq', sign === '-' ? -raw : raw);
        return;
      }
    }

    if (this._cmds.getAntennaPort && /^EX030704[01]$/.test(msg)) {
      this.emit('antennaPort', parseInt(msg.slice(-1), 10) + 1);
      return;
    }

    // FTX-1 DNR level: RL0xx, where 00=off and 01..10=level.
    if (msg.startsWith('RL')) {
      const m = msg.match(/^RL\d?(\d{2})$/);
      if (m) {
        const level = parseInt(m[1], 10);
        if (!isNaN(level)) {
          this.emit('dnrLevel', level);
          this.emit('nrLevel', level);
          this.emit('nr', level > 0);
        }
      }
      return;
    }

    // Speech processor state and level.
    if (msg.startsWith('PR')) {
      const raw = parseInt(msg.slice(2), 10);
      if (!isNaN(raw)) {
        this.emit('comp', raw > 0);
      }
      return;
    }

    if (msg.startsWith('PL')) {
      const level = parseInt(msg.slice(2), 10);
      if (!isNaN(level)) {
        const clamped = Math.max(0, Math.min(100, level));
        this.emit('compLevel', clamped);
      }
      return;
    }

    // AGC: reverse through the active model map so FTX-1 Auto/Off do not swap.
    if (msg.startsWith('GT')) {
      const raw = parseInt(msg.slice(-1), 10);
      const map = this._model.agcMap || { auto: 0, fast: 1, med: 2, mid: 2, slow: 3, off: 4 };
      const preferred = ['off', 'auto', 'fast', 'med', 'slow'];
      const mode = preferred.find((key) => map[key] === raw);
      if (mode) this.emit('agc', mode === 'mid' ? 'med' : mode);
      return;
    }

    // Yaesu DNF/ANF button state. FTX-1 labels this DNF on the radio.
    if (msg.startsWith('BC')) {
      const last = msg.slice(-1);
      this.emit('anf', last === '1');
      return;
    }

    if (msg.startsWith('VX')) {
      const last = msg.slice(-1);
      this.emit('vox', last === '1');
      return;
    }

    if (msg.startsWith('VG')) {
      const level = parseInt(msg.slice(2), 10);
      if (!isNaN(level)) this.emit('voxLevel', Math.max(0, Math.min(100, level)));
      return;
    }

    if (msg.startsWith('MG')) {
      const level = parseInt(msg.slice(2), 10);
      if (!isNaN(level)) this.emit('micGain', Math.max(0, Math.min(100, level)));
      return;
    }

    if (msg.startsWith('ML')) {
      const channel = msg.charAt(2);
      const level = parseInt(msg.slice(3), 10);
      if (!isNaN(level)) {
        if (channel === '0') this.emit('mon', level > 0);
        else if (channel === '1') this.emit('monLevel', Math.max(0, Math.min(100, level)));
      }
      return;
    }

    if (msg.startsWith('BI')) {
      const last = msg.slice(-1);
      this.emit('breakIn', last === '1');
      return;
    }

    // Break-in delay (Yaesu SD). Coded 0001-0034 (30 ms .. 3000 ms, see
    // setBreakInDelay); a reply of 35 or more is read as plain milliseconds.
    // 30-34 could be either: the longer reading is taken, so a check that
    // waits on it never comes early.
    if (this._isYaesu() && this._model.sdFormat === 'index2' && /^SD\d{2}$/.test(msg)) {
      const ms = sdMsFromIndex(parseInt(msg.slice(2), 10));
      if (ms != null) this.emit('breakInDelay', ms);
      return;
    }
    if (this._isYaesu() && /^SD\d{2,4}$/.test(msg)) {
      const v = parseInt(msg.slice(2), 10);
      const lo = [30, 50, 100, 150, 200, 250];
      let ms = null;
      if (v >= 1 && v <= 6) ms = lo[v - 1];
      else if (v >= 7 && v <= 34) ms = 300 + (v - 7) * 100;
      else if (v >= 35 && v <= 3000) ms = v;
      if (ms != null) this.emit('breakInDelay', ms);
      return;
    }

    // Data mode: DA followed by 0/1
    if (msg.startsWith('DA')) {
      const seqQ = this._otherSeqNow();
      if (seqQ && seqQ.phase === 'on') {
        if (seqQ.readDa && !seqQ.gotDa) { seqQ.gotDa = true; seqQ.data = msg.slice(-1) === '1'; this._otherSeqKeep(seqQ); }
        return;
      }
      this._dataOn = msg.slice(-1) === '1';
      this._dataReportAt = Date.now(); // the SSB-over-DATA key-down waits for this (main pttModeReport)
      this.emit('da', this._dataOn);
      return;
    }
  }

  /** Get the detected/configured FA digit count */
  get faDigits() { return this._faDigits; }

  /** Get the last parsed mode name */
  get lastMode() { return this._lastParsedMode; }

  /** Set last parsed mode (for external sync) */
  set lastMode(m) { this._lastParsedMode = m; }

  /** Return the resolved command table for the Table tab UI */
  getCommandTable() {
    const c = this._cmds;
    const LABELS = {
      getFreq: 'Get Frequency', setFreq: 'Set Frequency',
      getMode: 'Get Mode', setMode: 'Set Mode',
      setTransmitOn: 'PTT On', setTransmitOff: 'PTT Off',
      setNbOn: 'NB On', setNbOff: 'NB Off', getNb: 'Get NB',
      getSmeter: 'S-Meter', setRfGain: 'RF Gain',
      getPower: 'Get Power', setPower: 'TX Power',
      setFilter: 'Filter Width',
      setVfoA: 'VFO A', setVfoB: 'VFO B', swapVfo: 'VFO Swap',
      setSplit: 'Split On', setSplitOff: 'Split Off', getSplit: 'Get Split', setDa: 'Data Mode',
      setPowerOn: 'Power On', setPowerOff: 'Power Off',
      setNbLevel: 'NB Level', setAfGain: 'AF Gain',
      setPreampOn: 'Preamp On', setPreampOff: 'Preamp Off',
      setAttenuatorOn: 'Atten On', setAttenuatorOff: 'Atten Off',
      vfoCopyAB: 'VFO Copy A->B', vfoCopyBA: 'VFO Copy B->A',
    };
    const entries = [];
    const d = this._defaultCmds;
    for (const [key, label] of Object.entries(LABELS)) {
      if (c[key]) entries.push({ key, label, value: c[key], defaultValue: d[key] || c[key] });
    }
    // ATU sequence
    const atuSeq = ATU_SEQUENCES[this._atuCmd];
    if (atuSeq) {
      const atuStr = atuSeq.map(s => s.cmd).join(' -> ');
      entries.push({ key: 'atuTune', label: 'ATU Tune', value: atuStr, defaultValue: atuStr });
    }
    // ATU on / off (the toggle, distinct from a tune cycle). Shown where a
    // command is known; "Split Off" and these two were missing from the
    // table, which is how a user could only report them as "null" (Artemis,
    // FT-991A, 2026-10-04). Overridable like any other row.
    const atuOn = this._atuOnCmd(), atuOff = this._atuOffCmd();
    if (atuOn) entries.push({ key: 'setAtuOn', label: 'ATU On', value: atuOn, defaultValue: d.setAtuOn || atuOn });
    if (atuOff) entries.push({ key: 'setAtuOff', label: 'ATU Off (bypass)', value: atuOff, defaultValue: d.setAtuOff || atuOff });
    return entries;
  }

  /** Apply user command overrides from settings */
  applyOverrides(overrides) {
    if (!overrides || typeof overrides !== 'object') return;
    for (const [key, value] of Object.entries(overrides)) {
      // setAtuOn/setAtuOff are not in the defaults table (they are derived
      // from the ATU variant) but are honoured as overrides all the same.
      if (typeof value === 'string' && value && (key in this._cmds || key === 'setAtuOn' || key === 'setAtuOff')) {
        this._cmds[key] = value;
      }
    }
  }
}

module.exports = { smPowerFromCal, calLookup, sLabelToWire, KenwoodCodec, expand, ssbSideband, yaesuBwToIndex, YAESU_SSB_BW, YAESU_CW_BW };
