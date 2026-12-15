#!/bin/bash
# Build the MSK144 oracle harness against upstream WSJT-X (test only, never shipped).
#   bash scripts/msk144-oracle/build.sh [wsjtx-dir] [out-dir]
# Without wsjtx-dir it fetches WSJTX/wsjtx at the pinned commit (lib/ only).
# Needs gfortran, g++, libfftw3-dev (single precision) and libboost-dev.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
WSJTX_COMMIT=967c85a6119110788b0df3782cf796485b2cee14   # WSJT-X 3.0.2, the source lib/msk144 was ported from
SRC="${1:-$HERE/.wsjtx}"
OUT="${2:-$HERE/.build}"

if [ ! -f "$SRC/lib/mskrtd.f90" ]; then
  rm -rf "$SRC"; mkdir -p "$SRC"
  git -C "$SRC" init -q
  git -C "$SRC" remote add origin https://github.com/WSJTX/wsjtx.git
  git -C "$SRC" sparse-checkout set lib
  git -C "$SRC" fetch -q --depth 1 --filter=blob:none origin "$WSJTX_COMMIT"
  git -C "$SRC" checkout -q FETCH_HEAD
fi
test "$(git -C "$SRC" rev-parse HEAD)" = "$WSJTX_COMMIT" || { echo "wsjtx is not at $WSJTX_COMMIT"; exit 1; }

L="$SRC/lib"
mkdir -p "$OUT"
cd "$OUT"

# The dependency closure of mskrtd + genmsk_128_90 (worked out from the
# call/use graph; README.md lists why each file is here). Modules first.
FSRC=(
  "$L/crc.f90" "$L/hashing.f90" "$L/fftw3mod.f90" "$L/timer_module.f90"
  "$L/packjt.f90" "$L/77bit/packjt77.f90"
  "$L/mskrtd.f90" "$L/analytic.f90" "$L/four2a.f90" "$L/indexx.f90"
  "$L/msk144spd.f90" "$L/msk144sync.f90" "$L/msk144_freq_search.f90" "$L/tweak1.f90"
  "$L/msk144decodeframe.f90" "$L/bpdecode128_90.f90" "$L/ft8/chkcrc13a.f90" "$L/platanh.f90"
  "$L/msk144signalquality.f90" "$L/polyfit.f90" "$L/determ.f90"
  "$L/genmsk_128_90.f90" "$L/encode_128_90.f90" "$L/genmsk40.f90" "$L/encode_msk40.f90"
  "$L/msk40spd.f90" "$L/msk40sync.f90" "$L/msk40_freq_search.f90" "$L/msk40decodeframe.f90"
  "$L/bpdecode40.f90" "$L/update_msk40_hasharray.f90"
  "$L/fmtmsg.f90" "$L/hash.f90" "$L/chkcall.f90" "$L/grid2deg.f90" "$L/deg2grid.f90"
)

# WSJT-X's own Linux release flags (CMakeLists.txt:1164, :1185), at -O2.
FFLAGS="-O2 -fbounds-check -funroll-all-loops -fno-f2c -fno-second-underscore -Wno-conversion -Wno-c-binding-type -fallow-argument-mismatch -I$L"
gcc -O2 -c "$L/wsprd/nhash.c" -o nhash.o
g++ -O2 -std=gnu++11 -c "$L/crc13.cpp" -o crc13.o
gfortran $FFLAGS -c "${FSRC[@]}" 2> fortran-warnings.txt || { cat fortran-warnings.txt; exit 1; }
gfortran $FFLAGS -o msk144_oracle "$HERE/harness.f90" ./*.o -lfftw3f -lstdc++ -lm
echo "built $OUT/msk144_oracle from WSJT-X $WSJTX_COMMIT"
