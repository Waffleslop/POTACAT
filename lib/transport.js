// Shared transport classes for TCP and serial connections.
// Extracted from cat.js — used by CatClient, RigctldClient, CivClient.

const net = require('net');
const fs = require('fs');
const { EventEmitter } = require('events');
const { SerialPort } = require('serialport');
const SerialQuit = require('./serial-quit'); // the last writes before a close finish even at quit (#1412)

// ---------------------------------------------------------------------------
// TcpTransport — wraps net.Socket with auto-reconnect
// Emits: 'data' (chunk), 'connect', 'close', 'error'
// ---------------------------------------------------------------------------

class TcpTransport extends EventEmitter {
  constructor() {
    super();
    this._sock = null;
    this._connected = false;
    this._reconnectTimer = null;
    this._target = null; // { host, port }
  }

  get connected() { return this._connected; }

  /**
   * Open a TCP connection.
   * @param {{ host?: string, port: number }} opts
   */
  connect({ host = '127.0.0.1', port }) {
    this.disconnect();
    this._target = { host, port };

    const sock = new net.Socket();
    this._sock = sock;

    sock.on('data', (chunk) => {
      // Guard against events on a stale socket after disconnect
      if (this._sock !== sock) return;
      this.emit('data', chunk);
    });

    sock.on('connect', () => {
      if (this._sock !== sock) return;
      sock.setNoDelay(true);         // disable Nagle — must be set after connect on Windows
      sock.setKeepAlive(true, 10000); // detect dead connections within ~10s
      this._connected = true;
      this.emit('connect');
    });

    sock.on('error', (err) => {
      // Emit for callers that want it; close handler does the real cleanup
      if (this._sock !== sock) return;
      this.emit('error', err);
    });

    sock.on('close', () => {
      if (this._sock !== sock) return;
      this._connected = false;
      this.emit('close');
      this._scheduleReconnect();
    });

    sock.connect(port, host);
  }

  /**
   * Gracefully close the connection and stop auto-reconnect.
   */
  disconnect() {
    this._target = null; // clear target first to prevent auto-reconnect from close event
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._sock) {
      this._sock.end();
      const old = this._sock;
      setTimeout(() => { try { old.destroy(); } catch { /* ignore */ } }, 500);
      this._sock = null;
    }
    this._connected = false;
  }

  /**
   * Write data to the socket.
   * @param {string|Buffer} data
   * @returns {boolean} false if buffered by the kernel (backpressure)
   */
  write(data) {
    if (!this._connected || !this._sock) return false;
    return this._sock.write(data);
  }

  /** @private */
  _scheduleReconnect() {
    if (this._reconnectTimer || !this._target) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._target) this.connect(this._target);
    }, 2000);
  }
}

/**
 * macOS: the callout twin of a dial-in device node, if the system has one.
 *
 * /dev/tty.X is the DIAL-IN device — it waits for carrier detect and returns
 * EBUSY while the matching callout device is open. /dev/cu.X ("call out") is
 * the node meant for talking TO a device, and the one every radio wants. Both
 * are offered in the port picker (listSerialPorts synthesises the cu.* twins
 * precisely because the OS sometimes only enumerates one of them), so picking
 * the wrong one is easy — and it fails in the least helpful way available:
 * "Resource busy, cannot open /dev/tty.usbserial-..." every 2s forever, with
 * a radio that is plugged in, powered on, and used by no one (WB0MMC's K3,
 * 2026-08-31). Returns null off macOS, or when there is no twin to try.
 */
function calloutTwin(devPath, { platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== 'darwin') return null;
  if (typeof devPath !== 'string' || !devPath.startsWith('/dev/tty.')) return null;
  const cu = '/dev/cu.' + devPath.slice('/dev/tty.'.length);
  return exists(cu) ? cu : null;
}

// ---------------------------------------------------------------------------
// SerialTransport — wraps SerialPort with auto-reconnect
// Emits: 'data' (chunk), 'connect', 'close', 'error'
// ---------------------------------------------------------------------------

