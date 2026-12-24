/**
 * FreeDV Worker Thread — continuous streaming encode/decode.
 *
 * Unlike the FT8 worker (batch decode per cycle), FreeDV processes
 * audio frame-by-frame in real time. The worker maintains an internal
 * ring buffer and calls freedv_rx() whenever freedv_nin() samples
 * are available.
 *
 * Messages IN:
 *   { type: 'init', mode: 'MODE_700E' }
 *   { type: 'rx-audio', samples: Int16Array }
 *   { type: 'tx-audio', samples: Int16Array }
 *   { type: 'set-mode', mode: string }
 *   { type: 'set-squelch', enabled: bool, threshold: float }
 *   { type: 'stop' }
 *
 * Messages OUT:
 *   { type: 'ready', info: {...} }
 *   { type: 'rx-speech', samples: Int16Array, rate: number }   (8 kHz, 16 kHz for RADE)
 *   { type: 'rx-stats', sync: int, snr: float|null, mistune: -1|0|1 }   (mistune: RADE V2 only)
 *   { type: 'tx-modem', samples: Int16Array }
 *   { type: 'error', message: string }
 */

const { parentPort } = require('worker_threads');
const path = require('path');
const { isRade: isRadeMode, radeVersion } = require('./freedv-modes');

let freedv = null;
let rade = null;
let handle = null;
let info = null;
let useRade = false;     // true when using a RADE codec (V1 or V2)
let rxBuffer = [];       // accumulates incoming demod samples
let samplesSinceStats = 0;
let lastSync = -1;       // the sync and tuning hint last reported
let lastMistune = 0;
const STATS_SAMPLES = 3200; // stats at least every 400 ms of audio, whatever the frame length

function modeConstant(modeName) {
  if (!freedv) return 13; // default MODE_700E
  const modes = {
    'MODE_1600': freedv.MODE_1600,
    'MODE_700C': freedv.MODE_700C,
    'MODE_700D': freedv.MODE_700D,
    'MODE_700E': freedv.MODE_700E,
    '1600': freedv.MODE_1600,
    '700C': freedv.MODE_700C,
    '700D': freedv.MODE_700D,
    '700E': freedv.MODE_700E,
  };
  return modes[modeName] != null ? modes[modeName] : freedv.MODE_700E;
}

function initCodec(modeName) {
  const isRade = isRadeMode(modeName);

  // Close existing handle
  if (handle != null) {
    try {
      if (useRade && rade) rade.close(handle);
      else if (freedv) freedv.close(handle);
    } catch {}
    handle = null;
  }

  if (isRade) {
    // RADE V1 or V2 — neural network codec
    try {
      if (!rade) {
        rade = require(path.join(__dirname, 'rade_native', 'build', 'Release', 'rade_native.node'));
        console.log('[FreeDV Worker] RADE native addon loaded');
      }
    } catch (err) {
      parentPort.postMessage({ type: 'error', message: 'Failed to load rade_native: ' + err.message });
      return;
    }
    const version = radeVersion(modeName);
    handle = rade.open(version);
    if (handle == null) {
      parentPort.postMessage({ type: 'error', message: 'rade_open failed' });
      return;
    }
    useRade = true;
    info = rade.getInfo(handle);
    // An addon built before V2 ignores the version and opens V1, which would
    // sit there silent on a V2 signal.
    if (version === 2 && info.version !== 2) {
      rade.close(handle);
      handle = null;
      parentPort.postMessage({ type: 'error', message: 'The RADE decoder in this build of POTACAT is older and has no RADE V2. Update POTACAT, or run npm run build-natives.' });
      return;
    }
  } else {
    // Classic FreeDV (700E, 700D, 1600)
    try {
      if (!freedv) {
        freedv = require(path.join(__dirname, 'freedv_native', 'build', 'Release', 'freedv_native.node'));
        console.log('[FreeDV Worker] Classic FreeDV native addon loaded');
      }
    } catch (err) {
      parentPort.postMessage({ type: 'error', message: 'Failed to load freedv_native: ' + err.message });
      return;
    }
    const mode = modeConstant(modeName);
    handle = freedv.open(mode);
    if (handle == null) {
      parentPort.postMessage({ type: 'error', message: 'freedv_open failed for mode ' + modeName });
      return;
    }
    useRade = false;
    info = freedv.getInfo(handle);
  }
  rxBuffer = [];
  samplesSinceStats = 0;
  lastSync = -1;
  lastMistune = 0;

  console.log(`[FreeDV Worker] Codec opened: mode=${modeName} speechRate=${info.speechRate} nSpeech=${info.nSpeech} nNomModem=${info.nNomModem}`);
  parentPort.postMessage({ type: 'ready', info });
}

