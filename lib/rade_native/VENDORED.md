# RADE and Opus, vendored

`rade_native.node` is `rade_addon.c` (ours) on two libraries built from source by
`scripts/build-rade.js` with `CMakeLists.txt` (ours).

| Folder | Upstream | Version | Licence |
|---|---|---|---|
| `rade_src/` | https://github.com/freedv/rade_c `src/` | v2.0.0, commit 9d7a950dd6139d3a054a57a98aa19fae52471f6c (2026-12-17) | BSD-2-Clause, `rade_src/LICENSE` |
| `opus_src/` | https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz | 1.6.1, SHA-256 6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1 | BSD-3-Clause, `opus_src/COPYING` |

The Opus version is the one rade_c v2.0.0 builds with (its `cmake/BuildOpus.cmake`).

RADE V1 and V2 are stable waveforms: FreeDV says any change to the waveform or the model weights
comes out as a new mode, never as a change to V1 or V2. The weights are the `*_data.c` files.

## Changes to the upstream files

- `opus_src/dnn/nnet.c`: `MAX_CONV_INPUTS_ALL` is 2048. RADE V2's decoder needs up to 1792 inputs;
  with Opus's own 1024 it writes past a stack buffer. rade_c's `cmake/PatchOpus.cmake` makes the
  same change.
- `rade_src/rade_api.h`, `rade_src/rade_speech.h`: with `RADE_STATIC` defined, `RADE_EXPORT` is
  empty. We link statically, and MSVC does not accept `__declspec(...) __stdcall` before a return type.

## Left out

- rade_c: the command line tools, tests and `kiss_fft` (used only by a test).
- Opus: tests, demos, training code, meson files, and the DRED, OSCE and loss generator sources
  and models (`dred_*.c`, `osce*.c`, `nndsp.c`, `lace_data.c`, `nolace_data.c`, `bbwenet_data.c`,
  `lossgen*.c`). CMake builds Opus with deep PLC
  only, which holds the two vocoders RADE uses (LPCNet analysis, FARGAN synthesis). Without OSCE
  `rade_bwe_open()` returns NULL; the addon does not use it.

## Updating

Copy the new files over, make the two changes above again, update this table, run
`node scripts/build-rade.js` and `node test/rade-native-test.js`, and let the `FreeDV natives`
workflow pass on all five runners. `test/rade-vendored-test.js` checks the changes are in place.
