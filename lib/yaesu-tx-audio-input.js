// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// Yaesu: which socket the radio takes its transmit audio from, per rig.
// FT-891 (GitHub #602) and FT-991/991A. The Kenwood form is
// lib/tx-audio-input.js (#594/#596), where the key-down picks the socket.
//
// These Yaesus pick the socket in their menus, per mode family, not in the CAT
// key-down (TX P1 is only off/on). An operator whose audio comes in on the
// rear (a sound card interface, or the radio's own USB sound card for ECHOCAT
// voice) gets a carrier with no audio in SSB or FM while the radio is still on
// its factory MIC setting. So the rig editor has "Transmit audio input":
//   - "As set on the radio": the radio's menus are left as they are: nothing
//     is read or written. On the FT-891 that is the blank (default) choice; on
//     the FT-991/991A it is saved as 'radio';
//   - nothing saved on an FT-991/991A: the rear USB jack (Casey, 2026-12-01:
//     on by default there; the FT-891 stays opt-in);
//   - a socket: while POTACAT is connected over the serial CAT link, the menus
//     below are set to that socket where they differ, the window says what
//     changed, and the operator's values are written back when POTACAT
//     disconnects, switches rig, hands the port to a CAT test or WSJT-X, or
//     quits.
// A menu that does not answer its read, or answers with a value the CAT
// reference does not list for it, is never written (no restore guess).
//
// Menus and values (Yaesu manuals in ops/manuals; only the numbers are used here):
//
//   FT-891 CAT Operation Reference Book rev 1909-C:
//     printed p. 7 (PDF p. 8): EX P1 P1 P1 P1 P2 ; P1 = menu 0101-1803,
//       read EX P1 P1 P1 P1 ; answers EX P1 P1 P1 P1 P2 ;
//     printed p. 8 (PDF p. 9): 0605 AM MIC SELECT, 0809 DATA IN SELECT,
//       0901 FM MIC SELECT, 1105 SSB MIC SELECT; each P2 0: MIC 1: REAR, 1 digit.
//   FT-891 Operating Manual 1611A, printed p. 52-53 (PDF p. 54-55): the same
//     items as menu 06-05, 08-09, 09-01, 11-05, factory MIC, REAR, MIC, MIC.
//     Printed p. 25: the rear socket is the RTTY/DATA jack (DATA IN pin).
//
//   FT-991A CAT Operation Reference Book rev 1711-D:
//     printed p. 7 (PDF p. 8): EX P1 P1 P1 P2 ... ; P1 = menu 001-153 (three
//       digits), read EX P1 P1 P1 ; answers EX P1 P1 P1 P2 ... ;
//     printed p. 8 (PDF p. 9), each P2 one digit:
//       045 AM MIC SELECT       0: MIC  1: REAR
//       048 AM PORT SELECT      0: DATA 1: USB
//       070 DATA IN SELECT      0: MIC  1: REAR
//       072 DATA PORT SELECT    printed 1: DATA 2: USB ; used here: 0 DATA 1 USB
//       074 FM MIC SELECT       0: MIC  1: REAR
//       077 FM PKT PORT SELECT  printed 1: DATA 2: USB ; used here: 0 DATA 1 USB
//       106 SSB MIC SELECT      0: MIC  1: REAR
//       109 SSB PORT SELECT     0: DATA 1: USB
//     The printed 1/2 for 072 and 077 is wrong (#1412): an FT-991A with 072 on
//     DATA answers a value that is neither 1 nor 2 (three connects, 1.14.10),
//     so POTACAT left it alone and FT8 keyed with no audio. Both take the 0/1
//     of 048 and 109, their twins. USB = 1 is worked out from that, not yet read
//     from a radio. The original FT-991's book prints the same 1/2.
//   FT-991 (original) CAT Operation Manual rev 1612-D0:
//     printed p. 7 (PDF p. 8): the same EX format, P1 = menu 001-151.
//     printed p. 8 (PDF p. 9): 045, 048, 070, 072, 074, 077 are the same items
//       with the same codes as on the FT-991A above; SSB MIC SELECT is 108 and
//       SSB PORT SELECT 111 (its 106 is SSB HCUT FREQ, 109 SSB OUT LEVEL).
//     printed p. 9 (PDF p. 10): the table ends at 151 EMERGENCY FREQ TX.
//   The two share one model key. Their ID replies differ (0570 and 0670), but
//   this check is older and asks the menu itself. Telling them apart: the
//   FT-991A's 152 SEARCH SETUP (reference 1711-D printed p. 9, PDF p. 10, one
//   digit, 0 HISTORY 1 ACTIVITY) does not exist on the FT-991, so the read
//   EX152; (a bare EX P1 P1 P1 ; is a read, printed p. 7 of both) answers
//   EX152<0|1>; on an FT-991A and ?; (or nothing) on an FT-991. Asked once
//   per connection, before any menu is touched, and never written. Only a
//   proper answer counts as an FT-991A; the SSB menus are set only then
//   (Casey, 2026-12-03: "SSB menus only on the 991A"), and an FT-991 or an
//   unclear answer gets the six menus that are the same on both.
//   FT-991A Operating Manual EH067M205 2111A: menu table printed p. 125-127
//     (PDF p. 127-129), factory 045 MIC, 048 DATA, 070 REAR, 072 DATA, 074 MIC,
//     077 DATA, 106 MIC, 109 DATA. Item pages: 045/048 printed p. 132, 070
//     p. 134, 072/074/077 p. 135, 106 p. 137, 109 p. 138. MIC SELECT = REAR
//     turns the front mic off and takes the rear USB jack or the RTTY/DATA
//     jack; the PORT SELECT of the same mode says which of the two.
//
// Only the direct serial link (catTarget.type 'serial', our Kenwood-protocol
// codec): a Hamlib, flrig or other link is left alone.
//
// Dual-mode: require() in main and tests, window.YaesuTxAudioInput in the rig
// editor. Pure.
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.YaesuTxAudioInput = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FRONT = 'front';
  var REAR = 'rear';
  var USB = 'usb';

  var MIC_SELECT = Object.freeze({ MIC: '0', REAR: '1' });

  function menu(m, item, label, values) {
    return Object.freeze({ menu: m, item: item, label: label, values: Object.freeze(values) });
  }

  // Per model (lib/rig-models.js key): the menus in menu order, and for each
  // choice the value name each menu is set to (a menu not named is not touched).
  var SPECS = {
    'FT-891': {
      display: 'FT-891',
      menus: [
        menu('0605', '06-05', 'AM MIC SELECT', MIC_SELECT),
        menu('0809', '08-09', 'DATA IN SELECT', MIC_SELECT),
        menu('0901', '09-01', 'FM MIC SELECT', MIC_SELECT),
        menu('1105', '11-05', 'SSB MIC SELECT', MIC_SELECT),
      ],
      choices: {
        front: { '0605': 'MIC', '0809': 'MIC', '0901': 'MIC', '1105': 'MIC' },
        rear: { '0605': 'REAR', '0809': 'REAR', '0901': 'REAR', '1105': 'REAR' },
      },
      labels: {
        front: 'Front (microphone jack)',
        rear: 'Rear (RTTY/DATA jack)',
      },
      where: { front: 'front microphone jack', rear: 'rear RTTY/DATA jack' },
      help: 'The socket your sound card interface is plugged into. While POTACAT is connected it sets the radio to take transmit audio from that socket in SSB, DATA, AM and FM, and puts the radio\'s own settings back when it disconnects or closes. With Rear, the hand mic is silent while POTACAT is connected. Serial CAT link only.',
    },
    'FT-991/991A': {
      display: 'FT-991/991A',
      defaultChoice: USB,
      // The model check (see above): EX152; answered = FT-991A.
      probe: { menu: '152', answer: /^EX152[01];?$/ },
      variants: {
        a: { display: 'FT-991A', skip: [] },
        // The FT-991's SSB menus are 108/111, not 106/109: skipped.
        base: { display: 'FT-991', skip: ['106', '109'] },
      },
      menus: [
        menu('045', '045', 'AM MIC SELECT', MIC_SELECT),
        menu('048', '048', 'AM PORT SELECT', { DATA: '0', USB: '1' }),
        menu('070', '070', 'DATA IN SELECT', MIC_SELECT),
        menu('072', '072', 'DATA PORT SELECT', { DATA: '0', USB: '1' }),
        menu('074', '074', 'FM MIC SELECT', MIC_SELECT),
        menu('077', '077', 'FM PKT PORT SELECT', { DATA: '0', USB: '1' }),
        menu('106', '106', 'SSB MIC SELECT', MIC_SELECT),
        menu('109', '109', 'SSB PORT SELECT', { DATA: '0', USB: '1' }),
      ],
      choices: {
        // The PORT SELECT menus only matter with MIC SELECT on REAR, so Front
        // leaves them as they are.
        front: { '045': 'MIC', '070': 'MIC', '074': 'MIC', '106': 'MIC' },
        rear: { '045': 'REAR', '048': 'DATA', '070': 'REAR', '072': 'DATA', '074': 'REAR', '077': 'DATA', '106': 'REAR', '109': 'DATA' },
        usb: { '045': 'REAR', '048': 'USB', '070': 'REAR', '072': 'USB', '074': 'REAR', '077': 'USB', '106': 'REAR', '109': 'USB' },
      },
      labels: {
        usb: 'Rear USB jack (the radio\'s own sound card, USB Audio CODEC)',
        rear: 'Rear (RTTY/DATA jack)',
        front: 'Front (microphone jack)',
      },
      where: { front: 'front microphone jack', rear: 'rear RTTY/DATA jack', usb: 'rear USB jack' },
      help: 'Where the transmit audio comes in. Rear USB jack, the default, is the radio\'s own sound card (USB Audio CODEC), which POTACAT sends audio to for ECHOCAT voice and FT8 over the one USB cable. While POTACAT is connected it sets the radio to take transmit audio from that socket in FM, AM and DATA, and in SSB too on an FT-991A (POTACAT asks the radio which it is; on the original FT-991 set the SSB menus on the radio), and puts the radio\'s own settings back when it disconnects or closes. With a Rear choice, the hand mic is silent while POTACAT is connected. Serial CAT link only.',
    },
  };

  var BLANK_LABEL = 'As set on the radio (POTACAT changes nothing)';
  // The saved value for "As set on the radio" on a model whose blank is a default.
  var LEAVE = 'radio';

  function specOf(modelName) {
    var k = String(modelName || '');
    return Object.prototype.hasOwnProperty.call(SPECS, k) ? SPECS[k] : null;
  }

  /** Does the guard run on this CAT link? Only POTACAT's own serial codec. */
  function appliesToLink(catType) { return catType === 'serial'; }

  function hasChoice(modelName) { return !!specOf(modelName); }

  /** The rig's choice for its model (its saved one, else the model's default), or null (leave the radio alone). */
  function choiceFor(rig) {
    var s = rig && specOf(rig.model);
    if (!s) return null;
    var v = rig.txAudioInput;
    if (typeof v === 'string' && Object.prototype.hasOwnProperty.call(s.choices, v)) return v;
    if ((v == null || v === '') && s.defaultChoice) return s.defaultChoice;
    return null;
  }

  /** May the rig editor save this value for this model? A choice, or 'radio' where blank is a default. */
  function savedValueOk(modelName, v) {
    var s = specOf(modelName);
    if (!s || typeof v !== 'string') return false;
    if (Object.prototype.hasOwnProperty.call(s.choices, v)) return true;
    return v === LEAVE && !!s.defaultChoice;
  }

  function bind(modelName) {
    var s = specOf(modelName);
    if (!s) return null;
    var MENUS = Object.freeze(s.menus.slice());
    var LABELS = Object.freeze(Object.assign({}, s.labels));
    var CHOICES = Object.freeze(Object.keys(s.labels));
    var P2 = new RegExp('^\\d$');

    function entry(m) {
      for (var i = 0; i < MENUS.length; i++) if (MENUS[i].menu === m) return MENUS[i];
      return null;
    }
    function codes(e) { return Object.keys(e.values).map(function (k) { return e.values[k]; }); }

    function readCommand(m) {
      if (!entry(m)) throw new Error('not an ' + s.display + ' transmit audio menu: ' + m);
      return 'EX' + m + ';';
    }

    function writeCommand(m, value) {
      var e = entry(m);
      if (!e) throw new Error('not an ' + s.display + ' transmit audio menu: ' + m);
      var v = String(value);
      if (!P2.test(v) || codes(e).indexOf(v) < 0) {
        throw new Error(s.display + ' ' + m + ' takes ' + Object.keys(e.values).map(function (k) { return e.values[k] + ' ' + k; }).join(' or ') + ', not ' + v);
      }
      return 'EX' + m + v + ';';
    }

    /** The value code from the radio's answer to EXmenu;, or null (no answer, ?;, another menu, a value the reference does not list). */
    function parseReply(m, reply) {
      var e = entry(m);
      if (!e) return null;
      var r = /^EX(\d+);?$/.exec(String(reply == null ? '' : reply).trim());
      if (!r || r[1].length !== m.length + 1 || r[1].slice(0, m.length) !== m) return null;
      var v = r[1].slice(m.length);
      return codes(e).indexOf(v) >= 0 ? v : null;
    }

    function valueName(e, v) {
      for (var k in e.values) if (e.values[k] === v) return k;
      return '?';
    }

    var PROBE = s.probe ? 'EX' + s.probe.menu + ';' : null;
    /** Which radio the model check's answer means: the full one only on a proper answer. */
    function variantFromProbe(reply) {
      if (!s.variants) return s.display;
      var r = String(reply == null ? '' : reply).trim();
      return (s.probe.answer.test(r) ? s.variants.a : s.variants.base).display;
    }
    function variantSpec(name) {
      if (!s.variants) return { display: s.display, skip: [] };
      return s.variants.a.display === name ? s.variants.a : s.variants.base;
    }

    function choiceForBound(rig) {
      if (!rig || String(rig.model || '') !== String(modelName)) return null;
      return choiceFor(rig);
    }

    /**
     * The guard main keeps for one serial connection of this model.
     * deps:
     *   choice() -> a choice key | null       the active rig's saved choice
     *   query(cmd) -> Promise<string|null>    send a read, resolve with the reply
     *   send(cmd)                             write a command
     *   log(line), notice(sentence)
     */
    function createGuard(deps) {
      var d = deps || {};
      var log = typeof d.log === 'function' ? d.log : function () {};
      var notice = typeof d.notice === 'function' ? d.notice : function () {};
      var held = {};          // menu -> the operator's value, for every menu POTACAT changed
      var stopped = false;    // restore() ran: this connection is ending, nothing more is set
      var variant = null;     // the model check's answer, asked once per connection
      var chain = Promise.resolve();
      function queue(fn) { chain = chain.then(fn, fn); return chain; }

      async function applyNow() {
        if (stopped) return { action: 'stopped' };
        var choice = typeof d.choice === 'function' ? d.choice() : null;
        var plan = typeof choice === 'string' && Object.prototype.hasOwnProperty.call(s.choices, choice) ? s.choices[choice] : null;
        if (!plan) return { action: 'none' };
        var probeNote = null;
        if (PROBE && variant == null) {
          var pr = null;
          try { pr = await d.query(PROBE); } catch (err) { pr = null; }
          if (stopped) return { action: 'stopped' };
          variant = variantFromProbe(pr);
          var said = pr == null ? 'no answer' : String(pr).trim();
          probeNote = variant + ' (' + PROBE + ' ' + (pr == null ? 'got no answer' : 'answered ' + said) + ')';
        }
        var vs = variantSpec(variant || s.display);
        var changed = [];
        var already = [];
        var unread = 0;
        for (var i = 0; i < MENUS.length; i++) {
          var e = MENUS[i];
          if (!Object.prototype.hasOwnProperty.call(plan, e.menu)) continue;
          if (vs.skip.indexOf(e.menu) >= 0) continue;
          if (Object.prototype.hasOwnProperty.call(held, e.menu)) continue;
          var want = e.values[plan[e.menu]];
          var reply = null;
          try { reply = await d.query(readCommand(e.menu)); } catch (err) { reply = null; }
          if (stopped) return { action: 'stopped' };
          var v = parseReply(e.menu, reply);
          if (v == null) {
            unread++;
            log(e.item + ' ' + e.label + ' could not be read (' + (reply == null ? 'no answer' : 'the radio answered ' + String(reply).trim()) + '), so it is left as it is (no restore guess)');
            continue;
          }
          if (v === want) { already.push(e.item); continue; }
          d.send(writeCommand(e.menu, want));
          held[e.menu] = v;
          changed.push(e);
          log(e.item + ' ' + e.label + ' was ' + valueName(e, v) + '; set to ' + valueName(e, want) + ' (' + LABELS[choice] + ', this rig\'s Transmit audio input). It goes back when POTACAT disconnects.');
        }
        if (probeNote) {
          var skipped = MENUS.filter(function (e) { return vs.skip.indexOf(e.menu) >= 0 && Object.prototype.hasOwnProperty.call(plan, e.menu); });
          log(probeNote + ': set ' + (changed.length ? changed.map(function (e) { return e.item; }).join(', ') : 'none')
            + (already.length ? '; already right ' + already.join(', ') : '')
            + (skipped.length ? '; SSB menus skipped (' + skipped.map(function (e) { return e.item; }).join(', ') + ' are other items on an FT-991; SSB is set only on a confirmed FT-991A)' : ''));
        }
        if (!changed.length) return { action: unread ? 'unread' : 'already', variant: variant || s.display };
        var names = changed.map(function (e) { return e.label + ' (' + e.item + ')'; }).join(', ');
        notice('POTACAT set the ' + vs.display + ' to take transmit audio from the ' + s.where[choice] + ': ' + names
          + '. They go back to the radio\'s own settings when POTACAT disconnects or closes. Change it in Settings > Radio, Edit the rig, Transmit audio input.');
        return { action: 'set', menus: changed.map(function (e) { return e.menu; }), variant: variant || s.display };
      }

      function restoreNow(why) {
        var menus = Object.keys(held);
        if (!menus.length) return { action: 'none' };
        var sent = [];
        for (var i = 0; i < MENUS.length; i++) {
          var e = MENUS[i];
          if (!Object.prototype.hasOwnProperty.call(held, e.menu)) continue;
          var prev = held[e.menu];
          delete held[e.menu];
          try { d.send(writeCommand(e.menu, prev)); sent.push(e.menu); } catch (err) { log(e.item + ' ' + e.label + ' could not be put back: ' + err.message); continue; }
          log(e.item + ' ' + e.label + ' put back to ' + valueName(e, prev) + ' (' + (why || 'disconnect') + ')');
        }
        return { action: sent.length ? 'restored' : 'failed', menus: sent };
      }

      return {
        get held() { return Object.assign({}, held); },
        /** The link is up (and again after a reconnect of the same link). */
        apply: function () { return queue(applyNow); },
        /**
         * Disconnect, quit, rig change: put the operator's values back NOW, before
         * the link closes (the caller disconnects right after), and set nothing more.
         */
        restore: function (why) { stopped = true; return restoreNow(why); },
      };
    }

    var api = {
      MODEL: String(modelName),
      DISPLAY: s.display,
      FRONT: FRONT,
      REAR: REAR,
      MENUS: MENUS,
      CHOICES: CHOICES,
      LABELS: LABELS,
      BLANK_LABEL: BLANK_LABEL,
      LEAVE: LEAVE,
      DEFAULT_CHOICE: s.defaultChoice || null,
      PROBE_COMMAND: PROBE,
      variantFromProbe: variantFromProbe,
      HELP: s.help,
      hasChoice: function (m) { return String(m || '') === String(modelName); },
      appliesToLink: appliesToLink,
      choiceFor: choiceForBound,
      readCommand: readCommand,
      writeCommand: writeCommand,
      parseReply: parseReply,
      createGuard: createGuard,
    };
    // A model whose MIC SELECT menus are all it sets (the FT-891): one code per choice.
    if (MENUS.every(function (e) { return e.values === MIC_SELECT; })) api.VALUES = Object.freeze({ front: MIC_SELECT.MIC, rear: MIC_SELECT.REAR });
    if (CHOICES.indexOf(USB) >= 0) api.USB = USB;
    return Object.freeze(api);
  }

  var BOUND = {};
  /** The model's bound rule (menus, labels, guard), or null for a model with no choice. */
  function forModel(modelName) {
    var k = String(modelName || '');
    if (!specOf(k)) return null;
    if (!BOUND[k]) BOUND[k] = bind(k);
    return BOUND[k];
  }

  return {
    FRONT: FRONT,
    REAR: REAR,
    USB: USB,
    MODELS: Object.freeze(Object.keys(SPECS)),
    BLANK_LABEL: BLANK_LABEL,
    LEAVE: LEAVE,
    hasChoice: hasChoice,
    savedValueOk: savedValueOk,
    appliesToLink: appliesToLink,
    choiceFor: choiceFor,
    forModel: forModel,
  };
});
