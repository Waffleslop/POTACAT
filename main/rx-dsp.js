// Contour, manual notch and IF shift (#570, #324): the last values the radio
// gave, for the VFO window and the ECHOCAT status, and the way in for the
// rig-control actions. Receive only: no transmit rule reads or sets these.
const { BY_ACTION, empty } = require('../lib/rx-dsp');

module.exports = function startRxDsp({ getCat, isRemoteMode, changed }) {
let now = empty();

function take(patch) {
  let news = false;
  for (const key of Object.keys(now)) {
    const v = patch[key];
    if (v === undefined || v === now[key]) continue;
    now[key] = v;
    news = true;
  }
  if (news) changed();
}

const has = (cat) => !!(cat && typeof cat.hasRxDsp === 'function' && cat.hasRxDsp());

return {
  /** One rig-control action from lib/rx-dsp.js FIELDS. The radio's codec reports what it sent. */
  control: ({ action, value }) => {
    const cat = getCat();
    if (cat && cat.connected && has(cat)) cat.setRxDsp(BY_ACTION[action].key, value);
  },
  fromRadio: (patch) => { if (!isRemoteMode()) take(patch); },
  /** From a remote shack's status; an older shack sends none of the fields. */
  fromShack: (status) => take(status),
  clear: () => take(empty()),
  /**
   * The state, and the ECHOCAT status fields. Every field always there, null
   * without a value: the server and every client keep the last value of a field
   * that is left out, so an old one would stay up after a radio change.
   */
  fields: () => ({ ...now }),
  /** A named model reached through rigctld or flrig has no way to these commands: not offered. */
  capsFor: (caps) => {
    const cat = getCat();
    if (cat && !has(cat)) { delete caps.contour; delete caps.manualNotch; delete caps.ifShift; }
    return caps;
  },
};
};
