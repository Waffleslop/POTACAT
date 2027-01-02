// @ts-check
// JTCAT receiving from the WebSDR (GitHub #243, lib/jtcat-rx-source.js).
// settings.jtcatRxSource: 'radio' (default) or 'websdr'. With 'websdr' the
// SDR's audio feeds the FT8 engine and the JTCAT waterfall, the SDR follows
// JTCAT's dial, and the tx-start handler (main.js) refuses every transmission.
const JtcatRxSource = require('../lib/jtcat-rx-source');
const { StreamResampler } = require('../lib/stream-resampler');

/**
 * sdrClientOwner: the connected receiver (sdr-connect.js). engines: who decodes, { jtcatManager, ft8Engine }.
 * jtcatDialHz: the dial JTCAT believes it is on, 0 when none.
 * @param {Record<string, any>} app
 */
module.exports = function startJtcatWebSdr({
  settingsOwner, sdrClientOwner, windows, sendCatLog, isJtcatIpAudioReady, audioSafeSend, engines, jtcatDialHz,
}) {
/** @type {any} */
let settings = null;
settingsOwner.watch((/** @type {any} */ v) => { settings = v; });
/** @type {any} */
let kiwiClient = null;
sdrClientOwner.watch((/** @type {any} */ c) => { kiwiClient = c; });

function jtcatRxFromWebSdr() {
  return JtcatRxSource.normalizeJtcatRxSource(settings && settings.jtcatRxSource) === 'websdr';
}
/** @type {any} */
let _jtcatSdrResampler = null;
let _jtcatSdrFrames = 0;
/** @param {Float32Array} pcm @param {number} sampleRate */
function feedJtcatFromWebSdr(pcm, sampleRate) {
  if (!pcm || !pcm.length || !(sampleRate > 0)) return;
  const { jtcatManager, ft8Engine } = engines();
  const engineRunning = !!((jtcatManager && jtcatManager.running) || (ft8Engine && ft8Engine._running));
  if (!_jtcatSdrResampler || _jtcatSdrResampler.fromRate !== sampleRate) {
    _jtcatSdrResampler = new StreamResampler(sampleRate, 12000);
  }
  const out = _jtcatSdrResampler.process(pcm);
  if (!out.length) return;
  // The waterfall first: Electron copies the frame as it is sent.
  const frame = { pcm: out, sampleRate: 12000 };
  const jtcatPopoutWin = windows.get('jtcat'), win = windows.get('main');
  if (isJtcatIpAudioReady(jtcatPopoutWin)) audioSafeSend(jtcatPopoutWin.webContents, 'jtcat-vita49-audio', frame);
  else if (isJtcatIpAudioReady(win)) audioSafeSend(win.webContents, 'jtcat-vita49-audio', frame);
  if (jtcatManager && jtcatManager.running) jtcatManager.feedAudio('default', out);
  else if (ft8Engine && ft8Engine._running) ft8Engine.feedAudio(out);
  if (++_jtcatSdrFrames === 1 || _jtcatSdrFrames % 500 === 0) {
    sendCatLog(`[JTCAT] Receiving from the WebSDR: frame #${_jtcatSdrFrames}, ${pcm.length} samples @ ${sampleRate} Hz -> ${out.length} @ 12000 Hz, decoder ${engineRunning ? 'running' : 'stopped'}`);
  }
}
/** Retune the SDR to JTCAT's dial (USB, the FT8 passband). True when it did. @param {any} dialKhz @param {string} [why] */
function jtcatWebSdrFollowDial(dialKhz, why) {
  if (!jtcatRxFromWebSdr() || !kiwiClient || !kiwiClient.connected) return false;
  const t = JtcatRxSource.websdrTuneForDial(dialKhz);
  if (!t) return false;
  kiwiClient.tune(t.freqKhz, t.mode, t.opts);
  sendCatLog(`[WebSDR] Following JTCAT's dial: ${t.freqKhz} kHz USB${why ? ' (' + why + ')' : ''}`);
  return true;
}

/** The next frame starts a new stream. */
function newStream() { _jtcatSdrResampler = null; }

/** A receiver came up: a new stream, and it goes to JTCAT's dial when JTCAT receives from it. True when it did. */
function sdrConnected() {
  newStream();
  return jtcatRxFromWebSdr() && jtcatDialHz() > 0 && jtcatWebSdrFollowDial(jtcatDialHz() / 1000, 'connected');
}

/** JTCAT hears the SDR whether or not it is what the speakers play (#243). @param {Float32Array} pcmFloat @param {number} sampleRate */
function sdrAudio(pcmFloat, sampleRate) {
  if (jtcatRxFromWebSdr()) feedJtcatFromWebSdr(pcmFloat, sampleRate);
}

return { jtcatRxFromWebSdr, jtcatWebSdrFollowDial, newStream, sdrConnected, sdrAudio };
};
