/*
 * MSK144 encoder: text -> tone list.
 *
 * Adapted from WSJT-X 3.0.2 lib/genmsk_128_90.f90 and genmsk40.f90 (K1JT,
 * K9AN and the WSJT Development Group). GPLv3. Packing uses ft8_lib.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include "msk144_internal.h"

static const int S8[8]  = { 0, 1, 1, 1, 0, 0, 1, 0 };
static const int S8R[8] = { 1, 0, 1, 1, 0, 0, 0, 1 };
static const char* const RPT4[16] = { "-03 ", "+00 ", "+03 ", "+06 ", "+10 ", "+13 ", "+16 ",
                                      "R-03", "R+00", "R+03", "R+06", "R+10", "R+13", "R+16",
                                      "RRR ", "73  " };

/* tone pairs from the +/-1 bit sequence (genmsk_128_90.f90 / genmsk40.f90) */
static void bits_to_tones(const int* b, int nb, int* tones) {
    for (int i = 1; i <= nb / 2; ++i) {
        int t1 = (b[2 * i - 1] * b[2 * i - 2] + 1) / 2;
        int t2 = -(b[2 * i - 1] * b[(2 * i) % nb] - 1) / 2;
        tones[2 * i - 2] = -t1 + 1;
        tones[2 * i - 1] = -t2 + 1;
    }
}

/* genmsk40.f90: "<CALL1 CALL2> RPT". Returns 40 or -1. */
static int genmsk40(const char* message, int* tones, char* msgsent) {
    char msg[40];
    memset(msg, 0, sizeof(msg));
    strncpy(msg, message, 37);
    msk_fmtmsg(msg);
    const char* gt = strchr(msg, '>');
    if (!gt) return -1;
    int i1 = (int)(gt - msg) + 1;               /* 1-based, as upstream */
    if (i1 < 9) return -1;
    char crpt[5];
    memset(crpt, ' ', 4);
    crpt[4] = '\0';
    for (int k = 0; k < 4 && msg[i1 + 1 + k]; ++k) crpt[k] = msg[i1 + 1 + k];
    int irpt = -1;
    for (int i = 0; i < 16; ++i) if (strcmp(crpt, RPT4[i]) == 0) { irpt = i; break; }
    if (irpt < 0) return -1;

    char inner[40];
    int L = i1 - 2;                              /* msg(2:i1-1) */
    memcpy(inner, msg + 1, (size_t)L);
    inner[L] = '\0';
    int ihash = msk_nhash37(inner) & 4095;
    int ig = 16 * ihash + irpt;

    unsigned char m[16], cw[32];
    for (int i = 0; i < 16; ++i) m[i] = (unsigned char)((ig >> i) & 1);
    msk_encode_msk40(m, cw);
    int b[40];
    for (int i = 0; i < 8; ++i) b[i] = 2 * S8R[i] - 1;
    for (int i = 0; i < 32; ++i) b[8 + i] = 2 * cw[i] - 1;
    bits_to_tones(b, 40, tones);

    strncpy(msgsent, msg, MSK144_MSGLEN - 1);
    msgsent[MSK144_MSGLEN - 1] = '\0';
    size_t n = strlen(msgsent);
    while (n > 0 && msgsent[n - 1] == ' ') msgsent[--n] = '\0';
    return 40;
}

int msk144_encode(msk144_ctx_t* ctx, const char* message, int tones[MSK144_NTONES],
                  char msgsent[MSK144_MSGLEN]) {
    char text[64];
    if (!message || !tones || !msgsent) return -1;
    msgsent[0] = '\0';
    msk_current_ctx = ctx;
    while (*message == ' ') message++;
    strncpy(text, message, sizeof(text) - 1);
    text[sizeof(text) - 1] = '\0';
    size_t L = strlen(text);
    while (L > 0 && (text[L - 1] == ' ' || text[L - 1] == '\n' || text[L - 1] == '\r')) text[--L] = '\0';
    if (!L || L > 37) return -1;

    if (text[0] == '<') {
        const char* gt = strchr(text, '>');
        if (gt) {
            const char* sp = memchr(text, ' ', (size_t)(gt - text));
            if (sp) return genmsk40(text, tones, msgsent);
        }
    }

    for (char* p = text; *p; ++p) *p = (char)toupper((unsigned char)*p);
    ftx_message_t m;
    ftx_message_init(&m);
    if (ftx_message_encode(&m, &msk_hash_if, text) != FTX_MESSAGE_RC_OK) return -1;

    unsigned char bits77[77], cw[128];
    for (int k = 0; k < 77; ++k) bits77[k] = (unsigned char)((m.payload[k / 8] >> (7 - k % 8)) & 1u);

    char back[FTX_MAX_MESSAGE_LENGTH];
    ftx_message_offsets_t offsets;
    if (ftx_message_decode(&m, &msk_hash_if, back, &offsets) != FTX_MESSAGE_RC_OK) return -1;
    back[FTX_MAX_MESSAGE_LENGTH - 1] = '\0';
    strncpy(msgsent, back, MSK144_MSGLEN - 1);
    msgsent[MSK144_MSGLEN - 1] = '\0';

    msk144_encode_128_90(bits77, cw);
    int b[144];
    for (int i = 0; i < 8; ++i) { b[i] = 2 * S8[i] - 1; b[56 + i] = 2 * S8[i] - 1; }
    for (int i = 0; i < 48; ++i) b[8 + i] = 2 * cw[i] - 1;
    for (int i = 0; i < 80; ++i) b[64 + i] = 2 * cw[48 + i] - 1;
    bits_to_tones(b, 144, tones);
    return 144;
}
