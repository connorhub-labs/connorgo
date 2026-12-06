; Gobana-Setup.exe (Inno Setup 6). Built by .github/workflows/installers.yml:
;   ISCC /DAppVersion=0.9.8 /DSpec="gobana[playgo,tray] @ https://github.com/connorhub-labs/gobana/archive/<commit>.zip" gobana.iss
; Installs for the signed-in user only (no admin prompt): uv, Gobana with its tray icon, start at login,
; a Start menu shortcut, and an entry in Settings > Apps to uninstall it.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Spec
  #define Spec "gobana[playgo,tray] @ https://github.com/connorhub-labs/gobana/archive/refs/heads/main.zip"
#endif

[Setup]
AppId={{6B8F4E2A-3C1D-4F7B-9A5E-2D0C8B1F7E43}
AppName=Gobana
AppVersion={#AppVersion}
AppPublisher=connorhub-labs
AppPublisherURL=https://github.com/connorhub-labs/gobana
AppSupportURL=https://github.com/connorhub-labs/gobana
DefaultDirName={localappdata}\Gobana
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputBaseFilename=Gobana-Setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\icon.ico
UninstallDisplayName=Gobana
WizardStyle=modern
Compression=lzma2
SolidCompression=yes
CloseApplications=no

[Messages]
WelcomeLabel2=This sets up Gobana, a web app for playing on the online Go servers, for your Windows account.%n%nIt downloads what it needs (about 60 MB the first time), so stay online. It takes a minute or two. Gobana then starts by itself when you log in, with a Go stone icon in the tray, and opens in its own window (or your browser at http://localhost:8101).
FinishedLabel=Gobana is installed and running. It starts by itself when you log in; use the Go stone icon in the tray or the Gobana shortcut in the Start menu to open it.

[Files]
Source: "install.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "uninstall.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "open.vbs"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\Gobana"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\open.vbs"""; IconFilename: "{app}\icon.ico"; Comment: "Open Gobana in its own window"

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\open.vbs"""; Description: "Open Gobana now"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\uninstall.ps1"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveGobana"

[UninstallDelete]
Type: files; Name: "{app}\Gobana.url"
Type: files; Name: "{app}\open.vbs"
Type: files; Name: "{app}\install.log"

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  Params: String;
begin
  if CurStep = ssPostInstall then
  begin
    WizardForm.StatusLabel.Caption := 'Downloading and setting up Gobana (a minute or two)...';
    WizardForm.ProgressGauge.Style := npbstMarquee;
    Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\install.ps1') + '" -Spec "' + '{#Spec}' + '"';
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '', SW_HIDE,
                ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
      SuppressibleMsgBox('Gobana could not be set up. Check that you are online and run the setup again.' + #13#10#13#10 +
             'Details are in ' + ExpandConstant('{app}\install.log') + ' (you can send it with a problem report).',
             mbError, MB_OK, IDOK);
    WizardForm.ProgressGauge.Style := npbstNormal;
  end;
end;
