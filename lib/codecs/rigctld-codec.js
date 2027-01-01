'use strict';
/**
 * RigctldCodec — hamlib rigctld text protocol encoder/decoder.
 * Supports standard rigctld commands and Yaesu raw passthrough.
 *
 * When the rig model is Yaesu brand, commands that hamlib backends handle
 * poorly (NB, RF gain, TX power, ATU) are sent as raw Kenwood commands
 * via the 'w' passthrough. This replaces the old _yaesuRaw flag.
 */
const { wholeOrTenth } = require('../rig-full-power');
const MemoryRecall = require('../memory-recall');
const { EventEmitter } = require('events');
const { normalizeSteps, resolveStep, stepsFromDbList } = require('../rig-gain-steps');
const { rigctldRawArg, rigctldPassthrough } = require('../raw-cat-command');

// LSB below 10 MHz, USB from 10 MHz and on 60 m: the one rule (lib/ssb-sideband.js).
const { ssbSideband } = require('../ssb-sideband');
// CW or CWR: the one rule, with the rig's setting (#753).
const CwSideband = require('../cw-sideband');

// Map POTACAT mode names to rigctld mode tokens
const RIGCTLD_MODES = {
  'CW': 'CW', 'USB': 'USB', 'LSB': 'LSB', 'FM': 'FM', 'AM': 'AM', 'WFM': 'WFM',
  'DIGU': 'PKTUSB', 'DIGL': 'PKTLSB', 'PKTUSB': 'PKTUSB', 'PKTLSB': 'PKTLSB',
  // FM / AM with the radio's DATA flag (#259: DIGFM had no token, so a
  // packet key-down sent no mode command and waited for DATA forever).
  'DIGFM': 'PKTFM', 'DIGAM': 'PKTAM', 'PKTFM': 'PKTFM', 'PKTAM': 'PKTAM',
  'FT8': 'PKTUSB', 'FT4': 'PKTUSB', 'FT2': 'PKTUSB', 'MSK144': 'PKTUSB',
  'RTTY': 'RTTY',
};

// A mode change into these sends DIGITAL_DEFAULT_PB (see setMode).
const DIGITAL_PB_TOKENS = new Set(['PKTUSB', 'PKTLSB']);
const DIGITAL_DEFAULT_PB = 3000;
// A data token's voice form, for a backend that lists no data mode (#1195).
const DATA_TO_VOICE = { PKTUSB: 'USB', PKTLSB: 'LSB', PKTFM: 'FM', PKTAM: 'AM' };

// CI-V 06 (set mode) bytes for a Hamlib token, sent through `w` before M for a
// model with civModeAddr. No model in the catalog has one: the G90, which #920
// added it for, NGs this frame on real hardware and sets its mode with M
// (#916). Kept, with the drop guard below, so a model that needs it later
// cannot loop the link. Standard Icom CI-V mode codes; the data modes send the
// base sideband and Hamlib's M right after sets the DATA flag. Tokens with no
// entry get no raw frame.
// A link that closes this soon after a raw CI-V mode frame was closed by it.
const CIV_MODE_DROP_MS = 1500;
const CIV_SET_MODE_BYTE = { LSB: 0x00, USB: 0x01, AM: 0x02, CW: 0x03, FM: 0x05, CWR: 0x07, PKTLSB: 0x00, PKTUSB: 0x01 };

/** The `w` line that sets `token` with CI-V 06 at `addr` (controller E0), or null. */
function civSetModeLine(token, addr) {
  const mb = CIV_SET_MODE_BYTE[String(token || '').toUpperCase()];
  if (mb == null || !Number.isInteger(addr)) return null;
  const hex = [0xFE, 0xFE, addr, 0xE0, 0x06, mb, 0xFD].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  return `w ${rigctldRawArg(hex)}\n`;
}

// hamlib RPRT code → human meaning. Codes are the negated values of the
// RIG_E* errno constants in include/hamlib/rig.h. Surfacing these as text
// turns "rigctld error: RPRT -20" (which means nothing to a user) into
// "Radio reports it's powered off" (which tells them what to do).
const RPRT_MEANINGS = {
  0: 'OK',
  '-1': 'Invalid argument',
  '-2': 'Configuration error',
  '-3': 'Out of memory',
  '-4': 'Function not implemented',
  '-5': 'Communication timed out — radio not responding (check cable / baud rate / power)',
  '-6': 'I/O error on serial port',
  '-7': 'Internal hamlib error',
  '-8': 'Protocol error — radio reply did not match expected format (wrong rig model?)',
  '-9': 'Command rejected by the radio',
  '-10': 'Reply truncated',
  '-11': 'Function not available on this radio',
  '-12': 'VFO not targetable',
  '-13': 'Bus error',
  '-14': 'Bus is busy',
  '-15': 'Bad argument value',
  '-16': 'VFO error',
  '-17': 'Argument out of range',
  '-18': 'Function deprecated',
  '-19': 'Security restriction',
  '-20': 'Radio reports it is powered off — turn the radio on (or use POTACAT Rig → Power On) and try again',
  '-21': 'Limit exceeded',
  '-22': 'Access denied',
};

function rprtMessage(line) {
  // line is e.g. "RPRT -20" or "RPRT 0"
  const m = (line || '').match(/RPRT\s+(-?\d+)/);
  if (!m) return null;
  return RPRT_MEANINGS[m[1]] || null;
}

// Command → the expectation it will satisfy. rigctld answers strictly in the
// order it received commands, and a query answers with RPRT only when it
// FAILS — so the queue of what we sent is the only way to know which pending
// read an incoming "RPRT -11" is cancelling. Anything not listed (setters,
// dump_caps) is tracked as 'other': it still consumes a slot in the queue, it
// just clears no read expectation. `T` (set_ptt) has its own kind so the
// "this server cannot key" verdict can only ever be reached by a reply that
// was sent in answer to a `T`. A raw `w` is 'raw': rigctld prints the
// radio's reply text and no RPRT when it succeeds, and RPRT only when it
// fails, so an RPRT 0 is never its answer (see the RPRT branch of _parseLine).
const RIGCTLD_QUERY_KINDS = { f: 'freq', m: 'mode', t: 'ptt', v: 'vfo', s: 'split', i: 'freqOther', '+\\power2mW': 'power2mw', T: 'pttset', w: 'raw', b: 'morse' };
// `b` (send_morse) is 'morse' so an RPRT -11 to it says the backend has no CW
// text (Xiegu X5105, #383) instead of passing as one more anonymous error.
const RIGCTLD_LEVEL_KINDS = {
  STRENGTH: 'smeter', SWR: 'swr', ALC: 'alc', RF: 'rfgain', RFPOWER: 'rfpower',
  PREAMP: 'preamp', ATT: 'att', AGC: 'agc', NR: 'nrlevel', VOXGAIN: 'voxlevel',
  RFPOWER_METER: 'pwrmeter',
  MONITOR_GAIN: 'monlevel', MICGAIN: 'micgain', COMP: 'complevel',
};
const RIGCTLD_FUNC_KINDS = { NB: 'nb', NR: 'nr', COMP: 'comp', VOX: 'vox', ANF: 'anf', TUNER: 'tuner', MON: 'mon', RIT: 'rit' };
// hamlib AGC levels vs app mode strings. wfview's IC-7300 mapping is
// 0/1/2/3 = OFF/FAST/MID/SLOW (GoNoGoTest verified the value range);
// hamlib proper also defines 5=MEDIUM and 6=AUTO — both tolerated on read.
// READ side. POTACAT's canonical AGC vocabulary is off/fast/med/slow (the
// allow-list in main's set-agc, and what every client renders); hamlib's own
// name for the middle step is MEDIUM. Emitting 'mid' meant the mobile client
// cleared its AGC highlight instead of lighting MED — while WRITING 'med'
// worked, because _FROM_MODE below accepts both. That asymmetry is the bug:
// we accepted their word and answered in ours. kenwood-codec.js already
// normalizes the same token on emit; this is the rigctld half.
// (GoNoGoTest, IC-7300 via wfview, #82 v1.10.14 retest.)
// Preamp/ATT "on" when dump_caps names no ladder: the values to try, in order.
// hamlib backends want dB (icom.c: preamp 10/20, ATT 6/12/18/20); wfview's
// IC-7300 server wants its own step numbers for preamp (1 = P.AMP1, 2 =
// P.AMP2) and 20 for ATT, and RPRT-rejects the rest (GoNoGoTest, #82). A
// rejected value moves on to the next; the value the rig accepts — or
// reports back on its own — is kept.
const GAIN_ON_FALLBACKS = { PREAMP: [10, 1, 20, 2], ATT: [12, 20, 6, 10, 18] };

const RIGCTLD_AGC_TO_MODE = { 0: 'off', 1: 'fast', 2: 'med', 3: 'slow', 4: 'fast', 5: 'med', 6: 'auto' };
const RIGCTLD_AGC_FROM_MODE = { off: 0, fast: 1, mid: 2, med: 2, slow: 3, auto: 6 };

// Numeric-reply shape acceptors, per query kind. rigctld answers strictly in
// COMMAND ORDER, so the oldest outstanding query whose acceptor matches a
// numeric line is the one it answers (#81: fixed-priority expect flags let
// NB steal SPLIT's 0/1 whenever both were in flight — wfview/IC-7300,
// GoNoGoTest). The acceptor only prunes IMPOSSIBLE pairings, so a lost
// reply degrades to a missed reading instead of a wrong one (the AB9AI
// desync tolerance, kept).
const _BARE01 = (v, line) => /^[01]$/.test(line);
const _FLOAT01 = (v, line) => /^\d+(\.\d+)?$/.test(line) && v >= 0 && v <= 1;
const RIGCTLD_ACCEPTORS = {
  ptt: _BARE01, nb: _BARE01, split: _BARE01,
  nr: _BARE01, comp: _BARE01, vox: _BARE01, anf: _BARE01, tuner: _BARE01,
  mon: _BARE01, rit: _BARE01,
  smeter: (v) => v >= -200 && v <= 100,
  swr: (v) => v >= 0.5 && v <= 100,
  alc: (v) => v >= -0.01 && v <= 1.5,
  pwrmeter: _FLOAT01,
  agc: (v, line) => /^\d$/.test(line) && v >= 0 && v <= 6,
  nrlevel: _FLOAT01, voxlevel: _FLOAT01, monlevel: _FLOAT01,
  micgain: _FLOAT01, complevel: _FLOAT01,
  // hamlib prints float levels with %g — "0.498039" mid-scale but BARE "0"
  // at zero and BARE "1" at full scale (verified against rigctld 4.7.0;
  // wfview always prints decimals, which is what round 3 was validated
  // against and how requiring a '.' here looked safe). A '.'-requiring
  // acceptor rejects its own boundary replies, and the orphaned "0"/"1"
  // then cascades into the next 0/1-shaped kind — K6RBJ's IC-7100 showed
  // NB/preamp pinned ON by exactly this. Queue ORDER is the disambiguator
  // (rigctld answers strictly in command order); acceptors only prune
  // impossible pairings, so 0/1 overlap with the toggle kinds is fine.
  rfgain: _FLOAT01, rfpower: _FLOAT01,
  // Preamp/ATT replies are integer dB ("0", "10", "20").
  preamp: (v, line) => /^\d+$/.test(line) && v >= 0 && v <= 40,
  att: (v, line) => /^\d+$/.test(line) && v >= 0 && v <= 60,
  freq: (v, line) => /^\d+(\.\d+)?$/.test(line) && v > 100000,
};
// Outstanding queries older than this are evicted before attribution — a
// backend that silently drops a reply must not poison the queue forever.
const RIGCTLD_PENDING_TTL_MS = 3000;
// Extended-state readback kinds (#82) — latched off per-connection when the
// backend RPRT-rejects them, so unsupported levels don't burn poll traffic.
const RIGCTLD_EXT_KINDS = new Set(['rfgain', 'rfpower', 'pwrmeter', 'preamp', 'att', 'nr', 'comp', 'vox', 'anf', 'tuner',
  'agc', 'nrlevel', 'voxlevel', 'monlevel', 'micgain', 'complevel', 'mon', 'rit']);
// The cap is a LEAK GUARD, not a working bound — staleness is the TTL's
// job. It must exceed the worst-case in-flight window: an ext poll cycle
// writes ~24 commands back-to-back before the first reply returns, plus
// user commands can interleave. The old value (12, from an "at most ~8
// commands" era) evicted the first half of every ext cycle's entries at
// WRITE time, so replies arrived to a queue missing their owners and the
// whole cycle misattributed — K6RBJ's IC-7100 read NB's "1" as PREAMP,
// dropped the real preamp reply on the floor, and pinned both controls ON
// against every off-command (2026-08-28).
const RIGCTLD_PENDING_MAX = 48;

