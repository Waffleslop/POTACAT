'use strict';
/**
 * SstvEngine — orchestrates the SSTV worker for image encode/decode.
 *
 * Emits:
 *   'encode-complete'  { samples: Float32Array, mode, durationSec }
 *   'rx-vis'           { mode, modeName, visCode?, auto?, midLock? }
 *   'rx-lock-lost'     { mode, modeName, reason, detail }
 *   'rx-line'          { line, totalLines, rgba }
 *   'rx-image'         { imageData: Uint8ClampedArray, width, height, mode }
 *   'status'           { state: 'running'|'stopped'|'encoding'|'decoding' }
 *   'fskid'            { call, at }  the callsign a station sent after its picture
 *   'error'            { message }
 */
const { Worker } = require('worker_threads');
const { EventEmitter } = require('events');
const path = require('path');
const { FskIdDecoder } = require('./sstv-fskid');

const SAMPLE_RATE = 48000;

class SstvEngine extends EventEmitter {
  constructor() {
    super();
    this._worker = null;
    this._workerReady = false;
    this._running = false;
    this._encoding = false;
    this._decoding = false;
    this._pendingEncode = null; // an encode asked for before the worker was ready
    this._fskId = null;         // FSK ID decoder, on the same RX audio (lib/sstv-fskid.js)
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._spawnWorker();
  }

  stop() {
    this._running = false;
    this._workerReady = false;
    this._encoding = false;
    this._decoding = false;
    this._pendingEncode = null;
    if (this._worker) {
      try { this._worker.postMessage({ type: 'stop' }); } catch {}
      try { this._worker.terminate(); } catch {}
      this._worker = null;
    }
    this.emit('status', { state: 'stopped' });
  }

  /** Encode an RGBA image to SSTV audio. */
  encode(imageData, width, height, mode, ask = null) { // ask: who wants it (SendGate.ask), given back with 'encode-complete'
    if (!this._running) return;
    // A restarted engine takes a moment to spawn its worker. An encode asked
    // for in that moment was dropped without a word, so a phone photo sent
    // after the decoder had been stopped never transmitted. Hold the newest
    // one and send it on 'ready'.
    if (!this._workerReady || !this._worker) {
      this._pendingEncode = { imageData, width, height, mode, ask };
      return;
    }
    this._encoding = true;
    this.emit('status', { state: 'encoding' });
    // Always the engine's own copy: the transfer below empties (detaches) the
    // array it sends, and a caller that still holds the picture (the SSTV
    // window's preview of a phone's picture) read an empty array and closed
    // POTACAT with "detached ArrayBuffer" (#357).
    const data = new Uint8ClampedArray(imageData);
    this._worker.postMessage(
      { type: 'encode', imageData: data, width, height, mode, ask },
      [data.buffer]
    );
  }

  /** Set the actual audio sample rate (call before feedAudio if not 48000). */
  setSampleRate(rate) {
    if (this._fskId && this._fskId.sampleRate !== rate) this._fskId = null;
    if (this._worker && this._workerReady) {
      this._worker.postMessage({ type: 'set-sample-rate', sampleRate: rate });
    }
    this._sampleRate = rate;
  }

  /** Manually re-decode the worker's retained raw-audio buffer (MMSSTV
   *  "replay from RX buffer"). opts.slantPpm resamples before the replay. */
  redecode(opts) {
    if (!this._running || !this._workerReady || !this._worker) return;
    this._worker.postMessage({ type: 'redecode', slantPpm: (opts && opts.slantPpm) || 0 });
  }

  /**
   * A listener for the receive audio, called with (samples, sampleRate) on
   * every chunk before it is handed to the worker (#326: the busy check before
   * a picture is sent, lib/sstv-quiet-wait.js). It only reads. null = none.
   */
  setAudioTap(fn) {
    this._audioTap = typeof fn === 'function' ? fn : null;
  }

  /** Feed audio samples for continuous RX decode. */
  feedAudio(samples) {
    if (!this._running || !this._workerReady || !this._worker) return;
    const buf = samples instanceof Float32Array ? samples : new Float32Array(samples);
    if (this._audioTap) {
      try { this._audioTap(buf, this._sampleRate || SAMPLE_RATE); } catch (err) { this.emit('error', { message: 'audio tap: ' + err.message }); }
    }
    // FSK ID: the callsign MMSSTV/QSSTV send after a picture. Read here, on the
    // same audio, BEFORE the buffer is transferred to the worker: it only reads,
    // so the image path is untouched. ~0.3 % of a core at 48 kHz.
    try {
      if (!this._fskId) this._fskId = new FskIdDecoder({ sampleRate: this._sampleRate || SAMPLE_RATE });
      for (const r of this._fskId.push(buf)) this.emit('fskid', { call: r.call, at: Date.now() });
    } catch (err) {
      this._fskId = null;
      this.emit('error', { message: 'FSK ID decoder: ' + err.message });
    }
    this._worker.postMessage(
      { type: 'rx-audio', samples: buf },
      [buf.buffer]
    );
  }

