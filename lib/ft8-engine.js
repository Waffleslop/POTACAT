/**
 * FT8 Engine — Core orchestrator for JTCAT.
 *
 * Manages:
 *  - 15-second decode cycles (FT8) / 7.5-second (FT4)
 *  - Audio buffer accumulation from any source
 *  - Decode via worker thread (ft8js WASM)
 *  - TX tone generation and scheduling
 *  - QSO state machine (Phase 3)
 *
 * Events emitted:
 *  - 'decode'    — { cycle, results: [{db, dt, df, text}] }
 *  - 'cycle'     — { number, mode, slot } — new decode cycle started
 *  - 'tx-start'  — { samples: Float32Array, message, freq, slot } — TX audio ready
 *  - 'tx-end'    — {} — TX period elapsed (safety PTT release)
 *  - 'status'    — { state, sync, nextCycle }
 *  - 'error'     — { message }
 */

const { EventEmitter } = require('events');
const { Worker } = require('worker_threads');
const path = require('path');
const JtcatParser = require('../renderer/jtcat-parser'); // shared callsign-shape checks (pure JS)
const JtcatLatency = require('./jtcat-latency');
const StationClock = require('./station-clock'); // slot timing may run on a corrected clock (time from the phone)
const FakeIt = require('./jtcat-fake-it'); // split operation: the tone rendered 1500-2000 Hz, main moves the dial
const { Msk144Stream } = require('./msk144-stream'); // MSK144 (#685): 7168-sample blocks while the cycle runs

// FT8 digital mode frequencies (kHz) per band
const DIGITAL_FREQS = {
  '160m': 1840,
  '80m':  3573,
  '60m':  5357,
  '40m':  7074,
  '30m': 10136,
  '20m': 14074,
  '17m': 18100,
  '15m': 21074,
  '12m': 24915,
  '10m': 28074,
  '6m':  50313,
  '2m': 144174,
  '1.25m': 222065,   // WSJT-X defaults for the bands above 2m
  '70cm': 432174,    // the x.174 calling channel, as 144.174 and 1296.174 (#1165)
  '23cm': 1296174,
};

// FT4 digital mode frequencies (kHz) per band
const FT4_FREQS = {
  '160m': 1840,
  '80m':  3568,
  '60m':  5357,
  '40m':  7047.5,
  '30m': 10140,
  '20m': 14080,
  '17m': 18104,
  '15m': 21140,
  '12m': 24919,
  '10m': 28180,
  '6m':  50318,
};

// FT2 digital mode frequencies (kHz) per band
const FT2_FREQS = {
  '160m': 1843,
  '80m':  3578,
  '60m':  5360,
  '40m':  7052,
  '30m': 10144,
  '20m': 14084,
  '17m': 18108,
  '15m': 21144,
  '12m': 24923,
  '10m': 28184,
};

/** Return the correct frequency table for a given mode. */
function freqsForMode(mode) {
  if (mode === 'FT4') return FT4_FREQS;
  if (mode === 'FT2') return FT2_FREQS;
  return DIGITAL_FREQS;
}

const SAMPLE_RATE = 12000;
const FT8_CYCLE_SEC = 15;
const FT4_CYCLE_SEC = 7.5;
const FT2_CYCLE_SEC = 3.8;
// WSPR is a slow propagation-beacon mode on a 120 s (2-minute) T/R window. It
// has NO QSO state machine — capture a full window, hand it to the (separate,
// GPLv3) wsprd process for decode, emit spots. Aligns to even minutes, which
// `now % cycleMs === 0` already gives since the epoch is on a 2-min boundary.
const WSPR_CYCLE_SEC = 120;
// Per-mode RX buffer = exactly one T/R period of audio. Derive all three from
// the cycle length so they can't drift apart: FT2 was hardcoded 45000 (3.75 s)
// while its cycle is 3.8 s, so the ring wrapped ~50 ms early every period and
// shaved the window. K3SBP 2026-06-10.
const FT8_SAMPLES = Math.round(SAMPLE_RATE * FT8_CYCLE_SEC); // 180,000
const FT4_SAMPLES = Math.round(SAMPLE_RATE * FT4_CYCLE_SEC); //  90,000
const FT2_SAMPLES = Math.round(SAMPLE_RATE * FT2_CYCLE_SEC); //  45,600
const WSPR_SAMPLES = Math.round(SAMPLE_RATE * WSPR_CYCLE_SEC); // 1,440,000
const FT2_TX_DURATION_MS = 2520; // 105 * 288 / 12000 * 1000

// How far before the slot boundary the decode snapshot fires. This is a
// TX-prep head start (advance the QSO state machine + pre-encode the next
// message before the TX boundary), but it also sets the END of the decoded
// window: the window ends at (slotEnd - DECODE_LEAD_MS - pipelineDelay) in
// air time, and an FT8 transmission runs to ~13.14 s of the 15 s slot. At
// the old 1500 ms lead that left only ~360 ms of slack for capture latency,
// so any real dax_rx/soundcard delay clipped the tail of every signal and
// dropped the weakest decodes (K3SBP 2026-06-14, Flex dax_rx ~0.6 s lag).
// 800 ms keeps ample time for a native pre-encode (single FT8 message =
// milliseconds) while recovering ~700 ms of capture margin. FT4's 7.5 s
// slot has plenty of slack either way.
const DECODE_LEAD_MS = 800;
// MSK144 (#685). The audio is always centred on 1500 Hz (tones 1000/2000 Hz).
const MSK144_TX_FREQ = 1500;
// PTT safety stop this long before the period ends (the audio itself ends
// 0.7 s before it, lib/msk144-stream.js TX_TAIL_SEC).
const MSK144_SAFETY_LEAD_MS = 250;
// Blocks owed by the worker before the oldest new one is dropped: a slow
// PC keeps up by skipping, never by decoding seconds behind.
const MSK144_MAX_OUTSTANDING = 3;
// Decode depth falls back from Deep to Normal after this many dropped blocks.
const MSK144_LAG_FALLBACK_DROPS = 6;
// Wait-for-decode at the TX boundary (AB1EX 2026-09-30, on 1.11.0). The decode
// of the slot that just ended decides what to send next: the next step of the
// QSO, or nothing at all when the no-reply limit is reached. On a PC whose
// decoder finishes a few hundred ms into the next slot, the boundary used to
// key the OLD message first, so every step went out twice and a give-up
// arrived as a one-second key-up. In a QSO the boundary now waits for that
// decode, up to this long, then transmits with late start (the tail stays on
// time, see computeLateStartPlan). FT8 with late start only; anything else
// keeps the boundary exactly as it was.
const TX_DECODE_WAIT_MAX_MS = 2500;
// A decode job older than this is not waited for (a stalled worker must never
// silence TX).
const TX_DECODE_WAIT_STALE_MS = 6000;
// While a QSO or CQ is in progress the FT8 decode has to be back before the
// next slot begins, or the transmission that answers it goes out with the
// previous message. The multi-pass decoder (#87) costs 0.35-0.7 s a busy slot
// on a fast PC and several times that on a slow one, so it is handed a time
// budget that ends this far before the boundary (room for the QSO state
// machine and the encode of the next message, which queues behind the decode
// on the same worker). Out of time it keeps what the pre-#87 one-pass decoder
// would have found. AB1EX 2026-09-27: every step of every QSO sent twice, and
// "tries" never counted, on 1.10.24+; 1.10.13 was fine.
const DECODE_REPLY_MARGIN_MS = 250;
const DECODE_MIN_BUDGET_MS = 100;
// A cycle that captured less than this share of its slot is not decoded, and
// counts as starved for the audio-capture restart watchdog.
const PARTIAL_CYCLE_FRACTION = 0.5;

// TX envelope durations — number of samples the actual modulated message
// occupies. ft8js's encode() returns a buffer padded with silence to fill
// the full cycle (180,000 samples for FT8). Playing the padded buffer keeps
// PTT keyed through ~2.4 s of silence after the last symbol, eating into
// the next slot's RX window. Truncating to the envelope length cuts the
// dead carrier. Numbers are samples-per-symbol × symbol-count at 12 kHz:
//   FT8: 79 symbols × 1920 samples/symbol = 151,680  (12.64 s)
//   FT4: 105 symbols × 576 samples/symbol = 60,480   (5.04 s)
const FT8_TX_SAMPLES = 151680;
const FT4_TX_SAMPLES = 60480;
const FT2_TX_SAMPLES = Math.round(SAMPLE_RATE * FT2_TX_DURATION_MS / 1000); // 30,240

// Late-start TX (WSJT-X waveform-truncation parity) ------------------------
// When a user-tap reply lands later than the 500 ms pad window, WSJT-X does
// NOT defer to the next cycle — it skips the leading channel symbols and
// transmits the remainder, staying locked to the symbol clock so the tail
// still lands on the normal interval boundary. Because the pre-rendered
// buffer's TAIL is unchanged, PTT-off stays on time (slot+13.14 s) and does
// NOT bleed into the responder's next slot — this is the crucial distinction
// from the reverted 2026-05-08 "pad-and-play-full-buffer late" path, which
// pushed the whole envelope late and truncated the responder's reply Costas.
// The leading Costas array is sacrificed; the receiver re-syncs on the middle
// and end Costas arrays. Per Franke/Somerville/Taylor (QEX Jul/Aug 2020) a
// reply to a CQ (the caller decodes with AP "mycall") survives to ~8 s late,
// with a graceful step down near the middle-Costas boundary ~6.5 s rather
// than a cliff. We cap conservatively below that so the middle Costas and a
// useful run of data symbols always survive.
const LATE_START_TX_MAX_MS = 7000;   // never fire later than this into the slot
const LATE_START_PTT_SETTLE_MS = 80; // let PTT key before audio; skipped from
                                     // the buffer too, so symbol alignment holds
const LATE_START_RAMP_MS = 20;       // raised-cosine head ramp = T/8 GFSK ramp
// FT4 late start (chucktate 2026-11-05: a tap on an FT4 CQ from ECHOCAT went
// out a whole cycle late). FT4's slot is 7.5 s and its decode lands ~0.7 s
// before the boundary, so a human tap on the decode arrives 0.5-2.5 s into
// the slot to answer in, past the 500 ms pad window: every such tap waited
// two periods (15 s). WSJT-X starts late in FT4 as in FT8. The cap skips at
// most 2.0 s of the 5.04 s envelope (the first Costas array, ~30 data symbols
// and the second Costas array), a smaller share than the FT8 cap skips of
// FT8's; the last two Costas arrays and the tail always go out on time.
const FT4_LATE_START_TX_MAX_MS = 2500;

