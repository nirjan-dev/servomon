#!/bin/sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"

# Run the documented block unchanged, with only download and privilege seams stubbed.
awk '/^release=https:/ { block=1 } block && /^```/ { exit } block { print }' \
    "$repo/docs-site/agent-install.md" > instructions.sh
printf 'fixture installer\n' > install.sh
sha256sum install.sh > SHA256SUMS

curl() {
    case "$2" in
        */"${failed_download:-never}") return 22 ;;
    esac
}
sudo() { touch ran-installer; }

# Invoke in a shell without errexit, as when pasting into an interactive shell.
check() (
    set +e
    . ./instructions.sh
)

check
[ -f ran-installer ]
rm ran-installer
printf 'corrupt installer\n' > install.sh
if check || [ -f ran-installer ]; then
    echo 'Unverified installer reached sudo' >&2
    exit 1
fi
printf 'fixture installer\n' > install.sh
for failed_download in install.sh SHA256SUMS; do
    if check || [ -f ran-installer ]; then
        echo "Failed download of $failed_download reached sudo with stale files present" >&2
        exit 1
    fi
done
