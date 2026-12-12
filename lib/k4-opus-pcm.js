// SPDX-License-Identifier: Apache-2.0
'use strict';
// #1279: Elecraft K4 network RX audio.
//
// @discordjs/opus OpusEncoder.decode() returns a Node Buffer: BYTES of
// little-endian Int16 PCM, interleaved. handleK4AudioFrame indexed that Buffer
// as if it held samples, so every "sample" was one byte (0..255): a flat signal
// with a peak near 0.0078, silent ECHOCAT RX and no FT8 decodes. This views the
// bytes as Int16 samples. A Buffer can start on an odd byte offset (Node's
// pooled allocations), which an Int16Array view cannot, so that case copies.

/** Opus decode() output (Buffer of LE Int16 bytes) -> Int16Array of samples. */
function opusBytesToInt16(buf) {
  if (!buf || !buf.length) return new Int16Array(0);
  if (buf instanceof Int16Array) return buf;
  const n = buf.length >> 1;
  if (buf.byteOffset % 2 === 0) return new Int16Array(buf.buffer, buf.byteOffset, n);
  const copy = new Uint8Array(n * 2);
  copy.set(buf.subarray(0, n * 2));
  return new Int16Array(copy.buffer);
}

module.exports = { opusBytesToInt16 };
