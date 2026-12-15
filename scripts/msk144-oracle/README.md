# MSK144 oracle (#685)

CI proof that POTACAT's C port of the MSK144 decoder and encoder (lib/msk144) behaves like
WSJT-X's own Fortran. Test only: nothing here ships. Run by `.github/workflows/msk144.yml`, job `oracle`
(ubuntu-22.04).

Upstream: WSJTX/wsjtx at commit `967c85a6119110788b0df3782cf796485b2cee14` (WSJT-X 3.0.2), the source
lib/msk144 was ported from. GPLv3, Joseph H Taylor Jr K1JT, Steven J Franke K9AN and the WSJT
Development Group. build.sh fetches only `lib/` at that commit (sparse, depth 1).

## Files
- `harness.f90`: a small program around upstream `mskrtd` and `genmsk_128_90`.
  - `msk144_oracle decode <wav> <nutc> <ndepth> <bshmsg 0|1> <mycall> <hiscall>` feeds a 12 kHz 16-bit
    WAV to `mskrtd` the way `hspec.f90` (lines 91-107) does: every 3584 samples, the last 7168,
    `tsec = start sample / 12000`, skipping a block with an all-zero half. ntol 200, nrxfreq 1500,
    btrain and bswl false, pcoeffs zero (no equaliser). Prints `D <end sample> <mskrtd line>`.
  - `msk144_oracle tones "<message>"` prints the message as sent and its 144 (or 40, Sh) tones, the call
    `msk144code` makes.
- `build.sh [wsjtx-dir] [out-dir]`: fetches upstream if needed and builds the harness with gfortran,
  g++ (crc13.cpp needs boost's header-only crc) and single-precision FFTW. Needs `gfortran libfftw3-dev
  libboost-dev`.
- `compare.js <msk144_oracle> [work-dir]`: the comparison (see its header). Needs the native addon
  (`cd lib/msk144_native && npx node-gyp rebuild`).
- `make-wavs.js <dir>`: the synthetic recordings (our encoder, seeded Gaussian noise, continuous signals
  at -9 to 0 dB and meteor-like pings at -2 to +14 dB, audio offsets -80 to +120 Hz, standard, free text,
  RR73 and Sh messages, one noise-only file).
- `bench.js [wasm-file]`: Deep/Normal/Fast decode time of a 15 s fixture, native vs WASM, and a decode
  with the WASM build loaded inside a worker_thread. Run by the workflow's `wasm` job.

## Dependency closure of mskrtd + genmsk_128_90
Worked out from the call and `use` graph of the upstream sources (modules first, as build.sh compiles them):

| File | Why |
|---|---|
| crc.f90, crc13.cpp | `use crc` in bpdecode128_90, encode_128_90, chkcrc13a; crc13 is boost `augmented_crc` |
| hashing.f90, hash.f90, wsprd/nhash.c | `call hash` in genmsk40, msk40decodeframe, update_msk40_hasharray |
| fftw3mod.f90 (+ fftw3.f03), four2a.f90 | `call four2a` in analytic, msk144spd, msk40spd, msk144signalquality |
| timer_module.f90 | `use timer_module` in msk144spd, msk40spd |
| packjt.f90, 77bit/packjt77.f90 | `use packjt77` (pack77/unpack77, recent_calls, mycall13, MAXRECENT); packjt77 uses packjt |
| chkcall.f90, grid2deg.f90, deg2grid.f90 | called from packjt / packjt77 |
| mskrtd, analytic, indexx | the real-time decoder, analytic signal, sort |
| msk144spd, msk144sync, msk144_freq_search, tweak1 | short-ping and averaged 144-bit search |
| msk144decodeframe, bpdecode128_90, ft8/chkcrc13a, platanh | frame decode, LDPC (128,90), CRC-13 |
| msk144signalquality, polyfit, determ | called by mskrtd after every 144-bit decode (training is off) |
| msk40spd, msk40sync, msk40_freq_search, msk40decodeframe, bpdecode40, update_msk40_hasharray | Sh messages |
| genmsk_128_90, encode_128_90, genmsk40, encode_msk40, fmtmsg | the encoder |

`platanh.f90` is used rather than `bpdecode144.f90`, which also defines `platanh`.

## Known difference
RR73: ft8_lib packs it as grid 32373, WSJT-X as MAXGRID4+3. Both decode as RR73. compare.js allows
exactly that tone difference for messages ending in RR73, and checks the text sent still matches.

## Run it locally (Linux or WSL)
```
sudo apt-get install gfortran libfftw3-dev libboost-dev
bash scripts/msk144-oracle/build.sh
(cd lib/msk144_native && npx node-gyp rebuild)
node scripts/msk144-oracle/compare.js scripts/msk144-oracle/.build/msk144_oracle
```
