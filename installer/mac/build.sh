#!/bin/bash
# Build ConnorGo.pkg (unsigned). Usage: installer/mac/build.sh <version> "<install spec>" <output dir>
#   spec, e.g.: connorgo[playgo,tray] @ https://github.com/connorhub-labs/connorgo/archive/<commit>.zip
set -euo pipefail
VERSION="$1"; SPEC="$2"; OUT="$3"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
mkdir -p "$WORK/scripts" "$WORK/pkgs" "$OUT"
cp "$HERE/scripts/postinstall" "$WORK/scripts/postinstall"
chmod 755 "$WORK/scripts/postinstall"
printf '%s' "$SPEC" > "$WORK/scripts/spec.txt"
pkgbuild --nopayload --scripts "$WORK/scripts" --identifier com.connorgo.installer --version "$VERSION" \
    "$WORK/pkgs/connorgo-core.pkg"
cat > "$WORK/distribution.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>ConnorGo</title>
  <welcome file="welcome.html" mime-type="text/html"/>
  <conclusion file="conclusion.html" mime-type="text/html"/>
  <options customize="never" require-scripts="false" hostArchitectures="x86_64,arm64" rootVolumeOnly="true"/>
  <domains enable_localSystem="true"/>
  <choices-outline><line choice="default"><line choice="com.connorgo.installer"/></line></choices-outline>
  <choice id="default"/>
  <choice id="com.connorgo.installer" visible="false"><pkg-ref id="com.connorgo.installer"/></choice>
  <pkg-ref id="com.connorgo.installer" version="$VERSION" onConclusion="none">connorgo-core.pkg</pkg-ref>
</installer-gui-script>
EOF
productbuild --distribution "$WORK/distribution.xml" --resources "$HERE/resources" --package-path "$WORK/pkgs" \
    "$OUT/ConnorGo.pkg"
echo "built $OUT/ConnorGo.pkg"
