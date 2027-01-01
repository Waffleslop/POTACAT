/**
 * One of main/past-activations.js's entries as an ADIF file, for the Export
 * ADIF button in ECHOCAT in a browser (renderer/remote.js). The desktop's rule
 * (lib/activation-rows.js, lib/adif-writer.js): one record per
 * contact for each park saved with it (lib/contact-parks.js), each park under
 * its own program, never always POTA.
 * test/past-activations-test.js compares the two field for field.
 *
 * Dual-mode: `require` in Node, window.PastActivationAdif in the page, which
 * loads lib/adif-mode.js and lib/contact-parks.js first.
 */
(function (root, factory) {
  var node = typeof module !== 'undefined' && module.exports;
  var api = node ? factory(require('./adif-mode'), require('./contact-parks')) : factory(root.AdifMode, root.ContactParks);
  if (node) module.exports = api;
  else root.PastActivationAdif = api;
})(typeof self !== 'undefined' ? self : this, function (AdifMode, ContactParks) {
  'use strict';

  var REF_FIELD = { POTA: 'POTA_REF', SOTA: 'SOTA_REF', WWFF: 'WWFF_REF', LLOTA: 'LLOTA_REF' };

  /** Every park of the entry: `parkRefs` when it was a multi-park activation. */
  function refs(act) {
    return (act.parkRefs && act.parkRefs.length) ? act.parkRefs : [{ ref: act.parkRef, sig: act.sig || 'POTA' }];
  }

  /** The parks as the desktop's list shows them: "US-0001 + US-0002". */
  function refText(act) {
    return refs(act).map(function (r) { return r.ref; }).join(' + ');
  }

  function field(name, value) {
    var v = value == null ? '' : String(value);
    return v ? '<' + name + ':' + v.length + '>' + v + ' ' : '';
  }

  function record(act, c, mine, call) {
    var mySig = mine.sig;
    var mhz = parseFloat(c.freq);
    var time = c.timeOn || '';
    var ms = AdifMode.adifModeSubmode(c.adifMode || c.mode || '', c.submode || ''); // the record's own pair (#381)
    return field('CALL', c.callsign) + field('FREQ', mhz > 0 ? mhz.toFixed(6) : '') + field('MODE', ms.mode) + field('SUBMODE', ms.submode)
      + field('QSO_DATE', act.date) + field('TIME_ON', time.length === 4 ? time + '00' : time)
      + field('RST_SENT', c.rstSent) + field('RST_RCVD', c.rstRcvd) + field('MY_RIG', c.myRig) + field('MY_ANTENNA', c.myAntenna) + field('BAND', c.band)
      + field('SIG', c.sig) + field('SIG_INFO', c.sigInfo) + (REF_FIELD[c.sig] ? field(REF_FIELD[c.sig], c.sigInfo) : '')
      + field('OPERATOR', call) + field('NAME', c.name)
      + field('MY_SIG', mySig) + field('MY_SIG_INFO', mine.ref) + (REF_FIELD[mySig] ? field('MY_' + REF_FIELD[mySig], mine.ref) : '')
      + field('MY_GRIDSQUARE', c.myGridsquare) + field('STATION_CALLSIGN', call) + field('APP_POTACAT_LOG_SOURCE', c.logSource) + '<EOR>\n';
  }

  /** The whole file. `myCallsign` may be empty. */
  function toAdif(act, myCallsign) {
    var out = 'POTACAT ECHOCAT Export\n<ADIF_VER:5>3.1.4\n<PROGRAMID:7>POTACAT\n<EOH>\n';
    act.contacts.forEach(function (c) {
      ContactParks.listed(c).forEach(function (r) { out += record(act, Object.assign({}, c, r.own), r, myCallsign || ''); });
    });
    return out;
  }

  return { refText: refText, toAdif: toAdif };
});