// Tokens hamlib returns that share the mode branch's shape but are never modes
// (VFO names from `v`/`s`, memory/current-VFO markers). A blocklist rather than
// a mode whitelist on purpose: rig mode vocabularies are open-ended across
// backends (PKTUSB, DATA-U, FREEDV-*, vendor names), so a whitelist would
// eventually refuse a legitimate mode — a worse failure than the one it guards.
const RIGCTLD_NEVER_MODES = /^(VFO[AB]?|MEM|MAIN|SUB|CURRVFO)$/i;

// Hamlib models whose RFPOWER get/set runs kenwood_get_power_minmax, which
// WRITES PC000 then PC255 to learn the range and "restores" PC000: the first
// `l RFPOWER` after connect left the radio at minimum power (physicsdaqguy
// TS-590SG and djrev TS-2000 both read exactly 5 W; reproduced against bundled
// Hamlib 4.7.2 with a simulated radio). The set path re-runs the probe after
// every mode change. These rigs read and set power with the radio's own PC
// command through `w` instead, in watts, and Hamlib's level is never asked.
// Measured per model against the simulator: TS-2000, TS-590S/SG, PT-8000A,
// SDRUno, FX4, SDR Console probe; TS-480/TS-890S/TS-570/TS-870 only read PC;
// Elecraft (own PC format), Flex/Thetis (ZZPC), QRP Labs and Lab599 never
// touch it. TS-990S shares the TS-590 code path. The FX4's PC scale (watts,
// or a percentage of its own maximum) is NOT verified on a radio: it is taken
// as watts like the Kenwoods until an owner reports otherwise.
const KENWOOD_PC_PROBE_RIGIDS = new Set([2014, 2031, 2037, 2039, 2046, 2051, 2053, 2056]);

/** Does this rigctld connection read/set power with raw PC (see above)? */
function kenwoodRawPower(model, hamlibRigId) {
  if (model && model.brand === 'Kenwood') return true;
  return KENWOOD_PC_PROBE_RIGIDS.has(Number(hamlibRigId));
}

function rigctldPendingKind(line) {
  const parts = String(line || '').trim().split(/\s+/);
  const verb = parts[0];
  if (!verb) return null;
  if (verb === 'l') return RIGCTLD_LEVEL_KINDS[parts[1]] || 'other';
  if (verb === 'u') return RIGCTLD_FUNC_KINDS[parts[1]] || 'other';
  return RIGCTLD_QUERY_KINDS[verb] || 'other';
}

// ATU sequences for Yaesu raw passthrough
// Different Yaesu generations interpret the AC command differently — there's
// no one-size code. If a model's selected variant doesn't work, the user can
// trial-and-error via Settings > Rig > Custom Command and report back so we
// can add the right preset here.
const ATU_SEQUENCES = {
  'ft891': [{ cmd: 'w AC001;\n', delay: 0 }, { cmd: 'w AC002;\n', delay: 300 }],
  'ac002': [{ cmd: 'w AC002;\n', delay: 0 }],
  'ac003': [{ cmd: 'w AC003;\n', delay: 0 }], // FT-710 Tuner Activate — tunes from off or on (baumertjohn #55)
  'ac103': [{ cmd: 'w AC103;\n', delay: 0 }], // FTX-1 Optima (W9JL) — P1=1, P3=3
  'standard': [{ cmd: 'w AC011;\n', delay: 0 }],
  'ac111': [{ cmd: 'w AC111;\n', delay: 0 }], // TS-590S/SG (B5A-0316-00 p. 3); a Kenwood on rigctld tunes with U TUNER, so this only keeps the tables in sync
};

// hamlib mode tokens that differ only by sideband share a passband family:
// switching between them keeps the operator's filter width.
function passbandFamily(token) {
  const t = String(token || '').toUpperCase();
  if (t === 'USB' || t === 'LSB') return 'SSB';
  if (t === 'CW' || t === 'CWR') return 'CW';
  if (t === 'RTTY' || t === 'RTTYR') return 'RTTY';
  if (t === 'PKTUSB' || t === 'PKTLSB') return 'PKTSSB';
  return t;
}

class RigctldCodec extends EventEmitter {
  /**
   * @param {object} model — rig model entry
   * @param {function} writeFn — writes string to transport
   */
  constructor(model, writeFn, opts = {}) {
    super();
    this._model = model;
    this._hamlibRigId = Number(opts.hamlibRigId) || 0;
    this._kenwoodPc = kenwoodRawPower(model, this._hamlibRigId);
    this._pcReadAt = 0;
    // Every write is recorded so an RPRT can be blamed on the command it
    // actually answers (see _pending / _notePending). Raw `w` writes included:
    // they used to be left out because a successful raw set prints nothing,
    // but a REJECTED one prints an RPRT, and with no entry of its own that
    // RPRT was shifted onto the next command in line — a `T 1` — and read as
    // "this server cannot key the radio" (N5XHI's FT-857, #128).
    this._pending = [];
    // Write order, for the poll pacer (unansweredWrites, #1285): rigctld
    // answers in order, so once a command is answered every command sent
    // before it has been answered too, attributed or not.
    this._writeSeq = 0;
    this._answeredSeq = 0;
    this._write = (line) => {
      this._notePending(line);
      return writeFn(line);
    };
    this._yaesuRaw = model.brand === 'Yaesu';
    this._atuCmd = model.atuCmd || 'standard';
    // With a Full power (W) set, the floor is on that scale too: 5 of its "watts" can be 42 real ones (#1433).
    this._minPower = model.fullPowerOverride ? (model.minPower || 0) : (model.minPower || 5);
    this._maxPower = model.maxPower || 100;
    // Raw PC codes per watt (lib/rig-full-power.js rescales it with the rig's
    // Full power (W)): a 5 W radio behind a 100 W TS-2000 emulation sends
    // PC100 for 5 W and reads PC100 back as 5 W, as the direct Kenwood codec does.
    this._pcScale = Number(model.powerScale) > 0 ? Number(model.powerScale) : 1;
    // Hamlib's own full scale for RFPOWER on this radio, from
    // `+\power2mW 1.0 <freq> <mode>` (probePowerScale). RFPOWER is a 0..1
    // fraction of what HAMLIB thinks full power is, not of POTACAT's
    // model.maxPower guess: a KX3 behind a KXPA100 is 110 W to Hamlib and
    // 15 W to the model, so every read and every write was scaled wrong and a
    // WSPR restore set the radio to 11 W (profdbe 2026-10-31). Null until
    // the radio answers; model.maxPower is the fallback.
    this._fullScaleW = null;
    // A model that knows Hamlib's RFPOWER scale for its radio sets it here
    // (hamlibFullScaleW, today only the G90: Hamlib answers 100 W for a 20 W
    // radio, #989). It replaces the probe answer and the 100 W floor.
    this._fixedFullScaleW = Number(model.hamlibFullScaleW) > 0 ? Number(model.hamlibFullScaleW) : 0;
    if (this._fixedFullScaleW) this._fullScaleW = this._fixedFullScaleW;
    this._fullScaleProbeHz = 0;
    this._power2mwUnsupported = false;
    this._setPowerCmd = model.commands && model.commands.setPower;
    this._powerMap = model.powerMap || null;
    // Yaesu raw power READ (#656): the reply's model prefix (FTX-1 PC1xxx; /
    // PC2xxx;), its PC units per watt (FTDX5000 000-255), and the powerMap
    // read backwards. Same rules as the serial codec (kenwood-codec.js).
    this._yaesuPcPrefix = model.pcPrefix != null ? String(model.pcPrefix) : null;
    this._yaesuPcScale = Number(model.powerScale) > 0 ? Number(model.powerScale) : 1;
    this._powerReverseMap = null;
    if (this._powerMap) {
      this._powerReverseMap = {};
      for (const [w, raw] of Object.entries(this._powerMap)) this._powerReverseMap[String(raw)] = Number(w);
    }
    this._modes = Object.assign({}, RIGCTLD_MODES, model.modes || {});

    // Response parser state
    this._buf = '';
    this._expectPassband = false;
    this._expectNb = false;
    this._expectSmeter = false;
    this._expectPtt = false;
    this._nbUnsupported = false;
    this._pttUnsupported = false;
    this._expectVfo = false;
    this._expectSplit = false;
    this._expectSplitVfo = false;
    // Backends without get_vfo / get_split_vfo (IC-706MKIIG among them) reject
    // `v`/`s` on every poll. Latch them off so the useless traffic stops —
    // it's two of seven commands on a 19200 CI-V link that is already the
    // bottleneck (N4RDX 2026-08-04).
    this._vfoUnsupported = false;
    this._splitUnsupported = false;
    this._lastRprtCode = null;
    this._lastMode = null;
    this._lastFreqHz = 0;

    // Preamp/ATT are hamlib LEVELS in dB, and backends (icom.c at least)
    // require an EXACT match against the rig's caps list — a guessed dB is
    // rejected with RPRT -1. probeCaps() dump_caps-parses the real lists at
    // connect; these are the fallbacks if the probe never answers.
    this._preampDb = 0;      // 0 = unknown → setPreamp tries GAIN_ON_FALLBACKS.PREAMP
    this._attDb = 0;         // 0 = unknown → setAttenuator tries GAIN_ON_FALLBACKS.ATT
    this._gainTry = { PREAMP: 0, ATT: 0 }; // index into GAIN_ON_FALLBACKS while unknown
    // The FULL probed ladders. Keeping only the lowest step (which is all
    // _preampDb/_attDb hold) meant a hamlib rig could never reach its higher
    // preamp/ATT positions either — the same ceiling KB2UXB hit on serial
    // (2026-08-04). These feed caps.preampSteps/attSteps so clients can
    // offer the radio's real dB ladder.
    this._preampDbs = [];
    this._attDbs = [];
    this._dumpCapsUntil = 0; // parser is in dump_caps-swallow mode until this ms epoch
    // The backend's top-level dump_caps "Mode list:" (a Set), or null until read.
    // A data token the backend does not list goes out as its voice form (#1195).
    this._hamlibModes = null;
    // Last user-initiated command, for RPRT error attribution: a rejection
    // arriving within ~1.5s of a control click almost certainly answers it,
    // and naming the command turns "RPRT -11" into an actionable log line.
    // (K6RBJ spent weeks on controls that failed with no trace, 2026-08-03.)
    this._lastUserCmd = null; // { cmd, ts }
    // Extended readbacks this backend rejected (latched off per-connection).
    this._extUnsupported = new Set();
    // Last logged extended values — extended polls log on CHANGE only, or
    // eight more lines every five seconds would bury the session log.
    this._lastExt = {};
  }

  /**
   * Probe the rig's capability lists via \dump_caps. Called by the
   * controller at connect, BEFORE the safety `T 0` — rigctld answers
   * sequentially, so the `RPRT` that follows the dump (either dump_caps'
   * own terminator or the T 0 reply) deterministically ends swallow mode.
   * A 1.5s timeout backstops rigctld builds that answer neither.
   */
  probeCaps() {
    if (this._yaesuRaw) return; // Yaesu path uses raw passthrough, no levels needed
    this._dumpCapsUntil = Date.now() + 1500;
    this._canSendMorse = undefined;
    this._canStopMorse = false;
    this._canSetKeyspd = undefined;
    this._canSetRfpower = undefined;
    this._hamlibModes = null;
    this._write('\\dump_caps\n');
  }

  /**
   * Can this Hamlib backend set the TX power level? true / false as its own
   * dump_caps "Set level" list said, null when it has not said (no dump yet,
   * or power goes by the radio's own command, not Hamlib's level). Hamlib
   * refuses a level its backend does not list, so false means `L RFPOWER`
   * sets nothing (FT-817/818/857/897: BAND_SELECT only, Hamlib 4.7.2).
   * Read by lib/tx-power-control.js through main.
   */
  canSetRfPower() {
    if (this._yaesuRaw || this._kenwoodPc) return null;
    return typeof this._canSetRfpower === 'boolean' ? this._canSetRfpower : null;
  }

  _noteUserCmd(cmd) {
    this._lastUserCmd = { cmd: cmd.trim(), ts: Date.now() };
  }

