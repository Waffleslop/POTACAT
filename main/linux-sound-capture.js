// Sound capture from raw ALSA devices, on Linux: the device list and the captures a window starts and stops.
// Linux-only ALSA bridge. On non-Linux, alsa.isAvailable() returns false
// and every other call is a stable no-op — safe to require unconditionally.
const alsa = require('../lib/alsa');

/** @param {{ ipcMain: import('electron').IpcMain }} parts */
module.exports = function startLinuxSoundCapture({ ipcMain }) {
// Active ALSA capture sessions (Linux raw hw:/plughw: devices). Made by register();
// main.js stops every session at quit (stopAll). If left running, each session's setInterval
// keeps calling native.readCapture() into a half-torn-down Node env, producing an
// empty Napi::Error -> std::terminate -> SIGBUS on shutdown. (Sleuth, Arch Linux)
/** @type {Map<number, any> | null} */
let alsaSessions = null;

// Called by main.js at start, where these handlers have always been registered.
function register() {
  // --- ALSA (Linux-only) ---------------------------------------------
  // Surfaces raw hw:/plughw: ALSA devices to the renderer so SDR users
  // on Pi-based setups (sBitx with snd-aloop, audioinjectorpi, etc.)
  // can pick the loopback subdevices that Chromium's getUserMedia
  // hides. On Windows / macOS the wrapper short-circuits; we still
  // register the handlers so the preload bridge always resolves.
  ipcMain.handle('alsa-available', () => alsa.isAvailable());
  ipcMain.handle('alsa-list-devices', () => alsa.listDevices());
  ipcMain.handle('alsa-load-error', () => alsa._loadError());

  // Active capture sessions keyed by an opaque id so the renderer can
  // start / stop several streams concurrently (e.g. FT8 RX alongside
  // ECHOCAT mic). Each session forwards Float32 chunks to the renderer
  // via the channel `alsa-audio-chunk-<id>` so multi-stream IPC stays
  // demuxed without per-frame routing logic on the JS side.
  alsaSessions = new Map();
  let alsaSessionSeq = 0;

  ipcMain.handle('alsa-start-capture', async (event, { device, rate, channels, chunkFrames, intervalMs }) => {
    if (!alsa.isAvailable()) {
      throw new Error('ALSA not available on this platform');
    }
    const sessionId = ++alsaSessionSeq;
    const channel = `alsa-audio-chunk-${sessionId}`;
    const sender = event.sender;
    let session;
    try {
      session = alsa.startCapture(device, {
        rate, channels, chunkFrames, intervalMs,
        onAudio: (frames, meta) => {
          if (sender.isDestroyed()) { try { session.stop(); } catch {} return; }
          // Forward the underlying ArrayBuffer — structured-clone copies
          // it once, but that's still cheaper than per-sample JSON for
          // the 5-10ms ECHOCAT chunk size we'll be using.
          sender.send(channel, { samples: frames, rate: meta.rate, channels: meta.channels });
        },
        onError: (err) => {
          if (!sender.isDestroyed()) sender.send(channel, { error: err.message });
          alsaSessions.delete(sessionId);
        },
      });
    } catch (err) {
      throw new Error('alsa-start-capture: ' + err.message);
    }
    alsaSessions.set(sessionId, session);
    return { sessionId, channel, rate: session.rate, channels: session.channels };
  });

  ipcMain.handle('alsa-stop-capture', (_e, sessionId) => {
    const s = alsaSessions.get(sessionId);
    if (!s) return false;
    try { s.stop(); } catch {}
    alsaSessions.delete(sessionId);
    return true;
  });
}

function stopAll() {
  // Stop every active ALSA capture (Linux). Each session's setInterval calls the
  // N-API addon; if left running while Node tears down its environment it throws
  // an empty Napi::Error and the process aborts with SIGBUS, leaving zombies.
  try {
    if (alsaSessions) {
      for (const s of alsaSessions.values()) { try { s.stop(); } catch {} }
      alsaSessions.clear();
    }
  } catch {}
}

return { register, stopAll };
};
