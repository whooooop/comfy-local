' Launch the Comfy Station tray fully hidden (no console, no PowerShell window).
' Autostart points here so logon brings up a tray icon and the station runs
' silently in the background.
Set sh = CreateObject("WScript.Shell")
scriptDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptDir & "tray.ps1"""
' 0 = hidden window, False = don't wait
sh.Run cmd, 0, False
