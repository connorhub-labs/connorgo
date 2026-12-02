#!/bin/bash
# Remove ConnorGo from this Mac (your logins and game logs in ~/.connorgo stay; delete that folder to remove them).
/usr/local/bin/connorgo autostart off 2>/dev/null || true
sudo rm -rf /Applications/ConnorGo.app /usr/local/bin/connorgo
sudo pkgutil --forget com.connorgo.installer >/dev/null 2>&1 || true
echo "ConnorGo is uninstalled."
