#!/bin/sh
# Remove ConnorGo (your logins and game logs in ~/.connorgo stay; delete that folder to remove them).
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/connorgo"
"$HOME/.local/bin/connorgo" autostart off 2>/dev/null || true
rm -f "$HOME/.local/bin/connorgo" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/connorgo.desktop" \
      "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/512x512/apps/connorgo.png"
rm -rf "$DEST"
echo "ConnorGo is uninstalled."
