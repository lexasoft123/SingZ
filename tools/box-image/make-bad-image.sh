#!/usr/bin/env bash
set -euo pipefail

tool=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=tools/box-image/image-common.sh
source "$tool/image-common.sh"
archive=
mode=
version=
out=
while (($#)); do
    case "$1" in
        --from) archive=${2:?Missing --from value}; shift 2 ;;
        --mode) mode=${2:?Missing --mode value}; shift 2 ;;
        --version) version=${2:?Missing --version value}; shift 2 ;;
        --out) out=${2:?Missing --out value}; shift 2 ;;
        --help)
            echo "usage: $0 --from <archive> --mode crash|hang|exit --version <v> --out <dir>"
            echo 'Creates a dev-only fixture with a new image version and the original installer name and SHA-256.'
            exit 0 ;;
        *) fail "usage: $0 --from <archive> --mode crash|hang|exit --version <v> --out <dir>" ;;
    esac
done
[[ -f $archive && -n $out ]] || fail 'A source archive and output directory are required'
check_version "$version"
case "$mode" in
    crash) entrypoint='["/usr/bin/tini","--","/bin/sh","-c","kill -SEGV $$"]' ;;
    hang) entrypoint='["/usr/bin/tini","--","/usr/bin/sleep","infinity"]' ;;
    exit) entrypoint='["/usr/bin/tini","--","/usr/bin/true"]' ;;
    *) fail 'Fault mode must be crash, hang or exit' ;;
esac
prepare_output "$out"

receipt=$(zstd -dc --long=27 -- "$archive" | podman load)
source_image=${receipt#Loaded image: localhost/singz-box:}
[[ $receipt != "$source_image" ]] || fail 'Source archive did not load a Box image'
check_version "$source_image"
[[ $source_image != "$version" ]] || fail 'Fault fixture must have a different version'
base=localhost/singz-box:$source_image
podman image inspect "$base" > "$scratch/base.json"
arch=$(podman image inspect --format '{{.Architecture}}' "$base")
board=$(board_for_arch "$arch")
base_id=$(podman image inspect --format '{{.Id}}' "$base")
[[ ${base_id#sha256:} =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid source image ID'

name=localhost/singz-box:$version
mkdir "$scratch/context"
printf 'FROM %s\nENTRYPOINT %s\nCMD []\nLABEL io.singz.box.version=%s\n' "$base_id" "$entrypoint" "$version" \
    > "$scratch/context/Containerfile"
podman build --quiet --pull=never --platform "linux/$arch" --tag "$name" "$scratch/context"
podman image inspect "$name" > "$scratch/inspect.json"
check_image_size "$name"

fault_archive=singz-box-app-$version-$board-$arch.tar.zst
save_image "$name" "$fault_archive"
node "$tool/artifact.cjs" fault-facts "$scratch/base.json" "$scratch/inspect.json" \
    "$scratch/$fault_archive" "$version" > "$scratch/image-facts.json"
manifest=$scratch/singz-box-app.json
node "$tool/manifest.cjs" --facts "$scratch/image-facts.json" --board "$board" --channel dev --out "$manifest"
minisign -G -W -p "$scratch/dev-key.pub" -s "$scratch/dev-key" >/dev/null
minisign -S -s "$scratch/dev-key" -m "$manifest" -t "singz-box-update schema=1 kind=app version=$version"
"$tool/verify.sh" --dir "$scratch" --pubkey "$scratch/dev-key.pub" --board "$board"
mv "$scratch/$fault_archive" "$scratch/image-facts.json" "$manifest" "$manifest.minisig" "$scratch/dev-key.pub" "$out/"
