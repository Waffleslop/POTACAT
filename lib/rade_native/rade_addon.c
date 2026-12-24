/**
 * RADE N-API addon: RADE V1 and V2 for FreeDV, on FreeDV's own C library
 * (rade_src/, github.com/freedv/rade_c, see VENDORED.md).
 *
 * Full pipeline:
 *   TX: PCM 16 kHz Int16 -> rade_speech_enc (LPCNet features) -> rade_tx() -> real 8 kHz Int16
 *   RX: real 8 kHz Int16 -> rade_rx() -> features -> rade_speech_dec (FARGAN) -> PCM 16 kHz Int16
 *
 * V1 and V2 are different waveforms: neither decodes the other. V2 is upper
 * sideband on every band; V1 follows the band's voice sideband.
 *
 * Exports:
 *   open(version)        -> handle. version 1 or 2; no argument means 1.
 *   close(handle)
 *   tx(handle, Int16Array speech_in)  -> Int16Array modem_out (8 kHz mono)
 *     speech_in is one nSpeech (10 ms) frame. rade_tx() encodes the features
 *     of a whole modem frame (V1: 12 speech frames, V2: 4), so modem_out is
 *     empty until the last of them, then one nModem modem frame.
 *   txEoo(handle)        -> Int16Array end-of-over modem frame, sent after the
 *     last tx(); speech frames not yet encoded are dropped.
 *   rx(handle, Int16Array modem_in)   -> { speech: Int16Array, sync: int,
 *       snr: float, eoo: bool, mistune: int, freqOffset: float }
 *     modem_in must be exactly getNin() samples. snr (dB in 3 kHz) and
 *     freqOffset (Hz) mean something only while sync is non-zero, and are 0
 *     otherwise. mistune (V2) is +1 when a signal is there but too high in
 *     audio frequency to decode, -1 when too low, else 0. eoo is true for the
 *     end-of-over frame.
 *   getNin(handle)       -> int
 *   getInfo(handle)      -> { version, speechRate, modemRate, nSpeech, nModem, nFeatures, ninMax }
 */

#include <node_api.h>
#include <string.h>
#include <stdlib.h>
#include <math.h>

#include "rade_api.h"
#include "rade_speech.h"

#define MAX_HANDLES 2

struct rade_handle {
  struct rade *r;
  rade_speech_enc *encoder;   /* speech -> features */
  rade_speech_dec *decoder;   /* features -> speech */
  int version;
  int n_features;             /* floats per modem frame: a whole number of speech frames */
  int nin_max;
  int n_tx_out;
  int n_tx_eoo_out;
  float *tx_features;         /* n_features: the speech frames of the next modem frame */
  int tx_frames;              /* speech frames collected in tx_features */
  float *rx_features;         /* n_features */
  float *eoo_bits;            /* V1: rade_rx() fills rade_n_eoo_bits() of them on an end-of-over frame */
  RADE_COMP *rx_in;           /* nin_max */
  int was_synced;
};

/* The handles belong to the environment that opened them (the FreeDV worker
   thread), not to the process: lib/freedv-engine.js terminates the worker, often
   before it has read the message that closes its handle, and free_all() then
   closes it. With one table for the process each such stop lost a slot, and
   after two of them RADE would not start again until POTACAT was restarted. */
struct addon { struct rade_handle handles[MAX_HANDLES]; };

static struct addon *get_addon(napi_env env) {
  void *data = NULL;
  napi_get_instance_data(env, &data);
  return (struct addon *)data;
}

static void free_handle(struct rade_handle *h) {
  if (h->r) rade_close(h->r);
  rade_speech_enc_close(h->encoder);
  rade_speech_dec_close(h->decoder);
  free(h->tx_features);
  free(h->rx_features);
  free(h->eoo_bits);
  free(h->rx_in);
  memset(h, 0, sizeof(*h));
}

static void free_all(napi_env env, void *data, void *hint) {
  (void)env; (void)hint;
  struct addon *a = (struct addon *)data;
  for (int i = 0; i < MAX_HANDLES; i++) free_handle(&a->handles[i]);
  free(a);
}