class Ft8Engine extends EventEmitter {
  constructor() {
    super();
    this._worker = null;
    this._workerReady = false;
    this._mode = 'FT8'; // 'FT8' | 'FT4' | 'FT2' | 'WSPR'
    this._wsprDialMHz = 14.0956; // USB dial for WSPR decode (20 m default)
    this._running = false;
    // Polling tick — replaces the previous setTimeout-based _scheduleCycle
    // / _scheduleTx pair. A single 100 ms interval re-evaluates "is it
    // time to decode?" and "is it time to TX?" on every fire. Eliminates
    // the entire class of "JS timer fired ~1 ms early and slot parity
    // misclassified" bugs that bit FT8 QSOs (K3SBP HK3YL 2026-05-14:
    // TX every 15 s instead of every 30 s because the slot-boundary
    // setTimeout fired at wall :44.999 instead of :45.000, evaluated
    // slot as still-even, and bled audio into the responder's odd
    // slot). Matches WSJT-X's guiUpdate architecture. _lastCycleFire-
    // Slot / _lastTxFireSlot dedupe so each event fires at most once
    // per slot regardless of how many ticks land inside it.
    this._tickTimer = null;
    this._tickIntervalMs = 100;
    this._lastCycleFireSlot = -1;
    this._lastTxFireSlot = -1;
    this._cycleNumber = 0;
    this._msgId = 0;
    this._decodeJobSlots = new Map(); // decode job id -> slot its audio came from
    this._decodeJobPeriods = new Map(); // decode job id -> wall-clock start (ms) of that slot
    this._lateDecodes = 0; // FT8 decodes that ran out of time or came back after the next slot began

    // Audio buffer accumulation
    this._audioBuffer = new Float32Array(FT8_SAMPLES);
    this._audioOffset = 0;
    // Counts samples appended via feedAudio() since the last cycle-boundary
    // grab. Used to detect a stalled audio capture: a healthy cycle should
    // see roughly bufLen new samples (180000 for FT8). The previous heuristic
    // checked the absolute circular-buffer position, which always lands near
    // zero after the first wrap and triggered spurious "silent" warnings on
    // every healthy cycle (K3SBP 2026-05-04 — false positives during a
    // successful W4MAA QSO with 14/8/11/12 decodes).
    this._samplesSinceCycle = 0;
    this._feedDiag = 0;
    this._zeroDecodeCycles = 0;
    this._hasEverDecoded = false;
    this._lastCycleMax = 0;

    // Soundcard / pipeline latency calibration. WSJT-X has the same setting
    // under "Audio: Soundcard time delay". Positive ms means our captured
    // audio arrives N ms after wall clock — we subtract it from "now" when
    // computing slot positions, scheduling TX, and reporting decoded DT, so
    // reported DTs align with WSJT-X. K0OTC 2026-05-04: JTCAT showed DT=
    // +2.5..2.7 on signals WSJT-X reported DT=+0.2..0.3 on the same audio,
    // a constant ~2.3 s pipeline lag that pushed his TX off the slot
    // boundary and broke QSO completion.
    //
    // Auto-calibration: per-cycle median of raw decoded DTs, smoothed across
    // a rolling window of recent cycles. Most stations have NTP-tight clocks,
    // so the median over a few hundred decodes converges to the local
    // pipeline lag. Manual setAudioLatencyMs() or settings.jtcatAudioLatency
    // ManualMs disables auto and pins the value.
    this._audioLatencyMs = 0;
    this._audioLatencyAuto = true;
    this._audioLatencyMedians = []; // rolling window of per-cycle DT medians (raw, pre-correction)
    this._audioLatencyRefusedMs = null; // measured, but past the automatic limit (lib/jtcat-latency.js, #1233)

    // Hold TX frequency (WSJT-X "Hold Tx Freq" parity): when true, AUTO
    // setTxFreq() calls — QSO state machine, decode-click station-follow,
    // auto-answer, quiet-freq pickers — are ignored so the pinned freq stays
    // put while RX tracks the responder. The OPERATOR can still move it
    // deliberately (TX box / waterfall) via setTxFreq(hz, {operator:true}),
    // and the new spot becomes the held value (_txFreq IS the held value).
    // KF0U 2026-07-17: the old everything-blocked gate swallowed the user's
    // own 2850 Hz selection and pinned TX at the 1500 default all session.
    this._holdTxFreq = false;

    // Late-start TX cap (ms-into-cycle). 0 = strict slot-boundary parity:
    // a user-tap reply past the 500 ms pad window defers to the next cycle.
    // When > 0, tryImmediateTx() will still fire up to this many ms late and
    // truncate the waveform (see LATE_START_* above). Set from settings via
    // setLateStartTx(); default off until main applies the persisted value.
    this._lateStartTxMs = 0;

    // AP (a priori) decode context — the RX mirror of late-start TX. When
    // enabled and myCall is set, the native decoder runs extra "AP mycall" /
    // "AP both" passes to recover marginal or late-started replies addressed to
    // us (e.g. someone answering our CQ 5 s late, leading Costas gone). myCall
    // is authoritative from settings (set via setApContext); dxCall (the
    // stronger both-calls hypothesis) is auto-derived from our directed TX
    // message in setTxMessage(), so it tracks the QSO with no extra wiring.
    this._apDecode = true;
    this._apMyCall = '';
    this._apDxCall = '';

    // TX state
    this._txEnabled = false;
    // Auto Seq: when true (default), the QSO state machine auto-advances
    // on each matching decode (RR73 -> 73 -> done, etc.). When false, the
    // engine still records what was heard but does not compose the next
    // TX — the user drives phases manually via the Skip button. ECHOCAT
    // mobile exposes this as a pill on the FT8 screen. (Gap 12,
    // 2026-05-04.)
    this._autoSeq = true;
    this._txFreq = 1500; // Hz audio offset
    this._rxFreq = 1500;
    this._txMessage = '';
    // The message that went on the air and the wall-clock start of the slot
    // it went out in (#1174). Read ONLY by the own-TX echo guard, so an echo
    // of the last over is still dropped after HALT clears _txMessage.
    this._onAirTx = null; // { text, periodStartMs }
    this._txSlot = 'auto'; // 'auto' | 'even' | 'odd'
    this._slotLock = null; // operator's TX slot lock ('even' | 'odd'), lib/jtcat-tx-slot.js
    this._txSamples = null; // pre-encoded audio cache
    this._reEncodePending = false; // set by _preEncode when called during in-flight encode
    this._txEncoding = false;
    this._txEncodedMsg = ''; // message that _txSamples corresponds to
    this._txEncodedFreq = 0; // freq that _txSamples corresponds to
    // Split operation "Fake It" (lib/jtcat-fake-it.js). Off unless main turns it
    // on for THE single-band engine; multi-slice engines never shift (nothing
    // moves their dial). _txEncodedShift is the dial shift the cached audio was
    // rendered for, and rides tx-start as dialShiftHz.
    this._fakeIt = false;
    this._txEncodedShift = 0;
    this._txActive = false; // true while TX audio is playing
    this._txEndTimer = null;
    this._lastRxSlot = null; // slot of last received decode cycle
    this._lockedTxSlot = null; // locked opposite slot for TX (set when TX enabled)
    this._consecutiveTxCount = 0; // consecutive TX cycles without monitoring
    this._lastTxCycleNum = -1; // cycle number of last TX
    this._maxConsecutiveTx = 5; // safety: max TX cycles before forced monitor
    // MSK144 (#685): streaming receive state. See _mskFeed / _mskBatch.
    this._mskTrSec = 15;
    this._mskStream = null;
    this._mskOpts = { depth: 3, ntol: 200, myCall: '', hisCall: '', sh: false };
    this._mskDepthFallback = false; // Deep dropped to Normal because the worker lagged
    this._mskOutstanding = 0;
    this._mskDropped = 0;
    this._mskPings = [];            // this and recent periods' pings, until their batch goes out
    this._mskBatchedPeriods = new Set();
    this._mskDecoder = '';          // 'native' | 'wasm', from the worker

    // Pending decode callbacks
    this._pending = new Map();

    // Worker watchdog. Luk OneLD reported FT8 silently stopping decoding
    // with audio + WF still flowing (2026-05-12) — the worker thread or
    // its native addon hung without crashing, so the existing exit/error
    // handlers in _spawnWorker never fired and the existing zero-decode
    // detector (line ~564) never tripped because that one needs the
    // worker to be responsive enough to *send back* zero-decode results.
    // The watchdog covers the harder failure: worker stops responding
    // entirely. Every received message refreshes _lastWorkerResponseMs;
    // every cycle boundary checks whether we've gone too long without one
    // and respawns if so.
    this._lastWorkerResponseMs = 0;
    // When the oldest request still unanswered was sent (0 = nothing asked).
    // The watchdog judges ONLY that: with no audio the engine posts no decode,
    // the worker rightly says nothing, and silence measured from its last
    // reply respawned a healthy worker every 2.5 cycles (W4DLG 2026-10-25,
    // "watchdog fire #5" in four minutes while his capture device was missing).
    this._workerAwaitSince = 0;
    this._workerWatchdogFires = 0;
  }

  /**
   * Start the engine — spawns worker, begins cycle timing.
   */
  start() {
    if (this._running) return;
    this._running = true;
    this._spawnWorker();
    this._startTick();
    this.emit('status', { state: 'running', mode: this._mode });
  }

  /**
   * Stop the engine — kills worker, clears timers.
   */
  stop() {
    this._running = false;
    this._stopTick();
    if (this._txEndTimer) {
      clearTimeout(this._txEndTimer);
      this._txEndTimer = null;
    }
    if (this._txActive) {
      this._txActive = false;
      this.emit('tx-end', {});
    }
    if (this._worker) {
      this._worker.terminate();
      this._worker = null;
      this._workerReady = false;
    }
    this._audioOffset = 0;
    this._txSamples = null;
    this._txEncoding = false;
    this._pending.clear();
    // Clear the watchdog timestamp so a subsequent start() gets a clean
    // grace window (worker spawn re-seeds it, but zeroing here means an
    // interleaved cycle-boundary fire while stopped is a no-op).
    this._lastWorkerResponseMs = 0;
    this._workerAwaitSince = 0;
    this.emit('status', { state: 'stopped' });
  }

  /**
   * Re-baseline timing after the OS clock was corrected mid-session (e.g. a
   * w32tm resync stepped it by ~10 s). The slot math is all live StationClock.now(),
   * so RX *would* self-heal — but a clock step poisons a cluster of secondary
   * state that nothing else re-derives, which is why decoding previously
   * needed a full app restart to recover. This resets exactly that state (the
   * same set start()/the constructor reset, minus the worker kill), so the
   * next clean boundary aligns to true UTC. K3SBP 2026-06-10.
   */
  reBaseline() {
    if (!this._running) return;
    // 1. Flush audio captured under the old timeline.
    this._audioBuffer = new Float32Array(this._audioBuffer.length);
    this._audioOffset = 0;
    this._samplesSinceCycle = 0;
    // 2. Re-arm the slot-fire dedupe so the next correct boundary fires (a
    //    backward step left these holding a now-future slot index).
    this._lastCycleFireSlot = -1;
    this._lastTxFireSlot = -1;
    // 3. Drop the poisoned auto-latency calibration (respect a manual pin).
    this._audioLatencyMedians = [];
    this._setLatencyRefused(null);
    if (this._audioLatencyAuto && this._audioLatencyMs !== 0) {
      const from = this._audioLatencyMs;
      this._audioLatencyMs = 0;
      this.emit('audio-latency-changed', { ms: 0, auto: true, from, reason: 'rebaseline' });
    }
    // 4. Drop slot/TX parity + silence counters derived under the bad clock.
    this._lastRxSlot = null;
    this._lockedTxSlot = null;
    this._silentCycles = 0;
    this._silentRestarts = 0;
    // 5. Stop the clock jump from tripping a spurious worker respawn.
    this._lastWorkerResponseMs = StationClock.now();
    this.emit('log', 'Clock corrected — re-baselined FT8 timing (no restart needed)');
    this.emit('status', { state: 'running', mode: this._mode, rebaselined: true });
  }

  /**
   * Feed audio samples into the engine.
   * Call this continuously as audio arrives from DAX or soundcard.
   * @param {Float32Array} samples — mono audio at 12000 Hz
   */
  feedAudio(samples) {
    if (!this._running) return;
    if (!samples || !samples.length) return;
    if (this._mode === 'MSK144') {
      this._samplesSinceCycle += samples.length;
      this._mskFeed(samples);
      return;
    }
    const bufLen = this._audioBuffer.length;
    // Diagnostic: check for zero-filled IPC data (macOS audio capture issue).
    // Skipped during TX — the rig's RX is intentionally muted while we're
    // keying, so zeros are expected and don't indicate a dead capture.
    // (K3SBP 2026-06-02: log was spamming during every JTCAT TX cycle.)
    if (!this._txActive && this._feedDiag++ % 200 === 0) {
      let maxAbs = 0;
      for (let j = 0; j < Math.min(100, samples.length); j++) maxAbs = Math.max(maxAbs, Math.abs(samples[j]));
      if (maxAbs === 0 && this._feedDiag > 1) {
        console.log(`[JTCAT] feedAudio #${this._feedDiag}: all zeros (len=${samples.length}) — audio capture may be dead`);
      }
    }
    for (let i = 0; i < samples.length; i++) {
      this._audioBuffer[this._audioOffset] = samples[i];
      this._audioOffset++;
      if (this._audioOffset >= bufLen) {
        this._audioOffset = 0;
      }
    }
    this._samplesSinceCycle += samples.length;
  }

  /**
   * Set mode: 'FT8' or 'FT4'
   */
  setMode(mode) {
    const prev = this._mode;
    this._mode = (mode === 'FT4') ? 'FT4' : (mode === 'FT2') ? 'FT2' : (mode === 'WSPR') ? 'WSPR' : (mode === 'MSK144') ? 'MSK144' : 'FT8';
    // Resize audio buffer for each mode's cycle length
    if (this._mode !== prev) {
      const newSize = this._mode === 'WSPR' ? WSPR_SAMPLES : this._mode === 'FT2' ? FT2_SAMPLES : this._mode === 'FT4' ? FT4_SAMPLES : FT8_SAMPLES;
      this._audioBuffer = new Float32Array(newSize);
      this._audioOffset = 0;
      // Invalidate pre-encoded TX (encode type changes)
      this._txSamples = null;
      this._txEncodedMsg = '';
      // Reset slot state — stale slot from previous mode can cause TX on wrong slot
      this._lastRxSlot = null;
      this._lockedTxSlot = this._slotLock || null; // the operator's lock holds across FT8/FT4/FT2
      // Slot-fire dedupe counters reset on mode change. Slot numbering is
      // tied to the cycle length, so a slot index from the previous mode
      // doesn't carry over meaning to the new mode and could falsely
      // suppress an early-tick fire in the new cadence.
      this._lastCycleFireSlot = -1;
      this._lastTxFireSlot = -1;
      // The worker watchdog tolerates 2.5 cycle lengths of silence, and the
      // cycle length just changed. Leaving WSPR (120 s) for FT8 (15 s) with
      // the stamp of the last WSPR decode — legitimately up to two minutes
      // old — fired the watchdog at the first FT8 boundary (41.3 s > 37.5 s,
      // K3SBP 2026-09-13) and respawned a perfectly healthy worker. Give the
      // new cadence its full grace window. Zero means no worker is alive
      // (stopped / never started) and the spawn will seed it.
      if (this._lastWorkerResponseMs) this._lastWorkerResponseMs = StationClock.now();
      if (this._mode === 'MSK144') {
        this._txFreq = MSK144_TX_FREQ;
        this._mskReset();
      } else if (prev === 'MSK144') {
        this._mskStream = null;
        this._mskPings = [];
      }
    }
  }

