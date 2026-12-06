#!/bin/sh
# Build gobana-linux-<arch>.tar.gz. Usage: ts/installer/linux/build.sh <app folder> <node binary> <arch> <output dir>
set -eu
APPSRC="$1"; NODE="$2"; ARCH="$3"; OUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
mkdir -p "$WORK/gobana" "$OUT"
cp -R "$APPSRC" "$WORK/gobana/app"
cp "$NODE" "$WORK/gobana/app/node"
[ -f "$(dirname "$NODE")/NODE-LICENSE" ] && cp "$(dirname "$NODE")/NODE-LICENSE" "$WORK/gobana/app/"
cp "$HERE/install.sh" "$HERE/uninstall.sh" "$WORK/gobana/"
chmod 755 "$WORK/gobana/app/node" "$WORK/gobana/install.sh" "$WORK/gobana/uninstall.sh"
tar -czf "$OUT/gobana-linux-$ARCH.tar.gz" -C "$WORK" gobana
echo "built $OUT/gobana-linux-$ARCH.tar.gz"
