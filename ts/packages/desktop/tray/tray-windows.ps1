# The Gobana icon in the Windows tray: open the page, see whether it's running, restart it.
# A separate small process started at login next to Gobana, so a problem here never takes the server down.
# Plain PowerShell + Windows Forms: nothing to install.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$app = Split-Path -Parent $PSScriptRoot
$node = Join-Path $app 'node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
$entry = Join-Path $app 'gobana.js'
$port = if ($env:GOBANA_PORT) { $env:GOBANA_PORT } else { '8101' }
$probe = "http://127.0.0.1:$port/api/settings"
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'

if ($args -contains '--check') { [void][System.Drawing.Icon]::new((Join-Path $PSScriptRoot 'icon.ico')); 'tray ok'; exit 0 }

function Test-Running {
    try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 $probe).StatusCode -eq 200 } catch { $false }
}
function Open-Gobana { Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$entry`"", 'open') }
function Restart-Gobana {
    # (connorgo.js and ConnorGo.vbs: a copy installed before the rename to Gobana)
    Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*gobana.js*serve*' -or $_.CommandLine -like '*connorgo.js*serve*' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $vbs = Join-Path $startup 'Gobana.vbs'
    if (-not (Test-Path $vbs)) { $vbs = Join-Path $startup 'ConnorGo.vbs' }
    if (Test-Path $vbs) { Start-Process wscript -ArgumentList "`"$vbs`"" }
    else { Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @("`"$entry`"", 'serve') }
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.Icon]::new((Join-Path $PSScriptRoot 'icon.ico'))
$icon.Text = 'Gobana'
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('Open Gobana'); $open.Font = New-Object System.Drawing.Font($open.Font, [System.Drawing.FontStyle]::Bold)
$state = $menu.Items.Add('Checking…'); $state.Enabled = $false
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$restart = $menu.Items.Add('Restart Gobana')
$hide = $menu.Items.Add('Hide this icon')
$open.add_Click({ Open-Gobana })
$restart.add_Click({ Restart-Gobana })
$hide.add_Click({ $icon.Visible = $false; [System.Windows.Forms.Application]::Exit() })
$icon.add_MouseDoubleClick({ Open-Gobana })
$icon.add_MouseClick({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Open-Gobana } })
$icon.ContextMenuStrip = $menu
$update = {
    $up = Test-Running
    $state.Text = if ($up) { 'Gobana is running' } else { "Gobana isn't running" }
    $icon.Text = if ($up) { 'Gobana' } else { "Gobana (not running)" }
}
& $update
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 10000
$timer.add_Tick($update)
$timer.Start()
$icon.Visible = $true
[System.Windows.Forms.Application]::Run()
$icon.Dispose()
