# SingZ Box app image

The Linux workflow uses the Box installer from its own arm64 package job.
`build.sh` also accepts an amd64 Box installer for rehearsal. Use Linux with
Podman, Node.js, dpkg, zstd, minisign and the GNU core utilities. Run Podman
as the ordinary user who owns the local image store.

## Build and verify

Run these commands from the SingZ checkout for the commit that produced the
installer. Supply the intended runtime account through `BOX_USER` and
`BOX_UID`. Both are required. The following example uses a rehearsal account
on amd64.

```bash
deb=dist/box/SingZ-Box-0.27.0-test1-linux-amd64.deb
out=/tmp/singz-box-rehearsal
BOX_USER=boxtest BOX_UID=1000 tools/box-image/build.sh --deb "$deb" --out "$out"

key_dir=$(mktemp -d)
trap 'rm -rf -- "$key_dir"' EXIT
minisign -G -W -p "$out/dev-key.pub" -s "$key_dir/dev-key"
node tools/box-image/manifest.cjs --facts "$out/image-facts.json" \
  --channel dev --board rehearsal-amd64 --out "$out/singz-box-app.json"
version=$(node -p 'require(process.argv[1]).version' "$out/image-facts.json")
minisign -S -s "$key_dir/dev-key" -m "$out/singz-box-app.json" \
  -t "singz-box-update schema=1 kind=app version=$version"
tools/box-image/verify.sh --dir "$out" --pubkey "$out/dev-key.pub" --board rehearsal-amd64 --load
```

Use a new or empty output directory. The installer must carry the matching
`box-levels.json`. For a local rehearsal with an older installer that predates
the file, pass `--allow-missing-levels` to set the Containerfile build argument
`ALLOW_MISSING_LEVELS=1`. A present file must always match the checkout's copy.
The build obtains the architecture from
the Debian control field. It accepts `X.Y.Z` and maps Debian's `X.Y.Z~testN` to
the app's `X.Y.Z-testN`. The app version must match the installer filename,
the source commit's `package.json`, and the image version label. For a tag
build, `--version-check` also compares that version with `GITHUB_REF`.
A source export can supply `SOURCE_COMMIT` and `SOURCE_DATE_EPOCH` from the
installer's build receipt and must include that commit's `package.json`.

`image-facts.json` records the archive and image sizes, image ID, image config,
installer hash, source commit, and sizes of the bundled CREPE model and GPU
splitter pack. The splitter size includes its bundled models. The companion
files hold the package inventory, file hashes under `/opt`, `/usr` and `/etc`, and the list of files
and symlinks. Use `compare-inventory.sh <box-packages.txt> <box-files.txt>
<new-image-facts-dir>` to classify a running image's package and unowned-file
inventories against a build. Review open entries with the host operator.

The reproducibility hash list excludes exactly `/etc/hostname` and `/etc/hosts`
(Podman manages them at runtime), and the generated D-Bus identity at
`/etc/machine-id` and `/var/lib/dbus/machine-id` if present. The hash list scans
`/opt`, `/usr` and `/etc`, so the last path is outside the scan roots.

For rollback rehearsal, `make-bad-image.sh --from <archive> --mode
crash|hang|exit --version <version> --out <dir>` makes a dev-only fixture and
its throwaway public key. The source installer name and hash still describe
the installed payload.

## Refreshing the base

On December 17, 2026, the Docker Hub Registry API for `library/debian:13-slim`
returned OCI index digest
`sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0`.
Both the arm64 and amd64 image configs identified
`2026-11-23T00:00:00Z` as the Debian image snapshot. The Containerfile pins
that index and the matching `20261123T000000Z` Debian and Debian security
snapshots. Update both pins together in a reviewed change. APT verifies signed
snapshot metadata and package hashes against the Debian archive keys in the
base image.

## Publishing

Set the `BOX_IMAGE_USER` and `BOX_IMAGE_UID` repository variables before the
first version tag. Both are required on tags. On other runs the job uses any
configured values and fills missing values with the synthetic test account
`boxtest` and UID `1000`. It uploads the archive and a dev manifest signed
with a key generated for that run. The job summary records build, load and
size results.

The publish job runs for a version tag push with `BOX_UPDATE_PUBLISH=1`.
Restrict the `box-release` environment to `v*` tags and require the owner as
reviewer. Set its `BOX_UPDATE_SIGNING_KEY` and `BOX_UPDATE_SIGNING_PASSWORD`
secrets after adding the production public key. This approval authorizes
automatic distribution of that app version to eligible appliances. The job
checks the account in the same run's verified image and uploads the manifest
last. Uploads deliberately omit `--clobber`. After a partial upload, delete
the partial assets or cut a new version. GitHub
requires each release asset to be smaller than 2 GiB. See the [GitHub release
documentation](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)
and the [Box update contract](../../docs/specs/singz-box/updates.md).
