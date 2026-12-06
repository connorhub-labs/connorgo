#!/bin/bash
# Build Gobana.pkg for the TypeScript desktop version (unsigned).
# Usage: ts/installer/mac/build.sh <version> <app folder (ts/build/app)> <node binary (universal)> <output dir>
# The pkg puts Gobana.app in /Applications (the app files plus its own Node runtime: nothing to download), then
# the postinstall script makes it the signed-in user's, starts it at login with the menu-bar icon, and opens it.
set -euo pipefail
VERSION="$1"; APPSRC="$2"; NODE="$3"; OUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
ROOT="$WORK/root"
APP="$ROOT/Applications/Gobana.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$WORK/scripts" "$OUT"
cp -R "$APPSRC" "$APP/Contents/Resources/app"
cp "$NODE" "$APP/Contents/Resources/app/node"
chmod 755 "$APP/Contents/Resources/app/node"
[ -f "$(dirname "$NODE")/NODE-LICENSE" ] && cp "$(dirname "$NODE")/NODE-LICENSE" "$APP/Contents/Resources/app/"
# the app's icon, from the page's 512 px icon
ICONSET="$WORK/icon.iconset"; mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s "$APPSRC/static/icon-512.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2)); [ $d -le 512 ] && sips -z $d $d "$APPSRC/static/icon-512.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Gobana.icns"
cat > "$APP/Contents/MacOS/Gobana" <<'SH'
#!/bin/bash
# Double-clicking Gobana.app: open Gobana in its own window (starting it first if needed)
APPDIR="$(cd "$(dirname "$0")/../Resources/app" && pwd)"
exec "$APPDIR/node" "$APPDIR/gobana.js" open
SH
chmod 755 "$APP/Contents/MacOS/Gobana"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Gobana</string>
  <key>CFBundleDisplayName</key><string>Gobana</string>
  <key>CFBundleIdentifier</key><string>com.gobana.app</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleExecutable</key><string>Gobana</string>
  <key>CFBundleIconFile</key><string>Gobana</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
cp "$HERE/uninstall.sh" "$APP/Contents/Resources/uninstall.sh"
cp "$HERE/postinstall" "$WORK/scripts/postinstall"
chmod 755 "$WORK/scripts/postinstall"
pkgbuild --root "$ROOT" --scripts "$WORK/scripts" --identifier com.gobana.installer --version "$VERSION" \
    --install-location / "$WORK/gobana-core.pkg"
cat > "$WORK/distribution.xml" <<EOF2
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
EOF2
productbuild --distribution "$WORK/distribution.xml" --resources "$HERE/resources" --package-path "$WORK" "$OUT/Gobana.pkg"
echo "built $OUT/Gobana.pkg"
