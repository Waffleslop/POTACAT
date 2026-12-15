/*
 * MSK144 frame demodulation and FEC: 144-bit frames with the (128,90) LDPC
 * code and CRC-13, and 40-bit Sh frames with the (32,16) code.
 *
 * Adapted from WSJT-X 3.0.2 lib/msk144decodeframe.f90, bpdecode128_90.f90,
 * encode_128_90.f90, chkcrc13a.f90, crc13.cpp, platanh.f90,
 * msk40decodeframe.f90, bpdecode40.f90, encode_msk40.f90, fmtmsg.f90 and
 * hash.f90 (K1JT, K9AN and the WSJT Development Group). GPLv3.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include "msk144_internal.h"
#include "msk144_ldpc_tables.h"
#include "nhash.h"

static const int S8[8]  = { 0, 1, 1, 1, 0, 0, 1, 0 };   /* MSK144 sync word */
static const int S8R[8] = { 1, 0, 1, 1, 0, 0, 0, 1 };   /* Sh sync word, reversed */

static void make_sync(const float* pp, const int* s01, cpx* cb) {
    int s[8];
    float cbi[42], cbq[42];
    for (int i = 0; i < 8; ++i) s[i] = 2 * s01[i] - 1;
    for (int k = 0; k < 6; ++k)  cbq[k] = pp[6 + k] * s[0];
    for (int k = 0; k < 12; ++k) cbq[6 + k] = pp[k] * s[2];
    for (int k = 0; k < 12; ++k) cbq[18 + k] = pp[k] * s[4];
    for (int k = 0; k < 12; ++k) cbq[30 + k] = pp[k] * s[6];
    for (int k = 0; k < 12; ++k) cbi[k] = pp[k] * s[1];
    for (int k = 0; k < 12; ++k) cbi[12 + k] = pp[k] * s[3];
    for (int k = 0; k < 12; ++k) cbi[24 + k] = pp[k] * s[5];
    for (int k = 0; k < 6; ++k)  cbi[36 + k] = pp[k] * s[7];
    for (int k = 0; k < 42; ++k) cb[k] = cx(cbi[k], cbq[k]);
}

void msk_init_tables(msk144_ctx_t* ctx) {
    const float pi = 4.0f * atanf(1.0f);
    for (int i = 0; i < 12; ++i) {
        float angle = i * pi / 12.0f;
        ctx->pp[i] = sinf(angle);
        ctx->rcw[i] = (1 - cosf(angle)) / 2;
    }
    make_sync(ctx->pp, S8, ctx->cb144);
    make_sync(ctx->pp, S8R, ctx->cb40);

    /* analytic.f90 band-pass: raised cosine, beta 0.1, around 1500 Hz */
    const float df = 12000.0f / MSK_NFFT1, t = 1.0f / 2000.0f, beta = 0.1f;
    for (int i = 0; i <= MSK_NFFT1 / 2; ++i) {
        float f = i * df - 1500.0f, af = fabsf(f);
        float h = 1.0f;
        if (af > (1 - beta) / (2 * t) && af <= (1 + beta) / (2 * t))
            h = 0.5f * (1 + cosf((pi * t / beta) * (af - (1 - beta) / (2 * t))));
        else if (af > (1 + beta) / (2 * t))
            h = 0.0f;
        ctx->h[i] = h;
    }
}

/* boost::augmented_crc<13, 0x15D7> over 12 bytes (77 message bits, zero
 * padded): polynomial division of the whole bit string. */
unsigned short msk144_crc13(const unsigned char* bytes12) {
    unsigned int rem = 0;
    for (int i = 0; i < 12; ++i) {
        for (int b = 7; b >= 0; --b) {
            unsigned int top = (rem >> 12) & 1u;
            rem = ((rem << 1) | ((bytes12[i] >> b) & 1u)) & 0x1FFFu;
            if (top) rem ^= 0x15D7u;
        }
    }
    return (unsigned short)rem;
}

