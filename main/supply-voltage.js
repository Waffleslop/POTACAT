// The radio's DC supply voltage (#763): the last reading, for the main window's
// meter box and the ECHOCAT status. Display only: no transmit rule reads it.
module.exports = function startSupplyVoltage({ getWin, isRemoteMode, isFlexRig, pushStatus }) {

// The radio is asked every 4 to 6 s, and not during CW. This long without a
// reading and the display is empty again, not left on an old one.
const STALE_MS = 60000;
// A Flex reports many times a second: shown at most this often.
const EVERY_MS = 4000;

let volts = null;
let sentAt = 0;
let staleTimer = null;

function note(value) {
  const v = typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
  clearTimeout(staleTimer);
  staleTimer = v === null ? null : setTimeout(() => note(null), STALE_MS);
  if (v === null && volts === null) return;
  const now = Date.now();
  // Coming and going is shown at once.
  if ((v === null) === (volts === null) && now - sentAt < EVERY_MS) return;
  const changed = v !== volts;
  volts = v;
  sentAt = now;
  // The status goes out by itself with each dial reading, but the dial is not
  // read while transmitting, which is when the voltage dips.
  if (changed) pushStatus();
  // The window hears an unchanged value too: it may have been opened since.
  const win = getWin();
  if (win && !win.isDestroyed()) win.webContents.send('cat-supply-voltage', v);
}

return {
  fromRadio: (v) => { if (!isRemoteMode()) note(v); },
  // A Flex can be connected beside another active radio (spots on its
  // panadapter): then its voltage is not this radio's.
  fromFlex: (v) => { if (!isRemoteMode() && isFlexRig()) note(v); },
  /** From a remote shack's status; one without the field has no reading. */
  fromShack: (status) => note(status && status.supplyVolts),
  clear: () => note(null),
  /** The optional status field for ECHOCAT, absent without a reading. */
  statusField: () => (volts === null ? {} : { supplyVolts: volts }),
};
};
