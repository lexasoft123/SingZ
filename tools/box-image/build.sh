#!/usr/bin/env bash
set -euo pipefail

tool=$(cd "$(dirname "$0")" && pwd -P)
source_tree=$(cd "$tool/../.." && pwd -P)
# shellcheck source=tools/box-image/image-common.sh
source "$tool/image-common.sh"

deb=
out=
version_check=false
rehearsal_args=()
while (($#)); do
    case "$1" in
        --deb) deb=${2:?Missing --deb value}; shift 2 ;;
        --out) out=${2:?Missing --out value}; shift 2 ;;
        --version-check) version_check=true; shift ;;
        --allow-missing-levels)
            [[ ${CI:-} != true ]] || fail 'The missing levels override is for local rehearsals'
            rehearsal_args+=(--build-arg ALLOW_MISSING_LEVELS=1)
            shift ;;
        *) fail "usage: $0 --deb <file> --out <dir> [--version-check] [--allow-missing-levels]" ;;
    esac
done
[[ -f $deb && -n $out ]] || fail 'A Box .deb and output directory are required'
[[ -n ${BOX_USER:-} && -n ${BOX_UID:-} ]] || fail 'BOX_USER and BOX_UID are both required'
[[ $BOX_USER =~ ^[a-z_][a-z0-9_-]{0,30}$ && $BOX_UID =~ ^[1-9][0-9]{0,9}$ ]] ||
    fail 'BOX_USER must be a Linux account name and BOX_UID a nonzero numeric uid'

[[ $(dpkg-deb -f "$deb" Package) == singz-box ]] || fail 'Expected the singz-box Debian package'
arch=$(dpkg-deb -f "$deb" Architecture)
version=$(app_version_from_deb "$(dpkg-deb -f "$deb" Version)")
case "$arch" in arm64|amd64) ;; *) fail 'Expected an arm64 or amd64 Box package' ;; esac
deb_name=SingZ-Box-$version-linux-$arch.deb
[[ ${deb##*/} == "$deb_name" ]] || fail "Expected installer named $deb_name"
if "$version_check"; then
    [[ ${GITHUB_REF:-} == "refs/tags/v$version" ]] || fail 'Release tag and Box .deb version differ'
fi
commit=${SOURCE_COMMIT:-$(git -C "$source_tree" rev-parse HEAD)}
epoch=${SOURCE_DATE_EPOCH:-$(git -C "$source_tree" show -s --format=%ct "$commit")}
[[ $commit =~ ^[0-9a-f]{40}$ && $epoch =~ ^[0-9]+$ ]] || fail 'Invalid source commit or epoch'
if [[ $(git -C "$source_tree" rev-parse --show-toplevel 2>/dev/null || true) == "$source_tree" ]]; then
    app_version=$(git -C "$source_tree" show "$commit:package.json" |
        node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
else
    app_version=$(node -p 'require(process.argv[1]).version' "$source_tree/package.json")
fi
[[ $version == "$app_version" ]] || fail 'App package.json and Box .deb version differ'
created=$(date -u -d "@$epoch" '+%Y-%m-%dT%H:%M:%SZ')

prepare_output "$out"
mkdir "$scratch/context"
cp "$deb" "$scratch/context/payload.deb"
cp "$source_tree/resources/linux/box-levels.json" "$scratch/context/box-levels.json"
deb_sha=$(sha256sum "$scratch/context/payload.deb")
deb_sha=${deb_sha%% *}
levels=$(node -e '
    const levels = require(process.argv[1]);
    const values = ["hostLevel", "contractMin", "contractMax", "stateSchema"].map(key => levels[key]);
    if (values.some(value => !Number.isInteger(value) || value < 1 || value > 9999) || values[1] > values[2]) {
        throw new Error("Invalid Box levels");
    }
    console.log(...values);
' "$scratch/context/box-levels.json")
read -r host_level contract_min contract_max state_schema <<< "$levels"

image_name=localhost/singz-box:$version
podman build --quiet --no-cache --layers=false --platform "linux/$arch" --timestamp "$epoch" \
    --build-arg BOX_USER --build-arg BOX_UID "${rehearsal_args[@]}" --tag "$image_name" --iidfile "$scratch/iid" \
    --label "io.singz.box.version=$version" --label "io.singz.box.host-level=$host_level" \
    --label "io.singz.box.contract-min=$contract_min" --label "io.singz.box.contract-max=$contract_max" \
    --label "io.singz.box.state-schema=$state_schema" --label "io.singz.box.deb-sha256=$deb_sha" \
    --label "org.opencontainers.image.revision=$commit" --label "org.opencontainers.image.created=$created" \
    --file "$tool/Containerfile" "$scratch/context"
image_id=$(cat "$scratch/iid")
image_id=${image_id#sha256:}
[[ $image_id =~ ^[0-9a-f]{64}$ ]] || fail 'Podman did not return an image ID'
# Save by the required tag and reject a conflicting build in the same store.
tag_id=$(podman image inspect --format '{{.Id}}' "$image_name")
[[ ${tag_id#sha256:} == "$image_id" ]] ||
    fail 'Box image tag changed during build'
podman image inspect "$image_id" > "$scratch/inspect.json"
node "$tool/artifact.cjs" config "$scratch/inspect.json" "$arch" "$BOX_USER" "$BOX_UID"
check_image_size "$image_id"

board=$(board_for_arch "$arch")
archive=singz-box-app-$version-$board-$arch.tar.zst
save_image "$image_name" "$archive"

record_image_inventory "$tool/inventory.sh" "$image_id" "$BOX_UID" "$scratch/singz-box-app-$version-packages.txt" \
    "$scratch/file-hashes.txt" "$scratch/files.txt"
(( $(stat --format=%s "$scratch/singz-box-app-$version-packages.txt") <= 1048576 )) ||
    fail 'Package inventory exceeds the 1 MiB limit'
podman run --rm --interactive --network none --pull never --entrypoint /bin/bash "$image_id" -s -- bundled "$arch" \
    < "$tool/inventory.sh" > "$scratch/bundled.json"
node "$tool/artifact.cjs" facts "$scratch/inspect.json" "$scratch/$archive" "$deb_name" \
    "$version" "$commit" "$deb_sha" "$scratch/context/box-levels.json" "$scratch/bundled.json" > "$scratch/image-facts.json"
mv "$scratch/$archive" "$scratch/singz-box-app-$version-packages.txt" "$scratch/file-hashes.txt" \
    "$scratch/files.txt" "$scratch/image-facts.json" "$out/"
