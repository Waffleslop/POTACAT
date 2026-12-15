/*
 * MSK144 for POTACAT JTCAT: real-time decoder and encoder.
 *
 * Adapted from WSJT-X 3.0.2 (commit 967c85a6) lib/mskrtd.f90, msk144spd.f90,
 * msk144sync.f90, msk144_freq_search.f90, msk144decodeframe.f90,
 * bpdecode128_90.f90, analytic.f90, tweak1.f90, genmsk_128_90.f90,
 * encode_128_90.f90, msk40spd.f90, msk40sync.f90, msk40_freq_search.f90,
 * msk40decodeframe.f90, bpdecode40.f90, genmsk40.f90, encode_msk40.f90,
 * crc13.cpp, chkcrc13a.f90, platanh.f90 and fmtmsg.f90.
 * Copyright (C) 2001-2025 Joseph H Taylor, Jr, K1JT, Steven J Franke, K9AN,
 * and the WSJT Development Group. Licensed under the GNU General Public
 * License version 3 (see LICENSES/GPL-3.0.txt and NOTICE).
 *
 * Message packing and unpacking use ft8_lib (MIT, Karlis Goba YL3JG), the
 * same 77-bit format as FT8/FT4.
 */
#ifndef POTACAT_MSK144_H
#define POTACAT_MSK144_H

#ifdef __cplusplus
extern "C" {
#endif

#define MSK144_NZ        7168   /* analysis block, 0.597 s at 12 kHz */
#define MSK144_HALF      3584   /* a block is analysed every half block */
#define MSK144_NSPM      864    /* samples per 72 ms frame */
#define MSK144_NTONES    144
#define MSK40_NTONES     40
#define MSK144_MSGLEN    64

typedef struct msk144_ctx msk144_ctx_t;

typedef struct {
    char  msg[MSK144_MSGLEN]; /* decoded text, trimmed */
    int   snr;                /* dB, -8..+24 as WSJT-X */
    float tdec;               /* seconds into the T/R cycle of the ping */
    int   freq;               /* audio Hz of the decode */
    int   frames;             /* frames combined: 1-3 short ping, 4/5/7 averaged */
    int   averaged;           /* 1 when the 4/5/7-frame average path decoded it */
    int   sh;                 /* 1 for a short (Sh) message */
} msk144_decode_t;

msk144_ctx_t* msk144_ctx_new(void);
void msk144_ctx_free(msk144_ctx_t* ctx);

/*
 * Decode one 7168-sample block (mskrtd). Returns 1 when a NEW line is
 * produced (WSJT-X's dupe rule: same message again only at a higher SNR),
 * 0 otherwise.
 *   nutc    the T/R cycle's identity (any integer that changes per cycle)
 *   tsec    seconds into the cycle at the block's first sample
 *   ntol    frequency tolerance, Hz (WSJT-X F Tol)
 *   rxfreq  receive audio frequency, Hz (1500)
 *   depth   1 Fast, 2 Normal, 3 Deep
 *   mycall, hiscall  for Sh decoding (may be "")
 *   sh      1 to try Sh messages when the 144-bit decoder finds nothing
 */
int msk144_decode_block(msk144_ctx_t* ctx, const short* id2, int nutc, float tsec,
                        int ntol, int rxfreq, int depth, const char* mycall,
                        const char* hiscall, int sh, msk144_decode_t* out);

/*
 * Encode a message (genmsk_128_90). Fills tones (0 or 1, one per 0.5 ms;
 * tone 0 is 1000 Hz and tone 1 is 2000 Hz) and the text as it will be
 * received. A message in the form "<CALL1 CALL2> R+03" becomes an Sh message
 * of 40 tones. Returns the tone count (144 or 40), or -1 when the text
 * cannot be sent. ctx may be NULL (no hashed-call memory).
 */
int msk144_encode(msk144_ctx_t* ctx, const char* message, int tones[MSK144_NTONES],
                  char msgsent[MSK144_MSGLEN]);

/* Building blocks, exposed for tests. */
unsigned short msk144_crc13(const unsigned char* bytes12);
int msk144_sh_hash(const char* call1, const char* call2); /* 12-bit Sh hash */
void msk144_encode_128_90(const unsigned char msg77[77], unsigned char codeword[128]);
int msk144_bpdecode128_90(const float llr[128], int maxit, unsigned char msg77[77], int* nharderror);

#ifdef __cplusplus
}
#endif

#endif
