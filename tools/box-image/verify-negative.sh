#!/usr/bin/env bash
set -euo pipefail

tool=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=tools/box-image/image-common.sh
source "$tool/image-common.sh"
[[ $# == 3 ]] || fail "usage: $0 <verified artifact directory> <public key> <test signing key>"
dir=$(cd "$1" && pwd)
pubkey=$2
seckey=$3
name=singz-box-app.json
fields=$(node -e '
    const manifest = require(process.argv[1]);
    console.log(manifest.version, manifest.target.board, manifest.archive.name);
' "$dir/$name")
read -r version board archive <<< "$fields"
check_version "$version"
[[ $archive =~ ^[A-Za-z0-9._-]+\.tar\.zst$ ]] || fail 'Invalid archive name'
comment="singz-box-update schema=1 kind=app version=$version"
wrong_version=0.0.0
[[ $version != "$wrong_version" ]] || wrong_version=0.0.1
wrong_board=wrong-board
[[ $board != "$wrong_board" ]] || wrong_board=wrong-board-2
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
manifest=$scratch/$name
signature=$manifest.minisig
ln -s "$dir/$archive" "$scratch/$archive"

flip_byte() {
    node -e '
        const fs = require("node:fs");
        const fd = fs.openSync(process.argv[1], "r+");
        const byte = Buffer.alloc(1);
        if (fs.readSync(fd, byte, 0, 1, 0) !== 1) throw new Error("Cannot flip a byte in an empty file");
        byte[0] ^= 1;
        if (fs.writeSync(fd, byte, 0, 1, 0) !== 1) throw new Error("Cannot write the flipped byte");
        fs.closeSync(fd);
    ' "$1"
}

for control in manifest-byte different-key legacy-signature trusted-comment wrong-board archive-byte; do
    cp "$dir/$name" "$dir/$name.minisig" "$scratch/"
    key=$pubkey
    target=$board
    expected="signature-invalid"
    case "$control" in
        manifest-byte) flip_byte "$manifest" ;;
        different-key)
            key_mode=()
            if [[ $(minisign -v) =~ ^minisign\ [2-9]\. ]]; then key_mode=(-E); fi
            minisign -G ${key_mode[@]+"${key_mode[@]}"} -W -p "$scratch/other.pub" -s "$scratch/other.key" >/dev/null
            key=$scratch/other.pub ;;
        legacy-signature)
            rm -- "$signature"
            minisign -S -l -s "$seckey" -m "$manifest" -t "$comment" ;;
        trusted-comment)
            rm -- "$signature"
            minisign -S -s "$seckey" -m "$manifest" \
                -t "singz-box-update schema=1 kind=app version=$wrong_version" ;;
        wrong-board) target=$wrong_board; expected="wrong-target" ;;
        archive-byte)
            rm -- "$scratch/$archive"
            cp "$dir/$archive" "$scratch/$archive"
            flip_byte "$scratch/$archive"
            expected="archive-hash" ;;
    esac
    status=0
    output=$("$tool/verify.sh" --dir "$scratch" --pubkey "$key" --board "$target" 2>&1) || status=$?
    [[ $status == 1 && $output == "$expected:"* ]] ||
        fail "$control: expected $expected with exit 1, got exit $status: $output"
    if [[ $control == trusted-comment && $output != 'signature-invalid: trusted comment' ]]; then
        fail "$control: expected refusal of a valid signature with the wrong trusted comment: $output"
    fi
    printf '%s: refused with %s\n' "$control" "$expected"
done
