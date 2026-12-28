#!/usr/bin/env bash
# Sourced by the Linux image tools.
fail() { printf '%s\n' "$*" >&2; exit 1; }

check_version() {
    local component='(0|[1-9][0-9]{0,5})'
    [[ $1 =~ ^$component\.$component\.$component(-test[1-9][0-9]{0,3})?$ ]] ||
        fail 'Invalid Box version (see updates.md A.5)'
}

app_version_from_deb() {
    local component='(0|[1-9][0-9]{0,5})'
    [[ $1 =~ ^$component\.$component\.$component(~test[1-9][0-9]{0,3})?$ ]] ||
        fail 'Invalid Debian Version (expected X.Y.Z or X.Y.Z~testN)'
    printf '%s\n' "${1/\~/-}"
}

board_for_arch() {
    case "$1" in
        arm64) printf '%s\n' orangepi5plus ;;
        amd64) printf '%s\n' rehearsal-amd64 ;;
        *) fail 'Unsupported Box image architecture' ;;
    esac
}

prepare_output() {
    mkdir -p "$1"
    [[ -z $(find "$1" -mindepth 1 -maxdepth 1 -print -quit) ]] ||
        fail 'Output directory must be empty'
    scratch=$(mktemp -d "$1/.box-image.XXXXXXXX")
    scratch=$(realpath "$scratch")
    trap 'rm -rf -- "$scratch"' EXIT
}

check_image_size() {
    local size
    size=$(podman image inspect --format '{{.Size}}' "$1")
    if [[ ! $size =~ ^[0-9]+$ ]] || ((size < 1 || size > 4294967296)); then
        fail "image-size: Podman image size ($size bytes) exceeds the 4 GiB limit or is invalid"
    fi
}

save_image() {
    local name=$1 archive=$2 size
    podman save --format oci-archive "$name" | zstd -q -19 --long=27 -T2 -o "$scratch/$archive"
    size=$(stat --format=%s "$scratch/$archive")
    ((size > 0 && size <= 2040109465)) ||
        fail "archive-size: compressed archive ($size bytes) exceeds the 1.9 GiB limit or is empty"
}

bounded_file() {
    local size
    [[ -f $1 ]] || fail "$3: missing file"
    size=$(wc -c < "$1")
    ((size > 0 && size <= $2)) || fail "$3: file size"
}

record_image_inventory() {
    local inventory=$1 image=$2 uid=$3 packages=$4 hashes=$5 files=$6
    local -a command=(podman run --rm --interactive --network none --pull never --entrypoint /bin/bash)
    "${command[@]}" "$image" -s -- inventory "$uid" < "$inventory" > "$packages" || fail 'image-inventory: package inventory failed'
    "${command[@]}" --user 0:0 "$image" -s -- hashes < "$inventory" > "$hashes" || fail 'image-inventory: file hashing failed'
    "${command[@]}" --user 0:0 "$image" -s -- files < "$inventory" > "$files" || fail 'image-inventory: file inventory failed'
    [[ -s $packages && -s $hashes && -s $files ]] || fail 'image-inventory: a required inventory is empty'
}
