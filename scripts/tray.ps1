# Comfy Station tray icon (Windows, no console).
# Shows station/ComfyUI status in the system tray and offers quick actions.
# Launched hidden via station-tray.vbs. Talks to the station over loopback HTTP.

$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# The station spawns a tray on every start, but a tray is detached and outlives
# the station that spawned it — so restarts used to leave a second icon behind.
# First one in wins; later ones exit immediately. The survivor just reconnects
# to whatever station is listening.
$created = $false
$script:TrayMutex = New-Object System.Threading.Mutex($true, 'Local\ComfyStationTray', [ref]$created)
if (-not $created) { exit }

$RepoRoot   = Split-Path -Parent $PSScriptRoot
$Base       = if ($env:STATION_BASE) { $env:STATION_BASE } else { 'http://127.0.0.1:5180' }
$Exe        = Join-Path $RepoRoot 'comfy-station.exe'
$LogFile    = Join-Path $RepoRoot '.runtime\server.log'
$OutDir     = Join-Path $RepoRoot 'outputs'
$ConfigFile = Join-Path $RepoRoot 'station.config.json'
$Installer  = Join-Path $PSScriptRoot 'install-autostart.ps1'
$TaskName   = 'ComfyStation'
$Headers    = @{}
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

# The station reads STATION_HOST/STATION_TOKEN once, at startup, from its own
# process environment. This tray was spawned by the *previous* station, so its
# environment predates anything the dialog just wrote — re-read the user values
# before spawning, or the child would bind loopback again.
function Sync-StationEnv {
  foreach ($n in 'STATION_HOST', 'STATION_TOKEN', 'STATION_REPO_ROOT') {
    $v = [Environment]::GetEnvironmentVariable($n, 'User')
    if ($v) { Set-Item -Path "env:$n" -Value $v }
  }
}

function Restart-Station([int]$port) {
  if (-not (Test-Path $Exe)) {
    [System.Windows.Forms.MessageBox]::Show(
      "comfy-station.exe not found - start the station yourself after this.",
      'Restart station', 'OK', 'Warning') | Out-Null
    return
  }
  Stop-Station
  for ($i = 0; $i -lt 30; $i++) {
    if (-not (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 400
  }
  Sync-StationEnv
  Start-Process -FilePath $Exe -WorkingDirectory $RepoRoot
  # The new station brings up its own tray icon, so this one must retire.
  $timer.Stop()
  $ni.Visible = $false
  $ni.Dispose()
  $ctx.ExitThread()
}

# --- Windows Firewall (inbound TCP on the station port) ---

function Test-FirewallRule([int]$port) {
  return [bool](Get-NetFirewallRule -DisplayName "Comfy Station $port" -ErrorAction SilentlyContinue)
}

# Scoped to LocalSubnet, so the rule stays safe even on a Public network profile
# and we never have to ask the user to re-categorise their network.
function Add-FirewallRule([int]$port) {
  $inner = @"
if (Get-NetFirewallRule -DisplayName 'Comfy Station $port' -ErrorAction SilentlyContinue) { exit 0 }
New-NetFirewallRule -DisplayName 'Comfy Station $port' -Direction Inbound -Action Allow ``
  -Protocol TCP -LocalPort $port -Profile Any -RemoteAddress LocalSubnet | Out-Null
"@
  $bytes = [System.Text.Encoding]::Unicode.GetBytes($inner)
  $encoded = [Convert]::ToBase64String($bytes)
  try {
    $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru `
      -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded)
    return ($p.ExitCode -eq 0)
  } catch {
    return $false   # user dismissed the UAC prompt
  }
}

# --- autostart (the scheduled task IS the source of truth; no mirrored state) ---

function Test-Autostart {
  return [bool](Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
}

function Set-Autostart([bool]$enabled) {
  # Delegate to install-autostart.ps1 so install/uninstall live in one place.
  # A per-user logon task needs no elevation.
  $psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$Installer`"")
  if (-not $enabled) { $psArgs += '-Uninstall' }
  Start-Process powershell.exe -ArgumentList $psArgs -WindowStyle Hidden -Wait
}

# --- remote-access settings (env var wins over the config file, as in config.ts) ---

function Get-StationSettings {
  $cfg = $null
  if (Test-Path $ConfigFile) { $cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json }

  $envHost  = [Environment]::GetEnvironmentVariable('STATION_HOST', 'User')
  $envToken = [Environment]::GetEnvironmentVariable('STATION_TOKEN', 'User')

  $bindHost = if ($envHost)     { $envHost }
              elseif ($cfg.host) { $cfg.host }
              else               { '127.0.0.1' }
  $token    = if ($envToken)          { $envToken }
              elseif ($cfg.auth.token) { $cfg.auth.token }
              else                     { $null }
  $port     = if ($cfg.port) { [int]$cfg.port } else { 5180 }

  return [pscustomobject]@{ BindHost = $bindHost; Token = $token; Port = $port }
}

# Pick the real LAN address: skip loopback/APIPA, and push virtual adapters
# (Hyper-V / WSL vEthernet) to the back so we don't advertise 172.x to peers.
function Get-LanIPv4 {
  $ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } |
    Sort-Object @{ Expression = { if ($_.InterfaceAlias -match 'vEthernet|WSL|Loopback|Hyper-V') { 1 } else { 0 } } },
                @{ Expression = { $_.InterfaceIndex } } |
    Select-Object -First 1 -ExpandProperty IPAddress
  if (-not $ip) { return '127.0.0.1' }
  return $ip
}

function Test-LoopbackHost([string]$h) {
  return ($h -match '^(127\.|::1$|localhost$)')
}

# What the live process actually bound, which can lag the configured value until
# the station is restarted. Reporting only the config is how you end up staring
# at a timeout with "0.0.0.0" on screen.
function Get-BoundAddress([int]$port) {
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $c) { return $null }
  return "$($c.LocalAddress):$port"
}