static unsigned short crc13_of_bits(const unsigned char* bits77) {
    unsigned char bytes[12] = { 0 };
    for (int k = 0; k < 77; ++k) if (bits77[k]) bytes[k / 8] |= (unsigned char)(0x80u >> (k % 8));
    return msk144_crc13(bytes);
}

/* encode_128_90.f90 */
void msk144_encode_128_90(const unsigned char msg77[77], unsigned char codeword[128]) {
    unsigned char m[90];
    memcpy(m, msg77, 77);
    unsigned short crc = crc13_of_bits(msg77);
    for (int k = 0; k < 13; ++k) m[77 + k] = (unsigned char)((crc >> (12 - k)) & 1u);
    for (int i = 0; i < 38; ++i) {
        int nsum = 0;
        for (int j = 0; j < 90; ++j) {
            char hc = MSK144_GEN[i][j / 4];
            int v = isdigit((unsigned char)hc) ? hc - '0' : (tolower((unsigned char)hc) - 'a' + 10);
            int bit = (v >> (3 - (j % 4))) & 1;
            nsum += m[j] * bit;
        }
        codeword[90 + i] = (unsigned char)(nsum % 2);
    }
    memcpy(codeword, m, 90);
}

/* platanh.f90: piecewise-linear atanh */
static float platanh(float x) {
    float isign = 1.0f, z = x;
    if (x < 0) { isign = -1.0f; z = fabsf(x); }
    if (z <= 0.664f) return x / 0.83f;
    if (z <= 0.9217f) return isign * (z - 0.4064f) / 0.322f;
    if (z <= 0.9951f) return isign * (z - 0.8378f) / 0.0524f;
    if (z <= 0.9998f) return isign * (z - 0.9914f) / 0.0012f;
    return isign * 7.0f;
}

/* bpdecode128_90.f90 (no a-priori mask: receive never uses one here).
 * Returns 1 with msg77 and nharderror on a CRC-valid codeword. */
int msk144_bpdecode128_90(const float llr[128], int maxit, unsigned char msg77[77], int* nharderror) {
    enum { N = 128, K = 90, M = 38 };
    float tov[N][3], toc[M][11], tanhtoc[M][11], zn[N];
    unsigned char cw[N];
    memset(tov, 0, sizeof(tov));
    memset(toc, 0, sizeof(toc));
    for (int j = 0; j < M; ++j)
        for (int i = 0; i < MSK144_NRW[j]; ++i) toc[j][i] = llr[MSK144_NM[j][i] - 1];

    int ncnt = 0, nclast = 0;
    *nharderror = -1;
    for (int iter = 0; iter <= maxit; ++iter) {
        for (int i = 0; i < N; ++i) {
            zn[i] = llr[i] + tov[i][0] + tov[i][1] + tov[i][2];
            cw[i] = zn[i] > 0.0f ? 1 : 0;
        }
        int ncheck = 0;
        for (int i = 0; i < M; ++i) {
            int s = 0;
            for (int k = 0; k < MSK144_NRW[i]; ++k) s += cw[MSK144_NM[i][k] - 1];
            if (s % 2) ncheck++;
        }
        if (ncheck == 0) {
            unsigned short rx = 0;
            for (int k = 0; k < 13; ++k) rx = (unsigned short)((rx << 1) | cw[77 + k]);
            if (crc13_of_bits(cw) == rx) {
                memcpy(msg77, cw, 77);
                int nh = 0;
                for (int i = 0; i < N; ++i) if ((2 * cw[i] - 1) * llr[i] < 0.0f) nh++;
                *nharderror = nh;
                return 1;
            }
        }
        if (iter > 0) {
            int nd = ncheck - nclast;
            if (nd < 0) ncnt = 0; else ncnt++;
            if (ncnt >= 3 && iter >= 5 && ncheck > 10) return 0;
        }
        nclast = ncheck;

        for (int j = 0; j < M; ++j) {
            for (int i = 0; i < MSK144_NRW[j]; ++i) {
                int ibj = MSK144_NM[j][i] - 1;
                toc[j][i] = zn[ibj];
                for (int kk = 0; kk < 3; ++kk)
                    if (MSK144_MN[ibj][kk] - 1 == j) toc[j][i] -= tov[ibj][kk];
            }
        }
        for (int i = 0; i < M; ++i)
            for (int k = 0; k < 11; ++k) tanhtoc[i][k] = tanhf(-toc[i][k] / 2);
        for (int j = 0; j < N; ++j) {
            for (int i = 0; i < 3; ++i) {
                int ichk = MSK144_MN[j][i] - 1;
                float tmn = 1.0f;
                for (int k = 0; k < MSK144_NRW[ichk]; ++k)
                    if (MSK144_NM[ichk][k] - 1 != j) tmn *= tanhtoc[ichk][k];
                tov[j][i] = 2 * platanh(-tmn);
            }
        }
    }
    return 0;
}

