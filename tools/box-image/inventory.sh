#!/usr/bin/env bash
# Fed to bash inside the image. Keep package ownership and file listings
# independent so changes in packages do not hide filesystem differences.
set -euo pipefail
export LC_ALL=C
case "$1" in
    inventory)
        [[ $(id -u) == "$2" && $(id -g) == "$2" ]] ||
            { echo 'image-config: runtime uid or gid differs' >&2; exit 1; }
        for command in tini python3 wayvnc; do
            command -v "$command" >/dev/null || { echo "image-config: $command is missing" >&2; exit 1; }
        done
        fonts=$(fc-list :lang=zh)
        [[ -n $fonts ]] || { echo 'image-config: CJK font is missing' >&2; exit 1; }
        cat /usr/local/share/singz-box-image/packages.txt
        ;;
    bundled)
        case "$2" in
            amd64) arch=x64 ;;
            arm64) arch=arm64 ;;
            *) exit 1 ;;
        esac
        pitch=/opt/singz-box/resources/pitch/crepe-tiny.bin
        splitter=/opt/singz-box/resources/engines/gpu-splitter-linux-$arch.tar.gz
        [[ -s $pitch && -s $splitter ]] || { echo 'image-inventory: bundled model or splitter pack missing' >&2; exit 1; }
        printf '{"pitchModelBytes":%s,"gpuSplitterPackBytes":%s}\n' \
            "$(stat --format=%s "$pitch")" "$(stat --format=%s "$splitter")"
        ;;
    hashes)
        find /opt /usr /etc \
            \( -path /etc/hostname -o -path /etc/hosts -o -path /etc/machine-id \
               -o -path /var/lib/dbus/machine-id \) -prune -o -type f -print0 |
            sort -z | xargs -0 -r sha256sum
        ;;
    files)
        find / -xdev \( -type f -o -type l \) -print | sort
        ;;
    *) exit 1 ;;
esac