# The firewall rule only takes effect on the profile the active network is in,
# so read it rather than guessing 'Private'. Virtual adapters are skipped for
# the same reason as in Get-LanIPv4.
function Get-ActiveNetProfile {
  $cat = Get-NetConnectionProfile -ErrorAction SilentlyContinue |
    Sort-Object @{ Expression = { if ($_.InterfaceAlias -match 'vEthernet|WSL|Hyper-V') { 1 } else { 0 } } } |
    Select-Object -First 1 -ExpandProperty NetworkCategory
  switch ("$cat") {
    'DomainAuthenticated' { return 'Domain' }
    'Private'             { return 'Private' }
    'Public'              { return 'Public' }
    default               { return 'Any' }
  }
}

function New-StationToken {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  # URL/header-safe: no '+', '/' or '=' to fumble when copy-pasting into a shell.
  return ([Convert]::ToBase64String($bytes) -replace '\+', '-' -replace '/', '_' -replace '=', '')
}

function Set-UserEnv([string]$name, [string]$value) {
  [Environment]::SetEnvironmentVariable($name, $value, 'User')
}

function Copy-ToClipboard([string]$text) {
  if ([string]::IsNullOrEmpty($text)) { return }
  [System.Windows.Forms.Clipboard]::SetText($text)
}

function Format-ConnectionInfo($s, [string]$ip) {
  $loopback = Test-LoopbackHost $s.BindHost
  $fw       = Test-FirewallRule $s.Port
  $bound    = Get-BoundAddress $s.Port
  $tokenTxt = if ($s.Token) { $s.Token } else { '(not set)' }

  # Ordered by what a remote client hits first: no route -> no auth -> fine.
  $status =
    if ($loopback)         { 'LOOPBACK ONLY - remote clients will TIME OUT' }
    elseif (-not $s.Token) { 'NO TOKEN - remote clients get 503' }
    elseif (-not $fw)      { 'FIREWALL BLOCKS - remote clients will TIME OUT' }
    else                   { 'READY for remote clients' }

  $mcpUrl  = "http://${ip}:$($s.Port)/mcp"
  $baseUrl = "http://${ip}:$($s.Port)"
  $tokenForCmd = if ($s.Token) { $s.Token } else { '<TOKEN>' }

  $addCmd  = "claude mcp add --transport http comfy-station $mcpUrl --header `"Authorization: Bearer $tokenForCmd`""

  $running = if ($bound) { $bound } else { '(station not listening)' }
  $pending = if ($bound -and -not $loopback -and $bound -like '127.*') {
    '  ! The running station still listens on loopback - restart it to apply.'
  } else { '' }

  $lines = @(
    "Status       : $status"
    "Configured   : $($s.BindHost):$($s.Port)"
    "Listening on : $running"
    "Firewall     : $(if ($fw) { 'inbound TCP allowed (local subnet)' } else { 'NO RULE - inbound blocked' })"
    "LAN address  : $ip"
    "Net profile  : $(Get-ActiveNetProfile)"
    $pending
    ''
    "Base URL     : $baseUrl"
    "MCP URL      : $mcpUrl"
    "Token        : $tokenTxt"
    ''
    '--- Add the station on another machine -------------------------'
    ''
    "  $addCmd"
    ''
    '--- Notes ------------------------------------------------------'
    ''
    '  * Clients on THIS machine (loopback) never need the token.'
    '  * "Enable remote access" does everything: token, bind host,'
    '    firewall rule (asks for admin), and a station restart.'
    '  * The firewall rule only admits your local subnet.'
    '  * Never forward this port on your router - the token is the only'
    '    thing standing between a stranger and your GPU.'
  )
  return ($lines -join [Environment]::NewLine)
}

function Get-AddCommand($s, [string]$ip) {
  $t = if ($s.Token) { $s.Token } else { '<TOKEN>' }
  return "claude mcp add --transport http comfy-station http://${ip}:$($s.Port)/mcp --header `"Authorization: Bearer $t`""
}