/* Apply the carrier phase, then matched-filter the half-sine pulses into
 * soft bits (I and Q alternate, offset by half a symbol). */
static void soft_bits(const float* pp, cpx* c, int nspm, int nbits, float* sb) {
    sb[0] = 0.0f;
    for (int k = 0; k < 6; ++k) sb[0] += c[k].i * pp[6 + k];
    for (int k = 0; k < 6; ++k) sb[0] += c[nspm - 6 + k].i * pp[k];
    sb[1] = 0.0f;
    for (int k = 0; k < 12; ++k) sb[1] += c[k].r * pp[k];
    for (int i = 2; i <= nbits / 2; ++i) {
        float a = 0.0f, b = 0.0f;
        for (int k = 0; k < 12; ++k) {
            a += c[(i - 1) * 12 - 6 + k].i * pp[k];
            b += c[(i - 1) * 12 + k].r * pp[k];
        }
        sb[2 * i - 2] = a;
        sb[2 * i - 1] = b;
    }
}

static void normalize(float* sb, int n) {
    float sav = 0.0f, s2av = 0.0f;
    for (int i = 0; i < n; ++i) { sav += sb[i]; s2av += sb[i] * sb[i]; }
    sav /= n; s2av /= n;
    float ssig = sqrtf(s2av - sav * sav);
    if (!(ssig > 0.0f)) ssig = 1.0f;
    for (int i = 0; i < n; ++i) sb[i] /= ssig;
}

static int unpack77(const unsigned char* bits77, char* out) {
    ftx_message_t m;
    ftx_message_init(&m);
    memset(m.payload, 0, sizeof(m.payload));
    for (int k = 0; k < 77; ++k) if (bits77[k]) m.payload[k / 8] |= (unsigned char)(0x80u >> (k % 8));
    char text[FTX_MAX_MESSAGE_LENGTH];
    ftx_message_offsets_t offsets;
    if (ftx_message_decode(&m, &msk_hash_if, text, &offsets) != FTX_MESSAGE_RC_OK) return 0;
    text[FTX_MAX_MESSAGE_LENGTH - 1] = '\0';
    strncpy(out, text, MSK144_MSGLEN - 1);
    out[MSK144_MSGLEN - 1] = '\0';
    size_t L = strlen(out);
    while (L > 0 && out[L - 1] == ' ') out[--L] = '\0';
    return L > 0;
}

