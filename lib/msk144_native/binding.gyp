{
  "targets": [
    {
      "target_name": "msk144_native",
      "sources": [
        "msk144_addon.c",
        "../msk144/msk144_dsp.c",
        "../msk144/msk144_frame.c",
        "../msk144/msk144_rtd.c",
        "../msk144/msk144_encode.c",
        "../ft8_native/ft8_lib/ft8/message.c",
        "../ft8_native/ft8_lib/ft8/text.c",
        "../ft8_native/ft8_lib/fft/kiss_fft.c",
        "../../third_party/wsprd/src/nhash.c"
      ],
      "include_dirs": [
        "../msk144",
        "../ft8_native/ft8_lib",
        "../../third_party/wsprd/src"
      ],
      "cflags": ["-std=c11", "-O2"],
      "xcode_settings": {
        "OTHER_CFLAGS": ["-std=c11", "-O2"]
      },
      "msvs_settings": {
        "VCCLCompilerTool": {
          "Optimization": 2
        }
      }
    }
  ]
}
