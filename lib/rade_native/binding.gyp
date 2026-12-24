{
  "targets": [
    {
      # The RADE and Opus libraries come from CMakeLists.txt, built first by
      # scripts/build-rade.js into rade_lib/.
      "target_name": "rade_native",
      "sources": [
        "rade_addon.c"
      ],
      "include_dirs": [
        "rade_src"
      ],
      "defines": [
        "RADE_STATIC",
        "NAPI_VERSION=6"
      ],
      "conditions": [
        ["OS=='win'", {
          "libraries": [
            "<(module_root_dir)/rade_lib/rade.lib",
            "<(module_root_dir)/rade_lib/opus.lib"
          ],
          "msvs_settings": {
            "VCCLCompilerTool": {
              "Optimization": 2
            }
          }
        }],
        ["OS=='mac'", {
          "libraries": [
            "<(module_root_dir)/rade_lib/librade.a",
            "<(module_root_dir)/rade_lib/libopus.a",
            "-lm"
          ]
        }],
        ["OS=='linux'", {
          "libraries": [
            "<(module_root_dir)/rade_lib/librade.a",
            "<(module_root_dir)/rade_lib/libopus.a",
            "-lm"
          ],
          # Our Opus stays inside this addon: another copy in the same process
          # (Electron's, @discordjs/opus) must never stand in for it.
          "ldflags": ["-Wl,--exclude-libs,ALL"]
        }]
      ],
      "cflags": ["-std=c11", "-O2"],
      "xcode_settings": {
        "OTHER_CFLAGS": ["-std=c11", "-O2"]
      }
    }
  ]
}