/* msk144decodeframe.f90 */
int msk_decodeframe144(msk144_ctx_t* ctx, cpx* c, char* msg) {
    const int nspm = MSK144_NSPM;
    msg[0] = '\0';
    cpx cca = cx(0, 0), ccb = cx(0, 0);
    for (int k = 0; k < 42; ++k) {
        cca = cx_add(cca, cx_mul(c[k], cx_conj(ctx->cb144[k])));
        ccb = cx_add(ccb, cx_mul(c[336 + k], cx_conj(ctx->cb144[k])));
    }
    cpx s = cx_add(cca, ccb);
    float phase0 = atan2f(s.i, s.r);
    cpx cfac = cx(cosf(phase0), sinf(phase0));
    for (int k = 0; k < nspm; ++k) c[k] = cx_mul(c[k], cx_conj(cfac));

    float sb[144];
    soft_bits(ctx->pp, c, nspm, 144, sb);

    int bad1 = 0, bad2 = 0;
    for (int i = 0; i < 8; ++i) {
        int h1 = sb[i] >= 0.0f ? 1 : 0, h2 = sb[56 + i] >= 0.0f ? 1 : 0;
        bad1 += (2 * h1 - 1) * (2 * S8[i] - 1);
        bad2 += (2 * h2 - 1) * (2 * S8[i] - 1);
    }
    int nbadsync = (8 - bad1) / 2 + (8 - bad2) / 2;
    if (nbadsync > 4) return 0;

    normalize(sb, 144);
    const float sigma = 0.60f;
    float llr[128];
    for (int i = 0; i < 48; ++i) llr[i] = sb[8 + i];
    for (int i = 0; i < 80; ++i) llr[48 + i] = sb[64 + i];
    for (int i = 0; i < 128; ++i) llr[i] = 2.0f * llr[i] / (sigma * sigma);

    unsigned char d77[77];
    int nhard = -1;
    if (!msk144_bpdecode128_90(llr, 10, d77, &nhard)) return 0;
    if (nhard < 0 || nhard >= 18) return 0;
    int n3 = (d77[71] << 2) | (d77[72] << 1) | d77[73];
    int i3 = (d77[74] << 2) | (d77[75] << 1) | d77[76];
    if ((i3 == 0 && (n3 == 1 || n3 == 3 || n3 == 4 || n3 > 5)) || i3 == 3 || i3 > 5) return 0;
    return unpack77(d77, msg);
}

/* fmtmsg.f90: upper case, collapse runs of blanks */
void msk_fmtmsg(char* s) {
    char* w = s;
    int prev_blank = 0;
    for (char* r = s; *r; ++r) {
        char ch = (char)toupper((unsigned char)*r);
        if (ch == ' ') { if (prev_blank) continue; prev_blank = 1; }
        else prev_blank = 0;
        *w++ = ch;
    }
    *w = '\0';
}

/* hash.f90 on a 37-character blank-padded field: nhash(..., 146) & 32767 */
int msk_nhash37(const char* s) {
    char buf[40];
    memset(buf, ' ', 37);
    buf[37] = buf[38] = buf[39] = '\0';
    size_t L = strlen(s);
    if (L > 37) L = 37;
    memcpy(buf, s, L);
    return (int)(nhash(buf, 37, 146) & 32767u);
}

int msk144_sh_hash(const char* call1, const char* call2) {
    char m[40];
    snprintf(m, sizeof(m), "%s %s", call1 ? call1 : "", call2 ? call2 : "");
    msk_fmtmsg(m);
    return msk_nhash37(m) & 4095;
}

/* encode_msk40.f90 */
static const unsigned short G40[16] = { 0x4428, 0x5a6b, 0x1b04, 0x2c12, 0x60c4, 0x1071, 0xbe6a, 0x36dd,
                                        0xc580, 0xad9a, 0xeca2, 0x7843, 0x332e, 0xa685, 0x5906, 0x1efe };
static const unsigned char COLORDER40[32] = { 4, 1, 2, 3, 0, 8, 6, 10, 13, 28, 20, 23, 17, 15, 27, 25,
                                              16, 12, 18, 19, 7, 21, 22, 11, 24, 5, 26, 14, 9, 29, 30, 31 };

