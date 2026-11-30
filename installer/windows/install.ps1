# ConnorGo setup, run by ConnorGo-Setup.exe for the signed-in user (no admin needed).
# 1. uv (the tool that installs ConnorGo and its own Python), if it isn't here yet
# 2. ConnorGo itself, with the tray icon
# 3. start it now and at every login
# Everything is logged to %LOCALAPPDATA%\ConnorGo\install.log, which the setup app points to if something fails.
param([Parameter(Mandatory = $true)][string]$Spec)

$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'ConnorGo'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$log = Join-Path $dir 'install.log'
Start-Transcript -Path $log -Force | Out-Null
try {
    if ($env:CONNORGO_INSTALL_SPEC) { $Spec = $env:CONNORGO_INSTALL_SPEC }     # tests install from a local build
    Write-Output "Installing: $Spec"
    $bin = Join-Path $env:USERPROFILE '.local\bin'
    $uv = Join-Path $bin 'uv.exe'
    if (-not (Test-Path $uv)) {
        $found = Get-Command uv -ErrorAction SilentlyContinue
        if ($found) {
            $uv = $found.Source
        } else {
            Write-Output 'Installing uv'
            & powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://astral.sh/uv/install.ps1 | iex'
            if (-not (Test-Path $uv)) { throw "uv didn't install (no $uv)" }
        }
    }
    & $uv tool install --force --python 3.12 $Spec
    if ($LASTEXITCODE -ne 0) { throw "uv tool install failed ($LASTEXITCODE)" }
    $tools = (& $uv tool dir --bin).Trim()
    $cg = Join-Path $tools 'connorgo.exe'
    if (-not (Test-Path $cg)) { throw "connorgo.exe wasn't installed in $tools" }
    & $cg autostart on
    if ($LASTEXITCODE -ne 0) { throw "starting ConnorGo failed ($LASTEXITCODE)" }
    # wait until it answers, so "Open ConnorGo" at the end works straight away
    $ok = $false
    foreach ($i in 1..30) {
        try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://localhost:8101/api/settings | Out-Null; $ok = $true; break }
        catch { Start-Sleep -Seconds 1 }
    }
    if (-not $ok) { throw "ConnorGo was installed but isn't answering on http://localhost:8101" }
    Write-Output 'ConnorGo is installed and running.'
    exit 0
} catch {
    Write-Output "FAILED: $_"
    exit 1
} finally {
    Stop-Transcript | Out-Null
}
