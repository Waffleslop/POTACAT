/*
 * MSK144 signal processing: analytic signal, frequency/time sync, and the
 * short-ping decoder.
 *
 * Adapted from WSJT-X 3.0.2 lib/analytic.f90, tweak1.f90, msk144sync.f90,
 * msk144_freq_search.f90, msk144spd.f90, msk40sync.f90,
 * msk40_freq_search.f90 and msk40spd.f90 (K1JT, K9AN and the WSJT
 * Development Group). GPLv3.
 */
#include <stdlib.h>
#include <string.h>
#include "msk144_internal.h"

/* analytic.f90: real block -> analytic signal through a 300-2700 Hz
 * raised-cosine band-pass. The receive equaliser is flat (WSJT-X's default
 * when it has not been trained), so its correction is 1 and is left out. */
void msk_analytic(msk144_ctx_t* ctx, const float* d, int npts, cpx* c) {
    const int nfft = MSK_NFFT1, nh = MSK_NFFT1 / 2;
    const float fac = 2.0f / nfft;
    for (int i = 0; i < nfft; ++i) c[i] = cx(i < npts ? fac * d[i] : 0.0f, 0.0f);
    kiss_fft(ctx->fwd8192, c, c);
    for (int i = 0; i <= nh; ++i) c[i] = cx_scale(c[i], ctx->h[i]);
    c[0] = cx_scale(c[0], 0.5f);
    for (int i = nh + 1; i < nfft; ++i) c[i] = cx(0.0f, 0.0f);
    kiss_fft(ctx->inv8192, c, c);
}

/* tweak1.f90: shift by f0 Hz. Single-precision step, double accumulator,
 * as upstream. */
static void tweak1(const cpx* ca, int jz, float f0, cpx* cb) {
    const double twopi = 8.0 * atan(1.0);
    float dphi = (float)(twopi * f0 / 12000.0);
    double ws_r = (double)cosf(dphi), ws_i = (double)sinf(dphi);
    double w_r = 1.0, w_i = 0.0;
    for (int i = 0; i < jz; ++i) {
        double nr = w_r * ws_r - w_i * ws_i;
        double ni = w_r * ws_i + w_i * ws_r;
        w_r = nr; w_i = ni;
        cpx w4 = cx((float)w_r, (float)w_i);
        cb[i] = cx_mul(w4, ca[i]);
    }
}

/* msk144_freq_search.f90 / msk40_freq_search.f90 */
static void freq_search(msk144_ctx_t* ctx, int nspm, const cpx* cdat, float fc, int if1, int if2,
                        float delf, int nframes, const int* navmask, cpx* cdat2,
                        float* xmax, float* bestf, cpx* cs, float* xccs) {
    const int is144 = (nspm == MSK144_NSPM);
    const cpx* cb = is144 ? ctx->cb144 : ctx->cb40;
    int navg = 0;
    for (int i = 0; i < nframes; ++i) navg += navmask[i];
    const int n = nframes * nspm;
    const float fac = 1.0f / ((is144 ? 48.0f : 24.0f) * sqrtf((float)navg));
    cpx c[MSK144_NSPM];
    float xcc[MSK144_NSPM];

    for (int ifr = if1; ifr <= if2; ++ifr) {
        float ferr = ifr * delf;
        tweak1(cdat, n, -(fc + ferr), cdat2);
        for (int k = 0; k < nspm; ++k) c[k] = cx(0.0f, 0.0f);
        for (int i = 0; i < nframes; ++i) {
            if (navmask[i] != 1) continue;
            const cpx* f = cdat2 + i * nspm;
            for (int k = 0; k < nspm; ++k) c[k] = cx_add(c[k], f[k]);
        }
        /* ct2 = c repeated twice, so the 42-sample window never wraps; for
         * MSK144 the two sync words (336 samples apart) are added first. */
        cpx a2[2 * MSK144_NSPM];
        for (int k = 0; k < nspm; ++k) {
            cpx a = c[k];
            if (is144) a = cx_add(a, c[(k + 336) % nspm]);
            a2[k] = a2[nspm + k] = cx_conj(a);
        }
        float xb2 = 0.0f;
        for (int ish = 0; ish < nspm; ++ish) {
            /* dot_product(a, b) = sum(conjg(a) * b) */
            const cpx* a = a2 + ish;
            float sr = 0.0f, si = 0.0f;
            for (int k = 0; k < 42; ++k) {
                sr += a[k].r * cb[k].r - a[k].i * cb[k].i;
                si += a[k].r * cb[k].i + a[k].i * cb[k].r;
            }
            xcc[ish] = sr * sr + si * si;      /* squared: same ordering, one sqrt below */
            if (xcc[ish] > xb2) xb2 = xcc[ish];
        }
        float xb = sqrtf(xb2);
        xb *= fac;
        if (xb > *xmax) {
            *xmax = xb;
            *bestf = ferr;
            memcpy(cs, c, sizeof(cpx) * nspm);
            for (int k = 0; k < nspm; ++k) xccs[k] = sqrtf(xcc[k]);
        }
    }
}

