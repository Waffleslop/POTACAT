/*
 * MSK144 internals. Adapted from WSJT-X 3.0.2 (see msk144.h for the files
 * and authors). GPLv3.
 *
 * Index convention: the Fortran is 1-based; these C ports are 0-based, and
 * every place where upstream mixes the two (maxloc on a 0-based array, the
 * 1-based nstart) says so where it happens.
 */
#ifndef POTACAT_MSK144_INTERNAL_H
#define POTACAT_MSK144_INTERNAL_H

#include <math.h>
#include "msk144.h"
#include "fft/kiss_fft.h"
#include "ft8/message.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#if defined(_MSC_VER)
#define MSK_TLS __declspec(thread)
#elif defined(__EMSCRIPTEN__)
#define MSK_TLS
#else
#define MSK_TLS _Thread_local
#endif

typedef kiss_fft_cpx cpx;

#define MSK40_NSPM 240
#define MSK_NFFT1  8192
#define MSK_HASH_SLOTS 128

typedef struct {
    char call[12];
    unsigned int n22;
    unsigned int age;
} msk_hash_entry_t;

struct msk144_ctx {
    /* FFT plans */
    kiss_fft_cfg fwd8192, inv8192, fwd864, fwd240;
    float h[MSK_NFFT1 / 2 + 1];        /* analytic() band-pass, 300-2700 Hz */
    cpx cb144[42], cb40[42];           /* sync-word waveforms */
    float pp[12];                      /* half-sine pulse */
    float rcw[12];                     /* raised-cosine edge window */

    /* mskrtd SAVE state */
    int first;
    float tsec0;
    int nutc00;
    float pnoise;
    char msglast[MSK144_MSGLEN];
    int nsnrlast;
    char mycall13[13], dxcall13[13];

    /* msk40decodeframe SAVE state */
    char mycall0[13], hiscall0[13];
    int ihash;

    /* hashed-call memory for ft8_lib unpack/pack */
    msk_hash_entry_t hash[MSK_HASH_SLOTS];
    unsigned int hash_epoch;

    /* scratch */
    cpx cdat[MSK_NFFT1];
};

/* complex helpers */
static inline cpx cx(float r, float i) { cpx z; z.r = r; z.i = i; return z; }
static inline cpx cx_add(cpx a, cpx b) { return cx(a.r + b.r, a.i + b.i); }
static inline cpx cx_sub(cpx a, cpx b) { return cx(a.r - b.r, a.i - b.i); }
static inline cpx cx_mul(cpx a, cpx b) { return cx(a.r * b.r - a.i * b.i, a.r * b.i + a.i * b.r); }
static inline cpx cx_conj(cpx a) { return cx(a.r, -a.i); }
static inline cpx cx_scale(cpx a, float s) { return cx(a.r * s, a.i * s); }
static inline float cx_abs2(cpx a) { return a.r * a.r + a.i * a.i; }
static inline cpx cx_div(cpx a, cpx b) {
    float d = b.r * b.r + b.i * b.i;
    if (d == 0.0f) return cx(0.0f, 0.0f);
    return cx((a.r * b.r + a.i * b.i) / d, (a.i * b.r - a.r * b.i) / d);
}

/* Fortran nint: round half away from zero */
static inline int f_nint(double x) { return (int)(x < 0 ? -floor(-x + 0.5) : floor(x + 0.5)); }

/* ft8_lib hash interface bound to the context in use on this thread */
extern MSK_TLS msk144_ctx_t* msk_current_ctx;
extern ftx_callsign_hash_interface_t msk_hash_if;

/* msk144_dsp.c */
void msk_analytic(msk144_ctx_t* ctx, const float* d, int npts, cpx* c);
int msk_sync(msk144_ctx_t* ctx, int nspm, const cpx* cdat, int nframes, int ntol, float delf,
             const int* navmask, int npeaks, float fc, float* fest, int* npklocs, cpx* c);
int msk_spd(msk144_ctx_t* ctx, int is40, const cpx* cbig, int n, int ntol, float fc,
            const char* mycall, const char* hiscall, char* msg, float* fret, float* tret, int* navg);

/* msk144_frame.c */
int msk_decodeframe144(msk144_ctx_t* ctx, cpx* c, char* msg);
int msk_decodeframe40(msk144_ctx_t* ctx, cpx* c, const char* mycall, const char* hiscall,
                      float xsnr, char* msg);
void msk_init_tables(msk144_ctx_t* ctx);
void msk_fmtmsg(char* s);
int msk_nhash37(const char* s);
int msk_bpdecode40(const float llr[32], int maxit, unsigned char decoded[16]);
void msk_encode_msk40(const unsigned char message[16], unsigned char codeword[32]);

#endif
