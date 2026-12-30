// The sideband SSTV uses on each band: the operator's choice from the SSTV window, for every tune SSTV makes.
module.exports = function startSstvSideband({
  SstvFreq, FreqDots, sendCatLog, saveSettings, isSstvChannel, isSstvOpen, isTransmitting, getWindow, getRadio, setRadioMode,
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

/**
 * A tune from an ECHOCAT device. "SSB" leaves the sideband to the shack; on an
 * SSTV channel with SSTV open that is this choice. A named sideband is kept:
 * a reply names the one its picture was heard on.
 */
function modeFromDevice(khz, mode) {
  if (String(mode || '').toUpperCase() !== 'SSB' || !isSstvOpen() || !isSstvChannel(khz, 0)) return mode;
  return modeFor(khz);
}

function state(note) {
  return { forNow: { ...forNow }, saved: SstvFreq.cleanSidebands(settings.sstvSidebandByBand), note: note || '' };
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
    const clear = isTransmitting() ? 0 : clearFor + LOOK_MS;
    if (clear < CLEAR_MS) { waitForClear(band, clear); return; }
    push(applyToRadio(band));
  }, LOOK_MS);
}
function applyToRadio(band) {
  clearTimeout(waiting);
  waiting = null;
  const radio = getRadio();
  const khz = (Number(radio.freqHz) || 0) / 1000;
  if (SstvFreq.sidebandBand(khz) !== band || !isSstvChannel(khz, SstvFreq.NEAR_CHANNEL_KHZ)) return '';
  if (isTransmitting()) {
    waitForClear(band, 0);
    return 'The radio changes when this transmission ends.';
  }
  const mode = SstvFreq.radioModeFor(radio, modeFor(khz));
  if (!mode) return '';
  sendCatLog(`[SSTV] sideband on ${band} chosen in the SSTV window: ${mode} on ${FreqDots.khzMhz(khz)}`);
  setRadioMode(mode, khz);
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

return { share, register, modeFor, modeFromDevice, windowClosed };
};
