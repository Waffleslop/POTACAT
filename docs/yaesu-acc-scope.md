# Band scope from an ESP32 board on a Yaesu's ACC jack

GitHub #1397. Written 2026-12-28. Status: **experimental, not yet run with a real board.**

An FTDX10 does not send its band scope over USB. The signals that drive the scope are on the rear
ACC jack, and two open projects read them there with an ESP32-S3 board and pass the data to a
computer over USB. POTACAT reads either project's stream and shows it as the radio's band scope:
the Band Scope window, the JTCAT strip, Bandspread and ECHOCAT, like every other source.

These are unofficial, home-made boards, not a Yaesu product. The app gives no wiring instructions.

## Supported

| | |
|---|---|
| Radios | FTDX10, FTDX101MP |
| Firmware | [Yaesu ACC Spectrum](https://github.com/mm5agm/Yaesu_ACC_Spectrum) (MM5AGM), [FTDX10_WF_HUB](https://github.com/SLTPLAN/FTDX10_WF_HUB) (SLTPLAN), over USB |
| Not offered | FTDX101D: MM5AGM expects it to be the same and has not seen one |
| Not supported | DX10 Console (SP3RL): closed, no published format. Wi-Fi/UDP from either board. SLTPLAN's STM32 board is not claimed: its USB may need DTR raised |

Turn it on in Settings > Radio, Edit the rig, "Band scope from an ESP32 board on the ACC jack". It is
stored on the rig as `rig.accScope = { enabled, port }`; a rig without it is untouched.

## Code

- `lib/yaesu-acc-scope.js`: `AccBoardParser` (the byte stream), `decodeRow` (the picture),
  `AccScopeSource` (the COM port), `diag` (what the operator is told).
- `lib/yaesu-acc-settings.js`: the radios, the stored settings, the port rule. Shared with the editor.
- `main.js` `startAccScope` / `stopAccScope`: glue. Scope source, `sourceKind` and
  `caps.nativeScope` are all `'yaesu-acc'`.
- `test/yaesu-acc-scope-test.js`.

## The two streams

The first packet that checks out tells which one it is; the operator is never asked.

**Yaesu ACC Spectrum** (its `docs/protocol.md`, "Packets", and `firmware/src/main.cpp`):

| Bytes | |
|---|---|
| 0-1 | `59 41` ("YA") |
| 2 | `46` 'F' a frame, `54` 'T' status text |
| 3 | flags; bit 0 = the frame was cut short |
| 4-5 | payload length, low byte first |
| 6-7 | sequence, low byte first; a gap is packets the board could not send |
| 8.. | payload |

There is no checksum. A frame that lost bytes on the way is recognised by its end: bytes 3102-4095 of
a whole frame are zero, and a torn one ends in the next packet. A status line comes every 5 seconds,
also when the radio is silent, so "the board works, the radio is not sending" can be told from "nothing
arrives".

**FTDX10_WF_HUB** (its `README_EN.md`, "Frame Format"):

| Bytes | |
|---|---|
| 0-2 | `66 CC FF` |
| 3-4 | payload length, high byte first |
| 5 | XOR of the payload |
| 6.. | payload |

Lengths over 4600 are not packets. After a bad checksum the search goes on just behind that header, so
a false header inside a picture does not cost the next frame. Payloads that are not 4096 bytes are
short reads the firmware passed on: counted and skipped.

## The frame

Both carry the 4096 bytes the radio clocks out, about 25 times a second (MM5AGM `docs/protocol.md`,
"Where each row sits" and "The FTDX10"):

- 0-849: the spectrum, lowest frequency first, inverted (255 - byte is the level).
- 850-1699: the Sub receiver on an FTDX101, zero on an FTDX10. 1700-2299: audio scope. Not used.
- FTDX10: 3030 span code (low 4 bits) and CENTER/CURSOR/FIX (top 2 bits); 3038 and 3042 the VFO.
  FTDX101: 3062 and 3068. Used for one log line about the first frame, to compare with CAT.

**The 850 points are wider than the span.** MM5AGM measured the span as the middle 791, with point 425
on the centre (788 to 795 at the different spans, FTDX101MP; the scale agreed with an FTDX10's screen).
POTACAT draws those 791 (30 to 820) stretched to the usual 850, so the ends of the picture are the ends
of the span and the scale, spots and click to tune need no rule of their own. The error of that
measurement is at most about 0.3% of the span at its edges, and none in the middle.

The centre is the dial over CAT. Span, mode and sweep are the radio's answers to `SS05;`, `SS06;` and
`SS00;`, the same reads as for the SCU-LAN10. If the radio does not answer them (or CAT runs through a
program that does not pass them on) the span is unknown: the picture draws, the scale has no
frequencies, and click to tune is off. Nothing on the radio is ever set, so there is no zoom.

## The COM port

- **DTR and RTS stay low.** On an ESP32-S3's own USB they are the reset and boot lines: a sequence
  on them restarts the chip or leaves it in its bootloader. MM5AGM's document asks for both low;
  SLTPLAN's firmware ignores DTR. The port opens with `hupcl: false` and `rtscts: false`, which on
  Windows opens it with both already low. Linux and macOS raise both together as a port opens; they are
  then put down in one call, so RTS is never up alone, which is the reset.
- **Never written to.** One byte (`2`, `3`, `w`) changes the MM5AGM board's settings and restarts it.
- **Never the radio's port.** The CAT, PTT, CW Key and WinKeyer ports are refused, in the editor and
  again before the port is opened; the editor also refuses the other half of the radio's own CP2105.
- Open only while somebody watches. An open that fails or a board that is unplugged is tried again after
  2, 4, 8, 15 and then every 30 seconds.
- Frames are drawn at the Band Scope window's Frame rate setting (20 a second), at most 25.

## Not proven without hardware

1. Any real stream from either board through this code. The tests build frames from the documents.
2. The picture on an FTDX10 at every span: that 791 holds there, and the last pixel at the edges.
3. That an FTDX10 and FTDX101MP answer `SS05`/`SS06`/`SS00` over CAT as their CAT manuals say.
4. That opening the port on Linux and macOS does not restart a board.
5. What the radio sends while transmitting. Silence is not judged during transmit or 5 seconds after.
6. 100 kB a second beside CAT, FT8 and audio on a small computer.

The first frame of a session is described in the log and saved as `yaesu-acc-scope-frame.bin` in
POTACAT's data folder, so an owner can send it.

## Credit

The formats are the work of Colin MM5AGM, with captures from YO9VA and SP3L (Yaesu ACC Spectrum:
GPL-3.0, its library LGPL-3.0), and of SLTPLAN (FTDX10_WF and FTDX10_WF_HUB: MIT). POTACAT's code was
written from their descriptions; none of their code is copied or shipped.
