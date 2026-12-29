# Official GPUI dependency and license review

The baseline is the player Cargo.lock immediately before the official GPUI pin
(`e5217e32^`). Each row below is a new name/version/source identity in the
locked graph through package G. The SingZ-owned UIKit source override is recorded
separately because it changes the source identity of an existing local product
dependency. The six GPUI vendor archives are included in the review.

Archive SHA-256 values were checked against Cargo.lock for registry packages and
vendor.lock for the six path overrides. The package license declaration comes
from the published Cargo.toml. The [notice collection](THIRD-PARTY-NOTICES.txt)
preserves license texts and copyright notices from the archive or from the
repository at the archive’s recorded VCS revision when the archive omits
a license. Its index identifies that source for each text. The collection covers
the complete lock delta across all packages, including optional and build-only
entries, so release assembly can run offline with identical files on each OS.

The desktop columns show normal/build dependency resolution under the default
features for macOS arm64 (M), Linux x64 (L), and Windows x64 (W). A dash is
lock-only for those configurations. Presence in the tree does not establish
that a build tool, optional asset, or every byte of a library enters the final
executable. “Pulled by” lists the immediate dependents in the full lock.

## License and distribution notes

- The five Zed vendor crates and Longbridge Component supply Apache-2.0 texts.
  [NOTICE](NOTICE) identifies the SingZ-modified files. Preserve upstream license
  and attribution material when refreshing it. [Apache-2.0 §4](https://www.apache.org/licenses/LICENSE-2.0#redistribution)
- Kit’s Lucide assets carry ISC attribution and the included Feather MIT terms.
  Zed’s example art, fontdb’s test fonts, and Longbridge’s site documentation
  are outside the packaged assets. The two embedded UIKit fonts keep their OFL
  files in the package.
- The newly present weak-copyleft cbindgen 0.29.4 is a build tool in the optional
  fast Apple backend. Its license is carried in the collection. Notify declares
  CC0-1.0 and xxhash-rust declares Boost Software License 1.0 (SPDX BSL-1.0).
- The product retains resvg/usvg 0.46 for its own rasterization path. Official
  GPUI also resolves the 0.49 SVG stack. The collection covers 0.49.
- Cargo.lock pins the published SingZ UIKit revision
  `c58887390d35a4c6cbdc6f2687b8ece542ca28ab`. The Linux, wgpu and Windows
  patches are ported, so no crate is pending.

## Risk categories

- **Accessibility**. Platform accessibility and AT-SPI behavior. Kit’s fast backend keeps these versions in the lock.
- **Platform integration**. Linux keyring, desktop services, and IPC. Runtime behavior depends on the system services or input stack.
- **Credential dependencies**. Linux Secret Service support and shared RustCrypto primitives. Changes can affect compatibility with the keyring or consumers of the shared digest traits.
- **GPU**. Shader translation, GPU synchronization, driver compatibility, and fallback paths. Wgpu 31 is exercised by the Linux graph.
- **Text and SVG**. Shaping, font selection, or raster output can change. Keep the two SVG engine versions distinct in tests and notice attribution.
- **Assets and HTTP**. Lucide license attribution, asset selection, or platform HTTP behavior. Resolve network and native library behavior from the target and feature graph.
- **Fast backend**. Optional Kit runtime and platform dependencies. Enabling this family would need a separate renderer and type-compatibility check.
- **Build tools**. Optional bindgen or manifest parsing. The MPL-2.0 tool is a build dependency of the inactive fast Apple backend and is outside the desktop executable payload.
- **Scheduling**. Wakeups and task lifetime changes can affect native event processing.
- **Native platform**. Window lifecycle, input, display, clipboard, HTTP, or capture changes need platform checks.
- **UI runtime**. UI type identity, layout, and component behavior depend on this version pair.
- **Time**. Multiple timezone API and tzdb versions can yield different date handling.
- **File watching**. Component theme and file change detection depend on the target watcher and its event handling.

## Reviewed crates

| Crate | Declared license | Pulled by | Desktop | Risk |
| --- | --- | --- | --- | --- |
| `accesskit 0.25.2` | MIT OR Apache-2.0 | `accesskit_atspi_common`, `accesskit_consumer`, `accesskit_macos`, `accesskit_unix`, `accesskit_windows`, `gpui-fast`, `gpui-fast-linux`, `gpui-fast-macos`, `gpui-fast-windows` | — | Accessibility |
| `accesskit_atspi_common 0.21.2` | MIT OR Apache-2.0 | `accesskit_unix` | — | Accessibility |
| `accesskit_consumer 0.39.3` | MIT OR Apache-2.0 | `accesskit_atspi_common`, `accesskit_macos`, `accesskit_windows` | — | Accessibility |
| `accesskit_macos 0.27.3` | MIT OR Apache-2.0 | `gpui-fast-macos` | — | Accessibility |
| `accesskit_unix 0.24.2` | MIT OR Apache-2.0 | `gpui-fast-linux` | — | Accessibility |
| `accesskit_windows 0.35.3` | MIT OR Apache-2.0 | `gpui-fast-windows` | — | Accessibility |
| `aes 0.9.4` | MIT OR Apache-2.0 | `oo7` | L | Credential dependencies |
| `ashpd 0.14.3` | MIT | `gpui-fast-linux`, `oo7` | L | Platform integration |
| `async-process 2.6.0` | Apache-2.0 OR MIT | `gpui-fast-linux`, `smol`, `zbus` | M, L, W | Platform integration |
| `async-task 4.8.0` | Apache-2.0 OR MIT | `accesskit_unix`, `async-executor`, `async-process`, `blocking`, `gpui`, `gpui-fast`, `gpui-fast-apple`, `gpui-fast-scheduler`, `gpui_platform_apple`, `gpui_scheduler`, `zbus` | M, L, W | Scheduling |
| `block-padding 0.4.2` | MIT OR Apache-2.0 | `inout` | L | Credential dependencies |
| `cbc 0.2.1` | MIT OR Apache-2.0 | `oo7` | L | Credential dependencies |
| `cbindgen 0.29.4` | MPL-2.0 | `gpui-fast-apple` | — | Build tools |
| `cipher 0.5.2` | MIT OR Apache-2.0 | `aes`, `cbc` | L | Credential dependencies |
| `cmov 0.5.4` | Apache-2.0 OR MIT | `ctutils` | L | Credential dependencies |
| `cpubits 0.1.1` | MIT OR Apache-2.0 | `aes` | L | Credential dependencies |
| `ctutils 0.4.9` | Apache-2.0 OR MIT | `digest` | L | Credential dependencies |
| `etagere 0.3.1` | MIT OR Apache-2.0 | `gpui-fast`, `gpui-fast-apple`, `gpui-fast-d3d11`, `gpui-fast-wgpu` | — | Fast backend |
| `fontdb 0.24.0` | MIT | `usvg` | M, L, W | Text and SVG |
| `glow 0.18.0` | MIT OR Apache-2.0 OR Zlib | `wgpu-hal` | L | GPU |
| `gpui 0.3.0` | Apache-2.0 | `gpui-base`, `gpui-component`, `gpui-kit`, `gpui-kit-assets`, `gpui_platform`, `gpui_platform_apple`, `gpui_platform_ios`, `gpui_platform_linux`, `gpui_platform_macos`, `gpui_platform_web`, `gpui_platform_windows`, `gpui_renderer_d3d11`, `gpui_renderer_wgpu` | M, L, W | UI runtime |
| `gpui-base 1.0.0` | Apache-2.0 | `gpui-component`, `gpui-kit` | M, L, W | UI runtime |
| `gpui-component 1.0.0` | Apache-2.0 | `gpui-kit` | M, L, W | UI runtime |
| `gpui-component-macros 1.0.0` | Apache-2.0 | `gpui-component` | M, L, W | UI runtime |
| `gpui-fast 0.1.23` | Apache-2.0 | `gpui-fast-apple`, `gpui-fast-d3d11`, `gpui-fast-ios`, `gpui-fast-linux`, `gpui-fast-macos`, `gpui-fast-platform`, `gpui-fast-web`, `gpui-fast-wgpu`, `gpui-fast-windows` | — | Fast backend |
| `gpui-fast-apple 0.1.23` | Apache-2.0 | `gpui-fast-ios`, `gpui-fast-macos` | — | Fast backend |
| `gpui-fast-d3d11 0.1.23` | Apache-2.0 | `gpui-fast-windows` | — | Fast backend |
| `gpui-fast-ios 0.1.23` | Apache-2.0 | `gpui-fast-platform` | — | Fast backend |
| `gpui-fast-linux 0.1.23` | Apache-2.0 | `gpui-fast-platform` | — | Fast backend |
| `gpui-fast-macos 0.1.23` | Apache-2.0 | `gpui-fast-platform` | — | Fast backend |
| `gpui-fast-macros 0.1.23` | Apache-2.0 | `gpui-fast` | — | Fast backend |
| `gpui-fast-platform 0.1.23` | Apache-2.0 | `gpui-kit` | — | Fast backend |
| `gpui-fast-scheduler 0.1.23` | Apache-2.0 | `gpui-fast`, `gpui-fast-macos`, `gpui-fast-web`, `gpui-fast-windows` | — | Fast backend |
| `gpui-fast-web 0.1.23` | Apache-2.0 | `gpui-fast-platform`, `gpui-kit` | — | Fast backend |
| `gpui-fast-wgpu 0.1.23` | Apache-2.0 | `gpui-fast-linux`, `gpui-fast-web` | — | Fast backend |
| `gpui-fast-windows 0.1.23` | Apache-2.0 | `gpui-fast-platform` | — | Fast backend |
| `gpui-kit 1.0.0` | Apache-2.0 | `singz-gpui-player`, `singz-uikit` | M, L, W | UI runtime |
| `gpui-kit-assets 1.0.0` | Apache-2.0 | `gpui-component`, `gpui-kit` | M, L, W | Assets and HTTP |
| `gpui-macros 0.3.0` | Apache-2.0 | `gpui` | M, L, W | UI runtime |
| `gpui-pre-macros 0.3.16` | Apache-2.0 | `gpui-base`, `gpui-component`, `gpui-kit` | M, L, W | UI runtime |
| `gpui_bench_metrics 0.3.0` | Apache-2.0 | `gpui` | — | UI runtime |
| `gpui_derive_refineable 0.3.0` | Apache-2.0 | `gpui_refineable` | M, L, W | UI runtime |
| `gpui_http_client 0.3.0` | Apache-2.0 | `gpui`, `gpui-fast`, `gpui-fast-linux`, `gpui-fast-web`, `gpui_platform_linux`, `gpui_platform_web` | M, L, W | Native platform |
| `gpui_platform 0.3.0` | Apache-2.0 | `gpui-kit`, `singz-gpui-player` | M, L, W | Native platform |
| `gpui_platform_apple 0.3.0` | Apache-2.0 | `gpui_platform_ios`, `gpui_platform_macos`, `singz-gpui-player` | M | Native platform |
| `gpui_platform_ios 0.3.0` | Apache-2.0 | `gpui_platform` | — | Native platform |
| `gpui_platform_linux 0.3.0` | Apache-2.0 | `gpui_platform`, `singz-gpui-player` | L | Native platform |
| `gpui_platform_macos 0.3.0` | Apache-2.0 | `gpui_platform` | M | Native platform |
| `gpui_platform_web 0.3.0` | Apache-2.0 | `gpui-kit`, `gpui_platform` | — | Native platform |
| `gpui_platform_windows 0.3.0` | Apache-2.0 | `gpui_platform` | W | Native platform |
| `gpui_refineable 0.3.0` | Apache-2.0 | `gpui`, `gpui-fast` | M, L, W | UI runtime |
| `gpui_renderer_d3d11 0.3.0` | Apache-2.0 | `gpui_platform_windows` | W | Native platform |
| `gpui_renderer_wgpu 0.3.0` | Apache-2.0 | `gpui_platform`, `gpui_platform_linux`, `gpui_platform_web` | L | Native platform |
| `gpui_scheduler 0.3.0` | Apache-2.0 | `gpui`, `gpui_platform_macos`, `gpui_platform_web`, `gpui_platform_windows` | M, L, W | Scheduling |
| `gpui_shared_string 0.3.0` | Apache-2.0 | `gpui`, `gpui-fast` | M, L, W | UI runtime |
| `gpui_sum_tree 0.3.0` | Apache-2.0 | `gpui`, `gpui-base`, `gpui-component`, `gpui-fast` | M, L, W | UI runtime |
| `gpui_util 0.3.0` | Apache-2.0 | `gpui`, `gpui-fast`, `gpui-fast-apple`, `gpui-fast-d3d11`, `gpui-fast-linux`, `gpui-fast-macos`, `gpui-fast-web`, `gpui-fast-wgpu`, `gpui-fast-windows`, `gpui_platform_apple`, `gpui_platform_linux`, `gpui_platform_macos`, `gpui_platform_web`, `gpui_platform_windows`, `gpui_renderer_d3d11`, `gpui_renderer_wgpu` | M, L, W | UI runtime |
| `harfrust 0.12.0` | MIT | `usvg` | M, L, W | Text and SVG |
| `hkdf 0.13.0` | MIT OR Apache-2.0 | `oo7` | L | Credential dependencies |
| `hmac 0.13.0` | MIT OR Apache-2.0 | `hkdf`, `pbkdf2` | L | Credential dependencies |
| `imagesize 0.15.0` | MIT | `usvg` | M, L, W | Text and SVG |
| `inout 0.2.6` | MIT OR Apache-2.0 | `cipher` | L | Credential dependencies |
| `jiff 0.2.46` | Unlicense OR MIT | `gpui` | M, L, W | Time |
| `jiff 1.1.1` | Unlicense OR MIT | `gpui-base`, `gpui-component`, `gpui-fast` | M, L, W | Time |
| `jiff-core 0.1.8` | Unlicense OR MIT | `jiff`, `jiff-static` | M, L, W | Time |
| `jiff-core 1.1.1` | Unlicense OR MIT | `jiff`, `jiff-static` | M, L, W | Time |
| `jiff-static 0.2.46` | Unlicense OR MIT | `jiff` | — | Time |
| `jiff-static 1.1.1` | Unlicense OR MIT | `jiff` | — | Time |
| `jiff-tzdb 0.1.10` | Unlicense OR MIT | `jiff-tzdb-platform` | W | Time |
| `jiff-tzdb 1.0.0` | Unlicense OR MIT | `jiff-tzdb-platform` | W | Time |
| `jiff-tzdb-platform 0.1.3` | Unlicense OR MIT | `jiff` | W | Time |
| `jiff-tzdb-platform 1.0.0` | Unlicense OR MIT | `jiff` | W | Time |
| `mach2 0.8.1` | BSD-2-Clause OR MIT OR Apache-2.0 | `gpui-fast-apple` | — | Fast backend |
| `macro_rules_attribute 0.2.3` | Apache-2.0 OR MIT OR Zlib | `wgpu-types` | L | GPU |
| `macro_rules_attribute-proc_macro 0.2.3` | Apache-2.0 OR MIT OR Zlib | `macro_rules_attribute` | L | GPU |
| `md-5 0.11.0` | MIT OR Apache-2.0 | `oo7` | L | Credential dependencies |
| `naga 31.0.1` | MIT OR Apache-2.0 | `wgpu`, `wgpu-core`, `wgpu-hal`, `wgpu-naga-bridge` | L | GPU |
| `naga-types 31.0.1` | MIT OR Apache-2.0 | `naga`, `wgpu-core`, `wgpu-hal`, `wgpu-types` | L | GPU |
| `notify 9.0.0` | CC0-1.0 | `gpui-component` | M, L, W | File watching |
| `notify-types 2.3.1` | MIT OR Apache-2.0 | `notify` | M, L, W | File watching |
| `oo7 0.7.3` | MIT | `gpui-fast-linux`, `gpui_platform_linux` | L | Platform integration |
| `pastey 0.2.3` | MIT OR Apache-2.0 | `macro_rules_attribute` | L | GPU |
| `pbkdf2 0.13.0` | MIT OR Apache-2.0 | `oo7` | L | Credential dependencies |
| `phf 0.14.0` | MIT | `accesskit_atspi_common` | — | Accessibility |
| `phf_generator 0.14.0` | MIT | `phf_macros` | — | Accessibility |
| `phf_macros 0.14.0` | MIT | `phf` | — | Accessibility |
| `phf_shared 0.14.0` | MIT | `phf`, `phf_generator`, `phf_macros` | — | Accessibility |
| `pollster 1.0.3` | MIT OR Apache-2.0 | `gpui-fast` | — | Fast backend |
| `reqwest 0.12.28` | MIT OR Apache-2.0 | `gpui-kit-assets` | — | Assets and HTTP |
| `resvg 0.49.0` | Apache-2.0 OR MIT | `gpui`, `gpui-component`, `gpui-fast` | M, L, W | Text and SVG |
| `system-configuration 0.7.0` | MIT OR Apache-2.0 | `hyper-util` | — | Assets and HTTP |
| `taffy 0.16.1` | MIT | `gpui`, `gpui-fast` | M, L, W | UI runtime |
| `tiny-skia 0.12.0` | BSD-3-Clause | `gpui-fast-wgpu`, `resvg` | M, L, W | Text and SVG |
| `tiny-skia-path 0.12.0` | BSD-3-Clause | `gpui`, `gpui-fast`, `tiny-skia`, `usvg` | M, L, W | Text and SVG |
| `toml 0.9.12+spec-1.1.0` | MIT OR Apache-2.0 | `cbindgen` | — | Build tools |
| `toml_datetime 0.7.5+spec-1.1.0` | MIT OR Apache-2.0 | `toml` | — | Build tools |
| `tower-http 0.6.11` | MIT | `reqwest` | — | Assets and HTTP |
| `unicode-properties 0.1.3` | MIT/Apache-2.0 | `gpui-fast-web`, `gpui_platform_web`, `rustybuzz` | M, L, W | Text and SVG |
| `usvg 0.49.0` | Apache-2.0 OR MIT | `gpui`, `gpui-fast`, `resvg` | M, L, W | Text and SVG |
| `wgpu 31.0.1` | MIT OR Apache-2.0 | `gpui-fast-wgpu`, `gpui_renderer_wgpu` | L | GPU |
| `wgpu-core 31.0.1` | MIT OR Apache-2.0 | `wgpu` | L | GPU |
| `wgpu-core-deps-apple 31.0.1` | MIT OR Apache-2.0 | `wgpu-core` | — | GPU |
| `wgpu-core-deps-emscripten 31.0.1` | MIT OR Apache-2.0 | `wgpu-core` | — | GPU |
| `wgpu-core-deps-linux-android-bsd 31.0.1` | MIT OR Apache-2.0 | `wgpu-core` | L | GPU |
| `wgpu-core-deps-wasm 31.0.1` | MIT OR Apache-2.0 | `wgpu-core` | — | GPU |
| `wgpu-core-deps-windows 31.0.1` | MIT OR Apache-2.0 | `wgpu-core` | — | GPU |
| `wgpu-hal 31.0.1` | MIT OR Apache-2.0 | `wgpu`, `wgpu-core`, `wgpu-core-deps-apple`, `wgpu-core-deps-emscripten`, `wgpu-core-deps-linux-android-bsd`, `wgpu-core-deps-wasm`, `wgpu-core-deps-windows` | L | GPU |
| `wgpu-naga-bridge 31.0.1` | MIT OR Apache-2.0 | `wgpu-core`, `wgpu-hal` | L | GPU |
| `wgpu-sync 31.0.1` | MIT OR Apache-2.0 | `wgpu`, `wgpu-core`, `wgpu-hal` | L | GPU |
| `wgpu-types 31.0.1` | MIT OR Apache-2.0 | `wgpu`, `wgpu-core`, `wgpu-hal`, `wgpu-naga-bridge` | L | GPU |
| `xkbcommon 0.9.0` | MIT | `gpui-fast-linux` | — | Platform integration |
| `xxhash-rust 0.8.21` | BSL-1.0 | `notify` | M, L, W | File watching |
| `zbus 6.3.0` | MIT | `ashpd`, `oo7` | L | Platform integration |
| `zbus_macros 6.6.0` | MIT | `zbus` | L | Platform integration |
| `zbus_utils 6.2.0` | MIT | `zbus`, `zbus_macros`, `zgvariant`, `zgvariant_derive` | L | Platform integration |
| `zed-font-kit 0.3.0` | MIT OR Apache-2.0 | `gpui_platform_apple`, `gpui_renderer_wgpu` | M, L | Text and SVG |
| `zed-scap 0.3.0` | MIT | `gpui`, `gpui_platform_linux` | — | Native platform |
| `zed-xim 0.3.0` | MIT | `gpui_platform_linux` | L | Native platform |
| `zed-xim-ctext 0.3.0` | MIT | `zed-xim` | L | Native platform |
| `zed-xim-parser 0.3.0` | MIT | `zed-xim` | L | Native platform |
| `zgvariant 2.0.0` | MIT | `oo7` | L | Platform integration |
| `zgvariant_derive 2.0.0` | MIT | `zgvariant` | L | Platform integration |
| `zocket 0.2.1` | MIT | `zruntime` | L | Platform integration |
| `zruntime 0.2.5` | MIT | `zbus` | L | Platform integration |

## Refreshing the package inputs

The parity merge adds the in-tree `downloads-core` crate, using dependencies
already present in the lock, and resolves `singz-uikit` to its published MIT
source. The registry package inventory and checksums are unchanged from the
audit above. The Component patch now covers the input menu and Linux frame.
The Linux, wgpu and Windows patches add no crate or version: the Linux crate's
test support gains an optional edge to the `image` crate already in the lock.
The app itself now names `async-process` 2.6.0 (Linux) and `windows-sys` 0.61.2
(Windows) to read the system's animation setting. Both versions were already in
the lock, so the audited inventory and the notices are unchanged.

Re-audit the changed crates, update the affected upstream texts and package
index, and update NOTICE for changes to the SingZ patch set. Record the SHA-256
of the updated notice files and the LF-normalized Cargo.lock and vendor.lock
in [notice-receipt.json](notice-receipt.json). Both packagers reject an outdated
receipt or notice and put the verified files in the final payload manifest.