  /**
   * Send a raw command through rigctld's `w` and resolve with the radio's
   * reply line (rigctld prints it, then `RPRT 0`). Matched by prefix, as in
   * the Kenwood codec — see kenwood-codec.js queryRaw for why a feature needs
   * the text back rather than a log line. Bytes are escaped `\0xNN` on the
   * way out (lib/raw-cat-command.js).
   * @returns {Promise<string>}
   */
  queryRaw(cmd, { prefix, timeoutMs = 1500 } = {}) {
    const c = String(cmd || '').replace(/[\r\n]/g, '').trim();
    if (!c) return Promise.reject(new Error('empty command'));
    const pfx = prefix || c.replace(/;$/, '');
    if (!this._rawQueries) this._rawQueries = [];
    return new Promise((resolve, reject) => {
      const q = { prefix: pfx, resolve, reject, timer: null };
      q.timer = setTimeout(() => {
        const i = this._rawQueries.indexOf(q);
        if (i !== -1) this._rawQueries.splice(i, 1);
        reject(new Error(`no reply to ${c} within ${timeoutMs} ms`));
      }, timeoutMs);
      this._rawQueries.push(q);
      const arg = rigctldRawArg(c);
      this._noteUserCmd(`w ${arg}`);
      this._write(`w ${arg}\n`);
    });
  }

  _answerRawQuery(line) {
    if (!this._rawQueries || !this._rawQueries.length) return false;
    const i = this._rawQueries.findIndex((q) => line.startsWith(q.prefix));
    if (i === -1) return false;
    const [q] = this._rawQueries.splice(i, 1);
    clearTimeout(q.timer);
    this._resolveRaw();
    q.resolve(line.endsWith(';') ? line : line + ';');
    return true;
  }

  /** The radio's text reply to a raw `w` read is that write's answer: its
   *  'raw' queue entry is done. Left in place it would own the next RPRT
   *  (an `f` or `l ALC` rejected within the 3 s TTL) and put every later
   *  attribution one step out of step. Only a 'raw' entry is ever removed. */
  _resolveRaw() {
    const i = this._pending.findIndex((e) => e.kind === 'raw');
    if (i !== -1) this._noteAnswered(this._pending.splice(i, 1)[0]);
  }

  /**
   * The link to rigctld closed (rig-controller). Closed within
   * CIV_MODE_DROP_MS of a raw CI-V mode frame (#916): that frame is what
   * closed it, so it is not sent again this session. A G90 on macOS with
   * Hamlib 4.7.2 lost the link ~10 ms after every one, and the reconnect's
   * mode re-send sent it again: connect, drop, forever (1.14.8). The G90 no
   * longer gets the frame; this stays for any model given civModeAddr.
   */
  onLinkClosed() {
    if (this._civModeOff || !this._civModeSentMs) return;
    if (Date.now() - this._civModeSentMs > CIV_MODE_DROP_MS) return;
    this._civModeOff = true;
    this.emit('log', 'rigctld closed the link right after the raw CI-V mode frame (#916); not sending it again this session, the mode is set by Hamlib alone');
  }

  // --- Command generation ---

  setFrequency(hz) {
    this._write(`F ${hz}\n`);
  }

  getFrequency() {
    this._write('f\n');
  }

  /** Recall memory channel `ch` (#308): `V MEM`, then `E <ch>`; Hamlib sends the radio's own commands. */
  selectMemory(ch) {
    for (const line of MemoryRecall.rigctldRecallLines(ch)) this._write(line);
  }

  /** Back to VFO mode (#308): `V VFOA`. */
  selectVfoMode() {
    this._write(MemoryRecall.RIGCTLD_VFO_LINE);
  }

  /**
   * Set mode. Returns the rigctld mode token used.
   *
   * rigctld's `M <mode> <passband>` second argument:
   *   0  = backend default passband
   *   -1 = no change
   *   >0 = explicit Hz
   *
   * We used to send 0 (backend default), but some rigs — notably the Yaesu
   * FT991 via hamlib — default PKTUSB/PKTLSB to 500 Hz, which is useless
   * for FT8/FT4 (needs ~3 kHz). Sending mode-appropriate defaults here
   * gives a sensible RX bandwidth on first mode switch, without forcing
   * users to configure SSB/CW/Digital Filter Width in POTACAT Settings.
   * Users who DO set a POTACAT filter width override this via setFilterWidth
   * after the mode change (the rig-controller tune pipeline calls filter
   * last, so the explicit value wins). (phsdv, FT991, issue #21)
   */
  setMode(modeName, freqHz) {
    let token = this.resolveMode(modeName, freqHz);
    // The CW SIDEBAND (lib/cw-sideband.js). CW-R (= CW-L on Yaesu) is the
    // operator's choice: under Automatic, a CW request on a rig already in
    // CW-R re-sends CWR, not CW, so the mode-after-freq band-recall resend
    // can't yank the FTDX10 out of CW-L back to CW-U on every CW spot tune
    // (AE4XO 2026-07-24). A switch INTO CW from SSB still uses plain CW. A rig
    // set to Always CW-U / CW-L (#753) gets that one. RTTY-R is kept the same way.
    if ((token === 'CW' || token === 'CWR') && CwSideband.isCw(modeName)) {
      token = CwSideband.wireReverse(modeName, this._lastMode === 'CWR') ? 'CWR' : 'CW';
    } else if (token === 'RTTY' && this._lastMode === 'RTTYR') token = 'RTTYR';
    // A backend whose dump_caps Mode list has no data form (the IC-746PRO
    // lists only AM CW USB LSB RTTY FM CWR RTTYR) rejects `M PKTUSB` and the
    // radio stays where it was. Send the voice form instead (#1195). With the
    // list unknown (no dump yet, or none read), the data token goes out as before.
    const voice = DATA_TO_VOICE[token];
    if (voice && this._hamlibModes && !this._hamlibModes.has(token) && this._hamlibModes.has(voice)) {
      if (!this._noDataModeLogged) {
        this._noDataModeLogged = true;
        this.emit('log', `rigctld: Hamlib's backend for this radio has no data mode (${token}); sending ${voice} instead (Mode list: ${[...this._hamlibModes].join(' ')})`);
      }
      token = voice;
    }
    if (token) {
      // A model with civModeAddr (none today; see civSetModeLine) gets a plain
      // CI-V 06 first, then Hamlib's M. A link that drops right after the
      // frame turns it off for the session (onLinkClosed): M alone after that.
      const civLine = this._civModeOff ? null : civSetModeLine(token, this._model.civModeAddr);
      if (civLine) { this._civModeSentMs = Date.now(); this._write(civLine); }
      // Only attach a mode-appropriate passband when the rig actually
      // supports filter adjustment. Sending e.g. "M USB 2400" to an FT-857
      // via hamlib makes the backend reject the whole command with
      // RPRT -1 because that rig has only fixed filters and 2400 isn't in
      // the allowed list — the mode never changes. Falling back to 0
      // (backend default) is universally accepted. Rigs that DO support
      // filter (FT-991, etc.) keep getting the mode-appropriate passband
      // so FT8/FT4 still come up at ~3 kHz.
      const supportsFilter = !!(this._model.caps && this._model.caps.filter);
      // Same-mode re-sends must NOT stomp the operator's width back to the
      // mode default: hamlib M always carries a passband, and several paths
      // legitimately re-send the current mode (band-recall resend, PTT
      // re-anchor). K6RBJ (IC-7100 via wfview, 2026-08-27): every explicit
      // ECHOCAT width (3000/1500/6000) was confirmed by the rig, then
      // reverted to 2400 within a second by exactly such a re-send. The
      // live width is tracked from setFilterWidth AND the passband
      // readback, so a width changed on the rig/wfview side survives too.
      // A genuine mode CHANGE still gets the mode-appropriate default.
      const samePb = this._lastKnownWidth > 0 && token === this._lastMode;
      // A SIDEBAND flip in the same family (USB<->LSB on a 20m->40m band
      // change, CW<->CWR, PKTUSB<->PKTLSB) is not a new mode to the operator:
      // send hamlib's "no change" (-1) so the radio keeps its width. It used to
      // count as a mode change and got the mode default, so every band change
      // put an FTDX10 on 2400/2450 instead of the operator's 3000 (N3FMC,
      // 1.10.25, once 709a4d2 stopped main re-sending the width on a same-
      // family tune). -1, not the read-back width: a read-back value the radio
      // then rejects fails the whole mode command (GitHub #85, 2450 on an
      // FTDX-1200). Verified: the bundled rigctld answers RPRT 0 and keeps it.
      const sameFamily = !samePb && !!this._lastMode && passbandFamily(token) === passbandFamily(this._lastMode);
      // A mode CHANGE no longer resets the width either: -1 for every mode,
      // so the radio keeps its own per-mode filter (jarhd FTDX10 CW forced to
      // 500 Hz, k8iko). A width goes out only when the operator's per-mode
      // Filter Width or a rig preset asks for one (setFilterWidth after the
      // mode, in the tune pipeline).
      // The one exception: a change INTO a digital mode (PKTUSB/PKTLSB) sends
      // 3000. FT8/FT4/JS8 need about 3 kHz whatever the operator prefers, and
      // some Hamlib backends bring DATA up at 500 Hz (the FT-991 trap), which
      // silently loses most of the FT8 band. A configured Digital Filter Width
      // still wins: the tune pipeline sends it right after this.
      const intoDigital = !samePb && !sameFamily && DIGITAL_PB_TOKENS.has(token);
      const pb = !supportsFilter ? 0 : samePb ? this._lastKnownWidth : intoDigital ? DIGITAL_DEFAULT_PB : -1;
      this._write(`M ${token} ${pb}\n`);
      if (!samePb && !sameFamily) this._lastKnownWidth = 0; // mode changed - default until told otherwise
      this._lastMode = token;
    }
    return token;
  }

  getMode() {
    this._write('m\n');
  }

  resolveMode(modeName, freqHz) {
    let m = (modeName || '').toUpperCase();
    if (m === 'SSB') m = ssbSideband(freqHz);
    // CWU / CWR (lib/cw-sideband.js): Hamlib's CW or CWR.
    if (m !== 'CW' && CwSideband.isCw(m)) return CwSideband.wireReverse(m, false) ? 'CWR' : 'CW';
    return this._modes[m] || RIGCTLD_MODES[m] || null;
  }

  /** In CWR now? null until the radio has reported a mode. */
  cwReverseNow() {
    return this._lastMode == null ? null : this._lastMode === 'CWR';
  }

  setTransmit(on) {
    // Kenwoods that take TX1; for data send (TS-590S/SG, 890S, 990S — the
    // model declares it for the serial codec) must get hamlib's PTT_ON_DATA
    // (`T 3` → TX1;). `T 1` is RIG_PTT_ON → plain `TX;`, which keys the FRONT
    // MIC: the radio keys with no computer audio and 0 W (KT3H TS-590SG,
    // 2026-10-05; WSJT-X "Rear/Data" sends T 3). Verified against the bundled
    // Hamlib 4.7.0 rigctld -m 2037: T 1 → TX;, T 3 → TX1;.
    const dataPtt = this._model.brand === 'Kenwood'
      && this._model.commands && this._model.commands.setTransmitOn === 'TX1;';
    const line = on ? (dataPtt ? 'T 3\n' : 'T 1\n') : 'T 0\n';
    if (on) { this._pttOnBefore = !!this._pttOn; this._pttOn = true; }
    this.emit('log', `PTT write: ${JSON.stringify(line)}`);
    this._write(line);
  }

  /**
   * Query current PTT state. Hamlib returns "0" (RX) or "1" (TX). Used to
   * detect physical-mic / footswitch / external PTT so the SWR / ALC poll
   * (TX-only) can fire even when POTACAT itself didn't issue the keying.
   * AB9AI on FTdx3000 reported smeter still polling and SWR/ALC frozen
   * during physical-mic TX (2026-05-04).
   */
  getPtt() {
    if (this._pttUnsupported) return;
    this._expectPtt = true;
    this._write('t\n');
  }

  setNb(on) {
    if (this._yaesuRaw) {
      this._write(`w NB0${on ? 1 : 0};\n`);
    } else {
      const line = `U NB ${on ? 1 : 0}\n`;
      this._noteUserCmd(line);
      this._write(line);
    }
  }

  getNb() {
    if (this._nbUnsupported) return;
    this._expectNb = true;
    this._write('u NB\n');
  }

  // Speech processor / VOX — hamlib funcs (U COMP / U VOX). These never
  // existed here, so pre-1.9.22 the desktop comp toggle latched while
  // sending NOTHING to the radio; 1.9.22's loud-refusal then made the tab
  // look dead (N4RDX IC-706MK2G, 2026-08-03). A backend without the func
  // answers RPRT and _noteUserCmd names the failing command in the log.
  // No Yaesu-raw mapping yet (no tester) — return false so the controller
  // refuses loudly instead of latching a lie.
  setCompressor(on) {
    if (this._yaesuRaw) return false;
    const line = `U COMP ${on ? 1 : 0}\n`;
    this._noteUserCmd(line);
    this._write(line);
  }