  // ── MSK144 (#685) ───────────────────────────────────────────────────
  // Receive runs while the cycle runs, as WSJT-X does: every 3584 samples
  // the last 7168 go to the worker, and each decode is a 'msk144-ping'
  // event at once. DECODE_LEAD_MS before the cycle ends, the cycle's pings
  // go out as one ordinary 'decode' batch (mode 'MSK144'), so the QSO
  // machines, logging and every surface take it like an FT8 cycle.

  /**
   * MSK144 options: { trSec: 15|30, depth: 1|2|3, ntol: Hz, myCall, hisCall, sh }.
   * myCall/hisCall feed the decoder's Sh hash check and its hash table.
   */
  setMsk144Options(opts) {
    const o = opts || {};
    if (o.trSec != null) {
      const tr = Number(o.trSec) === 30 ? 30 : 15;
      if (tr !== this._mskTrSec) {
        this._mskTrSec = tr;
        if (this._mode === 'MSK144') {
          // The slot grid changed: the old cycle's state and parity mean nothing.
          this._lastRxSlot = null;
          this._lastCycleFireSlot = -1;
          this._lastTxFireSlot = -1;
          this._txSamples = null;
          this._txEncodedMsg = '';
          this._mskReset();
        }
      }
    }
    if (o.depth != null) {
      const d = Math.max(1, Math.min(3, Math.round(Number(o.depth)) || 3));
      this._mskOpts.depth = d;
      this._mskDepthFallback = false;
      this._mskDropped = 0;
    }
    if (o.ntol != null) this._mskOpts.ntol = Math.max(10, Math.min(400, Math.round(Number(o.ntol)) || 200));
    if (o.myCall != null) this._mskOpts.myCall = String(o.myCall || '').toUpperCase().trim();
    if (o.hisCall != null) this._mskOpts.hisCall = String(o.hisCall || '').toUpperCase().trim();
    if (o.sh != null) this._mskOpts.sh = !!o.sh;
  }

  /** What the MSK144 receiver is doing, for the pop-out's status line. */
  msk144Status() {
    return {
      trSec: this._mskTrSec,
      depth: this._mskDepthFallback ? 2 : this._mskOpts.depth,
      depthSetting: this._mskOpts.depth,
      depthFallback: this._mskDepthFallback,
      ntol: this._mskOpts.ntol,
      sh: this._mskOpts.sh,
      decoder: this._mskDecoder,
    };
  }

  _mskReset() {
    if (!this._mskStream) this._mskStream = new Msk144Stream({ cycleSec: this._mskTrSec });
    else this._mskStream.setCycleSec(this._mskTrSec);
    this._mskStream.reset();
    this._mskPings = [];
    this._mskBatchedPeriods = new Set();
    this._mskOutstanding = 0;
    if (this._worker && this._workerReady) {
      try { this._worker.postMessage({ type: 'msk144-reset', id: ++this._msgId }); } catch {}
    }
  }

  _mskFeed(samples) {
    if (!this._mskStream) this._mskReset();
    // Our own transmission is not received: the radio's receiver is muted
    // or deaf, and a monitor loop would decode us. The stream re-anchors
    // on the clock when receive resumes.
    if (this._txActive) return;
    const blocks = this._mskStream.push(samples, this._adjustedNow());
    if (!blocks.length || !this._worker || !this._workerReady) return;
    const cycleMs = this._mskTrSec * 1000;
    for (const b of blocks) {
      if (this._mskOutstanding >= MSK144_MAX_OUTSTANDING) {
        this._mskLagged();
        continue;
      }
      this._mskOutstanding++;
      const d = new Date(b.periodStartMs);
      const nutc = d.getUTCHours() * 10000 + d.getUTCMinutes() * 100 + d.getUTCSeconds();
      const slot = Math.floor(b.periodStartMs / cycleMs) % 2 === 0 ? 'even' : 'odd';
      if (!this._workerAwaitSince) this._workerAwaitSince = StationClock.now();
      this._worker.postMessage({
        type: 'msk144-block', id: ++this._msgId, samples: b.samples.buffer,
        periodStartMs: b.periodStartMs, slot, nutc, tsec: b.tsec,
        rxFreq: MSK144_TX_FREQ, ntol: this._mskOpts.ntol,
        depth: this._mskDepthFallback ? Math.min(2, this._mskOpts.depth) : this._mskOpts.depth,
        myCall: this._mskOpts.myCall || this._apMyCall || '', hisCall: this._mskOpts.hisCall, sh: this._mskOpts.sh,
      }, [b.samples.buffer]);
    }
  }

  _mskLagged() {
    this._mskDropped++;
    if (!this._mskDepthFallback && this._mskOpts.depth >= 3 && this._mskDropped >= MSK144_LAG_FALLBACK_DROPS) {
      this._mskDepthFallback = true;
      this.emit('log', 'MSK144: this PC could not keep up with Deep decoding, so it now decodes at Normal depth');
      this.emit('msk144-status', this.msk144Status());
    } else if (this._mskDropped === 1 || this._mskDropped % 50 === 0) {
      this.emit('log', `MSK144: the decoder fell behind and skipped ${this._mskDropped} audio block${this._mskDropped === 1 ? '' : 's'} this session`);
    }
  }

  _mskOnPing(msg) {
    if (this._mskOutstanding > 0) this._mskOutstanding--;
    const r = msg.result;
    if (this._mode !== 'MSK144' || !r || !r.text) return;
    const text = String(r.text).trim();
    // Own-TX echo guard (#1174), as for FT8: our message, or the one that
    // went on the air in this period, can only be us.
    const norm = (t) => String(t || '').toUpperCase().replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
    const onAir = (this._onAirTx && this._onAirTx.periodStartMs === msg.periodStartMs) ? this._onAirTx.text : '';
    if ([this._txMessage, onAir].filter(Boolean).map(norm).includes(norm(text))) {
      this.emit('log', `Dropped own-TX echo decode ("${text}") — the radio is feeding transmit audio back to the decoder (check MONI / USB audio loopback settings)`);
      return;
    }
    const cycleMs = this._mskTrSec * 1000;
    const ping = {
      text,
      db: Math.max(-8, Math.min(24, Math.round(Number(r.db) || 0))),
      dt: 0,
      df: Math.round(Number(r.freq) || MSK144_TX_FREQ),
      tPing: Math.round((Number(r.t) || 0) * 10) / 10,
      frames: r.frames | 0,
      averaged: !!r.averaged,
      sh: !!r.sh,
      late: this._mskBatchedPeriods.has(msg.periodStartMs),
      slot: Math.floor(msg.periodStartMs / cycleMs) % 2 === 0 ? 'even' : 'odd',
      periodStartMs: msg.periodStartMs,
    };
    this._mskPings.push(ping);
    if (this._mskPings.length > 200) this._mskPings.shift();
    this._hasEverDecoded = true;
    this.emit('msk144-ping', { mode: 'MSK144', periodStartMs: msg.periodStartMs, slot: ping.slot, trSec: this._mskTrSec, ping });
  }

  /**
   * The cycle's batch: every ping of this period not yet sent, plus pings
   * from earlier periods that decoded after their own batch went out
   * (marked late). Pure apart from consuming _mskPings.
   */
  _mskBatch(periodStartMs) {
    this._mskBatchedPeriods.add(periodStartMs);
    if (this._mskBatchedPeriods.size > 8) this._mskBatchedPeriods.delete(this._mskBatchedPeriods.values().next().value);
    const out = [];
    const keep = [];
    for (const p of this._mskPings) {
      if (p.periodStartMs <= periodStartMs) {
        if (p.periodStartMs < periodStartMs) p.late = true;
        out.push(p);
      } else keep.push(p);
    }
    this._mskPings = keep;
    // WSJT-X's dupe rule already ran in the decoder (one copy per message per
    // cycle unless stronger); keep the strongest copy of each message here.
    const best = new Map();
    for (const p of out) {
      const k = p.periodStartMs + '|' + p.text;
      const b = best.get(k);
      if (!b || p.db > b.db) best.set(k, p);
    }
    return [...best.values()].sort((a, b) => (a.periodStartMs - b.periodStartMs) || (a.tPing - b.tPing));
  }

  /**
   * Set the WSPR USB dial frequency (MHz). Passed to wsprd so it can report
   * absolute spot frequencies and select the band. No effect outside WSPR.
   */
  setWsprDial(mhz) {
    const m = Number(mhz);
    if (Number.isFinite(m) && m > 0) this._wsprDialMHz = m;
  }

  /**
   * Set TX audio frequency offset (Hz within passband).
   * With _holdTxFreq on, AUTO calls (state machine, decode-click follow,
   * quiet-freq pickers) are skipped — the pinned freq stays put. Pass
   * opts.operator = true for a DELIBERATE operator move (TX box, waterfall):
   * it bypasses the hold and becomes the new held value, matching WSJT-X's
   * "Hold Tx Freq" (hold stops auto-follow, never the operator).
   */
  setTxFreq(hz, opts) {
    const operator = !!(opts && opts.operator);
    if (this._mode === 'MSK144') { this._txFreq = MSK144_TX_FREQ; return; } // MSK144 is always 1500 Hz
    if (this._holdTxFreq && !operator) {
      // Log so users can see why TX freq isn't tracking the decode they
      // clicked. Don't mutate _txFreq.
      this.emit('log', `setTxFreq(${hz}) ignored — Hold TX Freq is on (TX stays at ${this._txFreq} Hz)`);
      return;
    }
    this._txFreq = Math.max(100, Math.min(3000, hz));
    if (this._holdTxFreq && operator) {
      this.emit('log', `TX freq moved to ${this._txFreq} Hz by operator — Hold TX Freq now pins here`);
    }
    // Invalidate cached samples if freq changed
    if (this._txEncodedFreq !== this._txFreq) this._preEncode();
  }

  /**
   * Calibration: subtract this many ms from the decoded DT and from the time
   * of an MSK144 ping. Receive only: _tick, slot parity and every TX path use
   * the wall clock. Negative values shift the other direction (capture is
   * ahead of wall clock).
   *
   * Calling this from a UI / settings handler pins the value and turns auto-
   * calibration off. Use setAudioLatencyAuto(true) to re-enable adaptive
   * tuning.
   */
  setAudioLatencyMs(ms) {
    const v = parseInt(ms, 10);
    this._audioLatencyMs = isNaN(v) ? 0 : Math.max(-3000, Math.min(3000, v));
    this._audioLatencyAuto = false;
    this._audioLatencyMedians = [];
    this._setLatencyRefused(null);
  }

  /** Toggle adaptive latency calibration. */
  setAudioLatencyAuto(on) {
    this._audioLatencyAuto = !!on;
    if (!this._audioLatencyAuto) return;
    this._audioLatencyMedians = [];
    this._audioLatencyMs = JtcatLatency.autoStartMs(this._audioLatencyMs); // a hand-set value past the limit does not carry over
    this._setLatencyRefused(null);
  }

  /** Remember a measured value the automatic limit turned down (null = none), and say when that changes. */
  _setLatencyRefused(ms) {
    if (ms === this._audioLatencyRefusedMs) return;
    const from = this._audioLatencyRefusedMs;
    this._audioLatencyRefusedMs = ms;
    this.emit('audio-latency-refused', { measuredMs: ms, from, ms: this._audioLatencyMs });
  }

  /**
   * Seed the auto-calibration's STARTING point without pinning it (unlike
   * setAudioLatencyMs, which turns auto off). A fresh engine starts at 0 and
   * spends the first ~3 cycles with the wrong slot-parity / DT-report / TX-
   * scheduling baseline while the auto loop re-derives the pipeline lag from
   * decoded DTs — wasted on every band/mode change and QSY (each one builds a
   * brand-new engine). Seeding from the last persisted value makes a restart
   * start warm; auto stays ON and keeps refining. No-op under a manual pin or
   * on a bad value. K3SBP 2026-06-14.
   */
  seedAudioLatencyMs(ms) {
    if (!this._audioLatencyAuto) return; // a manual pin wins
    const v = parseInt(ms, 10);
    if (isNaN(v)) return;
    this._audioLatencyMs = JtcatLatency.autoStartMs(v); // a saved value past the limit starts at 0 (#1233)
  }

