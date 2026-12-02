#!/bin/sh
# Build connorgo-linux-<arch>.tar.gz. Usage: ts/installer/linux/build.sh <app folder> <node binary> <arch> <output dir>
set -eu
APPSRC="$1"; NODE="$2"; ARCH="$3"; OUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
mkdir -p "$WORK/connorgo" "$OUT"
cp -R "$APPSRC" "$WORK/connorgo/app"
cp "$NODE" "$WORK/connorgo/app/node"
[ -f "$(dirname "$NODE")/NODE-LICENSE" ] && cp "$(dirname "$NODE")/NODE-LICENSE" "$WORK/connorgo/app/"
cp "$HERE/install.sh" "$HERE/uninstall.sh" "$WORK/connorgo/"
chmod 755 "$WORK/connorgo/app/node" "$WORK/connorgo/install.sh" "$WORK/connorgo/uninstall.sh"
tar -czf "$OUT/connorgo-linux-$ARCH.tar.gz" -C "$WORK" connorgo
echo "built $OUT/connorgo-linux-$ARCH.tar.gz"
