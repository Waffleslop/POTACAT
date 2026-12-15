/*
 * Flat C entry points for the WASM build of lib/msk144 (the fallback when
 * msk144_native is not built). Adapted from WSJT-X, GPLv3; see msk144.h.
 */
#include <stdlib.h>
#include <string.h>
#include "msk144.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define EXPORT
#endif

EXPORT void* mw_new(void) { return msk144_ctx_new(); }
EXPORT void mw_free(void* ctx) { msk144_ctx_free((msk144_ctx_t*)ctx); }

/* out: msk144_decode_t (msg[64], snr, tdec, freq, frames, averaged, sh) */
EXPORT int mw_decode(void* ctx, const short* id2, int nutc, float tsec, int rxfreq, int ntol,
                     int depth, const char* mycall, const char* hiscall, int sh, msk144_decode_t* out) {
    return msk144_decode_block((msk144_ctx_t*)ctx, id2, nutc, tsec, ntol, rxfreq, depth, mycall, hiscall, sh, out);
}

EXPORT int mw_encode(void* ctx, const char* text, int* tones, char* sent) {
    return msk144_encode((msk144_ctx_t*)ctx, text, tones, sent);
}

EXPORT int mw_sh_hash(const char* a, const char* b) { return msk144_sh_hash(a, b); }

EXPORT int mw_decode_size(void) { return (int)sizeof(msk144_decode_t); }
