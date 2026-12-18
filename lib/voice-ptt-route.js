'use strict';
// Where a voice PTT press goes: the VFO window's PTT button and an ECHOCAT
// phone's PTT on this desktop.
//
// Driving a remote shack comes first. In remote mode the local radio is
// disconnected, so its LAN audio routes (Icom RS-BA1, Yaesu SCU-LAN10) have no
// radio to key. They used to be checked first, and the VFO window's PTT on a
// desktop whose own saved radio was an FTDX101 on the SCU-LAN10 only logged
// "not connected ... Not keyed" and never reached the shack (SQ5ROB,
// 2026-12-16). HOLD TO TALK already keyed the shack.
//
//   remote     key the shack (keyRemoteShack, via handleRemotePtt)
//   icom-lan   the mic over the Icom network link
//   yaesu-lan  the mic over the SCU-LAN10
//   local      key the local radio the usual way
function voicePttRoute({ remoteMode, icomLan, yaesuLan } = {}) {
  if (remoteMode) return 'remote';
  if (icomLan) return 'icom-lan';
  if (yaesuLan) return 'yaesu-lan';
  return 'local';
}

module.exports = { voicePttRoute };
