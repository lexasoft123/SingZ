#!/usr/bin/env bash
set -euo pipefail

tool=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=tools/box-image/image-common.sh
source "$tool/image-common.sh"
dir=
key=
board=
load=false
while (($#)); do
    case "$1" in
        --dir) dir=${2:?Missing --dir value}; shift 2 ;;
        --pubkey) key=${2:?Missing --pubkey value}; shift 2 ;;
        --board) board=${2:?Missing --board value}; shift 2 ;;
        --load) load=true; shift ;;
        *) fail "usage: $0 --dir <dir> --pubkey <file> [--board <board>] [--load]" ;;
    esac
done
[[ -d $dir && -f $key ]] || fail 'An artifact directory and minisign public key are required'
dir=$(cd "$dir" && pwd)
name=singz-box-app.json
manifest=$dir/$name
signature=$manifest.minisig
bounded_file "$manifest" 16384 'manifest-invalid'
bounded_file "$signature" 1024 'signature-invalid'

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cp "$manifest" "$signature" "$scratch/"
comment=$(minisign -V -H -Q -p "$key" -m "$scratch/$name" 2>/dev/null) ||
    fail 'signature-invalid: minisign verification failed'
verified=$(node "$tool/artifact.cjs" verify "$scratch/$name" "$dir" "$board" "$comment")
read -r archive image_name image_id <<< "$verified"
if "$load"; then
    receipt=$(zstd -dc --long=27 -- "$dir/$archive" | podman load) || fail 'image-load: podman load failed'
    [[ $receipt == "Loaded image: $image_name" ]] || fail 'image-id: archive did not load the expected tag'
    podman image inspect "$image_name" > "$scratch/loaded.json" || fail 'image-id: loaded image cannot be inspected'
    node "$tool/artifact.cjs" loaded "$scratch/$name" "$scratch/loaded.json"
fi
printf 'Verified %s (%s)\n' "$image_name" "$image_id"