  /** Pin TX frequency — block setTxFreq() calls from auto-progression. */
  setHoldTxFreq(on) {
    this._holdTxFreq = !!on;
    this.emit('log', `Hold TX Freq: ${this._holdTxFreq ? 'ON' : 'off'}`);
  }

  /** Split operation "Fake It": render the tone at 1500-2000 Hz; main shifts the dial. */
  setFakeIt(on) {
    const v = !!on;
    if (v === this._fakeIt) return;
    this._fakeIt = v;
    if (this._txMessage && this._txEncodedShift !== this._txShiftNow()) this._preEncode();
  }

  /** The dial shift a transmission at the current TX offset needs (0 = none). */
  _txShiftNow() {
    return FakeIt.shiftFor({ enabled: this._fakeIt, mode: this._mode, txAudioHz: this._txFreq });
  }

  /**
   * Enable/disable late-start TX (WSJT-X waveform-truncation parity).
   * @param {boolean|number} v — true = use the default cap (LATE_START_TX_MAX_MS),
   *   false/0 = strict boundary parity, or a numeric ms cap (clamped).
   */
  setLateStartTx(v) {
    let cap;
    if (v === true) cap = LATE_START_TX_MAX_MS;
    else if (v === false || v == null) cap = 0;
    else { cap = parseInt(v, 10); if (isNaN(cap) || cap <= 0) cap = 0; }
    this._lateStartTxMs = Math.min(cap, LATE_START_TX_MAX_MS);
    this.emit('log', `Late-start TX: ${this._lateStartTxMs ? this._lateStartTxMs + ' ms cap' : 'off'}`);
  }

  /**
   * How late into its slot a tapped reply or a CQ may still start (late-start
   * truncation), in ms; 0 = no late start for this mode (strict 500 ms pad).
   * FT8 up to the operator's cap (7 s), FT4 up to 2.5 s, FT2 never (it has no
   * slots). The ONE answer for the engine and main.js's CQ slot choice.
   */
  lateStartCapMs() {
    // MSK144 repeats its frame for the whole period, so starting late costs
    // only the pings that would have come earlier: allowed up to half the
    // period, whatever the FT8 setting (WSJT-X starts MSK144 at any time).
    if (this._mode === 'MSK144') return Math.round(this._mskTrSec * 1000 / 2);
    if (!(this._lateStartTxMs > 0)) return 0;
    if (this._mode === 'FT8') return Math.min(this._lateStartTxMs, LATE_START_TX_MAX_MS);
    if (this._mode === 'FT4') return Math.min(this._lateStartTxMs, FT4_LATE_START_TX_MAX_MS);
    return 0;
  }

  /**
   * Pure: schedule the pre-rendered TX buffer for a late start. Called only
   * when offsetMs is past the slot+500 ms pad window — we can't pad the
   * envelope back to slot+500 ms (that moment is gone), so we slice the
   * leading symbols off and start mid-waveform after a short PTT settle.
   * The settle delay is ALSO skipped from the buffer so the surviving
   * symbols stay locked to the standard grid and the tail still lands at
   * slot+13.14 s. Returned values are the renderer's marching orders.
   *
   * @param {number} offsetMs   ms into the T/R slot at emit time
   * @param {number} bufDurSec  full pre-rendered buffer length (~12.64 s)
   * @returns {{leadingDelaySec:number, playOffsetSec:number, playDurSec:number, rampMs:number}}
   */
  static computeLateStartPlan(offsetMs, bufDurSec, opts = {}) {
    const slot = opts.slotAudioStartMs != null ? opts.slotAudioStartMs : 500;
    const settle = opts.pttSettleMs != null ? opts.pttSettleMs : LATE_START_PTT_SETTLE_MS;
    const rampMs = opts.rampMs != null ? opts.rampMs : LATE_START_RAMP_MS;
    const raw = (offsetMs - slot + settle) / 1000;
    const playOffsetSec = Math.max(0, Math.min(raw, bufDurSec));
    return {
      leadingDelaySec: settle / 1000,
      playOffsetSec,
      playDurSec: Math.max(0, bufDurSec - playOffsetSec),
      rampMs,
    };
  }

  /**
   * Pure: produce the truncated, de-clicked TX buffer for a late start.
   * Slices `plan.playOffsetSec` of leading waveform off `samples` and applies
   * a raised-cosine head ramp over `plan.rampMs` so the mid-waveform start
   * doesn't radiate a key-click/splatter. Returns a NEW Float32Array — never
   * mutates the input, because the engine reuses _txSamples across QSO retries.
   * main.js calls this once at the TX dispatch choke point so every audio
   * route (SmartSDR direct, Icom network, renderer DAX, failsafe) gets the
   * already-truncated buffer and only has to prepend the PTT-settle lead.
   */
  static sliceLateStartBuffer(samples, plan, sampleRate = SAMPLE_RATE) {
    const n = samples ? samples.length : 0;
    if (!n || !plan) return samples;
    const skip = Math.min(n, Math.max(0, Math.round(plan.playOffsetSec * sampleRate)));
    const out = Float32Array.prototype.slice.call(samples, skip);
    const ramp = Math.min(out.length, Math.round((plan.rampMs || 0) / 1000 * sampleRate));
    for (let i = 0; i < ramp; i++) {
      out[i] *= 0.5 * (1 - Math.cos(Math.PI * (i / ramp)));
    }
    return out;
  }

  /**
   * Wall-clock "now" minus the soundcard latency calibration. Used for the
   * time of MSK144 receive audio and in the timing diagnostic line, nowhere
   * else: decode cycles and TX are scheduled on the wall clock.
   */
  _adjustedNow() {
    return StationClock.now() - this._audioLatencyMs;
  }

  /**
   * Set the message to transmit.
   * Pre-encodes immediately so samples are ready at the cycle boundary.
   * Returns a promise that resolves when encoding is complete.
   */
  /**
   * Set AP decode context. enabled + myCall come from settings (main.js);
   * dxCall is normally auto-derived from the TX message, but can be overridden.
   */
  /**
   * Time the FT8 decode may take (ms, 0 = unlimited). Unlimited when nothing
   * is being transmitted (a listener loses nothing by waiting), otherwise
   * the time left before the next slot, less the margin the reply needs.
   */
  _decodeBudgetMs(nowMs, cycleMs) {
    if (!this._txEnabled || !this._txMessage) return 0;
    const left = cycleMs - (nowMs % cycleMs);
    // Fired after the boundary already (a stalled timer): the TX decision has
    // been made; decode what the old decoder would and get out of the way.
    if (left > cycleMs / 2) return DECODE_MIN_BUDGET_MS;
    return Math.max(DECODE_MIN_BUDGET_MS, left - DECODE_REPLY_MARGIN_MS);
  }

  setApContext({ enabled, myCall, dxCall } = {}) {
    if (enabled !== undefined) this._apDecode = !!enabled;
    if (myCall !== undefined) this._apMyCall = (myCall || '').toUpperCase().trim();
    if (dxCall !== undefined) this._apDxCall = (dxCall || '').toUpperCase().trim();
  }

  setTxMessage(text) {
    this._txMessage = text || '';
    // Auto-derive the AP "both calls" partner from a directed TX message: in
    // our reply "WB0SFT K3SBP ...", WB0SFT is the station we're working, so
    // their reply "K3SBP WB0SFT ..." has call2 = WB0SFT. CQ/QRZ/etc. have no
    // partner — fall back to AP mycall only. The partner may arrive
    // hash-bracketed ("<GB13COL>"); strip for the check. A NONSTANDARD
    // partner disables AP2: the AP masks hypothesize standard-c28 bit ranges
    // (ft8_addon.c builds them from a std probe message), so hashed/type-4
    // exchanges can never match — running the pass would just waste LDPC
    // iterations on a hypothesis that's wrong by construction.
    const first = JtcatParser.stripHashBrackets((text || '').trim().split(/\s+/)[0] || '');
    this._apDxCall = (/^(CQ|QRZ|DE|TEST)$/i.test(first) || !JtcatParser.isStandardCall(first))
      ? '' : first.toUpperCase();
    // MSK144: the partner is the "hiscall" an Sh message must hash to.
    if (this._mode === 'MSK144' && this._apDxCall) this._mskOpts.hisCall = this._apDxCall;
    if (!text) {
      this._consecutiveTxCount = 0;
      this._lockedTxSlot = this._slotLock || null;
      if (this._slotLock) this._txSlot = this._slotLock; // a Hound override ends with the QSO
      if (this._txEndTimer) { clearTimeout(this._txEndTimer); this._txEndTimer = null; }
    } else if (this._lastRxSlot && !this._lockedTxSlot) {
      // Lock TX to opposite of last RX slot — prevents decode cycles from flipping it
      this._lockedTxSlot = this._lastRxSlot === 'even' ? 'odd' : 'even';
    }
    return this._preEncode();
  }

  /**
   * Set TX slot preference: 'auto', 'even', or 'odd'.
   * In auto mode, TX uses the opposite of the last received decode slot.
   */
  setTxSlot(slot, opts) {
    // The operator's lock wins over every caller except an explicit override
    // (a Hound reply: the Fox decides). Returns whether `slot` was honoured.
    if (this._slotLock && !(opts && opts.override)) {
      this._txSlot = this._slotLock;
      this._lockedTxSlot = this._slotLock;
      return slot === this._slotLock || slot === 'auto' || slot == null;
    }
    this._txSlot = (slot === 'even' || slot === 'odd') ? slot : 'auto';
    // Lock the slot so decode cycles can't flip it
    if (slot === 'even' || slot === 'odd') {
      this._lockedTxSlot = slot;
    } else if (!this._txMessage) {
      // Only clear auto-lock when no TX message is set — prevents
      // setTxSlot('auto') from undoing the lock that setTxMessage() created
      this._lockedTxSlot = null;
    }
  }

  /**
   * The operator's TX slot lock: 'even' (1st) | 'odd' (2nd) | anything else = off.
   * While set, setTxSlot() keeps it unless called with { override: true }.
   */
  setSlotLock(lock) {
    const l = (lock === 'even' || lock === 'odd') ? lock : null;
    this._slotLock = l;
    if (l) {
      this._txSlot = l;
      this._lockedTxSlot = l;
    } else {
      this._txSlot = 'auto';
      if (!this._txMessage) this._lockedTxSlot = null;
    }
  }

  /**
   * Remember what went on the air and in which slot, for the own-TX echo
   * guard only (#1174). Nothing on the transmit side reads it. The slot is
   * taken 500 ms ahead, where the audio lands (as _onTxBoundary does), on
   * the wall clock the decode jobs are stamped with.
   */
  _rememberOnAirTx(text) {
    const cycleMs = this._cycleSec() * 1000;
    this._onAirTx = {
      text: String(text || ''),
      periodStartMs: Math.floor((StationClock.now() + 500) / cycleMs) * cycleMs,
    };
  }

  /**
   * Signal that TX audio playback has completed (called from main process).
   */
  txComplete() {
    if (!this._txActive) return;
    this._txActive = false;
    this._lastTxEndedTs = StationClock.now();
    if (this._txEndTimer) {
      clearTimeout(this._txEndTimer);
      this._txEndTimer = null;
    }
    this.emit('tx-end', {});
  }

  /**
   * main.js refused this transmission at tx-start. For FT8/FT4/FT2 that is
   * exactly a completion — the slot is gone, the message stays armed for the
   * next one — so this IS txComplete(); the method exists because Js8Engine
   * needs a refusal that is not a completion (#190). Do not add behaviour
   * here: test/jtcat-tx-refused-test.js holds it to master's event list.
   */
  txRefused() {
    this.txComplete();
  }

  /**
   * Attempt to start TX immediately if we're in the correct slot and early enough.
   * Called after setting up a reply so we don't miss the current slot.
   * Returns true if TX was fired.
   */
  /**
   * Say in the log when decoding is costing QSOs: a decode that ran out of
   * its budget, or one that came back after the next slot began (the reply
   * to it has then already gone out with the old message). First occurrence
   * and every 20th after, so a slow PC is visible without flooding the log.
   */
  _noteDecodeTiming(stats, periodStartMs) {
    if (this._mode !== 'FT8' || periodStartMs == null) return;
    const lateMs = StationClock.now() - (periodStartMs + FT8_CYCLE_SEC * 1000);
    const late = lateMs > 0 && !!(this._txEnabled && this._txMessage);
    const cut = !!(stats && stats.outOfTime);
    if (!late && !cut) return;
    this._lateDecodes++;
    if (this._lateDecodes !== 1 && this._lateDecodes % 20 !== 0) return;
    const took = stats && typeof stats.ms === 'number' ? `${Math.round(stats.ms)} ms` : 'an unknown time';
    const passes = stats && stats.passes ? `, ${stats.passes} of 3 passes` : '';
    this.emit('log', late
      ? `decode came back ${lateMs} ms into the next slot (decoder took ${took}${passes}); the reply to it goes out one slot late (${this._lateDecodes}x this session)`
      : `decode reached its time limit before the next slot (decoder took ${took}${passes}); the weakest signals were skipped so the QSO stays on time (${this._lateDecodes}x this session)`);
  }