  setVox(on) {
    if (this._yaesuRaw) return false;
    const line = `U VOX ${on ? 1 : 0}\n`;
    this._noteUserCmd(line);
    this._write(line);
  }

  getSmeter() {
    this._expectSmeter = true;
    this._write('l STRENGTH\n');
  }

  getSwr() {
    this._expectSwr = true;
    this._write('l SWR\n');
  }

  getAlc() {
    this._expectAlc = true;
    this._write('l ALC\n');
  }

  /**
   * FORWARD POWER, as measured by the radio right now (hamlib RFPOWER_METER,
   * 0..1 of the rig's rated output) — NOT `l RFPOWER`, which is the power
   * SETTING and is exactly what POTACAT has been showing on its "TX power
   * meter" all along: a flat number that never moves while transmitting
   * (LZ3AW 2026-08-28, TS-480). Polled during TX only, like SWR/ALC; latches
   * off per-connection if the backend rejects it, so rigs without a
   * wattmeter cost one query rather than a poll stream.
   */
  getPowerMeter() { this._getExt('pwrmeter', 'l RFPOWER_METER\n'); }

  setRfGain(pct) {
    if (this._yaesuRaw) {
      const clamped = Math.max(0, Math.min(255, Math.round(pct * 255)));
      this._write(`w RG0${String(clamped).padStart(3, '0')};\n`);
    } else {
      // hamlib's RF-gain level token is `RF`, not `RFGAIN` — the old token
      // was rejected as an invalid level on every rigctld rig (K6RBJ asked
      // for working RF gain three times before this was diagnosed, 2026-08-03).
      const line = `L RF ${pct.toFixed(3)}\n`;
      this._noteUserCmd(line);
      this._write(line);
    }
  }

  setSquelch(pct) {
    // pct is a 0.0-1.0 fraction (dispatcher divides the app 0-100 by 100, as
    // for RF gain). Yaesu raw SQ is 000-100 (not 000-255 like RG).
    const frac = Math.max(0, Math.min(1, Number(pct) || 0));
    if (this._yaesuRaw) {
      const clamped = Math.round(frac * 100);
      this._write(`w SQ0${String(clamped).padStart(3, '0')};\n`);
    } else {
      this._write(`L SQL ${frac.toFixed(3)}\n`);
    }
  }

  /** Watts the 0..1 RFPOWER fraction is a fraction OF, on this radio now. */
  powerFullScaleW() {
    return this._fullScaleW || this._maxPower;
  }

  /**
   * Ask Hamlib what full power is on this radio at this frequency (the
   * extended reply names its value, "Power mW: 110000", so it cannot be taken
   * for a frequency). Re-asked when the dial moves far enough to change band.
   */
  probePowerScale(freqHz) {
    if (this._yaesuRaw || this._kenwoodPc || this._power2mwUnsupported || this._fixedFullScaleW) return;
    const hz = Math.round(Number(freqHz) || this._lastFreqHz || 0);
    if (!hz) return;
    this._fullScaleProbeHz = hz;
    const mode = this._lastMode || 'USB';
    this._write(`+\\power2mW 1.0 ${hz} ${mode}\n`);
  }

  _maybeProbePowerScale(hz) {
    if (this._yaesuRaw || this._kenwoodPc || this._power2mwUnsupported || this._fixedFullScaleW) return;
    if (!this._fullScaleProbeHz || Math.abs(hz - this._fullScaleProbeHz) > 500000) this.probePowerScale(hz);
  }

  /** Watts here are Hamlib's own (RFPOWER), not the Full power (W) scale a raw PC write uses. */
  powerInRealWatts() { return !this._yaesuRaw && !this._kenwoodPc; }

  /** The full scale while Hamlib has not answered: never below what the model itself makes. */
  _guessFullScaleW() { return Math.max(this._maxPower, Number(this._model.fullPowerModelW) || 0, 100); }

  /** What setTxPower(fraction) would make, in watts (the amplifier drive limit). */
  wattsForFraction(fraction) {
    const f = Math.max(0, Math.min(1, Number(fraction) || 0));
    if (this._yaesuRaw || this._kenwoodPc) return f * this._maxPower;
    return f * (this._fullScaleW || this._guessFullScaleW());
  }

  /** Set TX power in WATTS, converted on Hamlib's own scale. */
  setTxPowerWatts(watts) {
    const w = Math.max(0, Number(watts) || 0);
    if (this._yaesuRaw) return this.setTxPower(w / this._maxPower);
    if (this._kenwoodPc) return this._writeKenwoodPc(w);
    // Before Hamlib has answered, divide by at least 100 W: a guess that is
    // too high only under-powers, a guess that is too low (15 W for a KX3 a
    // KXPA100 makes 110 W) sends full power.
    const full = this._fullScaleW || this._guessFullScaleW();
    const fraction = Math.max(0, Math.min(1, w / full));
    this._write(`L RFPOWER ${fraction.toFixed(3)}\n`);
  }

  setTxPower(fraction) {
    if (this._yaesuRaw) {
      // Whole watts, except on a Full power (W) scale, where one "watt" can be eight (#1433).
      const asked = this._model.fullPowerOverride ? fraction * this._maxPower : Math.round(fraction * this._maxPower);
      const watts = Math.max(this._minPower, Math.min(this._maxPower, asked));
      // powerScale: the FTDX5000's PC is 000-255 for 0-200 W (FTDX5000 CAT
      // Operation Reference p.14), as the serial codec writes it. Now that the
      // power is read back (#656), a write in plain watts would turn a
      // Station Setup restore of 200 W into PC200 (about 157 W).
      const encoded = this._powerMap && this._powerMap[watts] != null ? this._powerMap[watts] : Math.round(watts * this._yaesuPcScale);
      const cmd = this._setPowerCmd
        ? this._setPowerCmd.replace('{val:pad3}', String(encoded).padStart(3, '0')).replace('{val}', String(encoded))
        : `PC${String(encoded).padStart(3, '0')};`;
      this._write(`w ${cmd}\n`);
    } else if (this._kenwoodPc) {
      this._writeKenwoodPc(Math.max(0, Math.min(1, Number(fraction) || 0)) * this._maxPower);
    } else {
      this._write(`L RFPOWER ${fraction.toFixed(3)}\n`);
    }
  }

  /** Kenwood PCnnn; in whole watts (the radio clamps to its own range).
   *  rigctld prints nothing at all for a raw set that succeeds; the 'raw'
   *  entry this takes in the queue is skipped by any RPRT 0 and evicted by
   *  the TTL, and owns only a rejection. */
  _writeKenwoodPc(watts) {
    const asked = Math.max(0, Number(watts) || 0);
    const code = Math.max(0, Math.min(999, Math.round(asked * this._pcScale)));
    const cmd = `PC${String(code).padStart(3, '0')};`;
    this._write(`w ${cmd}\n`);
    const shown = this._pcScale === 1 ? String(code) : String(Math.round(asked * 10) / 10);
    this.emit('log', `TX power ${shown} W -> w ${cmd} (raw: Hamlib's Kenwood power level would write PC000/PC255 to the radio)`);
  }

  // ── Extended-state readback (#82, GoNoGoTest) ──────────────────────────
  // wfview (and hamlib proper) answer all of these; before this, most rig
  // controls were write-only — a knob turned on the radio/backend never
  // reflected in POTACAT/ECHOCAT. Replies are numeric and attributed by
  // queue order (see RIGCTLD_ACCEPTORS). Each latches off per-connection on
  // an RPRT rejection, so unsupported backends cost one query, not a poll
  // stream. Yaesu-raw passthrough rigs have no hamlib levels — skipped.
  _getExt(kind, query) {
    if (this._yaesuRaw || this._extUnsupported.has(kind)) return;
    this._write(query);
  }

  getPower() {
    if (this._kenwoodPc) return this._readKenwoodPc();
    // A Yaesu has no Hamlib levels on this path (_getExt skips it), so the
    // power setting was never read and POTACAT showed 0 W: the Station Setup
    // test transmit then refused to key (N7FQT FTdx-101D, #656). Read the
    // radio's own PC; through `w` instead. "PC;" answers "PCnnn;" in watts
    // (FTDX101MP/D CAT manual 2308-L, printed p.18, PDF p.19).
    if (this._yaesuRaw) return this._readKenwoodPc();
    // rigctld Network names no model up front: wait for dump_caps to say
    // whether this is a radio whose RFPOWER read writes PC000/PC255.
    if (this._dumpCapsUntil) return;
    this._getExt('rfpower', 'l RFPOWER\n');
  }

  /** `w PC;` — the radio answers PCnnn; in watts. rigctld prints no RPRT
   *  after a `w` reply; its 'raw' queue entry is skipped by an RPRT 0. */
  _readKenwoodPc() {
    const now = Date.now();
    if (this._pcReadAt && now - this._pcReadAt < 1500) return; // one in flight
    this._pcReadAt = now;
    this._write('w PC;\n');
  }
  getRfGain() { this._getExt('rfgain', 'l RF\n'); }
  getPreamp() { this._getExt('preamp', 'l PREAMP\n'); }
  getAtt() { this._getExt('att', 'l ATT\n'); }
  getDnrLevel() {
    this._getExt('nr', 'u NR\n');            // on/off -> 'nr'
    this._getExt('nrlevel', 'l NR\n');       // 0..1 level -> 'nrLevel' (round 3)
  }
  getCompressor() { this._getExt('comp', 'u COMP\n'); }
  getVox() { this._getExt('vox', 'u VOX\n'); }
  getAutoNotch() { this._getExt('anf', 'u ANF\n'); }
  // Round 3 (#82 retest): every remaining control GoNoGoTest verified
  // against wfview's rigctld backend — read and write both.
  getAgc() { this._getExt('agc', 'l AGC\n'); }
  getVoxLevel() { this._getExt('voxlevel', 'l VOXGAIN\n'); }
  getMonitor() { this._getExt('mon', 'u MON\n'); }
  getMonLevel() { this._getExt('monlevel', 'l MONITOR_GAIN\n'); }
  getMicGain() { this._getExt('micgain', 'l MICGAIN\n'); }
  getCompLevel() { this._getExt('complevel', 'l COMP\n'); }
  getRit() { this._getExt('rit', 'u RIT\n'); }
  getAtuEnabled() { this._getExt('tuner', 'u TUNER\n'); }

  _setUserLine(line) {
    this._noteUserCmd(line);
    this._write(line);
  }

  setAutoNotch(on) {
    if (this._yaesuRaw) return false;
    this._setUserLine(`U ANF ${on ? 1 : 0}\n`);
  }

  setAgc(mode) {
    if (this._yaesuRaw) return false;
    const v = RIGCTLD_AGC_FROM_MODE[String(mode || '').toLowerCase()];
    if (v == null) return false;
    this._setUserLine(`L AGC ${v}\n`);
  }

  setNrLevel(pct) {
    if (this._yaesuRaw) return false;
    const frac = Math.max(0, Math.min(1, (Number(pct) || 0) / 100));
    this._setUserLine(`L NR ${frac.toFixed(3)}\n`);
  }

  setVoxLevel(pct) {
    if (this._yaesuRaw) return false;
    const frac = Math.max(0, Math.min(1, (Number(pct) || 0) / 100));
    this._setUserLine(`L VOXGAIN ${frac.toFixed(3)}\n`);
  }

  setMonitor(on) {
    if (this._yaesuRaw) return false;
    this._setUserLine(`U MON ${on ? 1 : 0}\n`);
  }

  setMonLevel(pct) {
    if (this._yaesuRaw) return false;
    const frac = Math.max(0, Math.min(1, (Number(pct) || 0) / 100));
    this._setUserLine(`L MONITOR_GAIN ${frac.toFixed(3)}\n`);
  }

  setMicGain(pct) {
    if (this._yaesuRaw) return false;
    const frac = Math.max(0, Math.min(1, (Number(pct) || 0) / 100));
    this._setUserLine(`L MICGAIN ${frac.toFixed(3)}\n`);
  }

  setCompLevel(pct) {
    if (this._yaesuRaw) return false;
    const frac = Math.max(0, Math.min(1, (Number(pct) || 0) / 100));
    this._setUserLine(`L COMP ${frac.toFixed(3)}\n`);
  }

