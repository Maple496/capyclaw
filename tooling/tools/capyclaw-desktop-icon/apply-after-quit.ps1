# Wait until DeepSeek Harness has fully exited, then patch resources/app.asar
# so the window / taskbar icon comes from resources/capyclaw.ico.
#
# Why the wait: Electron opens app.asar with an exclusive handle, so the file
# cannot be renamed or replaced while the app is running.
#
#   powershell -ExecutionPolicy Bypass -File apply-after-quit.ps1
#   powershell -ExecutionPolicy Bypass -File apply-after-quit.ps1 -Restart
#
# -Restart : start the app again once the patch is applied.
# ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less files as ANSI.
param(
  [switch]$Restart,
  [int]$TimeoutSeconds = 900
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$appDir = if ($env:DSH_DESKTOP_DIR) { $env:DSH_DESKTOP_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness' }
$asar = Join-Path $appDir 'resources\app.asar'
$exe = Join-Path $appDir 'DeepSeek Harness.exe'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }

function Test-Free([string]$path) {
  try {
    $stream = [System.IO.File]::Open($path, 'Open', 'ReadWrite', 'None')
    $stream.Close()
    return $true
  } catch {
    return $false
  }
}

Write-Host ("waiting for DeepSeek Harness to exit (timeout {0}s) ..." -f $TimeoutSeconds)
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  if (Test-Free $asar) { break }
  Start-Sleep -Seconds 2
}
if (-not (Test-Free $asar)) {
  Write-Host "[x] timeout: app.asar is still locked. Quit the app (including the tray icon) and rerun."
  exit 1
}
Write-Host "[ok] app is gone, patching"

& $node (Join-Path $here 'apply-icon.mjs') --apply
if ($LASTEXITCODE -ne 0) {
  Write-Host "[x] patch failed; app.asar was left untouched and still boots"
  exit $LASTEXITCODE
}

if ($Restart -and (Test-Path $exe)) {
  Write-Host "restarting DeepSeek Harness ..."
  Start-Process -FilePath $exe
}
Write-Host "done."
