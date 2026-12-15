#!/bin/bash
# Build the MSK144 WASM fallback with Emscripten (one self-contained .js).
# CI (.github/workflows/msk144.yml, job wasm) runs this with a pinned emsdk,
# tests the result and the committed wasm/msk144_wasm.js, and notes whether
# the two are byte-identical.
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"
mkdir -p wasm
FT8_LIB="../ft8_native/ft8_lib"
emcc -O3 \
  -I. -I"$FT8_LIB" -I../../third_party/wsprd/src \
  msk144_wasm.c msk144_dsp.c msk144_frame.c msk144_rtd.c msk144_encode.c \
  "$FT8_LIB/ft8/message.c" "$FT8_LIB/ft8/text.c" "$FT8_LIB/fft/kiss_fft.c" \
  ../../third_party/wsprd/src/nhash.c \
  -o wasm/msk144_wasm.js \
  -sMODULARIZE=1 -sEXPORT_NAME=createMsk144 \
  -sSINGLE_FILE=1 -sENVIRONMENT=node,worker -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=1MB \
  -sEXPORTED_FUNCTIONS='["_mw_new","_mw_free","_mw_decode","_mw_encode","_mw_sh_hash","_mw_decode_size","_malloc","_free"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAP16","HEAP32","HEAPF32","HEAPU8","UTF8ToString","stringToUTF8"]'
ls -la wasm/