  setRit(on) {
    if (this._yaesuRaw) return false;
    this._setUserLine(`U RIT ${on ? 1 : 0}\n`);
  }

  setFilterWidth(hz) {
    if (!hz) return;
    const mode = this._lastMode || 'USB';
    this._lastKnownWidth = hz; // same-mode re-sends preserve this (see setMode)
    this._write(`M ${mode} ${hz}\n`);
  }

  setVfo(vfo) {
    this._write(`V VFO${(vfo || 'A').toUpperCase()}\n`);
  }

  /**
   * Poll active VFO + split state (`v` + `s`). hamlib's `f` already returns
   * the CURRENT VFO's frequency, so unlike the Kenwood path this is purely
   * for the indicator/state — the display was never wrong here, just blind.
   * `s` (get_split_vfo) answers TWO lines: split 0/1, then the TX VFO name —
   * both consumed via expect flags BEFORE the mode branch, or "VFOB" would
   * parse as a phantom mode (the ^[A-Z]{2,8}$ trap).
   */
  getVfoSplit() {
    if (!this._vfoUnsupported) {
      this._expectVfo = true;
      this._write('v\n');
    }
    if (!this._splitUnsupported) {
      this._expectSplit = true;
      this._write('s\n');
      // The TX frequency for the dual display, while split is on (`i`,
      // get_split_freq). Attributed through the reply queue like `f`.
      if (this._splitOnLast) this._write('i\n');
    }
  }

  swapVfo() {
    // rigctld doesn't have a direct swap — set opposite VFO
  }

  setSplit(on) {
    // rigctld split command: `S <on/off> <tx-vfo>`. VFO token is ignored when
    // disabling, but hamlib requires a placeholder.
    this._write(on ? 'S 1 VFOB\n' : 'S 0 VFOA\n');
  }

  /** Can setFrequencyOther() reach the radio? False once this backend has refused split (#689). */
  canSetFrequencyOther() {
    return !this._splitUnsupported;
  }

  /**
   * Set the split TX frequency (the other VFO) without moving the dial:
   * hamlib `I <hz>` (set_split_freq). The `s` readback carries the TX VFO;
   * the display follows what the rig reports.
   */
  setFrequencyOther(hz) {
    if (this._splitUnsupported) return false;
    this._write(`I ${Math.round(hz)}\n`);
    return true;
  }

  setPowerState(on) {
    const line = `\\set_powerstat ${on ? 1 : 0}\n`;
    this._noteUserCmd(line);
    this._write(line);
  }

  /** Returns ATU sequence for the rig */
  getAtuStartSequence() {
    if (this._yaesuRaw) {
      return ATU_SEQUENCES[this._atuCmd] || ATU_SEQUENCES['standard'];
    }
    // null = the codec runs the one-shot itself (startTune: U TUNER 1 + G TUNE).
    // Returning [U TUNER 1] here made RigController send ONLY the enable and
    // never reach startTune — the #82 G TUNE fix was dead code behind it
    // (N4RDX IC-7300 MK II, 2026-10-04: Tune did nothing).
    return null;
  }

  getAtuStopCmd() {
    return this._yaesuRaw ? 'w AC000;\n' : 'U TUNER 0\n';
  }

  /** Inline-tuner enable/disable — see civ-codec setAtuEnabled for why this
   *  is distinct from the one-shot tune cycle. */
  setAtuEnabled(on) {
    // Yaesu radios with the P1=P2=0 AC form take AC001;/AC000; (Artemis,
    // FT-991A, 2026-10-04) — hamlib's TUNER func is not implemented for all
    // of them, and the raw pair is what the manual defines.
    if (this._yaesuRaw && ['ft891', 'ac002', 'ac003'].includes(this._atuCmd)) {
      this._write((on ? 'w AC001;' : 'w AC000;') + String.fromCharCode(10));
      return true;
    }
    this._write(on ? 'U TUNER 1' + String.fromCharCode(10) : 'U TUNER 0' + String.fromCharCode(10));
    return true;
  }

  startTune() {
    // For Yaesu, use the variant configured for this model rather than a
    // hardcoded AC011 (which doesn't work for FT-891-style or FTX-1-style
    // radios). For non-Yaesu, fall through to the standard rigctld TUNER fn.
    if (this._yaesuRaw) {
      const seq = ATU_SEQUENCES[this._atuCmd] || ATU_SEQUENCES['standard'];
      this.emit('log', `ATU start (variant=${this._atuCmd}): ${seq.map(s => s.cmd.trim()).join(' then ')}`);
      let delay = 0;
      for (const step of seq) {
        delay += step.delay || 0;
        if (delay === 0) this._write(step.cmd);
        else setTimeout(() => this._write(step.cmd), delay);
      }
    } else {
      // U TUNER 1 only ENABLES the inline tuner — it never starts a tune
      // cycle, which is why the one-shot "ATU Tune" did nothing on rigctld
      // rigs (GoNoGoTest, IC-7300/wfview #82 retest). The one-shot is
      // hamlib's vfo_op TUNE (`G TUNE`); enable first so the cycle sticks.
      this.emit('log', 'ATU start: U TUNER 1 + G TUNE (vfo_op tune cycle)');
      this._write('U TUNER 1\n');
      this._setUserLine('G TUNE\n');
    }
  }
  stopTune() {
    const line = this._yaesuRaw ? 'w AC000;\n' : 'U TUNER 0\n';
    this.emit('log', `ATU stop: ${line.trim()}`);
    this._write(line);
  }

  sendCwText(text) {
    const clean = text.toUpperCase().replace(/[^A-Z0-9 /?.=,\-]/g, '');
    const line = `b ${clean}\n`;
    this.emit('log', `CW write: ${JSON.stringify(line)} (${clean.length} chars)`);
    this._cwTextSent = true;
    this._write(line);
  }

  /**
   * Stop a CW message an Icom behind Hamlib is sending: \stop_morse, which
   * Hamlib's Icom backends send as 17 FF (rigs/icom/icom.c icom_stop_morse).
   * Only where dump_caps says "Can stop Morse: Y" (Hamlib 4.6 and newer print
   * it). Hamlib 3.3 and older do not know the command and answer nothing at
   * all (tests/rigctl_parse.c), which would put every later reply one off.
   * Returns whether it was sent.
   */
  stopCwPlayback() {
    const icom = this._model.brand === 'Icom' || (this._hamlibRigId >= 3000 && this._hamlibRigId < 4000);
    if (!this._cwTextSent || !this._canStopMorse || !icom) return false;
    this.emit('log', 'CW stop: \\stop_morse');
    this._write('\\stop_morse\n');
    return true;
  }

  setCwSpeed(wpm) {
    const clamped = Math.max(5, Math.min(50, Math.round(wpm)));
    // A backend that cannot send Morse has no keyer for KEYSPD to set, and
    // Hamlib's X5105 backend (model 3089) crashes rigctld on it (SIGSEGV,
    // N6UGP 1.14.4). Same when dump_caps lists set levels without KEYSPD.
    // POTACAT's own keyer times the CW there, so nothing is lost.
    if (this._canSendMorse === false || this._canSetKeyspd === false) {
      if (!this._keyspdSkipLogged) {
        this._keyspdSkipLogged = true;
        this.emit('log', `rigctld: CW speed is not sent to this radio (its Hamlib backend has no CW keyer speed); POTACAT keys at ${clamped} wpm itself`);
      }
      return;
    }
    this.emit('log', `CW speed write: "L KEYSPD ${clamped}"`);
    this._write(`L KEYSPD ${clamped}\n`);
  }

  // --- Extended controls ---

  setNbLevel(val) {
    if (this._yaesuRaw) this._write(`w NL0${String(val).padStart(3, '0')};\n`);
    // No standard rigctld equivalent for NB level
  }

  setAfGain(pct) {
    if (this._yaesuRaw) {
      const scaled = Math.max(0, Math.min(255, Math.round(pct * 255)));
      this._write(`w AG0${String(scaled).padStart(3, '0')};\n`);
    } else {
      this._write(`L AF ${pct.toFixed(3)}\n`);
    }
  }

  /**
   * Preamp. `level` is a dB value from the probed ladder (0 = off), or a
   * boolean from a legacy client — `true` means the lowest ON step, which
   * is the old behavior exactly.
   */
  setPreamp(level) {
    if (this._yaesuRaw) {
      // Raw Yaesu passthrough — same P2 ladder the Kenwood codec drives.
      const v = resolveStep(level, normalizeSteps(this._model.preampSteps));
      this._write(`w PA0${v};\n`);
    } else {
      // hamlib has no PREAMP *function* — preamp is a LEVEL in dB (0 = off),
      // and backends exact-match the dB against the rig's caps list, hence
      // the probeCaps() dump at connect. `U PREAMP` was silently rejected on
      // every rigctld rig (K6RBJ IC-7100, 2026-08-03).
      const steps = stepsFromDbList(this._preampDbs);
      const db = steps.length
        ? resolveStep(level, steps)
        : (level ? (this._preampDb || GAIN_ON_FALLBACKS.PREAMP[this._gainTry.PREAMP]) : 0);
      const line = `L PREAMP ${db}\n`;
      this._noteUserCmd(line);
      this._write(line);
    }
  }

  /** Attenuator — same ladder contract as setPreamp above. */
  setAttenuator(level) {
    if (this._yaesuRaw) {
      const v = resolveStep(level, normalizeSteps(this._model.attSteps));
      this._write(`w RA0${v};\n`);
    } else {
      // Same story as preamp: ATT is a hamlib LEVEL in dB, not a function.
      const steps = stepsFromDbList(this._attDbs);
      const db = steps.length
        ? resolveStep(level, steps)
        : (level ? (this._attDb || GAIN_ON_FALLBACKS.ATT[this._gainTry.ATT]) : 0);
      const line = `L ATT ${db}\n`;
      this._noteUserCmd(line);
      this._write(line);
    }
  }

  /**
   * Ladders discovered by probeCaps(), for caps.preampSteps/attSteps. Empty
   * arrays when the probe never answered — clients then fall back to the
   * plain on/off control.
   */
  /** Keep a preamp/ATT "on" value the rig accepted or reported (no probed ladder only). */
  _learnGainOn(kind, value) {
    if (kind === 'PREAMP' && !this._preampDbs.length && this._preampDb !== value) {
      this._preampDb = value;
      this.emit('log', `rigctld: preamp "on" is ${value} on this rig`);
    } else if (kind === 'ATT' && !this._attDbs.length && this._attDb !== value) {
      this._attDb = value;
      this.emit('log', `rigctld: attenuator "on" is ${value} on this rig`);
    }
  }

  /** The rig rejected a preamp/ATT "on" value we guessed: try the next one. */
  _retryGainOn(cmd) {
    const g = String(cmd || '').match(/^L (PREAMP|ATT) (\d+)$/);
    if (!g || +g[2] === 0) return;
    const kind = g[1];
    const probed = kind === 'PREAMP' ? this._preampDbs.length : this._attDbs.length;
    const known = kind === 'PREAMP' ? this._preampDb : this._attDb;
    if (probed) return; // the rig told us its ladder; do not guess past it
    if (known === +g[2]) { if (kind === 'PREAMP') this._preampDb = 0; else this._attDb = 0; } // stale
    const list = GAIN_ON_FALLBACKS[kind];
    const idx = list.indexOf(+g[2]);
    if (idx < 0) return;
    const next = list[idx + 1];
    if (next == null) {
      this.emit('log', `rigctld: this rig rejected every ${kind === 'PREAMP' ? 'preamp' : 'attenuator'} value POTACAT knows (${list.join(', ')})`);
      this._gainTry[kind] = 0;
      return;
    }
    this._gainTry[kind] = idx + 1;
    const line = `L ${kind} ${next}\n`;
    this.emit('log', `rigctld: "L ${kind} ${g[2]}" rejected — trying ${next}`);
    this._noteUserCmd(line);
    this._write(line);
  }

  getGainSteps() {
    return {
      preampSteps: stepsFromDbList(this._preampDbs),
      attSteps: stepsFromDbList(this._attDbs),
    };
  }

  setNoiseReduction(on) {
    if (this._yaesuRaw) {
      this._write(`w NR0${on ? 1 : 0};\n`); // same raw form the Kenwood codec's Yaesu path uses
    } else {
      // NR genuinely IS a hamlib function — it was simply never implemented
      // here, so the controller's typeof guard no-opped it (K6RBJ 2026-08-03).
      const line = `U NR ${on ? 1 : 0}\n`;
      this._noteUserCmd(line);
      this._write(line);
    }
  }