// Serial ports POTACAT itself closed, by path, with when and whether the
// close finished. An "Access denied" right after a reconnect is usually this
// program's own handle still being released by Windows, not another program
// (KK6EZA IC-705, 2026-11-04: "Opening COM6: Access denied" every 16 s).
const _recentClose = new Map();
/** {agoMs, closed} when POTACAT closed `path` in the last `withinMs`, else null. */
function recentOwnClose(path, withinMs = 15000) {
  const r = path && _recentClose.get(String(path).toUpperCase());
  if (!r) return null;
  const agoMs = Date.now() - r.at;
  // A close that never finished keeps the port ours however long ago it was
  // (tactical_index 10-26: minutes of "Access denied" read as another program).
  return (agoMs <= withinMs || !r.closed) ? { agoMs, closed: r.closed } : null;
}

/** The path opened again: forget POTACAT's own earlier close of it. */
function forgetOwnClose(path) {
  if (path) _recentClose.delete(String(path).toUpperCase());
}

class SerialTransport extends EventEmitter {
  constructor() {
    super();
    this._port = null;
    this._connected = false;
    this._reconnectTimer = null;
    this._target = null; // { path, baudRate, dtrOff, connectDelay }
    this._lastPinState = null; // { dtr, rts } — preserved across reconnects for CW keying
    this._useCalloutTwin = false;      // macOS: open /dev/cu.* instead of the configured /dev/tty.*
    this._calloutTwinAnnounced = false; // log the dial-in/callout swap once, not every 2s
  }

  get connected() { return this._connected; }

  /** True when the underlying serial port is physically open. */
  get isOpen() { return !!(this._port && this._port.isOpen); }