void msk_encode_msk40(const unsigned char message[16], unsigned char codeword[32]) {
    unsigned char itmp[32];
    for (int i = 0; i < 16; ++i) {
        int nsum = 0;
        for (int j = 0; j < 16; ++j) nsum += message[j] * ((G40[i] >> (15 - j)) & 1);
        itmp[i] = (unsigned char)(nsum % 2);
    }
    for (int i = 0; i < 16; ++i) itmp[16 + i] = message[i];
    for (int k = 0; k < 32; ++k) codeword[COLORDER40[k]] = itmp[k];
}

/* bpdecode40.f90 */
static const unsigned char MN40[32][3] = {
    {1,6,13},{2,3,14},{4,8,15},{5,11,12},{7,10,16},{6,9,15},{1,11,16},{2,4,5},
    {3,7,9},{8,10,12},{8,13,14},{1,4,12},{2,6,10},{3,11,15},{5,9,14},{7,13,15},
    {12,14,16},{1,2,8},{3,5,6},{4,9,11},{1,7,14},{5,10,13},{3,4,16},{2,15,16},
    {6,7,12},{7,8,11},{1,9,10},{2,11,13},{3,12,13},{4,6,14},{1,5,15},{8,9,16} };
static const unsigned char NM40[16][7] = {
    {1,7,12,18,21,27,31},{2,8,13,18,24,28,0},{2,9,14,19,23,29,0},{3,8,12,20,23,30,0},
    {4,8,15,19,22,31,0},{1,6,13,19,25,30,0},{5,9,16,21,25,26,0},{3,10,11,18,26,32,0},
    {6,9,15,20,27,32,0},{5,10,13,22,27,0,0},{4,7,14,20,26,28,0},{4,10,12,17,25,29,0},
    {1,11,16,22,28,29,0},{2,11,15,17,21,30,0},{3,6,14,16,24,31,0},{5,7,17,23,24,32,0} };
static const unsigned char NRW40[16] = { 7,6,6,6,6,6,6,6,6,5,6,6,6,6,6,6 };

int msk_bpdecode40(const float llr[32], int maxit, unsigned char decoded[16]) {
    enum { N = 32, K = 16, M = 16 };
    float tov[N][3], toc[M][7], tanhtoc[M][7], zn[N];
    unsigned char cw[N];
    memset(tov, 0, sizeof(tov));
    memset(toc, 0, sizeof(toc));
    for (int j = 0; j < M; ++j)
        for (int i = 0; i < NRW40[j]; ++i) toc[j][i] = llr[NM40[j][i] - 1];
    for (int iter = 0; iter <= maxit; ++iter) {
        for (int i = 0; i < N; ++i) {
            zn[i] = llr[i] + tov[i][0] + tov[i][1] + tov[i][2];
            cw[i] = zn[i] > 0.0f ? 1 : 0;
        }
        int ncheck = 0;
        for (int i = 0; i < M; ++i) {
            int s = 0;
            for (int k = 0; k < NRW40[i]; ++k) s += cw[NM40[i][k] - 1];
            if (s % 2) ncheck++;
        }
        if (ncheck == 0) {
            unsigned char codeword[N];
            for (int k = 0; k < N; ++k) codeword[k] = cw[COLORDER40[k]];
            memcpy(decoded, codeword + M, K);
            return iter;
        }
        for (int j = 0; j < M; ++j) {
            for (int i = 0; i < NRW40[j]; ++i) {
                int ibj = NM40[j][i] - 1;
                toc[j][i] = zn[ibj];
                for (int kk = 0; kk < 3; ++kk)
                    if (MN40[ibj][kk] - 1 == j) toc[j][i] -= tov[ibj][kk];
            }
        }
        for (int i = 0; i < M; ++i)
            for (int k = 0; k < 7; ++k) tanhtoc[i][k] = tanhf(-toc[i][k] / 2);
        for (int j = 0; j < N; ++j) {
            for (int i = 0; i < 3; ++i) {
                int ichk = MN40[j][i] - 1;
                float tmn = 1.0f;
                for (int k = 0; k < NRW40[ichk]; ++k)
                    if (NM40[ichk][k] - 1 != j) tmn *= tanhtoc[ichk][k];
                tov[j][i] = 2 * platanh(-tmn);
            }
        }
    }
    return -1;
}

