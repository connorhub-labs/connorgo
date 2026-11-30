' Opens ConnorGo in its own app window (no address bar) with Edge, Chrome or Brave; otherwise in the default browser.
Set sh = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
url = "http://localhost:8101"
rels = Array("\Microsoft\Edge\Application\msedge.exe", "\Google\Chrome\Application\chrome.exe", "\BraveSoftware\Brave-Browser\Application\brave.exe")
roots = Array("%ProgramFiles(x86)%", "%ProgramFiles%", "%LOCALAPPDATA%")
For Each r In rels
  For Each root In roots
    p = sh.ExpandEnvironmentStrings(root) & r
    If fs.FileExists(p) Then
      sh.Run """" & p & """ --app=" & url, 1, False
      WScript.Quit
    End If
  Next
Next
sh.Run url