/* The open handle named by args[0], or NULL with an exception pending. */
static struct rade_handle *get_handle(napi_env env, napi_value arg) {
  struct addon *a = get_addon(env);
  int32_t slot = -1;
  if (napi_get_value_int32(env, arg, &slot) != napi_ok ||
      slot < 0 || slot >= MAX_HANDLES || !a->handles[slot].r) {
    napi_throw_error(env, NULL, "Invalid RADE handle");
    return NULL;
  }
  return &a->handles[slot];
}

/* An Int16Array argument of exactly `want` samples, or NULL with an exception pending. */
static const short *get_samples(napi_env env, napi_value arg, size_t want, const char *message) {
  napi_typedarray_type type;
  size_t length = 0, offset;
  void *data = NULL;
  napi_value buffer;
  if (napi_get_typedarray_info(env, arg, &type, &length, &data, &buffer, &offset) != napi_ok ||
      type != napi_int16_array || length != want) {
    napi_throw_error(env, NULL, message);
    return NULL;
  }
  return (const short *)data;
}

static short to_int16(float v) {
  if (!(v > -32767.0f)) return -32767;   /* NaN too */
  if (v > 32767.0f) return 32767;
  return (short)lrintf(v);
}

/* open(version) -> handle */
static napi_value Open(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);

  int32_t version = 1;
  if (argc > 0) {
    napi_valuetype t;
    napi_typeof(env, args[0], &t);
    if (t != napi_undefined &&
        (napi_get_value_int32(env, args[0], &version) != napi_ok || (version != 1 && version != 2))) {
      napi_throw_error(env, NULL, "RADE version must be 1 or 2");
      return NULL;
    }
  }

  struct addon *a = get_addon(env);
  int slot = -1;
  for (int i = 0; i < MAX_HANDLES; i++) if (!a->handles[i].r) { slot = i; break; }
  if (slot < 0) {
    napi_throw_error(env, NULL, "No free RADE handle slots");
    return NULL;
  }

  struct rade_handle *h = &a->handles[slot];
  char no_model[1] = "";      /* the weights are built in */
  int flags = RADE_USE_C_ENCODER | RADE_USE_C_DECODER | RADE_VERBOSE_0;
  if (version == 2) flags |= RADE_MODE_V2;
  h->r = rade_open(no_model, flags);
  if (!h->r) {
    napi_throw_error(env, NULL, "rade_open failed");
    return NULL;
  }
  h->version = version;
  h->n_features = rade_n_features_in_out(h->r);
  h->nin_max = rade_nin_max(h->r);
  h->n_tx_out = rade_n_tx_out(h->r);
  h->n_tx_eoo_out = rade_n_tx_eoo_out(h->r);
  int n_eoo_bits = rade_n_eoo_bits(h->r);   /* 0 for V2 */
  h->encoder = rade_speech_enc_open();
  h->decoder = rade_speech_dec_open();
  h->tx_features = (float *)calloc(h->n_features, sizeof(float));
  h->rx_features = (float *)calloc(h->n_features, sizeof(float));
  h->eoo_bits = (float *)calloc(n_eoo_bits > 0 ? n_eoo_bits : 1, sizeof(float));
  h->rx_in = (RADE_COMP *)calloc(h->nin_max, sizeof(RADE_COMP));
  if (!h->encoder || !h->decoder || !h->tx_features || !h->rx_features || !h->eoo_bits || !h->rx_in) {
    free_handle(h);
    napi_throw_error(env, NULL, "Out of memory opening RADE");
    return NULL;
  }

  napi_value result;
  napi_create_int32(env, slot, &result);
  return result;
}

/* close(handle) */
static napi_value Close(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  struct rade_handle *h = get_handle(env, args[0]);
  if (!h) return NULL;
  free_handle(h);

  napi_value undef;
  napi_get_undefined(env, &undef);
  return undef;
}

