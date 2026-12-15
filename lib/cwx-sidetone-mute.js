// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// When POTACAT mutes a Flex's own CW sidetone.
//
// Two separate cases:
//
//   CW text (cwx send). The mute exists for ECHOCAT: CW typed on a phone or in
//   ECHOCAT Web reaches the operator with a sidetone made for it (the phone's
//   own, or the copy the desktop mixes into the remote audio). The Flex's
//   sidetone also reaches them through the radio audio, a moment later, so it
//   sounded like an echo. Until 2026-12 the mute ran for every text send
//   whenever any ECHOCAT client was connected, so CW sent from the desktop
//   itself (macros, typed CW, ESM, a logger program) was muted too while a
//   phone sat connected and idle. With Flex Direct the radio's speaker is off
//   and the PC audio is the only monitor, so the operator heard nothing.
//   The rule: mute only for text that came from an ECHOCAT client. Text sent
//   on this computer always keeps the Flex sidetone. It does not depend on the
//   WinKeyer checkbox below, which is about the WinKeyer only.
//
//   WinKeyer keying. "Mute Flex CW sidetone while WinKeyer is keying"
//   (Settings > CW Keyer): the WinKeyer plays its own tone in the room, so the
//   Flex's is muted while the WinKeyer is busy. Only when that box is ticked.
//
// In both cases main.js puts the sidetone back to what it was afterwards.

'use strict';

/**
 * Should a CW text send mute the Flex sidetone for its length?
 * @param {{fromRemote?: boolean, flexUp?: boolean}} send
 *   fromRemote: the text came from an ECHOCAT client (phone, ECHOCAT Web or a
 *   remote PC), not from this computer. flexUp: a Flex is the radio and its
 *   SmartSDR link is connected.
 * @returns {boolean}
 */
function shouldMuteFlexSidetoneForCwx(send) {
  const s = send || {};
  return s.fromRemote === true && s.flexUp === true;
}

/**
 * Should WinKeyer keying mute the Flex sidetone?
 * @param {{settingOn?: boolean, flexUp?: boolean}} state
 *   settingOn: settings.muteFlexCwSidetoneOnWinKeyer.
 * @returns {boolean}
 */
function shouldMuteFlexSidetoneForWinKeyer(state) {
  const s = state || {};
  return !!s.settingOn && s.flexUp === true;
}

module.exports = { shouldMuteFlexSidetoneForCwx, shouldMuteFlexSidetoneForWinKeyer };