  /**
   * Transmissions in a row with nothing heard before the engine sits one out.
   * MSK144 calls for long stretches between pings: its QSO profile caps tries
   * at 20 (spec section 8, Q5), so the engine's cap matches that.
   */
  _maxConsecutiveTxNow() {
    return this._mode === 'MSK144' ? Math.max(this._maxConsecutiveTx, 20) : this._maxConsecutiveTx;
  }

  _cycleSec() {
    if (this._mode === 'MSK144') return this._mskTrSec;
    return this._mode === 'WSPR' ? WSPR_CYCLE_SEC : this._mode === 'FT2' ? FT2_CYCLE_SEC : this._mode === 'FT4' ? FT4_CYCLE_SEC : FT8_CYCLE_SEC;
  }

  tryImmediateTx() {
    if (!this._running || !this._txEnabled || !this._txMessage || this._txActive) return false;
    if (!this._txSamples || this._txEncodedMsg !== this._txMessage || this._txEncodedFreq !== this._txFreq || this._txEncodedShift !== this._txShiftNow()) return false;

    // TX scheduling uses WALL CLOCK, not the latency-adjusted clock — the
    // _audioLatencyMs calibration is the *input* pipeline delay (audio
    // captured at T was emitted on air at T-L). For TX we want PTT-on at
    // the wall-clock slot boundary so audio reaches the air at slot+500ms
    // (WSJT-X convention). Using adjustedNow here pushed every TX L ms
    // late — K3SBP 2026-05-05 saw V31DL QSO firing at slot+2.642s with
    // latency=2640ms because input lag was being subtracted from TX too.
    const now = StationClock.now();
    const cycleSec = this._cycleSec();
    const cycleMs = cycleSec * 1000;
    const msIntoCycle = now % cycleMs;

    // FT2 is async — no even/odd slot logic, but enforce monitoring gap
    if (this._mode === 'FT2') {
      if (this._consecutiveTxCount >= this._maxConsecutiveTxNow()) return false;
      if (this._lastTxCycleNum >= 0 && this._cycleNumber - this._lastTxCycleNum < 2) return false;
      this._txActive = true;
      this._consecutiveTxCount++;
      this._lastTxCycleNum = this._cycleNumber;
      const safetyMs = FT2_TX_DURATION_MS + 1500;
      if (this._txEndTimer) clearTimeout(this._txEndTimer);
      this._txEndTimer = setTimeout(() => {
        if (this._txActive) {
          console.warn('[JTCAT] TX safety timeout — forcing tx-end');
          this._txActive = false;
          this.emit('tx-end', {});
        }
      }, safetyMs);
      console.log('[JTCAT] Immediate FT2 TX:', this._txMessage, 'freq', this._txFreq);
      this._rememberOnAirTx(this._txMessage); // echo guard only (#1174)
      this.emit('tx-start', {
        samples: this._txSamples,
        message: this._txMessage,
        freq: this._txFreq,
        dialShiftHz: this._txEncodedShift,
        slot: '--',
        offsetMs: 0,
      });
      return true;
    }

    // 500ms look-ahead so slot reflects where the audio actually lands
    // (renderer pads to slot+500ms). See _onTxBoundary for the rationale.
    const audioLandsAt = now + 500;
    const slot = Math.floor(audioLandsAt / 1000 / cycleSec) % 2 === 0 ? 'even' : 'odd';

    // Must be in the correct slot — use locked slot if available
    if (this._txSlot === 'auto') {
      const targetSlot = this._lockedTxSlot;
      if (targetSlot && slot !== targetSlot) return false;
      if (!targetSlot && this._lastRxSlot && slot === this._lastRxSlot) return false;
    } else if (this._txSlot !== slot) {
      return false;
    }

    // Late-start cutoff — WSJT-X parity. WSJT-X always lands the audio
    // envelope at exactly slot+500ms via its slot-boundary timer plus
    // built-in modulator silence; the renderer's leading-silence pad at
    // renderer/app.js does the equivalent here. The pad only writes a
    // positive delay when offsetMs ≤ 500 — past that, audio starts late,
    // on-air DT becomes (offsetMs − 500), and PTT-off bleeds into the
    // responder's next-slot RX (the responder loses the start of their
    // own Costas array when their replying-station's PTT trails).
    //
    // Set the cap at 500 so every TX that fires has audio aligned to
    // slot+500ms exactly. Envelope ends at slot+13.14s, PTT-off at
    // slot+13.29s with the 150ms grace, leaving 1.71s of clear air
    // before the next slot. DT=0 at well-tuned receivers; no bleed.
    //
    // Earlier values (1500ms 2026-05-05, 2500ms 2026-05-08) were chosen
    // to reduce click-to-TX latency for the spot-tap UX, trading
    // receive-side margin for ergonomics. Reverted to WSJT-X-strict
    // parity 2026-05-13: the tradeoff cost responder QSO completion
    // when their reply Costas got truncated by our PTT trail.
    // Up to 500 ms late the renderer PADS leading silence (keeps the leading
    // Costas — the right call there, see renderer/app.js). Past that, padding
    // can't realign the envelope, so we either truncate the waveform
    // (late-start parity, when _lateStartTxMs is set) or defer to next cycle.
    // The cap is per mode (lateStartCapMs): FT8's 7 s comes from the QEX
    // tolerances for its 15 s slot / 79-symbol envelope; FT4 (7.5 s slot,
    // 5 s envelope) gets 2.5 s. (FT2 returns above.)
    const MAX_LATE_MS = 500;
    const lateStartCap = this.lateStartCapMs();
    const lateStartActive = lateStartCap > 0;
    const lateCap = lateStartActive ? lateStartCap : MAX_LATE_MS;
    if (msIntoCycle > lateCap) {
      console.log('[JTCAT] Too late in cycle (' + msIntoCycle + 'ms, cap ' + lateCap + 'ms), deferring TX to next boundary');
      return false;
    }
    // Mark the slot as fired so the polling tick won't re-evaluate this
    // slot once _txActive clears — defense against a slot getting TX'd
    // twice if the safety timer fires early or external code flips
    // _txActive false during playback.
    this._lastTxFireSlot = Math.floor(now / cycleMs);
    this._txActive = true;
    const remainingMs = cycleMs - msIntoCycle;
    // MSK144 keys nearly the whole period: the safety stop must land before
    // the partner's period, not a second into it.
    const safetyMs = this._mode === 'MSK144' ? Math.max(1000, remainingMs - MSK144_SAFETY_LEAD_MS) : remainingMs + 1000;
    if (this._txEndTimer) clearTimeout(this._txEndTimer);
    this._txEndTimer = setTimeout(() => {
      if (this._txActive) {
        console.warn('[JTCAT] TX safety timeout — forcing tx-end');
        this._txActive = false;
        this.emit('tx-end', {});
      }
    }, safetyMs);

    console.log('[JTCAT] Immediate TX:', this._txMessage, '@ slot', slot, 'freq', this._txFreq, msIntoCycle + 'ms into cycle');
    const payload = {
      samples: this._txSamples,
      message: this._txMessage,
      freq: this._txFreq,
      dialShiftHz: this._txEncodedShift,
      slot,
      offsetMs: msIntoCycle,
    };
    if (lateStartActive && msIntoCycle > MAX_LATE_MS) {
      const bufDurSec = this._txSamples.length / SAMPLE_RATE;
      payload.lateStart = Ft8Engine.computeLateStartPlan(msIntoCycle, bufDurSec);
      console.log('[JTCAT] Late-start TX: skipping ' + payload.lateStart.playOffsetSec.toFixed(2) +
        's of leading waveform (' + this._mode + ', offset ' + msIntoCycle + 'ms); the tail stays on time');
    }
    this._rememberOnAirTx(this._txMessage); // echo guard only (#1174)
    this.emit('tx-start', payload);
    return true;
  }

  /**
   * Set RX audio frequency offset (Hz within passband).
   */
  setRxFreq(hz) {
    this._rxFreq = Math.max(100, Math.min(3000, hz));
  }