/* getNin(handle) -> int: samples the next rx() takes; it varies with timing */
static napi_value GetNin(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  struct rade_handle *h = get_handle(env, args[0]);
  if (!h) return NULL;

  napi_value result;
  napi_create_int32(env, rade_nin(h->r), &result);
  return result;
}

/* Complex modem signal to the real 8 kHz audio a sideband radio takes. Nominal
   1.0 is 16384, which leaves room for the peaks above it (rade_api.h). */
static napi_value modem_to_int16(napi_env env, const RADE_COMP *tx_out, int n) {
  napi_value out_buf, out_arr;
  void *out_data;
  napi_create_arraybuffer(env, n * sizeof(short), &out_data, &out_buf);
  napi_create_typedarray(env, napi_int16_array, n, out_buf, 0, &out_arr);
  short *modem_out = (short *)out_data;
  for (int i = 0; i < n; i++) modem_out[i] = to_int16(tx_out[i].real * RADE_INT16_SCALE);
  return out_arr;
}

/* tx(handle, Int16Array speech_16k) -> Int16Array modem_8k */
static napi_value Tx(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  struct rade_handle *h = get_handle(env, args[0]);
  if (!h) return NULL;
  const short *pcm = get_samples(env, args[1], RADE_SPEECH_FRAME_SAMPLES,
                                 "speech must be an Int16Array of one nSpeech frame");
  if (!pcm) return NULL;

  /* This frame's features, into the modem frame being collected */
  rade_speech_enc_frame(h->encoder, pcm, &h->tx_features[h->tx_frames * RADE_SPEECH_NB_FEATURES]);
  h->tx_frames++;
  if (h->tx_frames * RADE_SPEECH_NB_FEATURES < h->n_features) return modem_to_int16(env, NULL, 0);
  h->tx_frames = 0;

  RADE_COMP *tx_out = (RADE_COMP *)calloc(h->n_tx_out, sizeof(RADE_COMP));
  if (!tx_out) { napi_throw_error(env, NULL, "Out of memory"); return NULL; }
  int n_written = rade_tx(h->r, tx_out, h->tx_features);
  napi_value out_arr = modem_to_int16(env, tx_out, n_written);
  free(tx_out);
  return out_arr;
}

/* txEoo(handle) -> Int16Array modem_8k */
static napi_value TxEoo(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  struct rade_handle *h = get_handle(env, args[0]);
  if (!h) return NULL;

  h->tx_frames = 0;
  RADE_COMP *eoo_out = (RADE_COMP *)calloc(h->n_tx_eoo_out, sizeof(RADE_COMP));
  if (!eoo_out) { napi_throw_error(env, NULL, "Out of memory"); return NULL; }
  int n_written = rade_tx_eoo(h->r, eoo_out);
  napi_value out_arr = modem_to_int16(env, eoo_out, n_written);
  free(eoo_out);
  return out_arr;
}

static void set_int(napi_env env, napi_value obj, const char *name, int v) {
  napi_value n;
  napi_create_int32(env, v, &n);
  napi_set_named_property(env, obj, name, n);
}

static void set_float(napi_env env, napi_value obj, const char *name, float v) {
  napi_value n;
  napi_create_double(env, v, &n);
  napi_set_named_property(env, obj, name, n);
}

