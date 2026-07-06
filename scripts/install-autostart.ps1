<#
.SYNOPSIS
  Install (or remove) the comfy-station autostart Scheduled Task.

.DESCRIPTION
  Registers a per-user task that starts the station at logon and restarts it if
  it crashes. The station runs headless ComfyUI itself (managed mode), so no
  desktop app is involved - but the task still runs in the interactive session
  so the CUDA/GPU stack behaves exactly as when you launch it by hand.

  Prefers the compiled comfy-station.exe (run "npm run build" first). Falls back
  to "npm start" (tsx) if the exe is not there yet.

.PARAMETER Token
  Optional shared secret for LAN access - stored as the STATION_TOKEN user env
  var (the station requires it for non-loopback clients).

.PARAMETER BindHost
  Optional host to bind (e.g. 0.0.0.0 for LAN). Stored as STATION_HOST.

.PARAMETER Uninstall
  Remove the task instead of installing it.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -BindHost 0.0.0.0 -Token "my-secret"
  powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Uninstall
#>
param(
  [string]$Token,
  [string]$BindHost,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$TaskName = 'ComfyStation'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
  } else {
    Write-Host "Task '$TaskName' not found - nothing to remove."
  }
  return
}

# Persist LAN settings as user env vars (the task inherits the user environment).
if ($Token)    { [Environment]::SetEnvironmentVariable('STATION_TOKEN', $Token, 'User'); Write-Host 'Set STATION_TOKEN (user).' }
if ($BindHost) { [Environment]::SetEnvironmentVariable('STATION_HOST',  $BindHost, 'User'); Write-Host "Set STATION_HOST=$BindHost (user)." }

# Always pin the data root so the exe finds processes/ + config regardless of cwd.
[Environment]::SetEnvironmentVariable('STATION_REPO_ROOT', $RepoRoot, 'User')

# Autostart the exe directly. It is a windowless (GUI-subsystem) app - no terminal
# ever - and it brings up its own tray icon at startup. So logon gives you a
# background station plus a tray control and never a console window.
$Exe = Join-Path $RepoRoot 'comfy-station.exe'
if (Test-Path $Exe) {
  $Action = New-ScheduledTaskAction -Execute $Exe -WorkingDirectory $RepoRoot
  Write-Host "Autostart: $Exe (windowless, self-tray)"
} else {
  $Npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
  if (-not $Npm) { throw 'comfy-station.exe not found. Run "npm run build" first.' }
  $Action = New-ScheduledTaskAction -Execute $Npm -Argument 'start' -WorkingDirectory $RepoRoot
  Write-Host 'comfy-station.exe not found - falling back to "npm start". Run "npm run build" for the windowless exe + tray.'
}

$Trigger  = New-ScheduledTaskTrigger -AtLogOn
$Principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null

Write-Host "Installed scheduled task '$TaskName' (starts at logon, restarts on failure)."
Write-Host "Start it now with:  Start-ScheduledTask -TaskName $TaskName"
