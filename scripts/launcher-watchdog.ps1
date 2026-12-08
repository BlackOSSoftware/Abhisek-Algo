param(
  [Parameter(Mandatory = $true)]
  [int]$LauncherPid,

  [Parameter(Mandatory = $true)]
  [string]$RootPath,

  [Parameter(Mandatory = $true)]
  [string]$BrowserProfileDir
)

$ErrorActionPreference = "SilentlyContinue"

$RunDir = Join-Path $RootPath ".trader-run"
$ServerPidFile = Join-Path $RunDir "server.pids"
$WorkerPidFile = Join-Path $RunDir "worker.pids"
$WatchdogPidFile = Join-Path $RunDir "watchdog.pid"

function Stop-ProcessTree {
  param([int]$ProcessId)

  $children = Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $ProcessId }
  foreach ($child in $children) {
    Stop-ProcessTree -ProcessId $child.ProcessId
  }

  Stop-Process -Id $ProcessId -Force
}

function Stop-PidFileProcessTree {
  param([string]$Path)

  if (-not (Test-Path $Path)) {
    return
  }

  $ids = Get-Content -Path $Path | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ }
  foreach ($id in ($ids | Sort-Object -Descending)) {
    Stop-ProcessTree -ProcessId $id
  }
  Remove-Item -Path $Path -Force
}

function Stop-TraderProcesses {
  $escapedRoot = [regex]::Escape($RootPath)
  $processes = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "node.exe" -or $_.Name -eq "cmd.exe" -or $_.Name -eq "powershell.exe" -or $_.Name -eq "pwsh.exe") -and
    $_.CommandLine -match $escapedRoot -and
    (
      $_.CommandLine -match "npm-cli\.js.*run dev" -or
      $_.CommandLine -match "npm-cli\.js.*run start" -or
      $_.CommandLine -match "npm(\.cmd)?\s+run\s+start" -or
      $_.CommandLine -match "npm(\.cmd)?\s+run\s+worker" -or
      $_.CommandLine -match "next.*dev" -or
      $_.CommandLine -match "next.*start" -or
      $_.CommandLine -match "npm-cli\.js.*run worker" -or
      $_.CommandLine -match "tsx.*src[/\\]worker[/\\]live-runner\.ts" -or
      $_.CommandLine -match "tsx.*scripts[/\\]server\.ts"
    )
  }

  foreach ($process in $processes) {
    Stop-ProcessTree -ProcessId $process.ProcessId
  }

  $workerProcesses = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "node.exe" -or $_.Name -eq "cmd.exe") -and
    (
      $_.CommandLine -match "npm-cli\.js.*run worker" -or
      $_.CommandLine -match "npm(\.cmd)?\s+run\s+worker" -or
      $_.CommandLine -match "tsx\s+src[/\\]worker[/\\]live-runner\.ts" -or
      $_.CommandLine -match "live-runner\.ts"
    )
  }

  foreach ($process in $workerProcesses) {
    Stop-ProcessTree -ProcessId $process.ProcessId
  }

  $connections = Get-NetTCPConnection -LocalPort 3000 -State Listen
  foreach ($connection in $connections) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.OwningProcess)"
    if ($process -and $process.Name -eq "node.exe" -and $process.CommandLine -match $escapedRoot) {
      Stop-ProcessTree -ProcessId $process.ProcessId
    }
  }
}

function Stop-TraderBrowser {
  $escapedProfile = [regex]::Escape($BrowserProfileDir)
  $browserProcesses = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "chrome.exe" -or $_.Name -eq "msedge.exe") -and
    $_.CommandLine -match $escapedProfile
  }

  foreach ($process in $browserProcesses) {
    Stop-ProcessTree -ProcessId $process.ProcessId
  }
}

function Test-TraderBrowserWindowOpen {
  $escapedProfile = [regex]::Escape($BrowserProfileDir)
  $browserProcesses = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "chrome.exe" -or $_.Name -eq "msedge.exe") -and
    $_.CommandLine -match $escapedProfile
  }

  foreach ($browserProcessInfo in $browserProcesses) {
    $process = Get-Process -Id $browserProcessInfo.ProcessId -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne 0) {
      return $true
    }
  }

  return $false
}

function Test-TraderBrowserProcessAlive {
  $escapedProfile = [regex]::Escape($BrowserProfileDir)
  $browserProcesses = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "chrome.exe" -or $_.Name -eq "msedge.exe") -and
    $_.CommandLine -match $escapedProfile
  }
  return $null -ne ($browserProcesses | Select-Object -First 1)
}

$browserSeen = $false
while ($true) {
  $launcherAlive = Get-Process -Id $LauncherPid -ErrorAction SilentlyContinue
  $browserOpen = (Test-TraderBrowserWindowOpen) -or (Test-TraderBrowserProcessAlive)

  if ($browserOpen) {
    $browserSeen = $true
  }

  # Only stop after the UI was confirmed open and then fully closed.
  # Never treat "browser not detected yet" as a shutdown signal — that was
  # killing the stack a few seconds after Start Trader launched.
  if ($browserSeen -and -not $browserOpen) {
    Start-Sleep -Seconds 2
    $browserOpen = (Test-TraderBrowserWindowOpen) -or (Test-TraderBrowserProcessAlive)
    if (-not $browserOpen) {
      break
    }
  }

  # Launcher console closed and no browser left either → cleanup orphans.
  if (-not $launcherAlive -and -not $browserOpen) {
    break
  }

  Start-Sleep -Seconds 1
}

Start-Sleep -Seconds 1
Stop-TraderBrowser
Stop-PidFileProcessTree -Path $WorkerPidFile
Stop-PidFileProcessTree -Path $ServerPidFile
Stop-TraderProcesses
Remove-Item -Path $WatchdogPidFile -Force -ErrorAction SilentlyContinue
