# POTACAT: librade (RADE V1 and V2) and the Opus it is built on, as two static
# libraries that rade_native.node links. scripts/build-rade.js runs this; the
# addon itself (rade_addon.c) is built by node-gyp and sees only rade_api.h and
# rade_speech.h.
#
# rade's sources use Opus's private neural-network headers, whose contents
# depend on the options Opus was built with (which SIMD kernels it may pick at
# run time, for one). They are compiled with Opus's own definitions, so the two
# always agree. Upstream does the same with Opus's config.h.
cmake_minimum_required(VERSION 3.16)
if(NOT CMAKE_OSX_DEPLOYMENT_TARGET)
  set(CMAKE_OSX_DEPLOYMENT_TARGET 11.0 CACHE STRING "" FORCE)
endif()
project(potacat_rade LANGUAGES C)

set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(BUILD_SHARED_LIBS OFF)
# node-gyp links addons with the static C runtime; so must these.
set(CMAKE_MSVC_RUNTIME_LIBRARY MultiThreaded)

# The vocoders only: no codec extras (DRED, OSCE), programs or tests.
set(OPUS_DEEP_PLC ON CACHE BOOL "" FORCE)
set(OPUS_DRED OFF CACHE BOOL "" FORCE)
set(OPUS_OSCE OFF CACHE BOOL "" FORCE)
set(OPUS_STATIC_RUNTIME ON CACHE BOOL "" FORCE)
set(OPUS_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
set(OPUS_BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(OPUS_INSTALL_PKG_CONFIG_MODULE OFF CACHE BOOL "" FORCE)
set(OPUS_INSTALL_CMAKE_CONFIG_MODULE OFF CACHE BOOL "" FORCE)
add_subdirectory(opus_src opus EXCLUDE_FROM_ALL)

add_library(rade STATIC
    rade_src/rade_api.c
    rade_src/rade_speech.c
    # V1
    rade_src/rade_enc.c
    rade_src/rade_dec.c
    rade_src/rade_enc_data.c
    rade_src/rade_dec_data.c
    rade_src/rade_dsp.c
    rade_src/rade_ofdm.c
    rade_src/rade_bpf.c
    rade_src/rade_acq.c
    rade_src/rade_tx.c
    rade_src/rade_rx.c
    # V2
    rade_src/rade_enc_v2.c
    rade_src/rade_dec_v2.c
    rade_src/rade_sync.c
    rade_src/rade_enc_v2_data.c
    rade_src/rade_dec_v2_data.c
    rade_src/rade_sync_data.c
    rade_src/rade_v2_ofdm.c
    rade_src/rade_tx_v2.c
    rade_src/rade_rx_v2.c
)
# rade_rx_v2.c uses _Static_assert, which MSVC has only in its C11 mode.
set_target_properties(rade PROPERTIES C_STANDARD 11 C_STANDARD_REQUIRED ON)
get_target_property(OPUS_DEFS opus COMPILE_DEFINITIONS)
target_compile_definitions(rade PRIVATE
    ${OPUS_DEFS}
    # rade_api.h: linked statically, so nothing to import or export.
    RADE_STATIC
    _USE_MATH_DEFINES
    # glibc's math.h hides M_PI under strict C11 without a feature macro.
    _DEFAULT_SOURCE
)
target_include_directories(rade PRIVATE
    rade_src
    ${CMAKE_CURRENT_BINARY_DIR}/opus
    opus_src opus_src/include opus_src/celt opus_src/dnn opus_src/silk
)
add_dependencies(rade opus)
if(NOT MSVC)
  target_link_libraries(rade PRIVATE m)
endif()
