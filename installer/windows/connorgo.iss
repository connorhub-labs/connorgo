; ConnorGo-Setup.exe (Inno Setup 6). Built by .github/workflows/installers.yml:
;   ISCC /DAppVersion=0.9.8 /DSpec="connorgo[playgo,tray] @ https://github.com/connorhub-labs/connorgo/archive/<commit>.zip" connorgo.iss
; Installs for the signed-in user only (no admin prompt): uv, ConnorGo with its tray icon, start at login,
; a Start menu shortcut, and an entry in Settings > Apps to uninstall it.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Spec
  #define Spec "connorgo[playgo,tray] @ https://github.com/connorhub-labs/connorgo/archive/refs/heads/main.zip"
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

[Messages]
WelcomeLabel2=This sets up ConnorGo, a web app for playing on the online Go servers, for your Windows account.%n%nIt downloads what it needs (about 60 MB the first time), so stay online. It takes a minute or two. ConnorGo then starts by itself when you log in, with a Go stone icon in the tray, and opens in your browser at http://localhost:8101.
FinishedLabel=ConnorGo is installed and running. It starts by itself when you log in; use the Go stone icon in the tray or the ConnorGo shortcut in the Start menu to open it.

[Files]
Source: "install.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "uninstall.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "icon.ico"; DestDir: "{app}"; Flags: ignoreversion

[INI]
Filename: "{app}\ConnorGo.url"; Section: "InternetShortcut"; Key: "URL"; String: "http://localhost:8101"
Filename: "{app}\ConnorGo.url"; Section: "InternetShortcut"; Key: "IconFile"; String: "{app}\icon.ico"
Filename: "{app}\ConnorGo.url"; Section: "InternetShortcut"; Key: "IconIndex"; String: "0"

[Icons]
Name: "{userprograms}\ConnorGo"; Filename: "{app}\ConnorGo.url"; IconFilename: "{app}\icon.ico"

[Run]
Filename: "http://localhost:8101"; Description: "Open ConnorGo now"; Flags: postinstall shellexec nowait skipifsilent

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\uninstall.ps1"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveConnorGo"

[UninstallDelete]
Type: files; Name: "{app}\ConnorGo.url"
Type: files; Name: "{app}\install.log"

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
  Params: String;
begin
  if CurStep = ssPostInstall then
  begin
    WizardForm.StatusLabel.Caption := 'Downloading and setting up ConnorGo (a minute or two)...';
    WizardForm.ProgressGauge.Style := npbstMarquee;
    Params := '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\install.ps1') + '" -Spec "' + '{#Spec}' + '"';
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params, '', SW_HIDE,
                ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
      SuppressibleMsgBox('ConnorGo could not be set up. Check that you are online and run the setup again.' + #13#10#13#10 +
             'Details are in ' + ExpandConstant('{app}\install.log') + ' (you can send it with a problem report).',
             mbError, MB_OK, IDOK);
    WizardForm.ProgressGauge.Style := npbstNormal;
  end;
end;