  /**
   * Encode a message for TX.
   * @param {string} text — FT8 message (e.g. "CQ K3SBP FN20")
   * @param {number} freq — audio frequency in Hz
   * @returns {Promise<Float32Array|null>}
   */
  async encodeMessage(text, freq) {
    if (!this._workerReady) throw new Error('FT8 worker not ready');
    const id = ++this._msgId;
    const type = this._mode === 'MSK144' ? 'msk144-encode' : this._mode === 'FT4' ? 'ft4-encode' : this._mode === 'FT2' ? 'ft2-encode' : 'encode';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        console.error(`[JTCAT] Encode timeout (10s) for: ${text} @ ${freq}Hz type=${type}`);
        reject(new Error('Encode timeout — ft8js may not support this message'));
      }, 10000);
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      if (!this._workerAwaitSince) this._workerAwaitSince = StationClock.now();
      this._worker.postMessage({ type, id, text, frequency: freq || this._txFreq, cycleSec: this._cycleSec() });
    });
  }

  // --- Internal ---

  _respawnWorker() {
    const old = this._worker;
    this._worker = null;
    this._workerReady = false;
    if (old) { try { old.terminate(); } catch {} }
    this._spawnWorker();
  }

  _spawnWorker() {
    const workerPath = path.join(__dirname, 'ft8-worker.js');
    const w = new Worker(workerPath);
    this._worker = w;
    // Every handler checks that `w` is still THE worker: a worker we replaced
    // keeps emitting on later ticks — terminate() delivers its 'exit' (code 1)
    // after the replacement is already up. Until 2026-09-13 the respawn set
    // a `_respawning` flag and cleared it synchronously, so that late exit
    // saw the flag down and spawned a THIRD worker: two "FT8 worker ready"
    // lines in the log, an orphan holding a native decoder, and its decode
    // results attributed to the live one. (K3SBP, the WSPR->FT8 watchdog fire.)
    w.on('message', (msg) => { if (this._worker === w) this._onWorkerMessage(msg); });
    w.on('error', (err) => {
      if (this._worker !== w) return;
      console.error('[JTCAT] Worker error:', err.message);
      this.emit('error', { message: err.message });
    });
    w.on('exit', (code) => {
      if (this._worker !== w) return;
      this._worker = null;
      this._workerReady = false;
      if (this._running && code !== 0) {
        console.error(`[JTCAT] Worker exited with code ${code}, restarting...`);
        setTimeout(() => { if (this._running && !this._worker) this._spawnWorker(); }, 1000);
      }
    });
    // Seed the watchdog: the worker has from now until 2.5 cycle lengths
    // from now to send its first 'ready' or 'decode-result' message. After
    // a respawn this prevents the watchdog from immediately re-firing on
    // the stale timestamp the previous (hung) worker left behind. Its 'ready'
    // is the first answer owed.
    this._lastWorkerResponseMs = StationClock.now();
    this._workerAwaitSince = StationClock.now();
  }

  _onWorkerMessage(msg) {
    // Any message — ready, decode-result, encode-result, error — proves the
    // worker is still responsive. Refresh before the type switch so even
    // unrecognized messages keep the watchdog quiet.
    this._lastWorkerResponseMs = StationClock.now();
    this._workerAwaitSince = 0;

    if (msg.type === 'ready') {
      this._workerReady = true;
      this._workerNative = !!msg.native;
      this._workerNativeError = msg.native ? '' : String(msg.nativeError || '');
      // On the WASM fallback the line names why the addon did not load, so a
      // bug report shows it without asking (VK4KTW 2026-11-13: the fallback
      // was invisible until a <bracketed> reply failed to encode).
      const decoderName = this._workerNative ? 'native C (ft8_lib)'
        : 'WASM (ft8js) fallback, native addon not loaded: ' + (this._workerNativeError || 'reason unknown');
      console.log('[JTCAT] FT8 worker ready' + (this._workerNative ? ' (native)' : ' (WASM: ' + (this._workerNativeError || 'reason unknown') + ')'));
      // Surface in Verbose CAT log so users can verify which decoder is in use
      // without opening DevTools / Node console. Native is ~10-50x faster on
      // realistic CPU loads — if you see the WASM line in the log, the native
      // .node file is missing (run `npm run build-ft8` to rebuild).
      this.emit('log', `FT8 decoder: ${decoderName}`);
      return;
    }
    if (msg.type === 'msk144-ping') { this._mskOnPing(msg); return; }
    if (msg.type === 'msk144-reset-done') return;
    if (msg.type === 'msk144-decoder') {
      this._mskDecoder = msg.kind || '';
      this.emit('log', msg.kind === 'native'
        ? 'MSK144 decoder: native C'
        : 'MSK144 decoder: WASM fallback, native addon not loaded: ' + (msg.nativeError || 'reason unknown'));
      this.emit('msk144-status', this.msk144Status());
      return;
    }
    if (msg.type === 'decode-result') {
      this._cycleNumber++;
      const count = (msg.results || []).length;
      console.log(`[JTCAT] Decode result: ${count} decodes`);

      // WASM stall detector: if audio is present (max > 0.1) but decoder
      // returns 0 for 4+ consecutive cycles, the WASM module's internal
      // state is likely corrupted. Respawn the worker for a fresh instance.
      // Skip for native decoder (doesn't stall) and during TX (no RX audio).
      if (count > 0) {
        this._zeroDecodeCycles = 0;
        this._hasEverDecoded = true;
      } else if (!this._workerNative && this._hasEverDecoded && this._lastCycleMax > 0.1 && !this._txActive) {
        this._zeroDecodeCycles = (this._zeroDecodeCycles || 0) + 1;
        if (this._zeroDecodeCycles >= 4) {
          console.warn(`[JTCAT] WASM stall detected (${this._zeroDecodeCycles} empty cycles with audio) — respawning worker`);
          this._zeroDecodeCycles = 0;
          this._respawnWorker();
        }
      }

      // Reset consecutive TX counter only when real decodes received (monitoring worked)
      // Don't reset on empty RX cycles — prevents bypass of the safety cap
      if (!this._txActive && count > 0) this._consecutiveTxCount = 0;

      // Auto-calibration: take the median of THIS cycle's raw DTs (the
      // decoder hasn't seen any latency correction yet) and add it to a
      // small rolling window. Once we have several cycles' medians, set
      // _audioLatencyMs to the median-of-medians. The assumption: most
      // stations on FT8 have NTP-tight clocks, so the population median
      // of true on-air DTs is ~0; whatever we see in the median is our
      // local pipeline lag. A handful of badly-clocked stations get
      // outvoted by the median. Disabled when the user pins a value via
      // setAudioLatencyMs(). Cycle needs ≥4 decodes for a stable median.
      const rawDts = (msg.results || [])
        .map((r) => (typeof r.dt === 'number' ? r.dt : null))
        .filter((v) => v !== null);
      if (this._audioLatencyAuto && rawDts.length >= 4) {
        const sortedRaw = [...rawDts].sort((a, b) => a - b);
        const cycleMedian = sortedRaw[Math.floor(sortedRaw.length / 2)];
        this._audioLatencyMedians.push(cycleMedian);
        if (this._audioLatencyMedians.length > 8) this._audioLatencyMedians.shift();
        // Median-of-medians once we have at least 3 cycles' worth.
        if (this._audioLatencyMedians.length >= 3) {
          const mom = [...this._audioLatencyMedians].sort((a, b) => a - b);
          const stable = mom[Math.floor(mom.length / 2)];
          const newLatencyMs = Math.round(stable * 1000);
          // Past the limit it is a fault to report, not a delay to absorb: keep
          // the last plausible value and say what was measured (#1233).
          const plausible = JtcatLatency.autoPlausible(newLatencyMs);
          this._setLatencyRefused(plausible ? null : newLatencyMs);
          if (plausible && newLatencyMs !== this._audioLatencyMs) {
            const from = this._audioLatencyMs;
            this._audioLatencyMs = newLatencyMs;
            this.emit('audio-latency-changed', { ms: newLatencyMs, auto: true, from, reason: 'decodes' });
          }
        }
      }

      // Apply soundcard latency calibration to each result's DT so the
      // values reported on the wire match WSJT-X for the same audio. With
      // latency=0 (default) this is a no-op pass-through.
      const latencySec = this._audioLatencyMs / 1000;
      let results = (msg.results || []).map((r) => (
        latencySec ? { ...r, dt: (typeof r.dt === 'number' ? r.dt - latencySec : r.dt) } : r
      ));
      // Own-TX echo guard: radios that loop transmit audio back into the RX
      // stream (IC-7300 with MONI on is the classic — N3VD 2026-07-10) hand
      // the decoder OUR OWN transmission, which then reads as a "response"
      // containing both calls and corrupts the QSO state machine (it logged
      // our sent report as the received one, sent==rcvd, no QSO completed).
      // A decode matching the message we're transmitting can only be us —
      // drop it before anything downstream sees it. The state machine has
      // its own addressed-to-us gate as the second layer.
      // HALT / Cancel QSO clear _txMessage before the decode of the slot
      // just sent arrives, so the message that went on the air in THIS
      // decode's slot is checked too (#1174). It applies to that slot only.
      const echoPeriod = this._decodeJobPeriods.has(msg.id) ? this._decodeJobPeriods.get(msg.id) : null;
      const onAir = (this._onAirTx && echoPeriod != null && this._onAirTx.periodStartMs === echoPeriod)
        ? this._onAirTx.text : '';
      if (this._txMessage || onAir) {
        const norm = (t) => String(t || '').toUpperCase().replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
        const own = [this._txMessage, onAir].filter(Boolean).map(norm);
        const before = results.length;
        results = results.filter((r) => !own.includes(norm(r.text)));
        if (results.length !== before) {
          this.emit('log', `Dropped own-TX echo decode ("${this._txMessage || onAir}") — the radio is feeding transmit audio back to the decoder (check MONI / USB audio loopback settings)`);
        }
      }
      // Every decode carries the slot its audio was received in. Until
      // 2026-09-18 only the batch did, and nothing in main copied it onto
      // the results — so Hunt's "reply on the opposite slot" read
      // `caller.slot` as undefined, defaulted to even, and always answered
      // on odd: a coin flip against whichever slot the activator chose.
      // K4HXM: "often TX on the same time slot as the CQ POTA".
      const jobSlot = this._decodeJobSlots.has(msg.id) ? this._decodeJobSlots.get(msg.id) : this._lastRxSlot;
      this._decodeJobSlots.delete(msg.id);
      const periodStartMs = this._decodeJobPeriods.has(msg.id) ? this._decodeJobPeriods.get(msg.id) : null;
      this._decodeJobPeriods.delete(msg.id);
      for (const r of results) if (r && typeof r === 'object' && r.slot == null) r.slot = jobSlot;
      this._noteDecodeTiming(msg.stats, periodStartMs);
      this.emit('decode', {
        cycle: this._cycleNumber,
        mode: this._mode,
        slot: jobSlot,
        // Wall-clock start of the slot this audio came from. Anything that
        // asks "which period was this?" must use this, never the clock at
        // arrival: a decode can land after the next slot has begun.
        periodStartMs,
        results,
      });
      // After the listeners ran: the QSO has advanced (or stopped) for this
      // period, so a TX boundary waiting on it can go (see _tick).
      if (this._decodeInFlight && this._decodeInFlight.id === msg.id) this._decodeInFlight = null;
      return;
    }
    if (msg.type === 'wspr-result') {
      // WSPR is a beacon/propagation mode — no QSO state machine, no DT
      // latency calibration, no WASM-stall heuristic. Just surface the spots
      // (or the "decoder not installed" error) for the UI / wsprnet upload.
      this._cycleNumber++;
      const spots = msg.spots || [];
      // wsprd stepped to a quicker search on a slow PC (N5IRU): say so once.
      if (msg.notice) this.emit('log', `WSPR: ${msg.notice}`);
      if (msg.error) {
        console.warn(`[JTCAT] WSPR decode: ${msg.error}`);
        this.emit('log', `WSPR decode: ${msg.error}`);
      } else {
        console.log(`[JTCAT] WSPR decode: ${spots.length} spots`);
        if (spots.length) this._hasEverDecoded = true;
      }
      // The window this audio came from, recorded when the job was posted:
      // the decode returns after that window has ended, so the clock at
      // arrival is the wrong time for a wsprnet report (W5JSS).
      const periodStartMs = this._decodeJobPeriods.has(msg.id) ? this._decodeJobPeriods.get(msg.id) : null;
      this._decodeJobPeriods.delete(msg.id);
      this.emit('wspr-spots', { cycle: this._cycleNumber, spots, error: msg.error || null, periodStartMs });
      return;
    }
    if (msg.type === 'encode-result') {
      const cb = this._pending.get(msg.id);
      if (cb) {
        this._pending.delete(msg.id);
        cb.resolve(msg.samples ? new Float32Array(msg.samples) : null);
      }
      return;
    }
    if (msg.type === 'error') {
      const cb = this._pending.get(msg.id);
      if (cb) {
        this._pending.delete(msg.id);
        cb.reject(new Error(msg.message));
      } else {
        this.emit('error', { message: msg.message });
      }
    }
  }

  // ── Polling tick ────────────────────────────────────────────────────
  // Single 100 ms interval replaces the previous setTimeout-based
  // _scheduleCycle / _scheduleTx pair. Each tick re-reads wall clock,
  // computes current slot, and decides whether decode or TX needs to
  // fire — exactly once per slot, deduplicated via _lastCycleFireSlot
  // and _lastTxFireSlot. Matches WSJT-X's guiUpdate polling architecture
  // and eliminates the entire "timer fired ~1 ms early at the slot
  // boundary and slot-parity misclassified" failure mode.

  _startTick() {
    if (this._tickTimer) return;
    this._tickTimer = setInterval(() => this._tick(), this._tickIntervalMs);
  }

  _stopTick() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  _tick() {
    if (!this._running) return;
    const now = StationClock.now();
    const cycleSec = this._cycleSec();
    const cycleMs = cycleSec * 1000;
    const msIntoCycle = now % cycleMs;
    // Slot index is monotonic since the UNIX epoch, so distinct slots
    // always have distinct numbers (no modulo). Each slot's events
    // (decode + TX engage) fire at most once because we stamp this
    // number into _lastCycleFireSlot / _lastTxFireSlot.
    const slotNumber = Math.floor(now / cycleMs);
    // Ticks normally land every 100 ms; a gap that crossed into this slot past
    // its TX window means the main process stalled (see _stalledTxSlot below).
    const MAX_LATE_MS_TICK = 500;
    const prevTickMs = this._lastTickMs;
    this._lastTickMs = now;
    if (prevTickMs && now - prevTickMs < cycleMs && Math.floor(prevTickMs / cycleMs) === slotNumber - 1 &&
        msIntoCycle > MAX_LATE_MS_TICK) {
      this._stalledTxSlot = slotNumber;
      this._stalledTxGapMs = now - prevTickMs;
    }

    // --- Cycle-boundary decode trigger -------------------------------
    // FT8/FT4: fire 1.5 s before slot end (gives the QSO state machine
    // time to advance and pre-encode the next message before the next
    // TX boundary — K3SBP 2026-05-04 W4MAA QSO debugging).
    // FT2: fire 500 ms past slot start (continuous mode).
    const decodeFireAtMs = this._mode === 'FT2' ? 500 : (cycleMs - DECODE_LEAD_MS);
    if (msIntoCycle >= decodeFireAtMs && this._lastCycleFireSlot !== slotNumber) {
      this._lastCycleFireSlot = slotNumber;
      if (this._workerReady) this._onCycleBoundary();
    }

    // --- TX-boundary engagement trigger ------------------------------
    // Re-evaluate every tick while inside the first MAX_LATE_MS of the
    // slot. _onTxBoundary() guards on _txEnabled / _txMessage / slot
    // parity / _txActive / max-consecutive-TX itself; calling it on a
    // tick where conditions aren't met is a cheap no-op. Mark
    // _lastTxFireSlot only when TX actually engages (post-call
    // _txActive flipped true) so a tap arriving mid-window still gets
    // a fire chance on the next tick within the same slot.
    // Waiting for the decode that decides this slot's message (see
    // TX_DECODE_WAIT_MAX_MS). Once it lands, transmit late-start from here.
    if (this._txWaitSlot === slotNumber) {
      if (this._lastTxFireSlot === slotNumber || this._txActive || !this._txEnabled) {
        if (!this._txEnabled) this._txWaitSlot = null; // the QSO stopped: nothing to send
      } else if (this._decodePendingFor(slotNumber, cycleMs, now) && msIntoCycle < TX_DECODE_WAIT_MAX_MS) {
        return; // still waiting
      } else {
        if (!this._txWaitLogged) {
          this._txWaitLogged = true;
          this.emit('log', `waited ${msIntoCycle} ms into the slot for the last decode before transmitting (this PC decodes after the slot boundary)`);
        }
        // Same "listen once in a while" safety as a boundary TX (_onTxBoundary).
        if (this._consecutiveTxCount >= this._maxConsecutiveTxNow()) {
          this._consecutiveTxCount = 0;
          this._txWaitSlot = null;
          return;
        }
        // Late start; a no-op until the new message is encoded, and past the
        // late-start cap it defers to the next boundary for good.
        if (this.tryImmediateTx()) {
          this._consecutiveTxCount++;
          this._lastTxCycleNum = this._cycleNumber;
        } else if (msIntoCycle > TX_DECODE_WAIT_MAX_MS + 2000) {
          this._txWaitSlot = null;
        }
        return;
      }
    }
    // A stalled main process: the ticks that should have keyed this slot in
    // its first 500 ms never ran, because something synchronous (saving the
    // QSO the RR73 just completed, on a 124k-QSO log) held the event loop
    // across the boundary. The courtesy 73 then waited a whole cycle
    // (IK4IDF 2026-10-17: "73 go out at the second step"). Send it late-start
    // in its own slot instead, as a tapped reply would. Only a stall that
    // crossed THIS boundary from the slot before qualifies — never a resume
    // from sleep, and never a slot the engine chose to skip.
    if (this._stalledTxSlot === slotNumber && this._lastTxFireSlot !== slotNumber && !this._txActive &&
        this._txEnabled && this._txMessage && this._mode === 'FT8' && this._lateStartTxMs > 0 &&
        this._consecutiveTxCount < this._maxConsecutiveTxNow()) {
      if (this.tryImmediateTx()) {
        this._consecutiveTxCount++;
        this._lastTxCycleNum = this._cycleNumber;
        this._stalledTxSlot = null;
        this.emit('log', `the app was busy for ${this._stalledTxGapMs} ms across the slot boundary — transmitting late-start ${msIntoCycle} ms into the slot instead of waiting a cycle`);
      }
      return;
    }
    if (
      msIntoCycle <= MAX_LATE_MS_TICK &&
      this._lastTxFireSlot !== slotNumber &&
      !this._txActive &&  // tryImmediateTx may have already fired this slot
                          // via the user-tap path; skip re-evaluation while
                          // that TX is still in progress.
      this._txEnabled && this._txMessage &&
      this._mode === 'FT8' && this._lateStartTxMs > 0 &&
      this._decodePendingFor(slotNumber, cycleMs, now)
    ) {
      this._txWaitSlot = slotNumber;
      return;
    }
    if (
      msIntoCycle <= MAX_LATE_MS_TICK &&
      this._lastTxFireSlot !== slotNumber &&
      !this._txActive  // tryImmediateTx may have already fired this slot
                       // via the user-tap path; skip re-evaluation while
                       // that TX is still in progress.
    ) {
      const wasActive = this._txActive;
      this._onTxBoundary();
      if (this._txActive && !wasActive) {
        this._lastTxFireSlot = slotNumber;
      }
    }
  }

  /** Is the decode of the slot before `slotNumber` still running? */
  _decodePendingFor(slotNumber, cycleMs, now) {
    const d = this._decodeInFlight;
    if (!d) return false;
    if (now - d.at > TX_DECODE_WAIT_STALE_MS) { this._decodeInFlight = null; return false; }
    return d.period === (slotNumber - 1) * cycleMs;
  }

  _onCycleBoundary() {
    if (!this._running || !this._workerReady) return;

    const wallNow = StationClock.now();
    const now = this._adjustedNow();
    const cycleSec = this._cycleSec();
    const cycleMs = cycleSec * 1000;

    // Worker watchdog — catch the case where the worker thread or its
    // native decoder hung without crashing. Tolerate 2.5 cycle lengths
    // (≈38 s for FT8, ≈19 s for FT4) of silence: one round-trip for the
    // decode plus enough slack to absorb GC pauses and slow disks before
    // declaring the worker dead. Respawn skips this cycle's decode; the
    // fresh worker re-seeds the timestamp on spawn so the next boundary
    // doesn't immediately re-fire. Logged to the verbose CAT pane so users
    // see the auto-recovery (and can report repeated fires).
    // Only while something is owed: a request sent and not yet answered.
    if (this._lastWorkerResponseMs && this._workerAwaitSince) {
      const sinceLast = wallNow - Math.max(this._lastWorkerResponseMs, this._workerAwaitSince);
      if (sinceLast > 2.5 * cycleMs) {
        const secs = (sinceLast / 1000).toFixed(1);
        this._workerWatchdogFires = (this._workerWatchdogFires || 0) + 1;
        const msg = `FT8 worker unresponsive for ${secs}s — respawning (watchdog fire #${this._workerWatchdogFires})`;
        console.warn(`[JTCAT] ${msg}`);
        this.emit('log', msg);
        this._respawnWorker();
        return;
      }
    }

    // Timing diagnostic — helps users compare JTCAT's slot alignment to
    // WSJT-X. fireOffset = how many ms into the slot we fired (target is
    // cycleSec - 1.5s for FT8/FT4); large fireOffset means the timer
    // drifted. msIntoCycle is the post-latency-adjusted position. K0OTC
    // 2026-05-04 used this to diagnose a ~2.3 s pipeline delay.
    const slotStartAdj = now - (now % cycleMs);
    const msIntoCycle = now - slotStartAdj;
    const expectedFireMs = cycleMs - DECODE_LEAD_MS;
    const fireOffsetMs = msIntoCycle - expectedFireMs;
    const fmtUtc = (t) => new Date(t).toISOString().slice(11, 23);
    console.log(`[JTCAT] timing: now=${fmtUtc(wallNow)} adjNow=${fmtUtc(now)} slotStart=${fmtUtc(slotStartAdj)} msIntoCycle=${msIntoCycle}ms fireOffset=${fireOffsetMs}ms latency=${this._audioLatencyMs}ms`);

    // FT2 is async — no even/odd slot concept
    let slot;
    if (this._mode === 'FT2') {
      slot = '--';
      this._lastRxSlot = null;
    } else {
      // The slot whose audio this snapshot holds. The tick fires this
      // DECODE_LEAD_MS before the WALL-CLOCK boundary, so wall time is
      // always still inside that slot. The latency-adjusted `now` is not:
      // a negative calibration (allowed down to -3 s) pushes it past the
      // boundary and stamps the NEXT slot's parity on this slot's decodes.
      slot = Math.floor(wallNow / 1000 / cycleSec) % 2 === 0 ? 'even' : 'odd';
      this._lastRxSlot = slot;
    }

    this.emit('cycle', Object.assign({ number: this._cycleNumber + 1, mode: this._mode, slot },
      this._mode === 'MSK144' ? { trSec: this._mskTrSec } : {}));

    if (this._mode === 'MSK144') {
      // The cycle's pings, decoded while it ran. No audio snapshot goes to
      // the worker: the blocks already went (_mskFeed).
      const periodStartMs = Math.floor(wallNow / cycleMs) * cycleMs;
      const results = this._mskBatch(periodStartMs);
      this._cycleNumber++;
      if (!this._txActive && results.length > 0) this._consecutiveTxCount = 0;
      this._samplesSinceCycle = 0;
      this.emit('decode', { cycle: this._cycleNumber, mode: 'MSK144', slot, periodStartMs, trSec: this._mskTrSec, results });
      return;
    }

    // Grab current audio buffer and rotate so it's in chronological order.
    // The circular buffer may have wrapped: [0..offset-1] = newest, [offset..end] = oldest.
    // The decoder needs samples in chronological order: [oldest ... newest].
    const raw = this._audioBuffer;
    const off = this._audioOffset;
    const samples = new Float32Array(raw.length);
    if (off > 0 && off < raw.length) {
      samples.set(raw.subarray(off), 0);          // oldest part -> start
      samples.set(raw.subarray(0, off), raw.length - off); // newest part -> end
    } else {
      samples.set(raw);
    }
    // Check multiple spots in the buffer for a better max reading
    let maxSample = 0;
    for (let k = 0; k < samples.length; k += Math.floor(samples.length / 500)) {
      maxSample = Math.max(maxSample, Math.abs(samples[k]));
    }
    this._lastCycleMax = maxSample;
    // Snapshot how many samples we appended since the previous cycle and
    // reset the counter. A healthy FT8 cycle delivers ~180000 samples
    // (15s @ 12kHz); anything below ~25% means the OS/driver stopped
    // feeding us. Don't conflate this with the absolute buffer offset,
    // which is a circular write pointer and routinely lands near zero
    // after wrap. (K3SBP 2026-05-04.)
    const writtenThisCycle = this._samplesSinceCycle;
    this._samplesSinceCycle = 0;
    console.log(`[JTCAT] Cycle boundary: sending ${samples.length} samples to worker, max=${maxSample.toFixed(4)}, written=${writtenThisCycle}`);

    // Silence watchdog. Two genuine failure modes:
    // * audioStarved — capture stalled (driver dropped us, device unplugged)
    // * maxSample === 0 — capture is alive but device delivers all zeros
    //   (Flex DAX RX not active on slice, suspended AudioContext, etc.)
    //
    // BUT: don't count a cycle in which we transmitted (or just finished
    // transmitting) — the rig mutes RX during TX, so that cycle's audio
    // legitimately reads near-zero. Counting it as "silent" was generating
    // spurious restart requests after every successful TX. (K3SBP
    // 2026-05-04 — saw 3 watchdog firings during a clean W4MAA QSO that
    // each came right after one of our own TX cycles.)
    const recentlyTxd = this._lastTxEndedTs && (StationClock.now() - this._lastTxEndedTs) < cycleMs;
    const skipWatchdog = this._txActive || recentlyTxd;
    // Same threshold as the decode skip below. This used to be 1/4 while the
    // skip was 1/2, so a capture delivering 25-50% of a slot had every decode
    // skipped and was never called starved: no decodes, no restart, nothing in
    // the log, and the popout stuck on "Switching to 17m..." (AF0DB
    // 2026-09-07, FT-991 on Linux, after a band change).
    const audioStarved = writtenThisCycle < samples.length * PARTIAL_CYCLE_FRACTION;
    if (skipWatchdog) {
      // Don't increment the counter and don't reset it either — let the
      // next non-TX cycle make the decision so a sustained dead capture
      // around a TX still surfaces.
    } else if (maxSample === 0 || audioStarved) {
      this._silentCycles = (this._silentCycles || 0) + 1;
      if (this._silentCycles >= 3) {
        const detail = audioStarved
          ? `audio capture stalled (only ${writtenThisCycle} samples this cycle, expected ~${this._audioBuffer.length})`
          : `audio capture is delivering zero samples (max=${maxSample.toFixed(4)})`;
        const reason = `${this._silentCycles} consecutive silent cycles — ${detail}`;
        console.warn('[JTCAT] ' + reason);
        // Surface in Verbose CAT log so the user sees it without DevTools.
        this.emit('log', `${reason} — restarting audio capture`);
        this.emit('silent');
        this._silentRestarts = (this._silentRestarts || 0) + 1;
        if (this._silentRestarts >= 3) {
          this.emit('log', `audio capture still silent after ${this._silentRestarts} restart attempts — check rig audio device, DAX RX activation on slice, or click the POTACAT window once to grant audio permission`);
        }
        this._silentCycles = 0;
      }
    } else {
      this._silentCycles = 0;
      this._silentRestarts = 0;
    }
    const decodeType = this._mode === 'WSPR' ? 'wspr-decode' : this._mode === 'FT4' ? 'ft4-decode' : this._mode === 'FT2' ? 'ft2-decode' : 'decode';
    // Skip the worker post if we captured less than half a slot of audio.
    // Engine just spun up mid-slot: the buffer is mostly leading zeros
    // with a tail of real audio, so the decoder predictably returns 0
    // decodes and burns ~10ms of native CPU for nothing. K3SBP 2026-05-14
    // log: cycle at 03:08:58 had written=32768/180000 = 18% → wasted run.
    if (writtenThisCycle >= samples.length * PARTIAL_CYCLE_FRACTION) {
      this._partialSkips = 0;
      // Remember which slot this job's audio came from. The result is
      // stamped from THIS, not from _lastRxSlot at arrival: a decode that
      // outlives the next snapshot would otherwise carry the wrong parity.
      const jobId = ++this._msgId;
      this._decodeJobSlots.set(jobId, slot);
      if (this._decodeJobSlots.size > 8) this._decodeJobSlots.delete(this._decodeJobSlots.keys().next().value);
      this._decodeJobPeriods.set(jobId, Math.floor(wallNow / (cycleSec * 1000)) * cycleSec * 1000);
      if (decodeType === 'decode') this._decodeInFlight = { id: jobId, period: this._decodeJobPeriods.get(jobId), at: StationClock.now() };
      if (this._decodeJobPeriods.size > 8) this._decodeJobPeriods.delete(this._decodeJobPeriods.keys().next().value);
      // What this slot's audio looked like, for main's after-TX log line (#133). Read only.
      this._lastPostedAudio = { periodStartMs: this._decodeJobPeriods.get(jobId), written: writtenThisCycle, expected: samples.length, peak: maxSample };
      if (!this._workerAwaitSince) this._workerAwaitSince = StationClock.now();
      this._worker.postMessage(
        {
          type: decodeType,
          id: jobId,
          samples: samples.buffer,
          myCall: this._apDecode ? this._apMyCall : '',
          dxCall: this._apDecode ? this._apDxCall : '',
          seedCall: this._apMyCall,
          budgetMs: decodeType === 'decode' ? this._decodeBudgetMs(StationClock.now(), cycleSec * 1000) : 0,
          // WSPR: wsprd needs the USB dial (MHz) to report absolute spot
          // frequencies and pick the band. Ignored by the FT8/FT4/FT2 paths.
          dialFreqMHz: this._wsprDialMHz,
        },
        [samples.buffer]
      );
    } else {
      // One partial cycle is the engine starting mid-slot. Two in a row is
      // the capture itself running short, and a skipped cycle sends the UI no
      // decode event at all — so say so where a bug report will carry it.
      this._partialSkips = (this._partialSkips || 0) + 1;
      const pct = Math.round((100 * writtenThisCycle) / samples.length);
      console.log(`[JTCAT] Skip decode — partial cycle (${writtenThisCycle}/${samples.length} samples captured, ${pct}%)`);
      if (this._partialSkips === 2) {
        this.emit('log', `decode skipped for 2 cycles in a row — only ${pct}% of the slot's audio arrived `
          + `(${writtenThisCycle}/${samples.length} samples); the audio capture is running short`);
      }
    }

    // Allocate new buffer (old one was transferred)
    const bufSize = this._mode === 'WSPR' ? WSPR_SAMPLES : this._mode === 'FT2' ? FT2_SAMPLES : this._mode === 'FT4' ? FT4_SAMPLES : FT8_SAMPLES;
    this._audioBuffer = new Float32Array(bufSize);
    this._audioOffset = 0;
  }

  /**
   * Pre-encode the current TX message so samples are ready at cycle boundary.
   *
   * Race-condition note: setTxFreq() also calls into here when the freq
   * changes (to invalidate the cached samples). The popout-reply handler
   * orders setTxFreq BEFORE setTxMessage, so the first _preEncode
   * captures the OLD message at the NEW freq. Without the guard below
   * the second _preEncode (from setTxMessage) would return the
   * in-flight OLD-message promise and the radio would transmit stale
   * audio at a new offset. We now snapshot msg+freq at dispatch and
   * re-encode if either changed during the in-flight call. K3SBP
   * 2026-05-30, observed as "TX'd KG4OJT after clicking 7Z1CE."
   */
  _preEncode() {
    if (!this._txMessage || !this._workerReady) return Promise.resolve();
    if (this._txEncoding) {
      // An encode is already in flight. Mark that we want a re-encode
      // when it finishes — the .then below will re-call _preEncode() if
      // msg or freq drifted away from what's being encoded.
      this._reEncodePending = true;
      return this._preEncodePromise || Promise.resolve();
    }
    this._txEncoding = true;
    this._reEncodePending = false;
    // Snapshot at dispatch so we can detect msg/freq drift during the
    // in-flight encode (caller updates _txMessage / _txFreq directly).
    const msgAtDispatch = this._txMessage;
    const freqAtDispatch = this._txFreq;
    const shiftAtDispatch = this._txShiftNow();
    this._preEncodePromise = this.encodeMessage(msgAtDispatch, freqAtDispatch - shiftAtDispatch)
      .then((samples) => {
        // Truncate to the actual modulated-envelope length so the renderer's
        // BufferSource doesn't keep PTT keyed through trailing silence.
        // ft8js pads to a full cycle (180,000 samples for FT8) — playing
        // the pad means ~2.4 s of dead carrier after the last symbol, which
        // shrinks the next slot's RX window enough to strand the decoder's
        // Costas sync on the responder's reply. K3SBP 2026-05-04: K0LLT
        // QSO sat in phase=r+report through three full cycles because of
        // exactly this overhang.
        if (samples && samples.length > 0 && this._mode !== 'MSK144') {
          const envSamples = this._mode === 'FT2' ? FT2_TX_SAMPLES
            : this._mode === 'FT4' ? FT4_TX_SAMPLES
            : FT8_TX_SAMPLES;
          if (samples.length > envSamples) {
            samples = samples.subarray(0, envSamples);
          }
        }
        this._txSamples = samples;
        this._txEncodedMsg = msgAtDispatch;
        this._txEncodedFreq = freqAtDispatch;
        this._txEncodedShift = shiftAtDispatch;
        this._txEncoding = false;
        this._preEncodePromise = null;
        // Did msg or freq drift while we were encoding? Or was a
        // re-encode explicitly requested? Run another pass — the
        // latest values will be picked up because the next call uses
        // the live _txMessage / _txFreq.
        const drifted = this._txMessage !== msgAtDispatch || this._txFreq !== freqAtDispatch || this._txShiftNow() !== shiftAtDispatch;
        if (this._reEncodePending || drifted) {
          this._reEncodePending = false;
          console.log('[JTCAT] Pre-encoded TX:', this._txEncodedMsg, '@', this._txEncodedFreq, 'Hz,', samples ? samples.length + ' samples' : 'NULL', '(stale — re-encoding for', this._txMessage, '@', this._txFreq, 'Hz)');
          return this._preEncode();
        }
        if (!samples) {
          // Encoder refused the message. Without this event the boundary loop
          // re-encodes forever with no TX and nothing operator-visible — the
          // QSO log keeps saying "still calling" while the rig never keys
          // (KF0U's FT4 reply to W1AW/4, 2026-07-22). Deduped per message so
          // a 7.5 s FT4 loop doesn't spam the CAT log every cycle.
          this._emitEncodeFailed(msgAtDispatch, freqAtDispatch, 'encoder returned null — message not packable by the active encoder' + (this._workerNative ? ' (native)' : ' (WASM fallback)'));
        } else {
          this._encodeFailKey = '';
        }
        console.log('[JTCAT] Pre-encoded TX:', this._txEncodedMsg, '@', this._txEncodedFreq, 'Hz,', samples ? samples.length + ' samples' : 'NULL');
      })
      .catch((err) => {
        this._txEncoding = false;
        this._preEncodePromise = null;
        console.error('[JTCAT] Pre-encode failed:', err.message);
        this._emitEncodeFailed(msgAtDispatch, freqAtDispatch, err.message);
      });
    return this._preEncodePromise;
  }

  _emitEncodeFailed(message, freq, reason) {
    const key = this._mode + '|' + message;
    if (this._encodeFailKey === key) return;
    this._encodeFailKey = key;
    this.emit('encode-failed', { message, freq, mode: this._mode, reason });
  }

  // _scheduleTx removed — the polling tick (_tick) handles TX scheduling.
  // _onTxBoundary remains as the body of that work, callable from the
  // tick when msIntoCycle is within MAX_LATE_MS of slot start.

  _onTxBoundary() {
    if (!this._running || !this._txEnabled || !this._txMessage || this._txActive) {
      if (this._txEnabled && this._txMessage) {
        console.log(`[JTCAT] TX boundary skip — running=${this._running} txActive=${this._txActive}`);
      }
      return;
    }

    // Re-encode if message or freq changed since last encode
    if (!this._txSamples || this._txEncodedMsg !== this._txMessage || this._txEncodedFreq !== this._txFreq || this._txEncodedShift !== this._txShiftNow()) {
      this._preEncode();
      console.log('[JTCAT] TX samples not ready, encoding for next cycle');
      return;
    }

    // Safety: max consecutive TX cycles without monitoring (applies to all modes)
    if (this._consecutiveTxCount >= this._maxConsecutiveTxNow()) {
      console.warn(`[JTCAT] Max consecutive TX (${this._maxConsecutiveTxNow()}) — forcing monitor cycle`);
      this._consecutiveTxCount = 0;
      return; // skip this TX, allow a decode cycle
    }

    // FT2 is async — no even/odd slot logic, but require 1 monitor cycle between TXes
    if (this._mode === 'FT2') {
      // Require at least 1 RX cycle gap between TX cycles
      if (this._lastTxCycleNum >= 0 && this._cycleNumber - this._lastTxCycleNum < 2) {
        return; // skip — need a monitoring gap
      }
      this._txActive = true;
      this._consecutiveTxCount++;
      this._lastTxCycleNum = this._cycleNumber;
      const safetyMs = FT2_TX_DURATION_MS + 1500; // extra margin for FT2
      if (this._txEndTimer) clearTimeout(this._txEndTimer);
      this._txEndTimer = setTimeout(() => {
        if (this._txActive) {
          console.warn('[JTCAT] TX safety timeout — forcing tx-end');
          this._txActive = false;
          this.emit('tx-end', {});
        }
      }, safetyMs);
      console.log('[JTCAT] FT2 TX start:', this._txMessage, 'freq', this._txFreq);
      this._rememberOnAirTx(this._txMessage); // echo guard only (#1174)
      this.emit('tx-start', {
        samples: this._txSamples,
        message: this._txMessage,
        freq: this._txFreq,
        dialShiftHz: this._txEncodedShift,
        slot: '--',
        offsetMs: 0,
      });
      return;
    }

    // Wall clock for slot parity, plus a 500 ms look-ahead matching the
    // renderer's leading-silence pad (SLOT_AUDIO_START_MS). Node's
    // setTimeout can fire up to ~1ms before its scheduled time, so a
    // timer scheduled for wall :45.000 can land at :44.999. Without
    // the look-ahead, slot evaluates to the previous slot (:44.999 ∈
    // even slot :30–:45), the locked-slot check passes against the
    // user's even-locked QSO, and the engine emits tx-start — but
    // the actual on-air audio plays at wall :45.499 which is in the
    // *odd* slot, colliding with the QSO partner who transmits there.
    // K3SBP 2026-05-14: HK3YL QSO transmitted "HK3YL K3SBP FN20" back-
    // to-back every 15s (both even and odd slots) instead of every 30s,
    // never decoding a reply because we were drowning HK3YL out in our
    // own odd-slot TX. The look-ahead snaps slot evaluation to where
    // the audio will actually land.
    const now = StationClock.now();
    const cycleSec = this._cycleSec();
    const audioLandsAt = now + 500;
    const slot = Math.floor(audioLandsAt / 1000 / cycleSec) % 2 === 0 ? 'even' : 'odd';

    // Check slot parity — use locked slot if available (prevents decode from flipping)
    if (this._txSlot === 'auto') {
      const targetSlot = this._lockedTxSlot;
      if (targetSlot && slot !== targetSlot) return;
      if (!targetSlot && this._lastRxSlot && slot === this._lastRxSlot) return;
    } else if (this._txSlot !== slot) {
      return;
    }

    this._txActive = true;
    this._consecutiveTxCount++;
    this._lastTxCycleNum = this._cycleNumber;

    // Safety timer must fire BEFORE the next TX boundary so _txActive is cleared
    // in time for the next cycle's TX (e.g. courtesy 73). The previous margin
    // (cycleSec-1.5) was TOO TIGHT: FT8 audio is 12.64s buffer + 0.5s lead =
    // 13.14s; main.js adds a 200ms setTimeout before sending the audio IPC;
    // renderer adds ~150–400ms scheduling latency before source.start. Total
    // tx-start → audio-end is ~13.7s, which already exceeded the old 13.5s
    // safety budget — PTT was being released ~150–500ms before the FT8
    // envelope finished, every cycle. Receivers got truncated audio that
    // wouldn't decode, so K3SBP saw zero replies / zero PSK Reporter spots.
    // (cycleSec - 1) gives ~860ms headroom past audio end for FT8 and ~1500ms
    // for FT4, with a full 1s back-end window before the next slot for rig
    // PTT release and TX→RX changeover. K3SBP 2026-05-15.
    // MSK144 sends for the whole period less TX_TAIL_SEC (lib/msk144-stream.js).
    const safetyMs = this._mode === 'MSK144' ? cycleSec * 1000 - MSK144_SAFETY_LEAD_MS : (cycleSec - 1) * 1000;
    if (this._txEndTimer) clearTimeout(this._txEndTimer);
    this._txEndTimer = setTimeout(() => {
      if (this._txActive) {
        console.warn('[JTCAT] TX safety timeout — forcing tx-end');
        this._txActive = false;
        this.emit('tx-end', {});
      }
    }, safetyMs);

    console.log('[JTCAT] TX start:', this._txMessage, '@ slot', slot, 'freq', this._txFreq);
    this._rememberOnAirTx(this._txMessage); // echo guard only (#1174)
    this.emit('tx-start', {
      samples: this._txSamples,
      message: this._txMessage,
      freq: this._txFreq,
      dialShiftHz: this._txEncodedShift,
      slot,
      offsetMs: 0,
    });
  }

  /**
   * Get standard digital frequencies for band buttons.
   */
  static get DIGITAL_FREQS() {
    return DIGITAL_FREQS;
  }
}

module.exports = { Ft8Engine, DIGITAL_FREQS, FT2_FREQS, freqsForMode, SAMPLE_RATE, FT2_CYCLE_SEC };