# Re-read the settings and repaint. Button click handlers run outside this
# function's scope, so the dialog's state lives in script-scoped variables.
function Update-ConnectionInfoUi {
  $script:CxSettings = Get-StationSettings
  $script:CxBox.Text = Format-ConnectionInfo $script:CxSettings $script:CxIp

  $ready = (-not (Test-LoopbackHost $script:CxSettings.BindHost)) -and
           $script:CxSettings.Token -and
           (Test-FirewallRule $script:CxSettings.Port)
  $script:CxBtnLan.Enabled = (-not $ready)
  $script:CxBtnToken.Text = $(if ($script:CxSettings.Token) { 'Regenerate token' } else { 'Generate token' })
}

# One button, one UAC prompt: mint a token if missing, bind the LAN, punch the
# firewall, then restart so the station actually picks it all up.
function Enable-RemoteAccess {
  if (-not $script:CxSettings.Token) { Set-UserEnv 'STATION_TOKEN' (New-StationToken) }
  Set-UserEnv 'STATION_HOST' '0.0.0.0'
  Set-UserEnv 'STATION_REPO_ROOT' $RepoRoot

  $port = $script:CxSettings.Port
  if (-not (Test-FirewallRule $port)) {
    if (-not (Add-FirewallRule $port)) {
      Update-ConnectionInfoUi
      [System.Windows.Forms.MessageBox]::Show(
        "The firewall rule was not created (admin prompt declined?). Remote clients will keep timing out.",
        'Enable remote access', 'OK', 'Warning') | Out-Null
      return
    }
  }

  Update-ConnectionInfoUi

  # Only a station that is down, or still bound to loopback, needs restarting.
  $bound = Get-BoundAddress $port
  if ($bound -and $bound -notlike '127.*') {
    [System.Windows.Forms.MessageBox]::Show(
      "Remote access is ready. Use 'Copy add command' and run it on the other machine.",
      'Enable remote access', 'OK', 'Information') | Out-Null
    return
  }

  $ans = [System.Windows.Forms.MessageBox]::Show(
    "Remote access is configured. The station must restart to bind the network. Restart it now?",
    'Enable remote access', 'YesNo', 'Question')
  if ($ans -eq 'Yes') {
    $script:CxRestart = $true
    $script:CxForm.Close()
  }
}

