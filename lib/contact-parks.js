/**
 * Which parks a contact of an activation is listed for, in an ADIF file or an
 * upload: only the parks SAVED with it. A contact made before a second park
 * was added to the activation is not a contact of that second park.
 *
 * The log holds one record per contact and park. main/past-activations.js puts
 * those records together again as one row per contact, each row with the parks
 * of its own records in `myRefs`; every export writes from that. So a file
 * holds the log's records of the activation, each once: none added, none lost.
 * What one record says for its own park (`own`: the grid and the reports) is
 * written for that park, not for the others.
 *
 * A contact saved with no park is still written, once, with no park of ours:
 * the operator can see it and put it right, and no park is claimed for it.
 *
 * Dual-mode: `require` in Node, window.ContactParks in the pages.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ContactParks = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function up(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
  function same(a, b) { return up(a.ref) === up(b.ref) && up(a.sig) === up(b.sig); }
  function has(refs, r) { return refs.some(function (x) { return same(x, r); }); }

  /** The parks on saved records (mySig + mySigInfo each), no park twice. */
  function fromRecords(records) {
    return (records || []).reduce(function (out, r) {
      var ref = r && r.mySigInfo ? { ref: String(r.mySigInfo), sig: r.mySig || 'POTA' } : null;
      return ref && !has(out, ref) ? out.concat(ref) : out;
    }, []);
  }

  /**
   * THE rule: one {ref, sig, own?} for each record to write for this contact. `c` has
   * `myRefs`, or is itself a record with mySig + mySigInfo. Never empty: a
   * contact with no saved park gives one entry with an empty ref and sig.
   */
  function listed(c) {
    var refs = c.myRefs ? c.myRefs.filter(function (r) { return r && r.ref; }) : fromRecords([c]);
    return refs.length ? refs.map(function (r) {
      var out = { ref: r.ref, sig: r.sig || 'POTA' };
      if (r.own) out.own = r.own;
      return out;
    }) : [{ ref: '', sig: '' }];
  }

  /**
   * The same for ECHOCAT Web's running activation. `place` is its name when it
   * is no park of a program ("My garden"): never saved, it goes on as text.
   */
  function listedLive(c, place) {
    return listed(c).map(function (r) { return r.ref ? r : { ref: place || '', sig: '' }; });
  }

  /**
   * Returns add(contact), which puts one saved record into `rows`. A record of
   * a contact already there, at another park, only adds its park to that row.
   * Same contact = same call, time, their park, band and mode; a record that
   * differs, or repeats a park, keeps a row of its own.
   */
  function rowAdder(rows) {
    var byContact = new Map();
    return function add(c) {
      var key = [c.callsign, c.timeOn, c.sigInfo, c.band, c.adifMode, c.submode].map(up).join('|');
      var known = byContact.get(key) || [];
      var row = known.find(function (k) { return !c.myRefs.some(function (r) { return has(k.myRefs, r); }); });
      if (row) { row.myRefs = row.myRefs.concat(c.myRefs); return; }
      byContact.set(key, known.concat(c));
      rows.push(c);
    };
  }

  /** Contacts, not records: two of their parks in one contact count once. */
  function count(contacts) {
    return new Set(contacts.map(function (c) { return c.callsign + '|' + c.timeOn; })).size;
  }

  /** How many contacts of the activation are listed for this park. */
  function countAt(act, ref) {
    return count(act.contacts.filter(function (c) {
      return listed(c).some(function (r) { return up(r.ref) === up(ref); });
    }));
  }

  /**
   * The card's count. Each park's own number is named when they differ, and
   * `valid` (the 10 contacts an activation needs) must hold for every park.
   */
  function summary(act) {
    var refs = act.parkRefs && act.parkRefs.length ? act.parkRefs : [{ ref: act.parkRef }];
    var total = count(act.contacts);
    var each = refs.map(function (r) { return { ref: r.ref, n: countAt(act, r.ref) }; });
    var uneven = each.some(function (e) { return e.n !== total; });
    return {
      total: total,
      text: total + ' QSO' + (total !== 1 ? 's' : '')
        + (uneven ? ' (' + each.map(function (e) { return e.ref + ': ' + e.n; }).join(', ') + ')' : ''),
      valid: each.every(function (e) { return e.n >= 10; }),
    };
  }

  return { listed: listed, listedLive: listedLive, fromRecords: fromRecords, rowAdder: rowAdder, countAt: countAt, summary: summary };
});