  setNrLevel(pct) {
    // pct is the app's 0-100 scale (see main.js set-nr-level).
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    if (this._yaesuRaw) {
      // Yaesu RL: 1..15 depth scale — mirror kenwood-codec's mapping.
      const v = Math.max(1, Math.min(15, Math.round((clamped / 100) * 15)));
      this._write(`w RL0${String(v).padStart(2, '0')};\n`);
    } else {
      const line = `L NR ${(clamped / 100).toFixed(3)}\n`;
      this._noteUserCmd(line);
      this._write(line);
    }
  }

  vfoCopyAB() {
    if (this._yaesuRaw) this._write('w AB;\n');
  }

  vfoCopyBA() {
    if (this._yaesuRaw) this._write('w BA;\n');
  }

  sendRaw(text) {
    const cmd = text.replace(/[\r\n]/g, '').trim();
    if (!cmd) return;
    // "+V VFOB" / "\set_vfo VFOB": a rigctld command, sent as typed
    // (lib/raw-cat-command.js rigctldPassthrough). Everything else is radio
    // CAT through `w`, as before.
    const passthrough = rigctldPassthrough(cmd);
    if (passthrough) {
      this._noteUserCmd(passthrough);
      this._write(passthrough + '\n');
      return;
    }
    // Hex bytes become `\0xNN` escapes for rigctld's `w`. The `0` is load
    // bearing: `\xNN` is not a form hamlib's parser knows, so it answered
    // `RPRT -1 (Invalid argument)` and never sent the frame (K8IKO's IC-7410
    // antenna buttons, 2026-09-20). See lib/raw-cat-command.js.
    const arg = rigctldRawArg(cmd);
    this._noteUserCmd(`w ${arg}`);
    this._write(`w ${arg}\n`);
  }

  // --- Response attribution ---

  /** Record a command so a later reply/RPRT can be attributed to it. */
  _notePending(line) {
    const kind = rigctldPendingKind(line);
    if (!kind) return;
    this._pending.push({ kind, cmd: String(line).trim(), ts: Date.now(), seq: ++this._writeSeq });
    while (this._pending.length > RIGCTLD_PENDING_MAX) this._pending.shift();
  }

  /**
   * Commands rigctld has not answered yet, for the poll pacer
   * (lib/poll-pacing.js, #1285). Left out: a raw `w` (a raw set that works
   * prints nothing, so its entry is never cleared by an answer) and `i` (its
   * reply is taken by the frequency branch). A command sent before one that
   * has been answered counts as answered: rigctld answers in order, and a
   * reply the parser could not attribute (a mode it does not know) must not
   * hold the poll.
   */
  unansweredWrites() {
    let count = 0, lastWriteMs = 0, oldestWriteMs = 0;
    for (const e of this._pending) {
      if (e.seq <= this._answeredSeq || e.kind === 'raw' || e.kind === 'freqOther') continue;
      count++;
      if (e.ts > lastWriteMs) lastWriteMs = e.ts;
      if (!oldestWriteMs || e.ts < oldestWriteMs) oldestWriteMs = e.ts;
    }
    return { count, lastWriteMs, oldestWriteMs };
  }

  /** A `T 0` rigctld has not answered, or answered with an error: the radio may still be keyed (#1446). */
  pttReleasePending() {
    return this._pttReleaseRefused || this._pending.some((e) => e.kind === 'pttset' && /^T 0/.test(e.cmd) && e.seq > this._answeredSeq);
  }

  /** The pacer heard nothing for REPLY_WAIT_MS with commands unanswered: their
   *  replies are lost. Start attribution fresh, as after dump_caps; left in
   *  the queue, those entries would take the next poll's replies and every
   *  poll after it would look unanswered in turn (the TTL clears them only
   *  after 3 s, longer than the pacer waits). */
  forgetUnanswered() {
    this._pending.length = 0;
    this._answeredSeq = this._writeSeq;
  }

  /** An entry left the queue because its reply arrived. */
  _noteAnswered(entry) {
    if (entry && entry.seq > this._answeredSeq) this._answeredSeq = entry.seq;
  }

  /** A value answered this query — drop it from the queue. */
  _resolvePending(kind) {
    const i = this._pending.findIndex((e) => e.kind === kind);
    if (i !== -1) this._noteAnswered(this._pending.splice(i, 1)[0]);
  }

  /** Log an extended-state reading only when its value changed. */
  _logExtChange(kind, msg) {
    if (this._lastExt[kind] === msg) return;
    this._lastExt[kind] = msg;
    this.emit('log', msg);
  }

  /** Emit the parsed value for a queue-attributed numeric reply. Mirrors the
   *  legacy expect-flag branches exactly (same scaling, same events) — both
   *  paths funnel here or stay behaviorally identical. */
  _dispatchNumeric(kind, line, v) {
    switch (kind) {
      case 'ptt':
        this._expectPtt = false;
        // hamlib reports 1 (ON), 2 (ON_MIC) or 3 (ON_DATA) while keyed.
        this.emit('ptt', /^[123]$/.test(line));
        return;
      case 'nb':
        this._expectNb = false;
        this.emit('nb', line === '1');
        return;
      case 'split':
        this._expectSplit = false;
        this._expectSplitVfo = true; // TX VFO name follows
        this._splitOnLast = line === '1';
        this.emit('split', line === '1');
        return;
      case 'nr': this._logExtChange('nr', `rx: NR=${line}`); this.emit('nr', line === '1'); return;
      case 'comp': this._logExtChange('comp', `rx: COMP=${line}`); this.emit('comp', line === '1'); return;
      case 'vox': this._logExtChange('vox', `rx: VOX=${line}`); this.emit('vox', line === '1'); return;
      case 'anf': this._logExtChange('anf', `rx: ANF=${line}`); this.emit('anf', line === '1'); return;
      case 'tuner': this._logExtChange('tuner', `rx: TUNER=${line}`); this.emit('atu', line === '1'); return;
      case 'mon': this._logExtChange('mon', `rx: MON=${line}`); this.emit('mon', line === '1'); return;
      case 'rit': this._logExtChange('rit', `rx: RIT=${line}`); this.emit('rit', line === '1'); return;
      case 'agc': {
        const mode = RIGCTLD_AGC_TO_MODE[Math.round(v)];
        if (mode) { this._logExtChange('agc', `rx: AGC=${line} -> ${mode}`); this.emit('agc', mode); }
        return;
      }
      case 'nrlevel': {
        const pct = Math.round(v * 100);
        this._logExtChange('nrlevel', `rx: NR level=${pct}%`);
        this.emit('nrLevel', pct);
        return;
      }
      case 'voxlevel': {
        const pct = Math.round(v * 100);
        this._logExtChange('voxlevel', `rx: VOX gain=${pct}%`);
        this.emit('voxLevel', pct);
        return;
      }
      case 'monlevel': {
        const pct = Math.round(v * 100);
        this._logExtChange('monlevel', `rx: MON gain=${pct}%`);
        this.emit('monLevel', pct);
        return;
      }
      case 'micgain': {
        const pct = Math.round(v * 100);
        this._logExtChange('micgain', `rx: MIC gain=${pct}%`);
        this.emit('micGain', pct);
        return;
      }
      case 'complevel': {
        const pct = Math.round(v * 100);
        this._logExtChange('complevel', `rx: COMP level=${pct}%`);
        this.emit('compLevel', pct);
        return;
      }
      case 'smeter': {
        this._expectSmeter = false;
        const val = Math.round(v);
        const scaled = Math.max(0, Math.min(255, Math.round((val + 54) * 255 / 114)));
        this.emit('log', `rx: ${val} -> smeter=${scaled}`);
        this.emit('smeter', scaled);
        return;
      }
      case 'swr': {
        this._expectSwr = false;
        const scaled = Math.max(0, Math.min(255, Math.round((v - 1.0) * 60)));
        this.emit('log', `rx: ${v} -> swr=${scaled}`);
        this.emit('swr', scaled);
        return;
      }
      case 'alc': {
        this._expectAlc = false;
        const scaled = Math.max(0, Math.min(255, Math.round(v * 255)));
        this.emit('log', `rx: ${v} -> alc=${scaled}`);
        this.emit('alc', scaled);
        return;
      }
      case 'rfgain': {
        const pct = Math.max(0, Math.min(100, Math.round(v * 100)));
        this._logExtChange('rfgain', `rx: ${line} -> rfgain=${pct}%`);
        this.emit('rfgain', pct);
        return;
      }
      case 'rfpower': {
        const watts = Math.max(0, Math.round(v * this.powerFullScaleW()));
        this._logExtChange('rfpower', `rx: ${line} -> power=${watts}W`);
        this.emit('power', watts);
        return;
      }
      case 'pwrmeter': {
        // Measured forward power. Deliberately NOT change-gated: a meter that
        // only reports when it changes is not a meter.
        const watts = Math.max(0, Math.round(v * this.powerFullScaleW()));
        this.emit('log', `rx: ${line} -> fwd power=${watts}W`);
        this.emit('powerMeter', watts);
        return;
      }
      case 'preamp': {
        const db = Math.round(v);
        if (db > 0) this._learnGainOn('PREAMP', db); // the rig's own reading is a value it takes
        this._logExtChange('preamp', `rx: PREAMP=${db}dB`);
        this.emit('preamp', db > 0);
        this.emit('preampStep', db);
        return;
      }
      case 'att': {
        const db = Math.round(v);
        if (db > 0) this._learnGainOn('ATT', db);
        this._logExtChange('att', `rx: ATT=${db}dB`);
        this.emit('att', db > 0);
        this.emit('attStep', db);
        return;
      }
      case 'freq': {
        const hz = Math.round(v);
        if (hz !== this._lastFreqHz) {
          this.emit('log', `rx: ${hz} -> freq=${(hz / 1000).toFixed(1)}kHz`);
          this._lastFreqHz = hz;
          this._maybeProbePowerScale(hz);
        }
        this.emit('frequency', hz);
        return;
      }
      case 'freqOther': {
        // `i` (get_split_freq): the TX VFO's frequency while split is on.
        const hz = Math.round(v);
        if (hz > 0) this.emit('frequencyOther', hz);
        return;
      }
    }
  }

  // --- Response parsing ---

  onData(chunk) {
    // rigctld ends a `w` reply with a NUL, not a newline ("PC050;\0"): left
    // alone it glued itself to the front of the next reply line.
    this._buf += chunk.toString().replace(/\0/g, '\n');
    let nl;
    while ((nl = this._buf.indexOf('\n')) !== -1) {
      const line = this._buf.slice(0, nl).trim();
      this._buf = this._buf.slice(nl + 1);
      if (!line) continue;
      this._parseLine(line);
    }
  }

