// DAX TX worklet — taps the WebRTC mic stream and posts 128-sample mono
// Float32 chunks at 24 kHz back to the main thread, which forwards them
// via IPC to lib/smartsdr-audio.js → VITA-49 dax_tx packets to the radio.
//
// Sample-rate conversion: the parent AudioContext is constructed with
// sampleRate: 24000, which makes the engine resample the underlying
// MediaStreamSource (typically 48 kHz from WebRTC) down to 24 kHz before
// it reaches this worklet. So we don't do any DSP ourselves — process()
// always sees 128 frames at 24 kHz, exactly one VITA packet's worth.
//
// We copy the input buffer before posting because the AudioWorklet runtime
// reuses the Float32Array across process() invocations.
//
// Gate (#1177): the ECHOCAT bridge builds this node with
// processorOptions { gated: true, open: <transmitting> } and opens/closes it
// with { type: 'gate', open } on each PTT edge, so nothing is posted while
// receiving. Before, the worklet posted ~188 messages a second all the time
// and the bridge dropped them unless transmitting. The VFO window passes no
// options and gets the old always-open behaviour.
//
// Count (#1177): { type: 'mark', id } is answered with
// { type: 'mark', id, quanta, posted }: quanta rendered and quanta posted so
// far. The bridge asks at each PTT edge to see whether every quantum of an
// over was rendered (lib/voice-tap-stats.js).
class DaxTxProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this._open = o.gated ? !!o.open : true;
    this._quanta = 0;
    this._posted = 0;
    this.port.onmessage = (ev) => {
      const d = ev.data;
      if (!d || typeof d !== 'object' || ArrayBuffer.isView(d)) return;
      if (d.type === 'gate') this._open = !!d.open;
      else if (d.type === 'mark') this.port.postMessage({ type: 'mark', id: d.id, quanta: this._quanta, posted: this._posted });
    };
  }
  process(inputs) {
    this._quanta++;
    const ch = inputs[0] && inputs[0][0];
    if (this._open && ch && ch.length) {
      this._posted++;
      this.port.postMessage(new Float32Array(ch));
    }
    return true; // keep processor alive until externally disconnected
  }
}
registerProcessor('dax-tx-processor', DaxTxProcessor);
