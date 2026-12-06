#!/bin/bash
# Build Gobana.pkg (unsigned). Usage: installer/mac/build.sh <version> "<install spec>" <output dir>
#   spec, e.g.: gobana[playgo,tray] @ https://github.com/connorhub-labs/gobana/archive/<commit>.zip
set -euo pipefail
VERSION="$1"; SPEC="$2"; OUT="$3"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
mkdir -p "$WORK/scripts" "$WORK/pkgs" "$OUT"
cp "$HERE/scripts/postinstall" "$WORK/scripts/postinstall"
chmod 755 "$WORK/scripts/postinstall"
printf '%s' "$SPEC" > "$WORK/scripts/spec.txt"
pkgbuild --nopayload --scripts "$WORK/scripts" --identifier com.gobana.installer --version "$VERSION" \
    "$WORK/pkgs/gobana-core.pkg"
cat > "$WORK/distribution.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>Gobana</title>
  <welcome file="welcome.html" mime-type="text/html"/>
  <conclusion file="conclusion.html" mime-type="text/html"/>
  <options customize="never" require-scripts="false" hostArchitectures="x86_64,arm64" rootVolumeOnly="true"/>
  <domains enable_localSystem="true"/>
  <choices-outline><line choice="default"><line choice="com.gobana.installer"/></line></choices-outline>
  <choice id="default"/>
  <choice id="com.gobana.installer" visible="false"><pkg-ref id="com.gobana.installer"/></choice>
  <pkg-ref id="com.gobana.installer" version="$VERSION" onConclusion="none">gobana-core.pkg</pkg-ref>
</installer-gui-script>
EOF
productbuild --distribution "$WORK/distribution.xml" --resources "$HERE/resources" --package-path "$WORK/pkgs" \
    "$OUT/Gobana.pkg"
echo "built $OUT/Gobana.pkg"
