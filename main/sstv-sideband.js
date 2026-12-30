// The sideband SSTV uses on each band: the operator's choice from the SSTV window, for every tune SSTV makes.
module.exports = function startSstvSideband({
  SstvFreq, FreqDots, sendCatLog, saveSettings, isSstvChannel, isTransmitting, isPictureDue, isIdleSession, isMultiRunning,
  getWindow, getRadio, setRadioMode,
}) {
let settings = null;
function share(now) { ({ settings } = now); }

// Choices made without "Remember my decision": gone when the SSTV window closes.
let forNow = {};
// A choice made while the radio was transmitting waits here for the end of it.
let waiting = null;

/** Mode for an SSTV frequency (kHz), as every SSTV tune sends it. */
function modeFor(khz) {
  return SstvFreq.resolveSideband(khz, { forNow, saved: settings.sstvSidebandByBand }).mode;
}

// The sideband a device named with its last tune: { khz, side, at }, or null.
let named = null;
const NAMED_FRESH_MS = 5000; // the radio's own report may be this far behind a tune

/**
 * A tune from an ECHOCAT device. "SSB" leaves the sideband to the shack; on an
 * SSTV channel that is this choice, whether SSTV is open here or not. A named
 * sideband is kept: a reply names the one its picture was heard on.
 */
function modeFromDevice(khz, mode) {
  const m = String(mode || '').toUpperCase();
  named = (m === 'LSB' || m === 'USB') && isSstvChannel(khz, SstvFreq.NEAR_CHANNEL_KHZ) ? { khz: Number(khz), side: m, at: Date.now() } : null;
  return m === 'SSB' && isSstvChannel(khz, 0) ? modeFor(khz) : mode;
}

/**
 * The mode a picture from a device goes out in: the one the device named for
 * this frequency (a reply), while the radio is still in it; else modeFor.
 */
function pictureMode(khz) {
  const here = named && Math.abs(named.khz - Number(khz)) <= 0.5
    && (Date.now() - named.at < NAMED_FRESH_MS || !SstvFreq.radioModeFor(getRadio(), named.side));
  return here ? named.side : modeFor(khz);
}

/** What the radio must change to before a picture on this frequency; '' when it is right already. */
function modeToSettle(khz) { return SstvFreq.radioModeFor(getRadio(), pictureMode(khz)); }

// A picture from a device waits here after its tune, until the radio reports
// the frequency and the mode: PTT picks the radio's data mode from that report,
// and a mode sent after PTT would change the sideband under the picture.
let settling = null;
const SETTLE_MIN_MS = 500, SETTLE_MAX_MS = 4000, SETTLE_LOOK_MS = 100;
function whenSettled(plan, send) {
  if (plan.act !== 'tune') { send(); return; }
  cancelSettle();
  const look = (waited) => {
    settling = setTimeout(() => {
      const t = waited + SETTLE_LOOK_MS, radio = getRadio();
      const there = Math.abs((Number(radio.freqHz) || 0) - plan.freqKhz * 1000) <= 100 && !SstvFreq.radioModeFor(radio, SstvFreq.sideOf(plan.mode) || plan.mode);
      if (t < SETTLE_MIN_MS || (!there && t < SETTLE_MAX_MS)) { look(t); return; }
      settling = null;
      if (!there) sendCatLog(`[SSTV] the radio did not report ${FreqDots.khzMhz(plan.freqKhz)} ${plan.mode} within ${SETTLE_MAX_MS / 1000} s: sending the picture anyway`);
      send();
    }, SETTLE_LOOK_MS);
  };
  look(0);
}
function cancelSettle() { clearTimeout(settling); settling = null; }

/** A picture is going out, or about to: the SSTV window leaves the radio alone. */
function busy() { return !!settling || isPictureDue() || isTransmitting(); }

function state(note) {
  return { forNow: { ...forNow }, saved: SstvFreq.cleanSidebands(settings.sstvSidebandByBand), note: note || '', busy: busy() };
}
function push(note) {
  const win = getWindow();
  if (win && !win.isDestroyed()) win.webContents.send('sstv-sideband', state(note));
}

// The radio follows the choice at once when it is on an SSTV frequency of that
// band. Never while it transmits: then once the transmission has been over for
// CLEAR_MS, so a mode the radio is given back after its picture lands first.
const CLEAR_MS = 1500, LOOK_MS = 500;
function waitForClear(band, clearFor) {
  waiting = setTimeout(() => {
    const clear = busy() ? 0 : clearFor + LOOK_MS;
    if (clear < CLEAR_MS) { waitForClear(band, clear); return; }
    push(applyToRadio(band));
  }, LOOK_MS);
}
function applyToRadio(band) {
  clearTimeout(waiting);
  waiting = null;
  if (isMultiRunning()) return 'Receivers that are running keep their sideband. The choice is used the next time you start them.';
  const radio = getRadio();
  const khz = (Number(radio.freqHz) || 0) / 1000;
  if (SstvFreq.sidebandBand(khz) !== band || !isSstvChannel(khz, SstvFreq.NEAR_CHANNEL_KHZ)) return '';
  if (busy()) {
    waitForClear(band, 0);
    return isTransmitting() ? 'The radio changes when this transmission ends.' : 'The radio changes when the picture has been sent.';
  }
  const mode = SstvFreq.radioModeFor(radio, modeFor(khz));
  if (!mode) return '';
  sendCatLog(`[SSTV] sideband on ${band} chosen in the SSTV window: ${mode} on ${FreqDots.khzMhz(khz)}`);
  // Idle SSTV's own window: its own tune, not someone else taking the radio.
  setRadioMode(mode, khz, isIdleSession() ? undefined : 'SSTV sideband');
  return `The radio is on ${modeFor(khz)} now.`;
}

/** The SSTV window's Sideband choice. choice: 'auto' | 'LSB' | 'USB'. */
function choose({ band, choice, remember } = {}) {
  const next = SstvFreq.chooseSideband({ forNow, saved: settings.sstvSidebandByBand }, { band, choice, remember });
  if (!next) return state();
  forNow = next.forNow;
  named = null;
  if (JSON.stringify(next.saved) !== JSON.stringify(SstvFreq.cleanSidebands(settings.sstvSidebandByBand))) {
    settings.sstvSidebandByBand = next.saved;
    saveSettings(settings);
  }
  return state(applyToRadio(band));
}

function windowClosed() {
  forNow = {};
  cancelSettle();
  clearTimeout(waiting);
  waiting = null;
}

function register(ipcMain) {
  ipcMain.handle('sstv-sideband-get', () => state());
  ipcMain.handle('sstv-sideband-set', (_e, d) => choose(d || {}));
}

return { share, register, modeFor, modeFromDevice, pictureMode, modeToSettle, whenSettled, cancelSettle, busy, windowClosed };
};
