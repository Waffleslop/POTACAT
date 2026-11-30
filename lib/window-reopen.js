// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// #1159: the windows open when POTACAT closed open again at start. Only windows
// that do nothing to the radio when they open are listed: reopening must never
// key the radio or start a transmit cycle. main.js writes every flag at close
// (openFlags) and replays the open ones after the main window loads
// (channelsToReopen). test/window-layout-test.js holds both lists. Pure.
'use strict';

// win: the BrowserWindow variable in main.js; flag: its settings key (the
// first seven are the keys older versions already wrote); channel: the ipc
// message that opens it, exactly as its menu button does.
const REOPEN = [
  { win: 'popoutWin', flag: 'mapPopoutOpen', channel: 'popout-map-open', why: 'Map: shows spots, sends nothing to the radio' },
  { win: 'qsoPopoutWin', flag: 'qsoPopoutOpen', channel: 'qso-popout-open', why: 'Logbook: reads the log' },
  { win: 'spotsPopoutWin', flag: 'spotsPopoutOpen', channel: 'spots-popout-open', why: 'Spots: a list; tuning happens only on a click' },
  { win: 'clusterPopoutWin', flag: 'clusterPopoutOpen', channel: 'cluster-popout-open', why: 'Cluster terminal: a telnet view, nothing to the radio' },
  { win: 'vfoPopoutWin', flag: 'vfoPopoutOpen', channel: 'vfo-popout-open', why: 'VFO: shows the radio state; PTT and tuning only on a press' },
  { win: 'logPopoutWin', flag: 'logPopoutOpen', channel: 'log-popout-open', why: 'Log QSO: an empty form with the live clock' },
  { win: 'conditionsPopoutWin', flag: 'conditionsPopoutOpen', channel: 'conditions-popout-open', why: 'Conditions: solar data from the internet' },
  { win: 'scopePopoutWin', flag: 'scopePopoutOpen', channel: 'scope-popout-open', why: 'Band Scope: starts the same receive-only scope stream as opening it by hand, stopped again when it closes; never transmits' },
  { win: 'bandspreadPopoutWin', flag: 'bandspreadPopoutOpen', channel: 'bandspread-popout-open', why: 'Bandspread: draws spots; its scope underlay starts only on its own toggle' },
  { win: 'actmapPopoutWin', flag: 'actmapPopoutOpen', channel: 'actmap-popout-open', why: 'Activation Map: draws the activation QSOs' },
  { win: 'propPopoutWin', flag: 'propPopoutOpen', channel: 'prop-popout-open', why: 'Propagation: RBN and PSKReporter data from the internet' },
];

// Left closed at start, with the reason. These open only on the operator's click.
const NOT_REOPENED = {
  jtcatPopoutWin: 'JTCAT starts the FT8 engine, may set the radio mode and frequency, and can resume a transmit cycle',
  winlinkPopoutWin: 'Winlink starts its modem and Pat, and a session can connect and transmit',
  sstvPopoutWin: 'SSTV starts the decoder and sets the radio up for SSTV; it can also transmit an image',
  mercuryPopoutWin: 'Mercury starts its modem, which can transmit',
  js8PopoutWin: 'JS8 starts its engine, which can transmit heartbeats and replies',
  atuWizardWin: 'Tuner Memories keys a tune carrier during a run',
  aprsWin: 'APRS starts its modem and can beacon',
  contactCardWin: 'a contact card belongs to one QSO, not to the layout',
  pairPopoutWin: 'pairing is a one-time step',
  pairRequestPopoutWin: 'a pairing request is answered once',
  winlinkFormWin: 'a Winlink form belongs to one message',
  js8MapWin: 'opened from inside JS8, which is not reopened',
  jtcatMapPopoutWin: 'opened from inside JTCAT, which is not reopened',
};

/** { flag: bool } for every reopenable window. isOpen(winName) -> bool. */
function openFlags(isOpen) {
  const out = {};
  for (const r of REOPEN) out[r.flag] = !!isOpen(r.win);
  return out;
}

/** The ipc channels to replay at start, in list order. */
function channelsToReopen(settings) {
  if (!settings || typeof settings !== 'object') return [];
  return REOPEN.filter((r) => settings[r.flag] === true).map((r) => r.channel);
}

module.exports = { REOPEN, NOT_REOPENED, openFlags, channelsToReopen };
