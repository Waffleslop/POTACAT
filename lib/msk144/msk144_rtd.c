/*
 * MSK144 real-time decoder: one call per 7168-sample block, every half block.
 *
 * Adapted from WSJT-X 3.0.2 lib/mskrtd.f90 (K1JT, K9AN and the WSJT
 * Development Group). GPLv3. Upstream keeps this state in Fortran SAVE
 * variables; here it lives in a context, one per engine.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "msk144_internal.h"

MSK_TLS msk144_ctx_t* msk_current_ctx = NULL;

/* ---- hashed-call memory (ft8_lib's interface has no user pointer, so the
 * context in use on this thread is set before every pack or unpack) ---- */
static void hash_save(const char* callsign, unsigned int n22) {
    msk144_ctx_t* ctx = msk_current_ctx;
    if (!ctx || !callsign || !callsign[0]) return;
    int oldest = 0;
    for (int i = 0; i < MSK_HASH_SLOTS; ++i) {
        msk_hash_entry_t* e = &ctx->hash[i];
        if (e->call[0] && e->n22 == n22 && strcmp(e->call, callsign) == 0) {
            e->age = ++ctx->hash_epoch;
            return;
        }
        if (!e->call[0]) { oldest = i; break; }
        if (e->age < ctx->hash[oldest].age) oldest = i;
    }
    msk_hash_entry_t* e = &ctx->hash[oldest];
    strncpy(e->call, callsign, sizeof(e->call) - 1);
    e->call[sizeof(e->call) - 1] = '\0';
    e->n22 = n22 & 0x3FFFFFu;
    e->age = ++ctx->hash_epoch;
}

static bool hash_lookup(ftx_callsign_hash_type_t type, uint32_t hash, char* callsign) {
    msk144_ctx_t* ctx = msk_current_ctx;
    uint8_t shift = (type == FTX_CALLSIGN_HASH_10_BITS) ? 12 : (type == FTX_CALLSIGN_HASH_12_BITS) ? 10 : 0;
    callsign[0] = '\0';
    if (!ctx) return false;
    for (int i = 0; i < MSK_HASH_SLOTS; ++i) {
        msk_hash_entry_t* e = &ctx->hash[i];
        if (e->call[0] && (e->n22 >> shift) == hash) {
            strcpy(callsign, e->call);
            e->age = ++ctx->hash_epoch;
            return true;
        }
    }
    return false;
}

ftx_callsign_hash_interface_t msk_hash_if = { .lookup_hash = hash_lookup, .save_hash = hash_save };

msk144_ctx_t* msk144_ctx_new(void) {
    msk144_ctx_t* ctx = (msk144_ctx_t*)calloc(1, sizeof(msk144_ctx_t));
    if (!ctx) return NULL;
    ctx->fwd8192 = kiss_fft_alloc(MSK_NFFT1, 0, NULL, NULL);
    ctx->inv8192 = kiss_fft_alloc(MSK_NFFT1, 1, NULL, NULL);
    ctx->fwd864 = kiss_fft_alloc(MSK144_NSPM, 0, NULL, NULL);
    ctx->fwd240 = kiss_fft_alloc(MSK40_NSPM, 0, NULL, NULL);
    if (!ctx->fwd8192 || !ctx->inv8192 || !ctx->fwd864 || !ctx->fwd240) { msk144_ctx_free(ctx); return NULL; }
    msk_init_tables(ctx);
    ctx->first = 1;
    strcpy(ctx->mycall0, "dummy");
    strcpy(ctx->hiscall0, "dummy");
    ctx->ihash = 9999;
    return ctx;
}

void msk144_ctx_free(msk144_ctx_t* ctx) {
    if (!ctx) return;
    if (msk_current_ctx == ctx) msk_current_ctx = NULL;
    kiss_fft_free(ctx->fwd8192);
    kiss_fft_free(ctx->inv8192);
    kiss_fft_free(ctx->fwd864);
    kiss_fft_free(ctx->fwd240);
    free(ctx);
}

static void call12(char* dst, const char* src) {
    /* upstream compares the first 12 characters, blank padded */
    memset(dst, ' ', 12);
    dst[12] = '\0';
    if (src) { size_t L = strlen(src); if (L > 12) L = 12; memcpy(dst, src, L); }
}