/* msk144sync.f90 / msk40sync.f90. npklocs are 1-based as upstream. */
int msk_sync(msk144_ctx_t* ctx, int nspm, const cpx* cdat, int nframes, int ntol, float delf,
             const int* navmask, int npeaks, float fc, float* fest, int* npklocs, cpx* c) {
    const int nlim = f_nint((float)ntol / delf);
    cpx* cdat2 = (cpx*)malloc(sizeof(cpx) * (size_t)(nframes * nspm));
    float xccs[MSK144_NSPM];
    float xmax = 0.0f, bf = 0.0f;
    memset(c, 0, sizeof(cpx) * nspm);
    memset(xccs, 0, sizeof(xccs));
    if (!cdat2) return 0;
    freq_search(ctx, nspm, cdat, fc, -nlim, nlim, delf, nframes, navmask, cdat2, &xmax, &bf, c, xccs);
    free(cdat2);
    *fest = fc + bf;

    /* Upstream passes xccs(1,id) of an xccs(0:NSPM-1,8) array to the
     * frequency search, so the correlation it keeps sits one sample later
     * than computed: xcc(k) is the correlation at shift k-1 and xcc(0) is
     * never written (zero here). Every frame start WSJT-X tries follows
     * from that, so we keep it (the WSJT-X oracle in CI caught it on
     * 181211_120800.wav: the single-frame try fails there, 1453 Hz). */
    for (int k = nspm - 1; k > 0; --k) xccs[k] = xccs[k - 1];
    xccs[0] = 0.0f;

    for (int ipk = 0; ipk < npeaks; ++ipk) {
        int p = 0;                       /* maxloc: first maximum */
        for (int k = 1; k < nspm; ++k) if (xccs[k] > xccs[p]) p = k;
        int ic2 = p + 1;                 /* maxloc on a 0-based array is 1-based */
        npklocs[ipk] = ic2;
        /* upstream zeros xcc(max(0,ic2-7):min(NSPM-1,ic2+7)) with ic2 1-based */
        int lo = ic2 - 7 < 0 ? 0 : ic2 - 7;
        int hi = ic2 + 7 > nspm - 1 ? nspm - 1 : ic2 + 7;
        for (int k = lo; k <= hi; ++k) xccs[k] = 0.0f;
    }
    return xmax >= 1.3f ? 1 : 0;
}

/* Fortran indexx + pick: the value at 1-based rank r of ascending order */
static int cmp_float(const void* a, const void* b) {
    float x = *(const float*)a, y = *(const float*)b;
    return (x > y) - (x < y);
}

#define SPD_MAXCAND 5
#define SPD_MAXSTEPS 150

/* msk144spd.f90 / msk40spd.f90: find pings by the squared-signal spectrum
 * (the MSK carrier shows as lines at 2000 and 4000 Hz), then sync and decode
 * up to five candidates with 1-, 2- and 3-frame coherent averages. */