function Show-ConnectionInfo {
  $script:CxSettings = Get-StationSettings
  $script:CxIp = Get-LanIPv4
  $script:CxRestart = $false

  $form = New-Object System.Windows.Forms.Form
  $script:CxForm = $form
  $form.Text = 'Comfy Station - connection info'
  $form.Size = New-Object System.Drawing.Size(780, 560)
  $form.StartPosition = 'CenterScreen'
  $form.MinimizeBox = $false
  $form.MaximizeBox = $false

  $script:CxBox = New-Object System.Windows.Forms.TextBox
  $script:CxBox.Multiline = $true
  $script:CxBox.ReadOnly = $true
  $script:CxBox.ScrollBars = 'Both'
  $script:CxBox.WordWrap = $false
  $script:CxBox.Font = New-Object System.Drawing.Font('Consolas', 9)
  $script:CxBox.Location = New-Object System.Drawing.Point(12, 12)
  $script:CxBox.Size = New-Object System.Drawing.Size(740, 440)
  $script:CxBox.Anchor = 'Top,Left,Right,Bottom'
  $script:CxBox.Text = Format-ConnectionInfo $script:CxSettings $script:CxIp
  $form.Controls.Add($script:CxBox)

  $y = 464

  $script:CxBtnToken = New-Object System.Windows.Forms.Button
  $script:CxBtnToken.Text = $(if ($script:CxSettings.Token) { 'Regenerate token' } else { 'Generate token' })
  $script:CxBtnToken.Location = New-Object System.Drawing.Point(12, $y)
  $script:CxBtnToken.Size = New-Object System.Drawing.Size(130, 28)
  $script:CxBtnToken.Anchor = 'Bottom,Left'
  $script:CxBtnToken.Add_Click({
    if ($script:CxSettings.Token) {
      $ok = [System.Windows.Forms.MessageBox]::Show(
        'Replace the current token? Every remote client will have to be re-added with the new one.',
        'Regenerate token', 'YesNo', 'Warning')
      if ($ok -ne 'Yes') { return }
    }
    Set-UserEnv 'STATION_TOKEN' (New-StationToken)
    Update-ConnectionInfoUi
  })
  $form.Controls.Add($script:CxBtnToken)

  $script:CxBtnLan = New-Object System.Windows.Forms.Button
  $script:CxBtnLan.Text = 'Enable remote access'
  $script:CxBtnLan.Location = New-Object System.Drawing.Point(150, $y)
  $script:CxBtnLan.Size = New-Object System.Drawing.Size(150, 28)
  $script:CxBtnLan.Anchor = 'Bottom,Left'
  $script:CxBtnLan.Add_Click({ Enable-RemoteAccess })
  $form.Controls.Add($script:CxBtnLan)

  $btnCopyCmd = New-Object System.Windows.Forms.Button
  $btnCopyCmd.Text = 'Copy add command'
  $btnCopyCmd.Location = New-Object System.Drawing.Point(450, $y)
  $btnCopyCmd.Size = New-Object System.Drawing.Size(140, 28)
  $btnCopyCmd.Anchor = 'Bottom,Right'
  $btnCopyCmd.Add_Click({ Copy-ToClipboard (Get-AddCommand $script:CxSettings $script:CxIp) })
  $form.Controls.Add($btnCopyCmd)

  $btnCopyToken = New-Object System.Windows.Forms.Button
  $btnCopyToken.Text = 'Copy token'
  $btnCopyToken.Location = New-Object System.Drawing.Point(598, $y)
  $btnCopyToken.Size = New-Object System.Drawing.Size(90, 28)
  $btnCopyToken.Anchor = 'Bottom,Right'
  $btnCopyToken.Add_Click({ Copy-ToClipboard $script:CxSettings.Token })
  $form.Controls.Add($btnCopyToken)

  # DialogResult closes the form by itself — no handler, so no capture of $form.
  $btnClose = New-Object System.Windows.Forms.Button
  $btnClose.Text = 'Close'
  $btnClose.Location = New-Object System.Drawing.Point(696, $y)
  $btnClose.Size = New-Object System.Drawing.Size(56, 28)
  $btnClose.Anchor = 'Bottom,Right'
  $btnClose.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $form.Controls.Add($btnClose)

  $form.AcceptButton = $btnClose
  $form.CancelButton = $btnClose
  Update-ConnectionInfoUi   # paints the text and settles button states
  $form.ShowDialog() | Out-Null
  $port = $script:CxSettings.Port
  $form.Dispose()
  $script:CxForm = $null

  # Restart after the dialog is gone: it tears down the tray's message loop.
  if ($script:CxRestart) { Restart-Station $port }
}

# --- tray icon + menu ---
$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = $IconDown
$ni.Text = 'Comfy Station: starting...'
$ni.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miStatus = $menu.Items.Add('Status: ...'); $miStatus.Enabled = $false
$menu.Items.Add('-') | Out-Null

$menu.Items.Add('Connection info...').Add_Click({ Show-ConnectionInfo })

[System.Windows.Forms.ToolStripMenuItem]$miAutostart = $menu.Items.Add('Start with Windows')
$miAutostart.Checked = Test-Autostart
$miAutostart.Add_Click({
  $target = -not $miAutostart.Checked
  Set-Autostart $target
  $miAutostart.Checked = Test-Autostart
  if ($miAutostart.Checked -ne $target) {
    $ni.ShowBalloonTip(4000, 'Comfy Station', 'Could not change the autostart task.', 'Error')
  }
})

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