  _parseLine(line) {
    // A reply somebody is waiting for by prefix (queryRaw) is theirs first —
    // it is the radio's own text echoed by `w`, and would otherwise fall
    // through the numeric/mode chains as noise.
    if (this._answerRawQuery(line)) return;

    // rigctld sometimes prints what the radio sent back to a binary `w` (the
    // CI-V echo, then a byte count) on a civModeAddr mode set (#916): the raw write's
    // answer, never a reading.
    if (this._model.civModeAddr != null && /^\\0x[0-9a-f]{2}/i.test(line)) { this._resolveRaw(); return; }

    // Raw Kenwood power read (see _readKenwoodPc): PCnnn; is watts.
    {
      const pc = this._kenwoodPc && line.match(/^PC(\d{3});?$/);
      if (pc) {
        this._pcReadAt = 0;
        this._resolveRaw(); // the `w PC;` that asked is answered
        const code = parseInt(pc[1], 10);
        const watts = this._pcScale === 1 ? code : Math.round((code / this._pcScale) * 10) / 10;
        this._logExtChange('rfpower', `rx: ${line} -> power=${watts}W`);
        this.emit('power', watts);
        return;
      }
    }

    // Raw Yaesu power read (getPower, #656). FTX-1 answers PC P1 P2P2P2;
    // with P1 the head (1 field, 2 SPA-1) (FTX-1 CAT manual 2508-C PDF p.22);
    // the FTDX5000's PC is 000-255, not watts (model.powerScale). The parsing
    // matches the serial codec's, so both paths show the same watts.
    {
      const pc = this._yaesuRaw && line.match(/^PC(\d{3,4});?$/);
      if (pc) {
        this._pcReadAt = 0;
        this._resolveRaw(); // the `w PC;` that asked is answered
        let payload = pc[1];
        if (this._yaesuPcPrefix && payload.length === 4 && payload.charAt(0) === this._yaesuPcPrefix) payload = payload.slice(1);
        if (payload.length === 3) {
          const raw = parseInt(payload, 10);
          const mapped = this._powerReverseMap && this._powerReverseMap[String(raw)];
          const watts = mapped != null ? mapped : wholeOrTenth(raw / this._yaesuPcScale, this._model);
          this._logExtChange('rfpower', `rx: ${line} -> power=${watts}W`);
          this.emit('power', watts);
        }
        return;
      }
    }

    // `+\power2mW` extended reply: an echo line, "Power mW: N", then RPRT
    // (which pops this query's pending entry like any other).
    if (/^power2mW:/.test(line)) return;
    {
      const pm = line.match(/^Power mW:\s*(\d+(?:\.\d+)?)/);
      if (pm) {
        const w = parseFloat(pm[1]) / 1000;
        if (w >= 0.1 && w <= 5000 && !this._fixedFullScaleW) {
          const was = this._fullScaleW;
          this._fullScaleW = w;
          if (was !== w) this.emit('log', `rigctld: full power on this radio here is ${+w.toFixed(1)} W (Hamlib's scale; POTACAT converts watts with it${w !== this._maxPower ? `, not the ${this._maxPower} W model guess` : ''})`);
        }
        return;
      }
    }

    // dump_caps swallow mode (see probeCaps): consume the capability dump so
    // its free-form lines can't misparse as freq/mode, keeping only the
    // Preamp/Attenuator dB lists. The first RPRT (dump terminator or the
    // T 0 reply queued behind the dump) ends the mode deterministically.
    if (this._dumpCapsUntil) {
      if (/^RPRT\s+-?\d+/.test(line) || Date.now() > this._dumpCapsUntil) {
        this._dumpCapsUntil = 0;
        // The dump's own lines never resolve anything, so the send queue can't
        // be trusted across it. Start attribution fresh — nothing is
        // outstanding at connect anyway.
        this._pending.length = 0;
        this._answeredSeq = this._writeSeq;
        if (this._preampDb || this._attDb) {
          this.emit('log', `caps probe: preamp=${this._preampDb || 'n/a'}dB att=${this._attDb || 'n/a'}dB`);
        }
        // Hamlib says up front that this backend has no send_morse (the
        // X5105's dump reads "Can send Morse: N", #383): never try `b`.
        if (this._canSendMorse === false) {
          this.emit('log', 'rigctld: this Hamlib backend cannot send CW text (dump_caps: Can send Morse: N)');
          this.emit('cw-text-unavailable', { text: '', reply: 'Can send Morse: N', fromCaps: true });
        }
        return; // the RPRT itself belongs to the dump/safety-PTT — consume it
      }
      let m;
      if ((m = line.match(/^Caps dump for model:\s*(\d+)/i))) {
        if (!this._hamlibRigId) this._hamlibRigId = parseInt(m[1], 10);
        if (!this._kenwoodPc && kenwoodRawPower(this._model, this._hamlibRigId)) {
          this._kenwoodPc = true;
          this.emit('log', `rigctld: Hamlib model ${this._hamlibRigId} — TX power is read and set with the radio's own PC command (Hamlib's power level would write PC000/PC255 to it)`);
        }
      } else if ((m = line.match(/^Preamp:\s*(.+)$/i))) {
        const dbs = [...m[1].matchAll(/(\d+)\s*dB/gi)].map((x) => parseInt(x[1], 10));
        if (dbs.length) {
          this._preampDb = dbs[0]; // lowest step = safe "on" value
          this._preampDbs = dbs.slice();
        }
      } else if ((m = line.match(/^Set level:\s*(.*)$/i))) {
        this._canSetKeyspd = /\bKEYSPD\b/i.test(m[1]);
        this._canSetRfpower = /\bRFPOWER\b/i.test(m[1]);
      } else if (!this._hamlibModes && (m = line.match(/^Mode list:\s*(.*)$/i))) {
        // The first Mode list is the backend's own; the per-range lists after
        // it (indented in the dump, trimmed here) are subsets and are ignored.
        const modes = m[1].trim().split(/\s+/).filter(Boolean).map((x) => x.toUpperCase());
        if (modes.length) this._hamlibModes = new Set(modes);
      } else if ((m = line.match(/^Can send Morse:\s*([YN])/i))) {
        this._canSendMorse = m[1].toUpperCase() === 'Y';
      } else if ((m = line.match(/^Can stop Morse:\s*([YN])/i))) {
        this._canStopMorse = m[1].toUpperCase() === 'Y';
      } else if ((m = line.match(/^Attenuator:\s*(.+)$/i))) {
        const dbs = [...m[1].matchAll(/(\d+)\s*dB/gi)].map((x) => parseInt(x[1], 10));
        if (dbs.length) {
          this._attDb = dbs[0];
          this._attDbs = dbs.slice();
        }
      }
      return;
    }

    // Passband after mode response — consume AND surface it (round 3:
    // external filter-width changes never reflected because this line was
    // swallowed), but validate it's actually a passband.
    if (this._expectPassband) {
      this._expectPassband = false;
      if (/^\d+$/.test(line) && parseInt(line, 10) <= 100000) {
        const hz = parseInt(line, 10);
        if (hz > 0) {
          this._logExtChange('passband', `rx: passband=${hz}Hz`);
          this._lastKnownWidth = hz; // keep same-mode re-sends from stomping it
          this.emit('passband', hz);
        }
        return; // genuine passband
      }
      // Fall through — not a passband (e.g. FLRig omits it)
    }

    // RPRT — the reply to ONE command, so it may clear only that command's
    // expectation. Cancelling every outstanding read (what this used to do)
    // meant a backend that rejects `v` also threw away the STRENGTH reply
    // still in flight behind it: N4RDX's IC-706MKIIG answered RPRT -11 to
    // get_vfo on every poll and his S-meter, SWR and ALC all went dead in
    // v1.9.23, the release that added the VFO/split readback.
    if (/^RPRT\s+-?\d+/.test(line)) {
      const code = parseInt(line.split(/\s+/)[1], 10);
      const now = Date.now();
      // Entries nothing ever answered (a raw `w` the radio ignored, a reply
      // lost on the wire) must not stand in front of the command this RPRT
      // answers: evict them by the same TTL the numeric branch uses, keeping
      // the last one so a slow reply still has an owner. An RPRT 0 is never a
      // raw write's answer (rigctld prints only the radio's text for a `w`
      // that worked), so it skips past 'raw' entries to the command behind.
      while (this._pending.length > 1 && now - this._pending[0].ts > RIGCTLD_PENDING_TTL_MS) this._pending.shift();
      while (code === 0 && this._pending.length > 1 && this._pending[0].kind === 'raw') this._pending.shift();
      // In order: a command sent before one already answered has had its
      // reply. An entry a lost reply left behind would otherwise take this
      // RPRT and push every later one a step out of line (#1285).
      while (this._pending.length > 1 && this._pending[0].seq < this._answeredSeq) this._pending.shift();
      const entry = this._pending.shift();
      this._noteAnswered(entry);
      const blame = entry && entry.kind;
      const failed = code !== 0;
      // Extended-state readbacks a backend rejects get latched OFF so the
      // 5-cycle poll stops asking (same economy as the vfo/split latches).
      if (failed && RIGCTLD_EXT_KINDS.has(blame) && !this._extUnsupported.has(blame)) {
        this._extUnsupported.add(blame);
        this.emit('log', `rigctld: this backend has no ${blame} readback — that poll is now off`);
      }
      if (blame === 'power2mw' && failed && !this._power2mwUnsupported) {
        this._power2mwUnsupported = true;
        this.emit('log', `rigctld: this backend cannot convert power (\\power2mW answered ${line}); watts use a ${+(this._fullScaleW || this._guessFullScaleW()).toFixed(1)} W full scale`);
      }
      if (blame === 'nb') {
        this._expectNb = false;
        if (failed) this._nbUnsupported = true;
      } else if (blame === 'ptt') {
        this._expectPtt = false;
        if (failed) this._pttUnsupported = true;
      } else if (blame === 'vfo') {
        this._expectVfo = false;
        if (failed) this._vfoUnsupported = true;
      } else if (blame === 'split') {
        this._expectSplit = false;
        this._expectSplitVfo = false;
        if (failed) this._splitUnsupported = true;
      } else if (blame === 'smeter') {
        this._expectSmeter = false;
      } else if (blame === 'swr') {
        this._expectSwr = false;
      } else if (blame === 'alc') {
        this._expectAlc = false;
      } else if (blame === 'mode') {
        this._expectPassband = false;
      }
      if (failed && (blame === 'vfo' || blame === 'split')) {
        this.emit('log', `rigctld: this backend has no ${blame === 'vfo' ? 'active-VFO' : 'split'} readback — that poll is now off`);
      }
      // A server that rejects `T` cannot key the radio at all. A logger's
      // rigctld emulation (Ham2K Polo, KM4CFT 2026-10-25) serves frequency
      // and mode and answers RPRT -11 to PTT: every transmit from POTACAT
      // failed with nothing but one "rx: RPRT -11" at connect — the later
      // rejections were deduped as repeats of the same code.
      // Only -11 (RIG_ENAVAIL, "not available") on an entry that IS a `T`
      // reaches that verdict. Any other failure code (an FT-857 through
      // Hamlib answers -1 to the TX-time `l ALC` poll on every over) blamed
      // on a `T` by a queue one entry out of step used to latch it for the
      // rest of the connection, with "PTT FAILED" before every key-down
      // while the radio keyed (N5XHI, #128). And a `T` the server later
      // accepts proves it can key: the verdict is withdrawn.
      // send_morse answered -11 (RIG_ENAVAIL): this Hamlib backend has no CW
      // text at all (Xiegu X5105, #383). Hand on the text that was lost: the
      // controller stops sending `b`, and main.js keys it another way or
      // says what to set up. Any other code goes to the generic log below.
      if (blame === 'morse' && code === -11) {
        const text = String(entry.cmd || '').replace(/^b\s+/, '').trim();
        this.emit('cw-text-unavailable', { text, reply: line });
      }
      // Did the radio key, and was it let go? (#1446) An error to a release counts only when a
      // key-down got through; these codes say a command was not carried out at all.
      if (blame === 'pttset') {
        const release = /^T 0/.test(entry.cmd);
        if (!failed) this._pttOn = !release; // in the order rigctld carried them out
        if (!release && [-1, -4, -9, -11].includes(code)) this._pttOn = !!this._pttOnBefore;
        this._pttReleaseRefused = release && failed && !!this._pttOn;
      }
      if (blame === 'pttset' && code === -11 && !this._pttSetUnavailable) {
        this._pttSetUnavailable = true;
        const inFlight = this._pending.map((e) => e.cmd).join(', ');
        this.emit('log', `rigctld: this server cannot key the radio — its reply to PTT ("${entry.cmd}") was ${line}${inFlight ? ` (also in flight: ${inFlight})` : ''}. Transmit from POTACAT will not work over this link. Let POTACAT hold the radio itself and connect the other program to it, or run flrig and point both at that.`);
        this.emit('ptt-unavailable');
      } else if (blame === 'pttset' && code === 0 && this._pttSetUnavailable) {
        this._pttSetUnavailable = false;
        this.emit('log', `rigctld: the server accepted PTT ("${entry.cmd}") after all — the earlier "cannot key the radio" verdict is withdrawn`);
        this.emit('ptt-available');
      }
      if (code !== 0) {
        const meaning = RPRT_MEANINGS[String(code)] || 'command not supported or failed';
        // Attribution: a rejection within ~1.5s of a control click almost
        // certainly answers it. Always log those (even a repeated code) and
        // NAME the command — an anonymous "RPRT -11" told K6RBJ nothing for
        // weeks. Unattributed errors (poll noise) keep the on-change dedup.
        const u = this._lastUserCmd;
        if (u && Date.now() - u.ts < 1500) {
          this._lastUserCmd = null; // one attribution per action
          this.emit('log', `rx: ${line} (${meaning}) — likely rejecting "${u.cmd}"`);
          this._retryGainOn(u.cmd);
        } else if (code !== this._lastRprtCode) {
          this.emit('log', `rx: ${line} (${meaning})`);
        }
      }
      // An accepted preamp/ATT "on" value is one this rig takes: keep it.
      if (code === 0) {
        const u = this._lastUserCmd;
        const g = u && Date.now() - u.ts < 1500 && u.cmd.match(/^L (PREAMP|ATT) (\d+)$/);
        if (g && +g[2] > 0) this._learnGainOn(g[1], +g[2]);
      }
      this._lastRprtCode = code;
      return;
    }

    // ── Queue-order attribution for numeric replies (#81) ──────────────
    // rigctld answers strictly in command order, so the OLDEST outstanding
    // query whose shape accepts this value is the one it answers. The
    // fixed-priority expect-flag chain below remains only as the fallback
    // for an empty/evicted queue — it misattributed same-shaped replies
    // (SPLIT's 0/1 consumed as NB when both were in flight).
    if (/^-?\d+(\.\d+)?$/.test(line)) {
      const v = parseFloat(line);
      const now = Date.now();
      while (this._pending.length && now - this._pending[0].ts > RIGCTLD_PENDING_TTL_MS) this._pending.shift();
      for (let i = 0; i < this._pending.length; i++) {
        const kind = this._pending[i].kind;
        const accept = RIGCTLD_ACCEPTORS[kind];
        if (accept && accept(v, line)) {
          this._noteAnswered(this._pending.splice(i, 1)[0]);
          this._dispatchNumeric(kind, line, v);
          return;
        }
      }
      // Nothing outstanding accepts it — legacy shape chain below.
    }

    // PTT response: "0" (RX) or "1" (TX) — check before NB since both consume
    // the same shape and polling order is PTT first. Must beat the frequency
    // path so "1" isn't parsed as 1 Hz.
    // hamlib also answers 2 (ON_MIC) and 3 (ON_DATA) while keyed — a TS-590
    // keyed with `T 3` reads back 3, which used to fall through to the
    // frequency parser as "3 Hz".
    if (this._expectPtt && /^[0-3]$/.test(line)) {
      this._expectPtt = false;
      this._resolvePending('ptt');
      this.emit('ptt', line !== '0');
      return;
    }

    // NB response: "0" or "1" — check BEFORE frequency to avoid "1" being parsed as 1 Hz
    if (this._expectNb && /^[01]$/.test(line)) {
      this._expectNb = false;
      this._resolvePending('nb');
      this.emit('nb', line === '1');
      return;
    }

    // Active-VFO response ("VFOA"/"VFOB", also "MEM" etc. on some backends) —
    // must be consumed here or it falls into the mode branch as a phantom
    // mode. Checked AFTER ptt/nb so their earlier-commanded 0/1 lines can't
    // be stolen, and order-of-send (v before s) keeps pairings straight.
    if (this._expectVfo && /^(VFO[AB]|MEM|Main|Sub|currVFO)$/i.test(line)) {
      this._expectVfo = false;
      this._resolvePending('vfo');
      const m = line.match(/^VFO([AB])$/i);
      if (m) this.emit('vfo', m[1].toUpperCase());
      return;
    }

    // Split response line 1: "0"/"1". Line 2 (the TX VFO name) follows and
    // must also be consumed so it can't misparse as a mode.
    if (this._expectSplit && /^[01]$/.test(line)) {
      this._expectSplit = false;
      this._resolvePending('split');
      this._expectSplitVfo = true;
      this.emit('split', line === '1');
      return;
    }
    if (this._expectSplitVfo && /^(VFO[AB]|MEM|Main|Sub|currVFO)$/i.test(line)) {
      this._expectSplitVfo = false;
      return; // TX VFO name — consumed, not surfaced
    }

    // S-meter response: hamlib `l STRENGTH` returns dB relative to S9
    // (S9=0, S0=-54, S9+20=+20, S9+60=+60). Map to 0-255 for UI.
    // AB9AI bug: when poll order is freq → mode → smeter, the freq response
    // (e.g. "14250000") arrives while _expectSmeter is true. We must NOT
    // clear the expectation just because this integer is out of S-meter
    // range — the actual S-meter response is still on its way. Just fall
    // through and let the frequency path consume large integers.
    // Decimal-tolerant: wfview (and other rigctld-compatible servers) format
    // numerics as floats ("-40.800000"); hamlib proper sends integers. #77
    if (this._expectSmeter && /^-?\d+(\.\d+)?$/.test(line)) {
      const val = Math.round(parseFloat(line));
      if (val >= -200 && val <= 100) {
        this._expectSmeter = false;
        this._resolvePending('smeter');
        // Map: -54 -> 0 (S0), 0 -> 120 (S9), +60 -> 255 (S9+60)
        const scaled = Math.max(0, Math.min(255, Math.round((val + 54) * 255 / 114)));
        this.emit('log', `rx: ${val} -> smeter=${scaled}`);
        this.emit('smeter', scaled);
        return;
      }
    }

    // SWR response: hamlib `l SWR` returns float ratio (1.0..10.0+).
    // UI expects a 0-255 scale where val/60 + 1 = ratio (val=60 -> 2.0,
    // val=120 -> 3.0). Same out-of-range tolerance as smeter so a freq
    // response in the same poll cycle doesn't strand the expectation.
    if (this._expectSwr && /^-?\d+(\.\d+)?$/.test(line)) {
      const ratio = parseFloat(line);
      if (ratio >= 0.5 && ratio <= 100) {
        this._expectSwr = false;
        this._resolvePending('swr');
        const scaled = Math.max(0, Math.min(255, Math.round((ratio - 1.0) * 60)));
        this.emit('log', `rx: ${ratio} -> swr=${scaled}`);
        this.emit('swr', scaled);
        return;
      }
    }

    // ALC response: hamlib `l ALC` returns float 0.0..1.0.
    // UI expects 0-255 (val/255 = fraction).
    if (this._expectAlc && /^-?\d+(\.\d+)?$/.test(line)) {
      const frac = parseFloat(line);
      if (frac >= -0.01 && frac <= 1.5) {
        this._expectAlc = false;
        this._resolvePending('alc');
        const scaled = Math.max(0, Math.min(255, Math.round(frac * 255)));
        this.emit('log', `rx: ${frac} -> alc=${scaled}`);
        this.emit('alc', scaled);
        return;
      }
    }

    // Frequency: plain number (must be > 100 kHz to be a real frequency).
    // Decimal-tolerant for wfview-style "14242000.000000" responses. #77
    if (/^\d+(\.\d+)?$/.test(line)) {
      const hz = Math.round(parseFloat(line));
      if (!isNaN(hz) && hz > 100000) {
        this._resolvePending('freq');
        if (hz !== this._lastFreqHz) {
          this.emit('log', `rx: ${hz} -> freq=${(hz / 1000).toFixed(1)}kHz`);
          this._lastFreqHz = hz;
          this._maybeProbePowerScale(hz);
        }
        this.emit('frequency', hz);
      }
      return;
    }

    // Mode: uppercase letters 2-8 chars. This pattern is a catch-all, so it is
    // the last line of defence for any uppercase token that fell past its own
    // handler — and a VFO name is exactly that shape. In v1.9.23 an RPRT
    // disarmed the VFO/split expectations and the orphaned `VFOA` landed here
    // as a phantom mode, every poll cycle: the phone's mode chip read "VFOA",
    // and because both clients gate PTT and HALT on a voice-mode whitelist,
    // those buttons vanished a few seconds after connecting while FT8 (which
    // doesn't cross that gate) kept working. LZ3AW IC-7300 on 1.9.23.
    // Attribution (_pending) is what actually fixed it; this refuses the token
    // outright so a future desync degrades to a missed reading rather than to
    // an operator with no PTT button.
    if (/^[A-Z]{2,8}$/.test(line) && !line.startsWith('RPRT')) {
      if (RIGCTLD_NEVER_MODES.test(line)) {
        this.emit('log', `rx: ${line} — VFO/memory name, not a mode; ignored`);
        return;
      }
      this._expectPassband = true;
      this._resolvePending('mode');
      this._lastMode = line;
      this.emit('mode', line);
      this.emit('log', `rx: ${line} -> mode=${line}`);
      return;
    }

    // NB response already handled above (before frequency check)
    // This catches any remaining single-digit responses
    if (this._expectNb && /^[01]$/.test(line)) {
      this._expectNb = false;
      this.emit('nb', line === '1');
      return;
    }
  }