  /**
   * Open a serial connection.
   * @param {{ path: string, baudRate?: number, dtrOff?: boolean, connectDelay?: number }} opts
   *   - dtrOff: force DTR/RTS low after open (prevents TX on radios that key PTT via DTR)
   *   - connectDelay: ms to wait after port.open before emitting 'connect' (some radios
   *     need time after USB enumeration before accepting commands)
   */
  connect({ path, baudRate, dtrOff, connectDelay, serialHandshake, stopBits }) {
    // A new port clears the callout latch; reconnects to the same one keep it.
    const prevPath = this._target && this._target.path;
    this.disconnect();
    if (prevPath !== path) this._useCalloutTwin = false;
    // _target keeps the CONFIGURED path (what Settings shows, and what the
    // latch is keyed on); only the node we hand the kernel is swapped.
    this._target = { path, baudRate, dtrOff, connectDelay, serialHandshake, stopBits };
    if (this._useCalloutTwin) path = calloutTwin(path) || path;

    // RTS/CTS hardware flow control, per MODEL (rig-models.js serialHandshake),
    // never by default. The TS-590S/SG and TS-990S COM/USB ports use it and
    // Hamlib opens them that way (rigctld --show-conf: Hardware; the TS-480
    // and TS-890S are None). To those radios the RTS we force low below means
    // "do not send": replies stopped and the link was declared down about
    // every 30 s while parked on a frequency, and the same port under Hamlib
    // was fine (N7UVH, TS-590SG, issue #95). Every other rig keeps flow
    // control off and both lines low — what stops a QMX or an Icom keying
    // from DTR/RTS at open. Under hardware handshake RTS is the driver's: it
    // is never written here, in setPin or at close.
    const hardware = serialHandshake === 'hardware';
    this._hardwareHandshake = hardware;
    // 'asserted' (the operator's RTS line choice "Asserted, no flow control",
    // #136): flow control off, RTS held HIGH, DTR low, whatever dtrOff says.
    // For a pass-through that never drives CTS (an LDG YT-1200's PC port)
    // in front of a radio whose CAT RTS menu wants RTS up.
    const rtsAsserted = serialHandshake === 'asserted';
    this._rtsAsserted = rtsAsserted;
    const port = new SerialPort({
      path,
      baudRate: baudRate || 9600,
      dataBits: 8,
      stopBits: stopBits === 2 ? 2 : 1, // the legacy Yaesus (FT-817/857/897) want 2
      parity: 'none',
      autoOpen: false,
      rtscts: hardware,
      hupcl: false, // don't toggle DTR on close
    });
    this._port = port;

    port.on('data', (chunk) => {
      // Guard against events on a stale port after disconnect
      if (this._port !== port) return;
      this.emit('data', chunk);
    });

    port.on('open', () => {
      // Guard: if disconnect() was called while the port was opening, bail out
      if (this._port !== port) {
        try { port.close(); } catch { /* ignore */ }
        return;
      }
      // The port opened, so any earlier close of it by POTACAT is over: a
      // close that never reported finishing must not be blamed for another
      // program's "Access denied" weeks later (review of 2b378fd4).
      forgetOwnClose(port.path || (this._target && this._target.path));

      // Force DTR/RTS low if requested (prevents TX on radios that use DTR
      // as a CW key / PTT source). Emit logs so it's visible in the CAT log
      // panel whether the pin set actually succeeded — on some Linux
      // cdc-acm kernel driver + firmware combinations the call silently
      // no-ops, which is crucial diagnostic context for "my radio keys on
      // CW mode switch" bug reports.
      if (rtsAsserted) {
        this.emit('log', `RTS asserted, no flow control on ${path} (set on this rig): DTR low, RTS high — sending SetControlLineState`);
        port.set({ dtr: false, rts: true }, (err) => {
          if (err) this.emit('log', `DTR low / RTS high failed: ${err.message}`);
          else this.emit('log', 'DTR low / RTS high acknowledged by driver');
        });
      } else if (dtrOff) {
        const lines = hardware ? { dtr: false, rts: true } : { dtr: false, rts: false };
        this.emit('log', hardware
          ? `DTR low requested on ${path} (RTS/CTS flow control on for this radio model, RTS stays asserted) — sending SetControlLineState`
          : `DTR/RTS low requested on ${path} — sending SetControlLineState`);
        port.set(lines, (err) => {
          if (err) this.emit('log', `DTR/RTS low failed: ${err.message} (your cdc-acm driver may not honor TIOCMSET — turn off the radio's keying-from-USB menu, PC KEYING or USB Keying (CW), as a workaround)`);
          else this.emit('log', hardware ? 'DTR low acknowledged by driver' : 'DTR/RTS low acknowledged by driver');
        });
      }

      // Under RTS/CTS the driver sends nothing while CTS is low. A pass-through
      // that does not drive CTS back (an LDG YT-1200's PC port, #136) looks
      // like a silent radio, so read the line once and say so.
      if (hardware && typeof port.get === 'function') {
        try {
          port.get((err, status) => {
            if (err || !status || this._port !== port) return;
            if (status.cts) this.emit('log', `CTS is high on ${path}: the far end is ready to receive`);
            else this.emit('log', `CTS is low on ${path}: RTS/CTS is on but the far end is not driving CTS, so nothing will be sent. Set RTS line to "Held low" or "Asserted, no flow control" (Settings > Radio, Edit the rig).`);
          });
        } catch { /* some drivers don't support get() */ }
      }

      // Restore last pin state from a previous connection (preserves CW key state
      // across serial port drops, e.g. Digirig losing USB momentarily during TX)
      if (this._lastPinState) {
        try { port.set(this._guardPins(this._lastPinState)); } catch { /* ignore */ }
      }

      const delay = connectDelay || 0;
      if (delay > 0) {
        // Delay before emitting 'connect' — some radios (e.g. Yaesu FT-710) need
        // time after port open before they're ready to accept commands
        setTimeout(() => {
          if (this._port === port) {
            this._connected = true;
            this.emit('connect');
          }
        }, delay);
      } else {
        this._connected = true;
        this.emit('connect');
      }
    });

    port.on('error', (err) => {
      if (this._port !== port) return;
      this.emit('error', err);
    });

    port.on('close', () => {
      if (this._port !== port) return;
      this._connected = false;
      this.emit('close');
      this._scheduleReconnect();
    });

    port.open((err) => {
      if (err) {
        this._connected = false;
        // macOS dial-in/callout mix-up: alternate between the two nodes on
        // every failed open. Whichever one the radio actually answers on wins
        // and stays (a successful open stops the retry loop), and if neither
        // opens — someone else really does hold the port — we keep saying so
        // with the real error, having cost nothing. Announced once, because
        // the reconnect loop runs every 2s.
        const twin = calloutTwin(this._target ? this._target.path : path);
        if (twin) {
          this._useCalloutTwin = !this._useCalloutTwin;
          if (!this._calloutTwinAnnounced) {
            this._calloutTwinAnnounced = true;
            this.emit('log', `${path} would not open (${err.message}). On macOS /dev/tty.* is the dial-in device and is busy whenever the callout device is in use — retrying on ${twin}`);
          }
        }
        this.emit('error', err);
        this._scheduleReconnect();
      }
    });
  }