/* rx(handle, Int16Array modem_8k) -> { speech, sync, snr, eoo, mistune, freqOffset } */
static napi_value Rx(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  struct rade_handle *h = get_handle(env, args[0]);
  if (!h) return NULL;
  int nin = rade_nin(h->r);
  /* rade_rx() reads nin samples whatever it is given. */
  const short *modem_in = get_samples(env, args[1], (size_t)nin,
                                      "modem_in must be an Int16Array of getNin() samples");
  if (!modem_in) return NULL;

  /* Real audio, as FreeDV feeds it: a real signal has half its amplitude at the
     positive frequencies rade tunes to, hence the 2 (rade_api.h). Its input
     filter removes the negative ones. */
  for (int i = 0; i < nin; i++) {
    h->rx_in[i].real = (float)modem_in[i] * (2.0f / RADE_INT16_SCALE);
    h->rx_in[i].imag = 0.0f;
  }

  int has_eoo = 0;
  int n_out = rade_rx(h->r, h->rx_features, &has_eoo, h->eoo_bits, h->rx_in);
  int synced = rade_sync(h->r) != 0;

  /* A new over starts the vocoder from silence, not from the end of the last one. */
  if (synced && !h->was_synced) rade_speech_dec_reset(h->decoder);
  h->was_synced = synced;

  /* Every 10 ms frame of the features to speech; an end-of-over frame has none. */
  int n_frames = (n_out > 0 && !has_eoo) ? n_out / RADE_SPEECH_NB_FEATURES : 0;
  size_t n_pcm = (size_t)n_frames * RADE_SPEECH_FRAME_SAMPLES;
  napi_value speech_buf, speech_arr;
  void *speech_data;
  napi_create_arraybuffer(env, n_pcm * sizeof(short), &speech_data, &speech_buf);
  short *pcm_out = (short *)speech_data;
  for (int f = 0; f < n_frames; f++) {
    float fpcm[RADE_SPEECH_FRAME_SAMPLES];
    rade_speech_dec_frame(h->decoder, &h->rx_features[f * RADE_SPEECH_NB_FEATURES], fpcm);
    for (int i = 0; i < RADE_SPEECH_FRAME_SAMPLES; i++) {
      pcm_out[f * RADE_SPEECH_FRAME_SAMPLES + i] = to_int16(fpcm[i] * 32768.0f);
    }
  }
  napi_create_typedarray(env, napi_int16_array, n_pcm, speech_buf, 0, &speech_arr);

  napi_value result, v_eoo;
  napi_create_object(env, &result);
  napi_set_named_property(env, result, "speech", speech_arr);
  set_int(env, result, "sync", synced);
  set_float(env, result, "snr", synced ? rade_snrdB_3k_est(h->r) : 0.0f);
  napi_get_boolean(env, has_eoo != 0, &v_eoo);
  napi_set_named_property(env, result, "eoo", v_eoo);
  set_int(env, result, "mistune", rade_mistune(h->r));
  set_float(env, result, "freqOffset", synced ? rade_freq_offset(h->r) : 0.0f);
  return result;
}

/* getInfo(handle) */
static napi_value GetInfo(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  struct rade_handle *h = get_handle(env, args[0]);
  if (!h) return NULL;

  napi_value result;
  napi_create_object(env, &result);
  set_int(env, result, "version", h->version);
  set_int(env, result, "speechRate", RADE_SPEECH_SAMPLE_RATE);
  set_int(env, result, "modemRate", RADE_MODEM_SAMPLE_RATE);
  set_int(env, result, "nSpeech", RADE_SPEECH_FRAME_SAMPLES);
  set_int(env, result, "nModem", h->n_tx_out);
  set_int(env, result, "nFeatures", h->n_features);
  set_int(env, result, "ninMax", h->nin_max);
  return result;
}

static void set_function(napi_env env, napi_value exports, const char *name, napi_callback cb) {
  napi_value fn;
  napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, NULL, &fn);
  napi_set_named_property(env, exports, name, fn);
}

static napi_value Init(napi_env env, napi_value exports) {
  struct addon *a = (struct addon *)calloc(1, sizeof(*a));
  if (!a || napi_set_instance_data(env, a, free_all, NULL) != napi_ok) {
    free(a);
    napi_throw_error(env, NULL, "Out of memory loading RADE");
    return NULL;
  }
  rade_initialize();
  set_function(env, exports, "open", Open);
  set_function(env, exports, "close", Close);
  set_function(env, exports, "tx", Tx);
  set_function(env, exports, "txEoo", TxEoo);
  set_function(env, exports, "rx", Rx);
  set_function(env, exports, "getNin", GetNin);
  set_function(env, exports, "getInfo", GetInfo);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
