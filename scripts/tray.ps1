# Comfy Station tray icon (Windows, no console).
# Shows station/ComfyUI status in the system tray and offers quick actions.
# Launched hidden via station-tray.vbs. Talks to the station over loopback HTTP.

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Base     = if ($env:STATION_BASE) { $env:STATION_BASE } else { 'http://127.0.0.1:5180' }
$Exe      = Join-Path $RepoRoot 'comfy-station.exe'
$LogFile  = Join-Path $RepoRoot '.runtime\server.log'
$OutDir   = Join-Path $RepoRoot 'outputs'
$Headers  = @{}
if ($env:STATION_TOKEN) { $Headers['Authorization'] = "Bearer $($env:STATION_TOKEN)" }

function New-DotIcon([System.Drawing.Color]$color) {
  $bmp = New-Object System.Drawing.Bitmap 16, 16
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $brush = New-Object System.Drawing.SolidBrush $color
  $g.FillEllipse($brush, 2, 2, 12, 12)
  $g.Dispose(); $brush.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$IconUp   = New-DotIcon ([System.Drawing.Color]::LimeGreen)   # station + comfy up
$IconWarn = New-DotIcon ([System.Drawing.Color]::Gold)        # station up, comfy down
$IconDown = New-DotIcon ([System.Drawing.Color]::Red)         # station unreachable

function Invoke-Station($method, $path) {
  try { return Invoke-RestMethod -Method $method -Uri "$Base$path" -Headers $Headers -TimeoutSec 5 }
  catch { return $null }
}

function Stop-Station {
  # Stop the daemon (it stops ComfyUI on shutdown); belt-and-braces kill :8000 too.
  Get-Process -Name 'comfy-station' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  $c = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
  if ($c) { $c.OwningProcess | Select-Object -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }
}

# --- tray icon + menu ---
$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = $IconDown
$ni.Text = 'Comfy Station: starting...'
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miStatus = $menu.Items.Add('Status: ...'); $miStatus.Enabled = $false
$menu.Items.Add('-') | Out-Null
$menu.Items.Add('Open ComfyUI (web)').Add_Click({ Start-Process 'http://127.0.0.1:8000' })
$menu.Items.Add('Open outputs folder').Add_Click({ Start-Process explorer.exe $OutDir })
$menu.Items.Add('Open server log').Add_Click({ if (Test-Path $LogFile) { Start-Process $LogFile } })
$menu.Items.Add('-') | Out-Null
$menu.Items.Add('Free VRAM now').Add_Click({ Invoke-Station POST '/api/comfy/free' | Out-Null })
$menu.Items.Add('Restart ComfyUI').Add_Click({ Invoke-Station POST '/api/comfy/restart' | Out-Null })
$menu.Items.Add('Clear queue').Add_Click({ Invoke-Station DELETE '/api/tasks' | Out-Null })
$menu.Items.Add('-') | Out-Null
$miQuit = $menu.Items.Add('Quit station')
$ni.ContextMenuStrip = $menu

# Left-click also opens the menu.
$ni.Add_MouseClick({
  if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    $m = $ni.GetType().GetMethod('ShowContextMenu', [System.Reflection.BindingFlags]'NonPublic,Instance')
    $m.Invoke($ni, $null)
  }
})

# --- poll + refresh ---
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 4000
$timer.Add_Tick({
  $h = Invoke-Station GET '/api/health'
  if (-not $h) {
    $ni.Icon = $IconDown; $ni.Text = 'Comfy Station: offline'
    $miStatus.Text = 'Status: station offline'
    return
  }
  $q = $h.queue
  $qn = 0; if ($q) { $qn = [int]$q.queued + [int]$q.running }
  if ($h.comfy -eq 'up') {
    $ni.Icon = $IconUp
    $ni.Text = "Comfy Station: comfy up | q:$qn"
    $miStatus.Text = "Status: ComfyUI up  |  queue $qn"
  } else {
    $ni.Icon = $IconWarn
    $ni.Text = "Comfy Station: comfy idle | q:$qn"
    $miStatus.Text = "Status: ComfyUI idle/down  |  queue $qn"
  }
})

$ctx = New-Object System.Windows.Forms.ApplicationContext
$miQuit.Add_Click({
  $timer.Stop()
  Stop-Station
  $ni.Visible = $false
  $ni.Dispose()
  $ctx.ExitThread()
})

$timer.Start()
[System.Windows.Forms.Application]::Run($ctx)
