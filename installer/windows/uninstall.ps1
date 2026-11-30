# Run by the ConnorGo uninstaller (Settings > Apps > ConnorGo > Uninstall).
# Stops ConnorGo and its tray icon, removes them from login, and uninstalls the program.
# Your logins and game logs in %USERPROFILE%\.connorgo stay; delete that folder to remove them too.
$ErrorActionPreference = 'Continue'
$bin = Join-Path $env:USERPROFILE '.local\bin'
$uv = Join-Path $bin 'uv.exe'
if (-not (Test-Path $uv)) { $found = Get-Command uv -ErrorAction SilentlyContinue; if ($found) { $uv = $found.Source } }
$cg = Join-Path $bin 'connorgo.exe'
if (Test-Path $uv) { $t = (& $uv tool dir --bin 2>$null); if ($t) { $cg = Join-Path $t.Trim() 'connorgo.exe' } }
if (Test-Path $cg) { & $cg autostart off | Out-Null }
# in case the program was already partly removed: stop anything still running and remove the login items
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*-m connorgo*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
Remove-Item (Join-Path $startup 'ConnorGo.vbs'), (Join-Path $startup 'ConnorGo Tray.vbs') -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
if (Test-Path $uv) { & $uv tool uninstall connorgo }
exit 0