int msk_spd(msk144_ctx_t* ctx, int is40, const cpx* cbig, int n, int ntol, float fc,
            const char* mycall, const char* hiscall, char* msg, float* fret, float* tret, int* navg) {
    static const int navpatterns[6][3] = { {0,1,0}, {1,0,0}, {0,0,1}, {1,1,0}, {0,1,1}, {1,1,1} };
    const int nspm = is40 ? MSK40_NSPM : MSK144_NSPM;
    const int step = is40 ? 60 : 216;
    const float thr1 = is40 ? 3.5f : 3.0f;
    const int ntol0 = is40 ? 29 : 8;
    const float deltaf = is40 ? 7.2f : 2.0f;
    const double fs = 12000.0;
    const double df = fs / nspm;
    kiss_fft_cfg cfg = is40 ? ctx->fwd240 : ctx->fwd864;

    float detmet[SPD_MAXSTEPS + 1], detmet2[SPD_MAXSTEPS + 1], detfer[SPD_MAXSTEPS + 1];
    float tonespec[MSK144_NSPM];
    cpx ctmp[MSK144_NSPM];
    int nstart[SPD_MAXCAND];
    float ferrs[SPD_MAXCAND], snrs[SPD_MAXCAND];

    msg[0] = '\0';
    int nstep = (n - nspm) / step;
    if (nstep > SPD_MAXSTEPS) nstep = SPD_MAXSTEPS;
    if (nstep < 4) return 0;
    for (int i = 0; i <= SPD_MAXSTEPS; ++i) { detmet[i] = 0.0f; detmet2[i] = 0.0f; detfer[i] = -999.99f; }

    const int nfhi = (int)(2 * (fc + 500));      /* integer assignment truncates */
    const int nflo = (int)(2 * (fc - 500));
    const int ihlo = f_nint((nfhi - 2 * ntol) / df) + 1;
    const int ihhi = f_nint((nfhi + 2 * ntol) / df) + 1;
    const int illo = f_nint((nflo - 2 * ntol) / df) + 1;
    const int ilhi = f_nint((nflo + 2 * ntol) / df) + 1;
    const int i2000 = f_nint(nflo / df) + 1;
    const int i4000 = f_nint(nfhi / df) + 1;
    if (illo < 2 || ihhi > nspm - 1) return 0;

    for (int istp = 1; istp <= nstep; ++istp) {
        const int ns = step * (istp - 1);         /* 0-based start */
        if (ns + nspm > n) break;
        for (int k = 0; k < nspm; ++k) ctmp[k] = cx_mul(cbig[ns + k], cbig[ns + k]);
        for (int k = 0; k < 12; ++k) {
            ctmp[k] = cx_scale(ctmp[k], ctx->rcw[k]);
            ctmp[nspm - 12 + k] = cx_scale(ctmp[nspm - 12 + k], ctx->rcw[11 - k]);
        }
        kiss_fft(cfg, ctmp, ctmp);
        for (int k = 0; k < nspm; ++k) tonespec[k] = cx_abs2(ctmp[k]);

        /* high tone window, 1-based ihlo..ihhi */
        int ph = ihlo - 1; float sh = 0.0f;
        for (int k = ihlo - 1; k <= ihhi - 1; ++k) { if (tonespec[k] > tonespec[ph]) ph = k; sh += tonespec[k]; }
        cpx num = cx_sub(ctmp[ph - 1], ctmp[ph + 1]);
        cpx den = cx_sub(cx_sub(cx_scale(ctmp[ph], 2.0f), ctmp[ph - 1]), ctmp[ph + 1]);
        float deltah = -cx_div(num, den).r;
        float ah = tonespec[ph];
        float ahavp = (sh - ah) / (ihhi - ihlo + 1);
        float trath = ah / (ahavp + 0.01f);

        int pl = illo - 1; float sl = 0.0f;
        for (int k = illo - 1; k <= ilhi - 1; ++k) { if (tonespec[k] > tonespec[pl]) pl = k; sl += tonespec[k]; }
        num = cx_sub(ctmp[pl - 1], ctmp[pl + 1]);
        den = cx_sub(cx_sub(cx_scale(ctmp[pl], 2.0f), ctmp[pl - 1]), ctmp[pl + 1]);
        float deltal = -cx_div(num, den).r;
        float al = tonespec[pl];
        float alavp = (sl - al) / (ilhi - illo + 1);
        float tratl = al / (alavp + 0.01f);

        float ferrh = (float)(((ph + 1) + deltah - i4000) * df / 2.0);
        float ferrl = (float)(((pl + 1) + deltal - i2000) * df / 2.0);
        detfer[istp] = ah >= al ? ferrh : ferrl;
        detmet[istp] = ah > al ? ah : al;
        detmet2[istp] = trath > tratl ? trath : tratl;
    }

    /* noise floor: the value at rank nstep/4 of ascending order */
    {
        float sorted[SPD_MAXSTEPS];
        memcpy(sorted, &detmet[1], sizeof(float) * nstep);
        qsort(sorted, (size_t)nstep, sizeof(float), cmp_float);
        float xmed = sorted[nstep / 4 - 1];
        if (xmed <= 0.0f) return 0;
        for (int i = 1; i <= nstep; ++i) detmet[i] /= xmed;
    }

    int ndet = 0;
    for (int ip = 0; ip < SPD_MAXCAND; ++ip) {
        int il = 1;
        for (int i = 2; i <= nstep; ++i) if (detmet[i] > detmet[il]) il = i;
        if (detmet[il] < thr1) break;
        if (fabsf(detfer[il]) <= ntol) {
            nstart[ndet] = 1 + (il - 1) * step + 1;   /* 1-based, as upstream */
            ferrs[ndet] = detfer[il];
            snrs[ndet] = 12.0f * log10f(detmet[il]) / 2 - 9.0f;
            ndet++;
        }
        detmet[il] = 0.0f;
    }
    if (ndet < 3) {
        const int ntry = SPD_MAXCAND - ndet;
        for (int ip = 0; ip < ntry; ++ip) {
            int il = 1;
            for (int i = 2; i <= nstep; ++i) if (detmet2[i] > detmet2[il]) il = i;
            if (detmet2[il] < 12.0f) break;
            if (fabsf(detfer[il]) <= ntol) {
                nstart[ndet] = 1 + (il - 1) * step + 1;
                ferrs[ndet] = detfer[il];
                snrs[ndet] = 12.0f * log10f(detmet2[il]) / 2 - 9.0f;
                ndet++;
            }
            detmet2[il] = 0.0f;
        }
    }

    cpx cdat[3 * MSK144_NSPM];
    cpx c[MSK144_NSPM], ct[MSK144_NSPM];
    int npkloc[2];
    for (int icand = 0; icand < ndet; ++icand) {
        int ib = nstart[icand] - nspm; if (ib < 1) ib = 1;
        int ie = ib - 1 + 3 * nspm;
        if (ie > n) { ie = n; ib = ie - 3 * nspm + 1; }
        memcpy(cdat, cbig + (ib - 1), sizeof(cpx) * 3 * nspm);
        const float fo = fc + ferrs[icand];
        for (int iav = 0; iav < 6; ++iav) {
            float fest;
            if (!msk_sync(ctx, nspm, cdat, 3, ntol0, deltaf, navpatterns[iav], 2, fo, &fest, npkloc, c))
                continue;
            for (int ipk = 0; ipk < 2; ++ipk) {
                for (int is = 1; is <= 3; ++is) {
                    int ic0 = npkloc[ipk];
                    if (is == 2) ic0 = ic0 - 1 < 1 ? 1 : ic0 - 1;
                    if (is == 3) ic0 = ic0 + 1 > nspm ? nspm : ic0 + 1;
                    for (int k = 0; k < nspm; ++k) ct[k] = c[(k + ic0 - 1) % nspm];  /* cshift */
                    int ok = is40 ? msk_decodeframe40(ctx, ct, mycall, hiscall, snrs[icand], msg)
                                  : msk_decodeframe144(ctx, ct, msg);
                    if (ok > 0) {
                        *tret = (float)((nstart[icand] + nspm / 2) / fs);
                        *fret = fest;
                        *navg = navpatterns[iav][0] + navpatterns[iav][1] + navpatterns[iav][2];
                        return ok;
                    }
                }
            }
        }
    }
    msg[0] = '\0';
    return 0;
}