  /**
   * Gracefully close the port and stop auto-reconnect.
   */
  /**
   * Close the port. Returns a promise that resolves once the OS has the port
   * back (the close callback), or at once when nothing was open, so the next
   * open of the same port does not race the release (connectCat awaits it).
   * Bounded by _closeTimeoutMs (2 s): resolves true when the port closed,
   * false when the close was still running at the timeout (#174).
   */
  disconnect() {
    const path = this._target && this._target.path;
    this._target = null; // clear target first to prevent auto-reconnect from close event
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    let closed = Promise.resolve();
    if (this._port) {
      const port = this._port;
      if (port.isOpen) {
        // Safety: force DTR/RTS low before closing (CW key up)
        try { port.set(this._guardPins({ dtr: false, rts: false })); } catch { /* ignore */ }
        const key = String(path || port.path || '').toUpperCase();
        const rec = { at: Date.now(), closed: false };
        if (key) _recentClose.set(key, rec);
        const name = path || port.path || 'the port';
        const closeMs = this._closeTimeoutMs || 2000;
        closed = new Promise((resolve) => {
          let done = false;
          let timer = null;
          const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); resolve(ok); };
          // Bounded: a driver that never lets go must not hold up the caller
          // forever. The port stays remembered as ours (rec.closed false), so
          // a later "Access denied" names POTACAT, not another program.
          timer = setTimeout(() => {
            if (done) return;
            this.emit('log', `${name} did not finish closing within ${Math.round(closeMs / 100) / 10} s` +
              (this._hardwareHandshake ? ' (RTS/CTS is on and a write may still be waiting on CTS)' : '') +
              ' — reopening it may fail with "Access denied" until the driver lets go');
            finish(false);
          }, closeMs);
          const doClose = () => {
            try { port.close(() => { rec.closed = true; finish(true); }); } catch { rec.closed = true; finish(true); }
          };
          // Under RTS/CTS a write waits for CTS, and a far end that never
          // raises it (an LDG YT-1200 PC port, #136/#174) leaves that write
          // pending for good; the driver will not close over it. First let
          // pending writes drain (a TS-590/990/2000 with working CTS: the
          // last write, often a receive command, goes out and the close is
          // exactly as before). Only a write still stuck at the drain cap is
          // discarded: flush() is PurgeComm(RXCLEAR|TXABORT|TXCLEAR) on
          // Windows, tcflush(TCIOFLUSH) on POSIX. (serialport 13's update()
          // changes only the baud rate, so rtscts cannot be turned off on an
          // open port.)
          // drain() covers only what the driver already has, so first wait for
          // the writes still queued in the stream. Quit waits for this as well.
          const whenWritten = (gaveUp, done) => {
            if (gaveUp()) return;
            if (port.isOpen && port.writableLength > 0) { setTimeout(whenWritten, 5, gaveUp, done); return; }
            if (!port.isOpen || typeof port.drain !== 'function') { done(); return; }
            try { port.drain(done); } catch { done(); }
          };
          let lastWritesDone = () => {};
          if (port.writableLength > 0) SerialQuit.hold(new Promise((r) => { lastWritesDone = r; }));
          if (this._hardwareHandshake && typeof port.drain === 'function') {
            let settled = false;
            let drainTimer = null;
            const discardThenClose = () => {
              this.emit('log', `${name}: a write is still waiting on CTS; discarding it so the port can close`);
              if (typeof port.flush !== 'function') { doClose(); return; }
              let flushed = false;
              let flushTimer = null;
              const afterFlush = () => { if (flushed) return; flushed = true; clearTimeout(flushTimer); doClose(); };
              flushTimer = setTimeout(afterFlush, 500); // a flush that hangs too still gets its close
              try { port.flush(() => afterFlush()); } catch { afterFlush(); }
            };
            const onDrained = () => { if (settled) return; settled = true; clearTimeout(drainTimer); lastWritesDone(); doClose(); };
            drainTimer = setTimeout(() => { if (settled) return; settled = true; lastWritesDone(); discardThenClose(); }, this._drainTimeoutMs || 300);
            whenWritten(() => settled, () => onDrained());
          } else if (port.writableLength > 0) {
            // Commands written just before the close (a radio's own menus put
            // back, #1412) were cancelled by it: only the first went out. Let
            // them leave, at most 500 ms, then close as before.
            let ended = false;
            let cap = null;
            const end = () => { if (ended) return; ended = true; clearTimeout(cap); lastWritesDone(); doClose(); };
            cap = setTimeout(end, this._lastWritesMs || 500);
            whenWritten(() => ended, end);
          } else {
            doClose();
          }
        });
      }
      this._port = null;
    }
    this._connected = false;
    return closed;
  }

  /**
   * Write data to the serial port.
   * @param {string|Buffer} data
   * @returns {boolean} false if buffered (backpressure)
   */
  write(data) {
    if (!this._connected || !this._port) return false;
    return this._port.write(data);
  }

  /**
   * Set DTR/RTS pin state on the serial port.
   * Pin state is remembered and re-applied on reconnect (important for CW keying).
   * @param {{ dtr?: boolean, rts?: boolean }} pins
   * @param {function} [callback] — called with (err) after pin state is applied
   */
  /**
   * Under RTS/CTS hardware flow control (TS-590/990) RTS is the handshake
   * line: writing it low stalls the radio's replies, so every line-state
   * write keeps it asserted whatever the caller asked for. DTR (the CW key
   * on these rigs) passes through untouched.
   */
  _guardPins(pins) {
    // "Asserted, no flow control" (#136) holds RTS up the same way.
    if (!this._hardwareHandshake && !this._rtsAsserted) return pins;
    return Object.assign({}, pins, { rts: true });
  }

  setPin(pins, callback) {
    // Remember pin state for reconnect
    this._lastPinState = Object.assign({}, this._lastPinState, pins);
    if (!this._connected || !this._port) {
      if (callback) callback(new Error('not connected'));
      return;
    }
    // Apply the full remembered line state, NOT the raw partial `pins`.
    // node-serialport's set() resets any modem-control line you omit to its
    // default (dtr/rts default TRUE), so passing a partial {dtr} would latch the
    // un-named line HIGH (node-serialport #2636). Sending the merged state means a
    // partial caller re-asserts the last known value of the other line instead.
    this._port.set(this._guardPins(this._lastPinState), (err) => {
      if (err && !this._setPinLoggedError) {
        this._setPinLoggedError = true;
        this.emit('error', new Error(
          `DTR/RTS pin control failed: ${err.message}. ` +
          (process.platform === 'linux'
            ? 'Linux CDC-ACM (QMX/QDX) does not support TIOCMSET. Use an external USB-UART adapter (FTDI/CH340) for CW keying.'
            : 'Pin control not supported on this port.')
        ));
        // Emit a structured event so a higher layer can spin up a fallback
        // (e.g. pyserial helper) instead of just giving up. Linux cdc_acm
        // returning ENOTTY for TIOCMSET is the common case — the same
        // device accepts pin control via pyserial's TIOCMBIS/TIOCMBIC,
        // which we can drive from a long-running python3 subprocess.
        if (/inappropriate ioctl|ENOTTY|not supported|operation not supported/i.test(err.message)) {
          this.emit('pin-unsupported', {
            path: this._target ? this._target.path : null,
            error: err.message,
          });
        }
      }
      if (callback) callback(err);
    });
  }

  /** @private */
  _scheduleReconnect() {
    if (this._reconnectTimer || !this._target) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._target) this.connect(this._target);
    }, 2000);
  }
}

module.exports = { TcpTransport, SerialTransport, calloutTwin, recentOwnClose };