let rxFrameCount = 0;

function processRx(newSamples) {
  const codec = useRade ? rade : freedv;
  if (handle == null || !codec) return;

  // Append to buffer
  for (let i = 0; i < newSamples.length; i++) rxBuffer.push(newSamples[i]);

  // Process frames as long as we have enough samples
  while (true) {
    const nin = codec.getNin(handle);
    if (rxBuffer.length < nin) break;

    // Extract exactly nin samples
    const chunk = new Int16Array(nin);
    for (let i = 0; i < nin; i++) chunk[i] = rxBuffer[i];
    rxBuffer.splice(0, nin);

    // Decode
    const result = codec.rx(handle, chunk);
    rxFrameCount++;

    // Stats a few times a second, and at once when sync or the tuning hint
    // changes: before the speech, which the engine mutes until it knows of the
    // sync. RADE's SNR is an estimate only while it is synced.
    const mistune = result.mistune || 0;
    samplesSinceStats += nin;
    if (result.sync !== lastSync || mistune !== lastMistune || samplesSinceStats >= STATS_SAMPLES) {
      if (result.sync !== lastSync) console.log(`[FreeDV Worker] Sync: ${result.sync} SNR: ${result.snr} dB`);
      lastSync = result.sync;
      lastMistune = mistune;
      samplesSinceStats = 0;
      parentPort.postMessage({
        type: 'rx-stats',
        sync: result.sync,
        snr: useRade && !result.sync ? null : result.snr,
        mistune,
      });
    }

    // Emit decoded speech if we have output
    const speech = result.speech;
    if (speech && speech.length > 0) {
      parentPort.postMessage(
        { type: 'rx-speech', samples: speech, rate: info.speechRate },
        [speech.buffer]
      );
    }
  }
}

function processTx(speechSamples) {
  const codec = useRade ? rade : freedv;
  if (handle == null || !codec) return;

  // Process in frame-sized chunks
  const frameSize = info.nSpeech;
  for (let offset = 0; offset + frameSize <= speechSamples.length; offset += frameSize) {
    const frame = speechSamples.slice(offset, offset + frameSize);
    const modem = codec.tx(handle, frame);
    // RADE returns a modem frame once every 12 speech frames (V2: every 4).
    if (!modem.length) continue;
    parentPort.postMessage(
      { type: 'tx-modem', samples: modem },
      [modem.buffer]
    );
  }
}

// Message handler
parentPort.on('message', (msg) => {
  try {
    switch (msg.type) {
      case 'init':
        initCodec(msg.mode || 'MODE_700E');
        break;

      case 'rx-audio': {
        const samples = msg.samples instanceof Int16Array
          ? msg.samples
          : new Int16Array(msg.samples);
        processRx(samples);
        break;
      }

      case 'tx-audio': {
        const samples = msg.samples instanceof Int16Array
          ? msg.samples
          : new Int16Array(msg.samples);
        processTx(samples);
        break;
      }

      case 'set-mode':
        initCodec(msg.mode || 'MODE_700E');
        break;

      case 'set-squelch':
        // Squelch is handled at the engine level (mute speech when not synced)
        break;

      case 'stop':
        if (handle != null) {
          try {
            if (useRade && rade) rade.close(handle);
            else if (freedv) freedv.close(handle);
          } catch {}
          handle = null;
        }
        break;
    }
  } catch (err) {
    console.error('[FreeDV Worker] Error:', err.message);
    parentPort.postMessage({ type: 'error', message: err.message });
  }
});