int msk144_decode_block(msk144_ctx_t* ctx, const short* id2, int nutc, float tsec,
                        int ntol, int rxfreq, int depth, const char* mycall,
                        const char* hiscall, int sh, msk144_decode_t* out) {
    static const int iavpatterns[4][8] = {
        { 1,1,1,1,0,0,0,0 }, { 0,0,1,1,1,1,0,0 }, { 1,1,1,1,1,0,0,0 }, { 1,1,1,1,1,1,1,0 } };
    static const float xmc[4] = { 2.0f, 4.5f, 2.5f, 3.5f };
    const int NZ = MSK144_NZ, NSPM = MSK144_NSPM;
    char my12[13], his12[13];
    int produced = 0;

    if (!ctx || !id2 || !out) return 0;
    msk_current_ctx = ctx;
    memset(out, 0, sizeof(*out));
    if (ntol < 10) ntol = 10;
    if (ntol > 400) ntol = 400;
    call12(my12, mycall);
    call12(his12, hiscall);

    if (ctx->first) {
        ctx->tsec0 = tsec;
        ctx->nutc00 = nutc;
        ctx->pnoise = -1.0f;
        ctx->msglast[0] = '\0';
        ctx->nsnrlast = -99;
        strcpy(ctx->mycall13, my12);
        strcpy(ctx->dxcall13, his12);
        ctx->first = 0;
    }
    const float fc = (float)rxfreq;
    /* reset (on the next block, as upstream) when either call changes */
    if (strcmp(ctx->mycall13, my12) != 0 || strcmp(ctx->dxcall13, his12) != 0) ctx->first = 1;

    if (ctx->nutc00 != nutc || tsec < ctx->tsec0) {   /* new cycle: reset the dupe checker */
        ctx->msglast[0] = '\0';
        ctx->nsnrlast = -99;
        ctx->nutc00 = nutc;
    }

    const float tframe = (float)NSPM / 12000.0f;
    float d[MSK144_NZ];
    double ss = 0.0;
    for (int i = 0; i < NZ; ++i) { d[i] = (float)id2[i]; ss += (double)d[i] * d[i]; }
    const float rms = (float)sqrt(ss / NZ);
    if (rms < 1.0f) goto done;
    const float fac = 1.0f / rms;
    for (int i = 0; i < NZ; ++i) d[i] *= fac;
    cpx* cdat = ctx->cdat;
    msk_analytic(ctx, d, NZ, cdat);

    /* frame powers: the largest is signal + noise when a decode succeeds */
    float pow8[8], pmax = -99.0f, pavg = 0.0f;
    for (int i = 0; i < 8; ++i) {
        float p = 0.0f;
        for (int k = 0; k < NSPM; ++k) p += cx_abs2(cdat[i * NSPM + k]);
        pow8[i] = p * rms * rms;
        if (pow8[i] > pmax) pmax = pow8[i];
        pavg += pow8[i];
    }
    pavg /= 8.0f;

    char msg[MSK144_MSGLEN] = "";
    float fest = fc, tdec = 0.0f;
    int navg = 0, ok = 0, isSh = 0, averaged = 0;
    const int np = 8 * NSPM;

    ok = msk_spd(ctx, 0, cdat, np, ntol, fc, my12, his12, msg, &fest, &tdec, &navg);
    if (!ok && sh) {
        ok = msk_spd(ctx, 1, cdat, np, ntol, fc, mycall, hiscall, msg, &fest, &tdec, &navg);
        if (ok) isSh = 1;
    }
    if (ok) {
        tdec = tsec + tdec;
    } else {
        int npat = 4;
        if (depth == 1) npat = 0;
        if (depth == 2) npat = 2;
        cpx c[MSK144_NSPM], ct[MSK144_NSPM];
        int npkloc[2];
        for (int iavg = 0; iavg < npat && !ok; ++iavg) {
            int nav = 0;
            for (int k = 0; k < 8; ++k) nav += iavpatterns[iavg][k];
            float deltaf = 10.0f / (float)nav;
            if (!msk_sync(ctx, NSPM, cdat, 8, ntol, deltaf, iavpatterns[iavg], 2, fc, &fest, npkloc, c))
                continue;
            for (int ipk = 0; ipk < 2 && !ok; ++ipk) {
                for (int is = 1; is <= 3; ++is) {
                    int ic0 = npkloc[ipk];
                    if (is == 2) ic0 = ic0 - 1 < 1 ? 1 : ic0 - 1;
                    if (is == 3) ic0 = ic0 + 1 > NSPM ? NSPM : ic0 + 1;
                    for (int k = 0; k < NSPM; ++k) ct[k] = c[(k + ic0 - 1) % NSPM];
                    if (msk_decodeframe144(ctx, ct, msg) > 0) {
                        ok = 1;
                        tdec = tsec + xmc[iavg] * tframe;
                        navg = nav;
                        averaged = 1;
                        break;
                    }
                }
            }
        }
    }

    if (!ok) {
        /* noise level: slow to rise, quick to fall */
        if (ctx->pnoise < 0) ctx->pnoise = pavg;
        else if (pavg > ctx->pnoise) ctx->pnoise = 0.9f * ctx->pnoise + 0.1f * pavg;
        else if (pavg < ctx->pnoise) ctx->pnoise = pavg;
        goto done;
    }

    {
        int nsnr;
        if (ctx->pnoise > 0.0f) {
            float r = pmax / ctx->pnoise - 1.0f;
            nsnr = r > 0.0f ? f_nint(10.0f * log10f(r)) : -8;
        } else {
            nsnr = 0;
        }
        if (nsnr < -8) nsnr = -8;
        if (nsnr > 24) nsnr = 24;

        /* dupe check: the same message again in a cycle only at a higher SNR */
        if (strcmp(msg, ctx->msglast) != 0 || nsnr > ctx->nsnrlast || tsec < ctx->tsec0) {
            strncpy(ctx->msglast, msg, sizeof(ctx->msglast) - 1);
            ctx->msglast[sizeof(ctx->msglast) - 1] = '\0';
            ctx->nsnrlast = nsnr;
            strncpy(out->msg, msg, sizeof(out->msg) - 1);
            out->snr = nsnr;
            out->tdec = tdec;
            out->freq = f_nint(fest);
            out->frames = navg;
            out->averaged = averaged;
            out->sh = isSh;
            produced = 1;
        }
    }

done:
    ctx->tsec0 = tsec;
    return produced;
}
