# ConnorGo setup, run by ConnorGo-Setup.exe for the signed-in user (no admin needed).
# 1. uv (the tool that installs ConnorGo and its own Python), if it isn't here yet
# 2. ConnorGo itself, with the tray icon
# 3. start it now and at every login
# Everything is logged to %LOCALAPPDATA%\ConnorGo\install.log, which the setup app points to if something fails.
param([Parameter(Mandatory = $true)][string]$Spec)

$ErrorActionPreference = 'Stop'
# started from PowerShell 7, Windows PowerShell inherits 7's module paths and can't load its own modules: reset them
$env:PSModulePath = @([Environment]::GetEnvironmentVariable('PSModulePath', 'Machine'),
                      (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'WindowsPowerShell\Modules')) -join ';'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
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
            # uv's official Windows build, straight from its GitHub releases (no second PowerShell, no policy prompts)
            $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'aarch64' } else { 'x86_64' }
            $url = "https://github.com/astral-sh/uv/releases/latest/download/uv-$arch-pc-windows-msvc.zip"
            Write-Output "Installing uv from $url"
            $zip = Join-Path $env:TEMP "uv-$([guid]::NewGuid()).zip"
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
            New-Item -ItemType Directory -Force -Path $bin | Out-Null
            Expand-Archive -Path $zip -DestinationPath $bin -Force
            Remove-Item $zip -ErrorAction SilentlyContinue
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
    # wait until it answers, so "Open ConnorGo" at the end works straight away. Ask 127.0.0.1 directly: ConnorGo
    # listens on IPv4 only, and on Windows "localhost" tries IPv6 first and takes ~2 s to fall back, which made every
    # short check time out. A slow first start (cold Python, antivirus scanning new files) isn't a failed install, so
    # after the wait we finish anyway and say so in the log.
    $ok = $false
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt 90) {
        try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 http://127.0.0.1:8101/api/settings | Out-Null; $ok = $true; break }
        catch { Start-Sleep -Seconds 1 }
    }
    if ($ok) { Write-Output 'ConnorGo is installed and running.' }
    else { Write-Output 'ConnorGo is installed but was still starting after 90 seconds; it may take a moment to open.' }
    exit 0
} catch {
    Write-Output "FAILED: $_"
    exit 1
} finally {
    Stop-Transcript | Out-Null
}
