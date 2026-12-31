// The radio's DC supply voltage (#763): the last reading, for the main window's
// meter box and the ECHOCAT status. Display only: no transmit rule reads it.
module.exports = function startSupplyVoltage({ getWin, isRemoteMode, isFlexRig, pushStatus }) {

// The radio is asked every 4 to 6 s, and not during CW. This long without a
// reading and the display is empty again, not left on an old one.
const STALE_MS = 60000;
// A Flex reports many times a second: a change is shown at most this often. An
// unchanged reading is not repeated sooner either, whatever the radio.
const EVERY_MS = 4000;

let volts = null;
let bound = null; // 'over' or 'under': the end of an Icom's scale (lib/supply-voltage.js)
let sentAt = 0;
let staleTimer = null;

function note(reading, everyMs = 0) {
  const got = !!reading && Number.isFinite(reading.volts);
  const v = got ? Math.round(reading.volts * 10) / 10 : null;
  const b = (got && reading.bound) || null;
  clearTimeout(staleTimer);
  staleTimer = got ? setTimeout(() => note(null), STALE_MS) : null;
  if (!got && volts === null) return;
  const changed = v !== volts || b !== bound;
  // Coming and going is shown at once.
  if (got && volts !== null && Date.now() - sentAt < (changed ? everyMs : EVERY_MS)) return;
  volts = v;
  bound = b;
  sentAt = Date.now();
  // The status goes out by itself with each dial reading, but the dial is not
  // read while transmitting, which is when the voltage dips.
  if (changed) pushStatus();
  // The window hears an unchanged value too: it may have been opened since.
  const win = getWin();
  if (win && !win.isDestroyed()) win.webContents.send('cat-supply-voltage', v, b);
}

return {
  fromRadio: (reading) => { if (!isRemoteMode()) note(reading); },
  // A Flex can be connected beside another active radio (spots on its
  // panadapter): then its voltage is not this radio's.
  fromFlex: (reading) => { if (!isRemoteMode() && isFlexRig()) note(reading, EVERY_MS); },
  /** From a remote shack's status; one without the field has no reading. */
  fromShack: (status) => note(status && { volts: status.supplyVolts, bound: status.supplyBound }),
  clear: () => note(null),
  /**
   * The status fields for ECHOCAT. Always there, null without a reading: the
   * server, the phone app and a remote desktop each keep the last value of a
   * field that is left out, so leaving it out would leave an old voltage up.
   */
  statusField: () => ({ supplyVolts: volts, supplyBound: bound }),
};
};
