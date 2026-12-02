#!/bin/sh
# Install ConnorGo for this Linux account (no root needed), from the unpacked connorgo-linux-<arch>.tar.gz:
#   ~/.local/share/connorgo/app   the app and its own Node runtime
#   ~/.local/bin/connorgo         the command
#   an app-menu entry, and a systemd user service so it starts at login (`connorgo autostart on`)
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/connorgo"
BIN="$HOME/.local/bin"
mkdir -p "$DEST" "$BIN"
# replacing the Python version (a uv tool)? remove it first: it owns ~/.local/bin/connorgo, which this writes next
UV="$(command -v uv 2>/dev/null || true)"; [ -z "$UV" ] && [ -x "$HOME/.local/bin/uv" ] && UV="$HOME/.local/bin/uv"
if [ -n "$UV" ] && "$UV" tool list 2>/dev/null | grep -q '^connorgo '; then
    echo "Replacing the Python version of ConnorGo (your logins and settings in ~/.connorgo stay)"
    "$UV" tool uninstall connorgo >/dev/null 2>&1 || true
fi
# an older copy keeps running from the old files until it restarts; replace the files, keep ~/.connorgo (your data)
rm -rf "$DEST/app.new"
cp -R "$HERE/app" "$DEST/app.new"
rm -rf "$DEST/app.old"
[ -d "$DEST/app" ] && mv "$DEST/app" "$DEST/app.old"
mv "$DEST/app.new" "$DEST/app"
rm -rf "$DEST/app.old"
cp "$HERE/uninstall.sh" "$DEST/uninstall.sh"
chmod 755 "$DEST/app/node" "$DEST/uninstall.sh"
cat > "$BIN/connorgo" <<SH
#!/bin/sh
exec "$DEST/app/node" "$DEST/app/connorgo.js" "\$@"
SH
chmod 755 "$BIN/connorgo"
# the app menu (desktop Linux)
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APPS" "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps"
cp "$DEST/app/static/icon-512.png" "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps/connorgo.png"
cat > "$APPS/connorgo.desktop" <<DT
[Desktop Entry]
Type=Application
Name=ConnorGo
Comment=Play on the online Go servers
Exec="$BIN/connorgo" open
Icon=connorgo
Terminal=false
Categories=Game;BoardGame;
DT
# a Python copy (uv tool) uses the same service name: `autostart on` below rewrites it to run this one
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    "$BIN/connorgo" autostart on
else
    echo "No systemd user session here: start ConnorGo with: $BIN/connorgo"
fi
case ":$PATH:" in *":$BIN:"*) ;; *) echo "Add $BIN to your PATH to use the connorgo command in a terminal." ;; esac
echo "ConnorGo is installed. Open http://localhost:${CONNORGO_PORT:-8101} (or ConnorGo in your app menu)."
