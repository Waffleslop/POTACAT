// The sideband SSTV uses on each band: the operator's choice from the SSTV window, for every tune SSTV makes.
const FreqDots = require('../lib/freq-dots'); // display only: 14.074.00 MHz, the VFO way
const SstvFreq = require('../lib/sstv-freq');
const { isSstvChannel } = require('../lib/sstv-send');

module.exports = function startSstvSideband({
  settingsOwner, sendCatLog, saveSettings, isTransmitting, isPictureDue, isIdleSession, isMultiRunning,
  getWindow, getRadio, setRadioMode,
}) {
let settings = null;
settingsOwner.watch((s) => { settings = s; });

// Choices made without "Remember my decision": gone when the SSTV window closes.
let forNow = {};
// A choice made while the radio was transmitting waits here for the end of it.
let waiting = null;

/** Mode for an SSTV frequency (kHz), as every SSTV tune sends it. */
function modeFor(khz) {
  return SstvFreq.resolveSideband(khz, { forNow, saved: settings.sstvSidebandByBand }).mode;
}

/**
 * The mode for a tune from an ECHOCAT device. Only its SSTV view's list pick
 * says it is for SSTV (`sstv: true`): that gets this choice, whatever sideband
 * the pick names and whether SSTV is open here or not. Any other tune keeps
 * its own mode: "SSB" is a voice request, a reply names the sideband its
 * picture was heard on.
 */
function modeFromDevice(khz, mode, forSstv) { return forSstv ? modeFor(khz) : mode; }

/** A picture is going out, or about to: the SSTV window leaves the radio alone. */
function busy() { return isPictureDue() || isTransmitting(); }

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
  if (JSON.stringify(next.saved) !== JSON.stringify(SstvFreq.cleanSidebands(settings.sstvSidebandByBand))) {
    settings.sstvSidebandByBand = next.saved;
    saveSettings(settings);
  }
  return state(applyToRadio(band));
}

function windowClosed() {
  forNow = {};
  clearTimeout(waiting);
  waiting = null;
}

function register(ipcMain) {
  ipcMain.handle('sstv-sideband-get', () => state());
  ipcMain.handle('sstv-sideband-set', (_e, d) => choose(d || {}));
}

return { register, modeFor, modeFromDevice, busy, windowClosed };
};