  get running() { return this._running; }
  get encoding() { return this._encoding || !!this._pendingEncode; }
  get decoding() { return this._decoding; }

  // --- Internal ---

  _spawnWorker() {
    const workerPath = path.join(__dirname, 'sstv-worker.js');
    this._worker = new Worker(workerPath);

    this._worker.on('message', (msg) => this._onWorkerMessage(msg));

    this._worker.on('error', (err) => {
      console.error('[SSTV] Worker error:', err.message);
      this.emit('error', { message: err.message });
    });

    this._worker.on('exit', (code) => {
      if (this._running && code !== 0) {
        console.error(`[SSTV] Worker exited with code ${code}, restarting...`);
        setTimeout(() => this._spawnWorker(), 1000);
      }
    });
  }

  _onWorkerMessage(msg) {
    switch (msg.type) {
      case 'ready':
        this._workerReady = true;
        // A fresh worker (first start, restart after stop(), or respawn after
        // a crash) starts at 48 kHz with an empty decoder: re-apply the audio
        // rate the host set, or every tone reads off-frequency.
        if (this._sampleRate && this._sampleRate !== SAMPLE_RATE && this._worker) {
          this._worker.postMessage({ type: 'set-sample-rate', sampleRate: this._sampleRate });
        }
        console.log('[SSTV] Engine ready');
        this.emit('status', { state: 'running' });
        if (this._pendingEncode) {
          const p = this._pendingEncode;
          this._pendingEncode = null;
          this.encode(p.imageData, p.width, p.height, p.mode, p.ask);
        }
        break;

      case 'encode-result': {
        this._encoding = false;
        const samples = new Float32Array(msg.samples);
        const durationSec = samples.length / SAMPLE_RATE;
        console.log(`[SSTV] Encode complete: ${samples.length} samples, ${durationSec.toFixed(1)}s`);
        this.emit('encode-complete', { samples, durationSec, ask: msg.ask });
        this.emit('status', { state: 'running' });
        break;
      }

      case 'rx-vis':
        this._decoding = true;
        console.log(`[SSTV] ${msg.auto ? 'Joined from line sync' : 'VIS detected'}: ${msg.modeName} (${msg.mode})`);
        this.emit('rx-vis', {
          mode: msg.mode,
          modeName: msg.modeName,
          width: msg.width,
          height: msg.height,
          visCode: msg.visCode,
          auto: !!msg.auto,
          midLock: !!msg.midLock,
        });
        this.emit('status', { state: 'decoding' });
        break;

      case 'rx-lock-lost':
        // The decoder let go of a lock (wrong mode, signal gone, or a new
        // VIS took over) — no image follows for it.
        this._decoding = false;
        console.log(`[SSTV] ${msg.detail}`);
        this.emit('rx-lock-lost', { mode: msg.mode, modeName: msg.modeName, reason: msg.reason, detail: msg.detail });
        this.emit('status', { state: 'running' });
        break;

      case 'rx-line':
        this.emit('rx-line', {
          line: msg.line,
          totalLines: msg.totalLines,
          rgba: msg.rgba,
        });
        break;

      case 'rx-image': {
        this._decoding = false;
        const imageData = new Uint8ClampedArray(msg.imageData);
        console.log(`[SSTV] Image decoded: ${msg.width}x${msg.height} ${msg.mode}`);
        // weak / stats / redecode drive main's handling: a weak decode is
        // shown but not saved, a manual redecode is not a new gallery image,
        // and sync%/spread go into the log. Dropped here, every image was
        // "decoded, saving to gallery" whatever its quality.
        this.emit('rx-image', {
          imageData,
          width: msg.width,
          height: msg.height,
          mode: msg.mode,
          weak: !!msg.weak,
          stats: msg.stats || null,
          redecode: !!msg.redecode,
        });
        this.emit('status', { state: 'running' });
        break;
      }

      case 'rx-debug':
        this.emit('rx-debug', { state: msg.state, avgFreq: msg.avgFreq, detail: msg.detail });
        break;

      case 'error':
        this._encoding = false;
        this.emit('error', { message: msg.message, stack: msg.stack || null });
        this.emit('status', { state: 'running' });
        break;
    }
  }
}

// The CAT-log line for an rx-vis event. `mode` is the mode KEY ('pd160');
// until 2026-09-26 main.js ran it through toString(16) and logged
// "mode 0xpd160" (WB8IMY's log). The VIS code is its own numeric field.
function sstvRxVisLogLine(data) {
  const d = data || {};
  const name = d.modeName || d.mode || '?';
  if (d.auto) return `[SSTV] No VIS heard — joined ${name} from its line sync`;
  const code = Number.isInteger(d.visCode) ? ` (VIS ${d.visCode})` : '';
  if (d.midLock) return `[SSTV] New VIS during a decode: ${name}${code} — restarting on it`;
  return `[SSTV] VIS detected: ${name}${code} — locking onto signal`;
}

module.exports = { SstvEngine, sstvRxVisLogLine };
