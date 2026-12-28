#!/usr/bin/env bash
set -euo pipefail

[[ $# == 2 ]] || { echo "usage: $0 <manifest> <version>" >&2; exit 1; }
signing_key=${BOX_UPDATE_SIGNING_KEY:?Box release signing key is required}
signing_password=${BOX_UPDATE_SIGNING_PASSWORD:?Box release signing password is required}
unset BOX_UPDATE_SIGNING_KEY BOX_UPDATE_SIGNING_PASSWORD
umask 077
key_dir=$(mktemp -d)
trap 'rm -rf -- "$key_dir"' EXIT
printf '%s\n' "$signing_key" > "$key_dir/signing.key"
printf '%s\n' "$signing_password" | minisign -S -s "$key_dir/signing.key" -m "$1" \
    -t "singz-box-update schema=1 kind=app version=$2"
