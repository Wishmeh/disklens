Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
shell.Run "pwsh -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\Launch-DiskLens.ps1""", 0, False
