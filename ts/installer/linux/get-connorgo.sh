#!/bin/sh
# One-line install for Linux (x64 or ARM64, e.g. a Raspberry Pi):
#   curl -fsSL https://github.com/connorhub-labs/connorgo/releases/latest/download/get-connorgo.sh | sh
set -eu
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "ConnorGo has Linux builds for x64 and ARM64; this is $(uname -m)" >&2; exit 1 ;;
esac
URL="${CONNORGO_DOWNLOAD:-https://github.com/connorhub-labs/connorgo/releases/latest/download}/connorgo-linux-$ARCH.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
echo "Downloading $URL"
curl -fsSL "$URL" -o "$TMP/c.tar.gz"
tar -xzf "$TMP/c.tar.gz" -C "$TMP"
sh "$TMP/connorgo/install.sh"