static const char* const RPT40[16] = { "-03", "+00", "+03", "+06", "+10", "+13", "+16",
                                       "R-03", "R+00", "R+03", "R+06", "R+10", "R+13", "R+16",
                                       "RRR", "73" };

static void trim_copy(char* dst, const char* src, size_t n) {
    while (*src == ' ') src++;
    strncpy(dst, src, n - 1);
    dst[n - 1] = '\0';
    size_t L = strlen(dst);
    while (L > 0 && dst[L - 1] == ' ') dst[--L] = '\0';
}

/* msk40decodeframe.f90 (SWL mode, which guesses calls from recent decodes,
 * is not ported: only Sh messages between mycall and hiscall decode). */
int msk_decodeframe40(msk144_ctx_t* ctx, cpx* c, const char* mycall, const char* hiscall,
                      float xsnr, char* msg) {
    const int nspm = MSK40_NSPM;
    char my[13], his[13];
    trim_copy(my, mycall ? mycall : "", sizeof(my));
    trim_copy(his, hiscall ? hiscall : "", sizeof(his));
    msg[0] = '\0';

    if (strcmp(my, ctx->mycall0) != 0 || strcmp(his, ctx->hiscall0) != 0) {
        if (his[0]) ctx->ihash = msk144_sh_hash(my, his);
        else ctx->ihash = 9999;   /* never matches a received hash */
        strcpy(ctx->mycall0, my);
        strcpy(ctx->hiscall0, his);
    }

    cpx cca = cx(0, 0);
    for (int k = 0; k < 42; ++k) cca = cx_add(cca, cx_mul(c[k], cx_conj(ctx->cb40[k])));
    float phase0 = atan2f(cca.i, cca.r);
    cpx cfac = cx(cosf(phase0), sinf(phase0));
    for (int k = 0; k < nspm; ++k) c[k] = cx_mul(c[k], cx_conj(cfac));

    float sb[40];
    soft_bits(ctx->pp, c, nspm, 40, sb);
    int hard[40];
    for (int i = 0; i < 40; ++i) hard[i] = sb[i] >= 0.0f ? 1 : 0;
    int acc = 0;
    for (int i = 0; i < 8; ++i) acc += (2 * hard[i] - 1) * (2 * S8R[i] - 1);
    if ((8 - acc) / 2 > 3) return 0;

    normalize(sb, 40);
    float sigma = 0.75f;
    if (xsnr < 0.0f) sigma = 0.75f - 0.11f * xsnr;
    float llr[32];
    for (int i = 0; i < 32; ++i) llr[i] = 2.0f * sb[8 + i] / (sigma * sigma);

    unsigned char decoded[16], cw[32];
    if (msk_bpdecode40(llr, 5, decoded) < 0) return 0;
    msk_encode_msk40(decoded, cw);
    int nhammd = 0;
    float cord = 0.0f;
    for (int i = 0; i < 32; ++i) {
        if (cw[i] != hard[i + 8]) { nhammd++; cord += fabsf(sb[i + 8]); }
    }
    int imsg = 0;
    for (int i = 1; i <= 16; ++i) imsg = (imsg << 1) + (decoded[16 - i] & 1);
    int nrxrpt = imsg & 15;
    int nrxhash = (imsg - nrxrpt) / 16;
    if (nhammd <= 4 && cord < 0.65f && nrxhash == ctx->ihash && nrxrpt >= 7) {
        snprintf(msg, MSK144_MSGLEN, "<%s %s> %s", my, his, RPT40[nrxrpt]);
        return 1;
    }
    return 0;
}
