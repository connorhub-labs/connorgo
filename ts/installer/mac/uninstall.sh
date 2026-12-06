#!/bin/bash
# Remove Gobana from this Mac (your logins and game logs in ~/.gobana stay; delete that folder to remove them).
/usr/local/bin/gobana autostart off 2>/dev/null || true
sudo rm -rf /Applications/Gobana.app /usr/local/bin/gobana
sudo pkgutil --forget com.gobana.installer >/dev/null 2>&1 || true
echo "Gobana is uninstalled."