  get lastMode() { return this._lastMode; }
  set lastMode(m) { this._lastMode = m; }

  /** Return the resolved command table for the Table tab UI */
  getCommandTable() {
    const y = this._yaesuRaw;
    const entries = [
      { key: 'getFreq', label: 'Get Frequency', value: 'f' },
      { key: 'setFreq', label: 'Set Frequency', value: 'F {freq}' },
      { key: 'getMode', label: 'Get Mode', value: 'm' },
      { key: 'setMode', label: 'Set Mode', value: 'M {mode} 0' },
      { key: 'setTransmitOn', label: 'PTT On', value: (this._model.brand === 'Kenwood' && this._model.commands && this._model.commands.setTransmitOn === 'TX1;') ? 'T 3' : 'T 1' },
      { key: 'setTransmitOff', label: 'PTT Off', value: 'T 0' },
      { key: 'setNbOn', label: 'NB On', value: y ? 'w NB01;' : 'U NB 1' },
      { key: 'setNbOff', label: 'NB Off', value: y ? 'w NB00;' : 'U NB 0' },
      { key: 'getNb', label: 'Get NB', value: 'u NB' },
      { key: 'getSmeter', label: 'S-Meter', value: 'l STRENGTH' },
      { key: 'getSwr', label: 'SWR', value: 'l SWR' },
      { key: 'getAlc', label: 'ALC', value: 'l ALC' },
      { key: 'setRfGain', label: 'RF Gain', value: y ? 'w RG0{val};' : 'L RF {val}' },
      { key: 'setPower', label: 'TX Power', value: y ? 'w PC{val};' : 'L RFPOWER {val}' },
      { key: 'setFilter', label: 'Filter Width', value: 'M {mode} {hz}' },
      { key: 'setVfoA', label: 'VFO A', value: 'V VFOA' },
      { key: 'setVfoB', label: 'VFO B', value: 'V VFOB' },
      { key: 'setSplit', label: 'Split On', value: 'S 1 VFOB' },
      { key: 'setPowerOn', label: 'Power On', value: '\\set_powerstat 1' },
      { key: 'setPowerOff', label: 'Power Off', value: '\\set_powerstat 0' },
    ];
    // ATU
    const atuSeq = this.getAtuStartSequence();
    if (atuSeq && atuSeq.length > 0) {
      const atuStr = atuSeq.map(s => s.cmd.replace(/\n$/, '')).join(' -> ');
      entries.push({ key: 'atuTune', label: 'ATU Tune', value: atuStr });
    } else {
      entries.push({ key: 'atuTune', label: 'ATU Tune', value: 'U TUNER 1 -> G TUNE' });
    }
    // Extended Yaesu controls
    if (y) {
      entries.push({ key: 'setNbLevel', label: 'NB Level', value: 'w NL0{val};' });
      entries.push({ key: 'setAfGain', label: 'AF Gain', value: 'w AG0{val};' });
      entries.push({ key: 'setPreampOn', label: 'Preamp On', value: 'w PA01;' });
      entries.push({ key: 'setPreampOff', label: 'Preamp Off', value: 'w PA00;' });
      entries.push({ key: 'setAttenuatorOn', label: 'Atten On', value: 'w RA01;' });
      entries.push({ key: 'setAttenuatorOff', label: 'Atten Off', value: 'w RA00;' });
      entries.push({ key: 'setNrOn', label: 'NR On', value: 'w NR01;' });
      entries.push({ key: 'setNrOff', label: 'NR Off', value: 'w NR00;' });
      entries.push({ key: 'vfoCopyAB', label: 'VFO Copy A->B', value: 'w AB;' });
      entries.push({ key: 'vfoCopyBA', label: 'VFO Copy B->A', value: 'w BA;' });
    } else {
      const pre = this._preampDb || 10;
      const att = this._attDb || 12;
      entries.push({ key: 'setAfGain', label: 'AF Gain', value: 'L AF {val}' });
      entries.push({ key: 'setPreampOn', label: 'Preamp On', value: `L PREAMP ${pre}` });
      entries.push({ key: 'setPreampOff', label: 'Preamp Off', value: 'L PREAMP 0' });
      entries.push({ key: 'setAttenuatorOn', label: 'Atten On', value: `L ATT ${att}` });
      entries.push({ key: 'setAttenuatorOff', label: 'Atten Off', value: 'L ATT 0' });
      entries.push({ key: 'setNrOn', label: 'NR On', value: 'U NR 1' });
      entries.push({ key: 'setNrOff', label: 'NR Off', value: 'U NR 0' });
      entries.push({ key: 'setNrLevel', label: 'NR Level', value: 'L NR {val}' });
    }
    return entries;
  }
}

module.exports = { RigctldCodec, RPRT_MEANINGS, rprtMessage, kenwoodRawPower, KENWOOD_PC_PROBE_RIGIDS, civSetModeLine };
