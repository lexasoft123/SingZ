# GPUI vendor patches

Replaces a committed `vendor/` tree with patches. Each patch is relative to the *published*
crate (crates.io archive, SHA256 pinned in `vendor.lock`).

    scripts/gpui-vendor.py                         # materialize into vendor/ (idempotent)
    scripts/gpui-vendor.py --check                 # no network; exit 1 if stale or patch pending
    scripts/gpui-vendor.py --check --allow-pending # development form: pending patches are not an error
    scripts/gpui-vendor.py --update-patch gpui     # after editing vendor/gpui

## State on `codex/gpui-upstream`: official GPUI 0.3.0, patches pending

This branch builds against Zed's standalone GPUI (`gpui` 0.3.0 and its `gpui_platform*` /
`gpui_renderer_wgpu` crates) with Longbridge `gpui-kit` / `gpui-component` 1.0.0, pinned together,
on Rust 1.100.0. `vendor.lock` pins the six official archives. A pending
entry has `"patch_pending": true` until its SingZ patch lands.

| Crate | Version | Official patch | Historical patch |
|---|---|---|---|
| `gpui` | 0.3.0 | `gpui.patch` | `gpui-pre.patch` |
| `gpui_platform_apple` | 0.3.0 | `gpui_platform_apple.patch` | `gpui-pre-apple.patch` |
| `gpui_platform_linux` | 0.3.0 | Pending | `gpui-pre-linux.patch` |
| `gpui_renderer_wgpu` | 0.3.0 | Pending | `gpui-pre-wgpu.patch` |
| `gpui_platform_windows` | 0.3.0 | Pending | `gpui-pre-windows.patch` |
| `gpui-component` | 1.0.0 | Pending | `gpui-component.patch` |

The historical patches remain as source material for the port. The Component
patch targets 0.9.0, rejects hunks on 1.0.0, and supplies the Linux-only
`WindowFrameStyle` API used by the app. It stays pending until that behavior
is ported and verified on Linux.

Port one crate at a time.

1. `scripts/gpui-vendor.py` extracts the pristine archive into `vendor/<crate>` and stamps it
   `pending` (a loud warning lists every pending crate).
2. Edit `vendor/<crate>`, carrying over the behavior of the old patch it replaces.
3. `scripts/gpui-vendor.py --update-patch <crate>` writes `<crate>.patch`, records its hash and
   clears `patch_pending`. It refuses a tree identical to the archive. Commit the patch and
   `vendor.lock`; never commit `vendor/` and never hand-edit a `.patch`.

A pending crate is unpatched upstream code, so it is refused where it could ship: plain
`--check` exits 1 for it (the package scripts and the CI/native-release vendor steps call exactly
that), and `build.rs` panics for `release`/`qualify` profile builds while any vendored crate is
pending. A tree left over from another lock (for example `vendor/gpui-pre` after switching from
`codex/gpui-interface`) is pruned by the next plain run, or reported as an orphan by `--check`.
The check also verifies each active patch file against its pinned SHA-256.
Update [NOTICE](NOTICE) and the [dependency review receipt](DEPENDENCY-REVIEW.md#refreshing-the-package-inputs)
when the patch set changes.

## UIKit local override (migration branch only)

`singz-uikit` is a git dependency on `lexasoft123/singz-ui` at `2a2ec962`, which does not compile
against official GPUI. The fixes live on a local `codex/gpui-upstream` branch of a clone at
`build/singz-ui` (untracked, git-ignored; its push URL is disabled) and `Cargo.toml` points at it
with `[patch."https://github.com/lexasoft123/singz-ui.git"] singz-uikit = { path = "../../build/singz-ui/gpui" }`.
`build.rs` labels that build `path-override` and refuses it in release builds. The kit branch is
not pushed; ask its owner before publishing. To recreate the clone on another machine, apply the
kit's patch series (`git am`) on top of `2a2ec962`, or fetch the branch once it is published. The
last commit of the series is marked `TEMPORARY(gpui-upstream)`: it stubs three SingZ GPUI
extensions and is dropped when the core patch is ported. To end the override, delete that
`[patch...]` section and pin the published revision on the `singz-uikit` line.

Verified when the old `gpui-pre` set was generated: materializing from the published archives reproduces the previous
committed `vendor/` byte for byte, excluding the per-crate `Cargo.lock` files (ignored by Cargo for
path dependencies) and `.cargo-ok`. `--update-patch` round-trips to an identical patch.

Notes for integration:
- `gpui_platform_apple`'s build script looks for a sibling `../gpui` for cbindgen, which is
  `vendor/gpui`; keep that directory name.
- `experiments/gpui-player/vendor/` is gitignored and no longer committed. `Cargo.toml`
  still points at `vendor/<crate>` by path.
- Every build path materializes it first: `scripts/worktree-setup.sh` (both modes) and
  `scripts/build-gpui-native.py` (so `build-gpui-audio.sh/.ps1`) run the script;
  `scripts/package-gpui-desktop.py` and `package-gpui-macos.py` only run `--check` and
  refuse a stale tree. Running `cargo` by hand in a fresh checkout needs one
  `scripts/gpui-vendor.py` first.
- Each materialized crate carries `.singz-vendor-stamp` (archive sha, patch sha or `pending`, and a content
  hash of the tree). `--check` reports `missing`, `stale` (lock moved) or `edited` (tree
  differs from its stamp). A plain run never overwrites an edited tree; use `--update-patch`
  to keep the edits or `--force` to discard them.
- Workflow to change a crate: edit `vendor/<crate>`, build/test, run
  `scripts/gpui-vendor.py --update-patch <crate>`, commit the patch and `vendor.lock`.
  `vendor-patches/.gitattributes` keeps the patches byte-exact (CRLF would break both the
  pinned sha and `git apply` on Windows).
- Archives come from `--cache`, `~/.cargo/registry/cache` (sha-checked), then crates.io; a
  cold machine needs the network once. `--patches DIR` / `--out DIR` retarget the lock and
  output (used by `tests/shared/test_gpui_vendor.py`).
- Licensing: see `NOTICE` (all six crates are Apache-2.0; its text still describes the old
  `gpui-pre` set and is rewritten with the packaging work after the patches are ported).
- Python 3.9+ stdlib only; needs `git` on PATH.
