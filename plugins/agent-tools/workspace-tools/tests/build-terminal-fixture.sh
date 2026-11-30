#!/bin/sh
set -eu

# Build a minimal amd64 Linux test image when the Docker daemon cannot pull an image.
root="$(mktemp -d /tmp/kernelbrand-workspace-docker.XXXXXXXX)"
trap 'rm -rf -- "$root"' EXIT HUP INT TERM

copy_libs() {
  ldd "$1" | awk '{ for (i=1; i<=NF; i++) if ($i ~ /^\//) print $i }' |
    while read -r path; do cp -L --parents "$path" "$root"; done
}

for name in dash timeout stty cat mkdir sed grep mv ls head wc sleep touch rm env; do
  path="$(command -v "$name")"
  cp -L --parents "$path" "$root"
  copy_libs "$path"
done
mkdir -p "$root/bin" "$root/usr/local/bin" "$root/tmp" "$root/dev"
ln -s "$(command -v dash)" "$root/bin/sh"
archive="$(mktemp /tmp/kernelbrand-linux-node.XXXXXXXX)"
trap 'rm -f -- "$archive"; rm -rf -- "$root"' EXIT HUP INT TERM
curl --fail --silent --show-error --max-time 120 \
  https://registry.npmjs.org/node-linux-x64/-/node-linux-x64-24.14.0.tgz > "$archive"
tar -xzOf "$archive" package/bin/node > "$root/usr/local/bin/node"
chmod 755 "$root/usr/local/bin/node"
copy_libs "$root/usr/local/bin/node"
tar -C "$root" -c . | docker import - kernelbrand-terminal-fixture:local
docker run --rm --network none kernelbrand-terminal-fixture:local node --version
