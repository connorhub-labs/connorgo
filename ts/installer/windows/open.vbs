' Opens ConnorGo in its own app window (starting it first if it isn't running), with no console window.
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run """" & dir & "\app\node.exe"" """ & dir & "\app\connorgo.js"" open", 0, False
