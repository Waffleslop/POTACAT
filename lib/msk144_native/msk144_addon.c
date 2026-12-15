/*
 * msk144_native: N-API wrapper for lib/msk144 (MSK144 meteor-scatter mode,
 * adapted from WSJT-X, GPLv3; see lib/msk144/msk144.h and NOTICE).
 *
 * Exports:
 *   createContext() -> External           one per engine: noise level, dupe
 *                                          check and call memory live here
 *   decodeBlock(ctx, Int16Array(7168), nutc, tsec, rxFreq, ntol, depth,
 *               myCall, hisCall, sh) -> {text, db, t, freq, frames, averaged, sh} | null
 *   encode(ctx|null, text) -> {tones: number[], text, sh} | null
 */
#include <node_api.h>
#include <stdlib.h>
#include <string.h>
#include "msk144.h"

static void ctx_finalize(napi_env env, void* data, void* hint) {
    (void)env; (void)hint;
    msk144_ctx_free((msk144_ctx_t*)data);
}

static msk144_ctx_t* get_ctx(napi_env env, napi_value v) {
    napi_valuetype t;
    if (napi_typeof(env, v, &t) != napi_ok || t != napi_external) return NULL;
    void* p = NULL;
    napi_get_value_external(env, v, &p);
    return (msk144_ctx_t*)p;
}

static double get_num(napi_env env, napi_value v, double def) {
    napi_valuetype t;
    if (napi_typeof(env, v, &t) != napi_ok || t != napi_number) return def;
    double d = def;
    napi_get_value_double(env, v, &d);
    return d;
}

static void get_str(napi_env env, napi_value v, char* buf, size_t n) {
    napi_valuetype t;
    buf[0] = '\0';
    if (napi_typeof(env, v, &t) != napi_ok || t != napi_string) return;
    size_t len = 0;
    napi_get_value_string_utf8(env, v, buf, n, &len);
}

static napi_value null_value(napi_env env) { napi_value v; napi_get_null(env, &v); return v; }

static napi_value CreateContext(napi_env env, napi_callback_info info) {
    (void)info;
    msk144_ctx_t* ctx = msk144_ctx_new();
    if (!ctx) { napi_throw_error(env, NULL, "msk144: out of memory"); return NULL; }
    napi_value ext;
    napi_create_external(env, ctx, ctx_finalize, NULL, &ext);
    return ext;
}

static napi_value DecodeBlock(napi_env env, napi_callback_info info) {
    size_t argc = 10;
    napi_value args[10];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc < 2) { napi_throw_type_error(env, NULL, "decodeBlock(ctx, samples, ...)"); return NULL; }
    msk144_ctx_t* ctx = get_ctx(env, args[0]);
    if (!ctx) { napi_throw_type_error(env, NULL, "decodeBlock: bad context"); return NULL; }

    bool is_ta = false;
    napi_is_typedarray(env, args[1], &is_ta);
    if (!is_ta) { napi_throw_type_error(env, NULL, "decodeBlock: samples must be an Int16Array"); return NULL; }
    napi_typedarray_type tt;
    size_t len = 0;
    void* data = NULL;
    napi_get_typedarray_info(env, args[1], &tt, &len, &data, NULL, NULL);
    if (tt != napi_int16_array || len < MSK144_NZ) {
        napi_throw_type_error(env, NULL, "decodeBlock: samples must be an Int16Array of 7168");
        return NULL;
    }

    int nutc = (int)get_num(env, argc > 2 ? args[2] : NULL, 0);
    float tsec = (float)get_num(env, argc > 3 ? args[3] : NULL, 0);
    int rxfreq = (int)get_num(env, argc > 4 ? args[4] : NULL, 1500);
    int ntol = (int)get_num(env, argc > 5 ? args[5] : NULL, 200);
    int depth = (int)get_num(env, argc > 6 ? args[6] : NULL, 3);
    char my[16], his[16];
    if (argc > 7) get_str(env, args[7], my, sizeof(my)); else my[0] = '\0';
    if (argc > 8) get_str(env, args[8], his, sizeof(his)); else his[0] = '\0';
    bool sh = false;
    if (argc > 9) napi_get_value_bool(env, args[9], &sh);

    msk144_decode_t d;
    if (!msk144_decode_block(ctx, (const short*)data, nutc, tsec, ntol, rxfreq, depth, my, his, sh ? 1 : 0, &d))
        return null_value(env);

    napi_value obj, v;
    napi_create_object(env, &obj);
    napi_create_string_utf8(env, d.msg, NAPI_AUTO_LENGTH, &v); napi_set_named_property(env, obj, "text", v);
    napi_create_int32(env, d.snr, &v);       napi_set_named_property(env, obj, "db", v);
    napi_create_double(env, d.tdec, &v);     napi_set_named_property(env, obj, "t", v);
    napi_create_int32(env, d.freq, &v);      napi_set_named_property(env, obj, "freq", v);
    napi_create_int32(env, d.frames, &v);    napi_set_named_property(env, obj, "frames", v);
    napi_get_boolean(env, d.averaged != 0, &v); napi_set_named_property(env, obj, "averaged", v);
    napi_get_boolean(env, d.sh != 0, &v);    napi_set_named_property(env, obj, "sh", v);
    return obj;
}

static napi_value Encode(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc < 2) { napi_throw_type_error(env, NULL, "encode(ctx|null, text)"); return NULL; }
    msk144_ctx_t* ctx = get_ctx(env, args[0]);
    char text[64];
    get_str(env, args[1], text, sizeof(text));
    int tones[MSK144_NTONES];
    char sent[MSK144_MSGLEN];
    int n = msk144_encode(ctx, text, tones, sent);
    if (n <= 0) return null_value(env);

    napi_value obj, arr, v;
    napi_create_object(env, &obj);
    napi_create_array_with_length(env, (size_t)n, &arr);
    for (int i = 0; i < n; ++i) { napi_create_int32(env, tones[i], &v); napi_set_element(env, arr, (uint32_t)i, v); }
    napi_set_named_property(env, obj, "tones", arr);
    napi_create_string_utf8(env, sent, NAPI_AUTO_LENGTH, &v); napi_set_named_property(env, obj, "text", v);
    napi_get_boolean(env, n == MSK40_NTONES, &v); napi_set_named_property(env, obj, "sh", v);
    return obj;
}

static napi_value ShHash(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    char a[16] = "", b[16] = "";
    if (argc > 0) get_str(env, args[0], a, sizeof(a));
    if (argc > 1) get_str(env, args[1], b, sizeof(b));
    napi_value v;
    napi_create_int32(env, msk144_sh_hash(a, b), &v);
    return v;
}

static napi_value Init(napi_env env, napi_value exports) {
    napi_value fn;
    napi_create_function(env, "createContext", NAPI_AUTO_LENGTH, CreateContext, NULL, &fn);
    napi_set_named_property(env, exports, "createContext", fn);
    napi_create_function(env, "decodeBlock", NAPI_AUTO_LENGTH, DecodeBlock, NULL, &fn);
    napi_set_named_property(env, exports, "decodeBlock", fn);
    napi_create_function(env, "encode", NAPI_AUTO_LENGTH, Encode, NULL, &fn);
    napi_set_named_property(env, exports, "encode", fn);
    napi_create_function(env, "shHash", NAPI_AUTO_LENGTH, ShHash, NULL, &fn);
    napi_set_named_property(env, exports, "shHash", fn);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
