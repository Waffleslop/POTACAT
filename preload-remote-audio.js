const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  onStartAudio: (cb) => ipcRenderer.on('remote-audio-start', (_e, config) => cb(config)),
  onStopAudio: (cb) => ipcRenderer.on('remote-audio-stop', () => cb()),
  // The phone's VFO waterfall without an FT8 engine (rx-spectrum).
  onRxSpectrumWant: (cb) => ipcRenderer.on('rx-spectrum-want', (_e, o) => cb(o)),
  sendRxSpectrumPcm: (frame) => ipcRenderer.send('rx-spectrum-pcm', frame),
  sendRxSpectrumError: (why) => ipcRenderer.send('rx-spectrum-error', why),
  onSignal: (cb) => ipcRenderer.on('remote-audio-signal', (_e, data) => cb(data)),
  sendSignal: (data) => ipcRenderer.send('remote-audio-send-signal', data),
  sendAudioStatus: (status) => ipcRenderer.send('remote-audio-status', status),
  // PC-side TX peak (0..1) for the VFO popout's TX meter — lets the user see
  // whether ECHOCAT phone audio is reaching the radio's USB CODEC.
  sendTxMeter: (peak) => ipcRenderer.send('remote-audio-tx-meter', peak),
  sendAudioHealth: (state) => ipcRenderer.send('remote-audio-health', state),
  // #463: exact digital silence since the capture started (macOS microphone permission).
  macMicSilence: (o) => ipcRenderer.send('mac-mic-silence', o),
  onFreedvMute: (cb) => ipcRenderer.on('freedv-mute', (_e, muted) => cb(muted)),
  // Decoded FreeDV speech for the ECHOCAT track: { samples: Int16Array, rate }
  onFreedvSpeech: (cb) => ipcRenderer.on('freedv-speech', (_e, frame) => cb(frame)),
  // KiwiSDR / WebSDR audio routed through the WebRTC bridge so mobile clients
  // (which don't have Web Audio) hear SDR audio over the same path as rig
  // audio. Main process sends `kiwi-active` (start/stop) and streams PCM
  // frames via `kiwi-audio-frame`.
  onKiwiActive: (cb) => ipcRenderer.on('kiwi-active', (_e, active) => cb(active)),
  onKiwiAudioFrame: (cb) => ipcRenderer.on('kiwi-audio-frame', (_e, frame) => cb(frame)),
  // SmartSDR DAX-free audio path. Opus frames arrive as Buffer; the
  // bridge decodes via WebCodecs and feeds a synthetic MediaStream to
  // the WebRTC peer.
  onSmartSdrAudioFrame: (cb) => {
    // Batch-ack received frames so main's audioSafeSend can apply
    // backpressure — see main.js audioBus. Without these acks the
    // backlog counter never decrements and we'd be throttled after
    // AUDIO_MAX_BACKLOG frames.
    //
    // 2026-06-14: ack RECEIPT, decoupled from cb. The credit means "I
    // pulled this frame off the IPC queue", which is true regardless of
    // whether cb processed it. Previously the ack ran AFTER cb, so a
    // throwing/slow cb skipped the ack, froze the credit, and wedged main
    // into dropping every frame to this consumer forever (K3SBP no-iOS-
    // audio / "1875 frames dropped"). A periodic flush returns partial
    // credit so bursty flow can't pin the backlog either.
    let _ackCount = 0;
    const flush = () => {
      if (_ackCount > 0) {
        ipcRenderer.send('audio-ack', { channel: 'smartsdr-audio-frame', count: _ackCount });
        _ackCount = 0;
      }
    };
    ipcRenderer.on('smartsdr-audio-frame', (_e, frame) => {
      if (++_ackCount >= 8) flush();
      try { cb(frame); } catch (e) { /* one bad frame must not stop acking */ }
    });
    setInterval(flush, 250);
  },
  onSmartSdrAudioFallback: (cb) => ipcRenderer.on('smartsdr-audio-fallback', () => cb()),
  // TX state — used to mute Kiwi audio while transmitting so the
  // mobile listener doesn't hear their own TX echoed through the
  // remote SDR. (VK3AWA original report; the desktop and browser
  // ECHOCAT paths already had this — Gap 20a's WebRTC route was
  // missing it, so v1.5.15 mobile users got their TX back.)
  onTxState: (cb) => ipcRenderer.on('remote-tx-state', (_e, state) => cb(state)),
  // CW sidetone synthesis. Flex slice RX is muted by firmware during TX,
  // so the dax_rx stream feeding the WebRTC bridge goes silent — the iOS
  // listener hears nothing while a CW macro plays. Other rigs may also
  // mute USB audio during TX. Synthesizing morse locally and mixing into
  // the bridge destination gives the iOS user audible feedback without
  // depending on rig-specific sidetone routing. Casey K3SBP 2026-05-13.
  onCwSidetonePlay: (cb) => ipcRenderer.on('cw-sidetone-play', (_e, payload) => cb(payload)),
  // Stop the copy above at once (CW Stop, ESC, emergency stop) (#1270).
  onCwSidetoneStop: (cb) => ipcRenderer.on('cw-sidetone-stop', () => cb()),
  // DAX TX direct path — forward downsampled (24 kHz mono Float32) WebRTC
  // mic chunks to main, which wraps them in VITA-49 dax_tx packets and
  // sends to the radio. Bypasses Windows DAX TX device entirely.
  // K3SBP 2026-05-15.
  daxTxChunk: (samples) => ipcRenderer.send('dax-tx-chunk', samples),
  // TX EQ + compressor — main pushes live updates here when the user
  // toggles enable/preset in Settings without rebuilding WebRTC.
  getTxOutputId: () => ipcRenderer.invoke('remote-audio-output-id'), // #1414: the device saved now, after a replug renumbered it
  onTxEqUpdate: (cb) => ipcRenderer.on('tx-eq-update', (_e, eqConfig) => cb(eqConfig)),
  // Shack-side TX drive percent (0-200) — live changes from any surface.
  onTxDriveUpdate: (cb) => ipcRenderer.on('tx-drive-update', (_e, pct) => cb(pct)),
  // Shack-side receive level in dB (-20..+20) — the receive twin of TX drive.
  onRxLevelUpdate: (cb) => ipcRenderer.on('rx-level-update', (_e, db) => cb(db)),
});
