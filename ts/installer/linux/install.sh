#!/bin/sh
# Install Gobana for this Linux account (no root needed), from the unpacked gobana-linux-<arch>.tar.gz:
#   ~/.local/share/gobana/app   the app and its own Node runtime
#   ~/.local/bin/gobana         the command
#   an app-menu entry, and a systemd user service so it starts at login (`gobana autostart on`)
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/gobana"
BIN="$HOME/.local/bin"
mkdir -p "$DEST" "$BIN"
# replacing the Python version (a uv tool)? remove it first: it owns ~/.local/bin/gobana, which this writes next
UV="$(command -v uv 2>/dev/null || true)"; [ -z "$UV" ] && [ -x "$HOME/.local/bin/uv" ] && UV="$HOME/.local/bin/uv"
for t in connorgo gobana; do      # (connorgo: its name before the rename to Gobana)
    if [ -n "$UV" ] && "$UV" tool list 2>/dev/null | grep -q "^$t "; then
        echo "Replacing the Python version of Gobana (your logins and settings stay)"
        "$UV" tool uninstall "$t" >/dev/null 2>&1 || true
    fi
done
# a copy installed before the rename to Gobana (ConnorGo): its app folder, command and menu entry go; its login item is
# replaced by `gobana autostart on` below, and ~/.connorgo (your logins) moves to ~/.gobana when Gobana first starts
OLD="${XDG_DATA_HOME:-$HOME/.local/share}/connorgo"
if [ -d "$OLD/app" ]; then
    echo "Replacing ConnorGo (now Gobana)"
    "$OLD/app/node" "$OLD/app/connorgo.js" autostart off >/dev/null 2>&1 || true
    rm -rf "$OLD" "$BIN/connorgo" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/connorgo.desktop" \
           "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps/connorgo.png"
fi
# an older copy keeps running from the old files until it restarts; replace the files, keep ~/.gobana (your data)
rm -rf "$DEST/app.new"
cp -R "$HERE/app" "$DEST/app.new"
rm -rf "$DEST/app.old"
[ -d "$DEST/app" ] && mv "$DEST/app" "$DEST/app.old"
mv "$DEST/app.new" "$DEST/app"
rm -rf "$DEST/app.old"
cp "$HERE/uninstall.sh" "$DEST/uninstall.sh"
chmod 755 "$DEST/app/node" "$DEST/uninstall.sh"
cat > "$BIN/gobana" <<SH
#!/bin/sh
exec "$DEST/app/node" "$DEST/app/gobana.js" "\$@"
SH
chmod 755 "$BIN/gobana"
# the app menu (desktop Linux)
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APPS" "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps"
cp "$DEST/app/static/icon-512.png" "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps/gobana.png"
cat > "$APPS/gobana.desktop" <<DT
[Desktop Entry]
Type=Application
Name=Gobana
Comment=Play on the online Go servers
Exec="$BIN/gobana" open
Icon=gobana
Terminal=false
Categories=Game;BoardGame;
DT
# a Python copy (uv tool) uses the same service name: `autostart on` below rewrites it to run this one
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    "$BIN/gobana" autostart on
else
    echo "No systemd user session here: start Gobana with: $BIN/gobana"
fi
case ":$PATH:" in *":$BIN:"*) ;; *) echo "Add $BIN to your PATH to use the gobana command in a terminal." ;; esac
echo "Gobana is installed. Open http://localhost:${GOBANA_PORT:-8101} (or Gobana in your app menu)."
