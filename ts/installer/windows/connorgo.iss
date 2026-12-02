; ConnorGo-Setup.exe for the TypeScript desktop version (Inno Setup 6). Built by .github/workflows/ts-installers.yml:
;   node ts/tools/bundle.js, then put node.exe in ts/build/app, then
;   ISCC /DAppVersion=1.0.0 /DAppDir=<ts\build\app> ts\installer\windows\connorgo.iss
; Installs for the signed-in user only (no admin prompt), with nothing to download: the app and its own Node runtime.
; Then: start at login with the tray icon, a Start menu shortcut, `connorgo` on the PATH, and an uninstall entry.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef AppDir
  #define AppDir "..\..\build\app"
#endif

[Setup]
AppId={{6B8F4E2A-3C1D-4F7B-9A5E-2D0C8B1F7E43}
AppName=ConnorGo
AppVersion={#AppVersion}
AppPublisher=connorhub-labs
AppPublisherURL=https://github.com/connorhub-labs/connorgo
AppSupportURL=https://github.com/connorhub-labs/connorgo
DefaultDirName={localappdata}\ConnorGo
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputBaseFilename=ConnorGo-Setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\icon.ico
UninstallDisplayName=ConnorGo
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
CloseApplications=no
ChangesEnvironment=yes

[Messages]
WelcomeLabel2=This sets up ConnorGo, an app for playing on the online Go servers, for your Windows account.%n%nEverything it needs is in this file, so it takes only a moment. ConnorGo then starts by itself when you log in, with a Go stone icon in the tray, and opens in its own window.
FinishedLabel=ConnorGo is installed and running. It starts by itself when you log in; use the Go stone icon in the tray or the ConnorGo shortcut in the Start menu to open it.

[InstallDelete]
; the Python version's helper scripts, if this replaces it
Type: files; Name: "{app}\install.ps1"
Type: files; Name: "{app}\uninstall.ps1"
Type: files; Name: "{app}\ConnorGo.url"

[Files]
Source: "{#AppDir}\*"; DestDir: "{app}\app"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "open.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "connorgo.cmd"; DestDir: "{app}\bin"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\ConnorGo"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\open.vbs"""; IconFilename: "{app}\icon.ico"; Comment: "Open ConnorGo in its own window"

[Registry]
; `connorgo` in new terminals
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: NeedsAddPath(ExpandConstant('{app}\bin'))

[Run]
Filename: "{app}\app\node.exe"; Parameters: """{app}\app\connorgo.js"" autostart on"; StatusMsg: "Starting ConnorGo..."; Flags: runhidden waituntilterminated
Filename: "{sys}\wscript.exe"; Parameters: """{app}\open.vbs"""; Description: "Open ConnorGo now"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{app}\app\node.exe"; Parameters: """{app}\app\connorgo.js"" autostart off"; Flags: runhidden waituntilterminated; RunOnceId: "StopConnorGo"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\bin"

[Code]
function NeedsAddPath(Dir: string): Boolean;
var
  Path: string;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Path) then
  begin
    Result := True;
    exit;
  end;
  Result := Pos(';' + Uppercase(Dir) + ';', ';' + Uppercase(Path) + ';') = 0;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  Uv: String;
begin
  if CurStep = ssPostInstall then
  begin
    { replacing the Python version (a uv tool): remove it, so `connorgo` in a terminal is this one. Data stays. }
    Uv := ExpandConstant('{%USERPROFILE}\.local\bin\uv.exe');
    if FileExists(Uv) then
      Exec(Uv, 'tool uninstall connorgo', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
  if CurStep = ssInstall then
  begin
    { an older copy (Python or Node) keeps files open: stop it first. Python copies are removed from login too. }
    Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
         '-NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -like ''*-m connorgo*'' -or $_.CommandLine -like ''*connorgo.js*'' -or $_.CommandLine -like ''*tray-windows.ps1*'') -and $_.CommandLine -notlike ''*Get-CimInstance*'' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"',
         '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  end;
end;
