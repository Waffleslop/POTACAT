/**
 * The desktop's rows for one of main/past-activations.js's entries: the ones
 * Export ADIF and Upload to POTA.app write, and the live list after Resume.
 * Each contact is for the parks saved with it, and no other
 * (lib/contact-parks.js): a park added later does not claim earlier contacts.
 *
 * Dual-mode: `require` in Node, window.ActivationRows in the main window,
 * which loads lib/contact-parks.js and lib/log-freq-field.js too.
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory(require('./contact-parks'), require('./log-freq-field'));
  else root.ActivationRows = factory(root.ContactParks, root.LogFreqField);
})(typeof self !== 'undefined' ? self : this, function (ContactParks, LogFreqField) {
  'use strict';

  /** The records to write, in the shape lib/adif-writer.js takes. */
  function exportQsos(act, myCallsign) {
    return act.contacts.flatMap(row => ContactParks.listed(row).map(r => ({ r, c: { ...row, ...r.own } })).map(({ r, c }) => ({
      callsign: c.callsign,
      frequency: c.freq ? LogFreqField.exactKhzText(parseFloat(c.freq) * 1000) : '', // to the hertz (#794)
      mode: c.mode || '',
      // The record's own MODE/SUBMODE pair (MFSK/JS8), written back as it was (#381).
      adifMode: c.adifMode || '',
      logSource: c.logSource || '',
      submode: c.submode || '',
      band: c.band || '',
      qsoDate: act.date,
      timeOn: c.timeOn || '',
      rstSent: c.rstSent || '',
      rstRcvd: c.rstRcvd || '',
      mySig: r.sig,
      mySigInfo: r.ref,
      stationCallsign: myCallsign || '',
      operator: myCallsign || '',
      name: c.name || '',
      sig: c.sig || '',
      sigInfo: c.sigInfo || '',
      myRig: c.myRig || '',
      myAntenna: c.myAntenna || '',
      myGridsquare: c.myGridsquare || '',
    })));
  }

  /** The live list's contacts when a past activation is resumed: one
   *  qsoDataList record per park, so a re-export is complete again. */
  function resumedContacts(activation, myCallsign) {
    return activation.contacts.map(c => {
      const timeOn = c.timeOn || '';
      const hh = timeOn.substring(0, 2);
      const mm = timeOn.substring(2, 4);
      // The record's FREQ to the hertz; FreqDots rounds it for the list (#794).
      const freqMhz = c.freq ? String(Number(parseFloat(c.freq).toFixed(6))) : '';
      const base = {
        callsign: c.callsign,
        frequency: c.freq ? LogFreqField.exactKhzText(parseFloat(c.freq) * 1000) : '',
        mode: c.mode || '',
        band: c.band || '',
        qsoDate: activation.date,
        timeOn: c.timeOn || '',
        rstSent: c.rstSent || '',
        rstRcvd: c.rstRcvd || '',
        stationCallsign: myCallsign || '',
        operator: myCallsign || '',
        // Preserve the P2P side so re-export keeps SIG/SIG_INFO
        ...(c.sigInfo ? { sig: c.sig || 'POTA', sigInfo: c.sigInfo } : {}),
      };
      // Only the parks saved with the contact, each under its real program —
      // resuming a SOTA/WWFF activation used to re-tag every one MY_SIG=POTA
      const qsoDataList = ContactParks.listed(c).map(r => ({ ...base, ...r.own, mySig: r.sig, mySigInfo: r.ref }));
      return {
        callsign: c.callsign,
        timeUtc: (hh && mm) ? `${hh}:${mm}` : '',
        freqDisplay: freqMhz,
        mode: c.mode || '',
        band: c.band || '',
        rstSent: c.rstSent || '',
        rstRcvd: c.rstRcvd || '',
        state: c.state || '',
        name: c.name || '',
        myParks: qsoDataList.map(q => q.mySigInfo).filter(Boolean),
        theirParks: c.sigInfo ? [c.sigInfo] : [],
        qsoData: qsoDataList[0],
        qsoDataList,
      };
    });
  }

  return { exportQsos, resumedContacts };
});
