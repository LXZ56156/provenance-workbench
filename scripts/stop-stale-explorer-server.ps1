# Stop a stale Mike catalog-explorer server holding the explorer port.
#
# The explorer server opens data/catalog-explorer/explorer.sqlite read-only,
# but Windows still locks the file while the handle is open, so rebuilding the
# index fails with EPERM until the old instance exits.
#
# Exit codes:
#   0 - port free, or the stale explorer server was stopped and the port released
#   1 - the stale explorer server could not be stopped / port did not close
#   2 - the port is held by a different program (nothing stopped)
param(
  [int]$Port = 8791,
  [string]$MatchPattern = 'catalog-explorer[\\/]+server\.mjs'
)

function Get-ListenOwner {
  param([int]$LocalPort)
  $conn = Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if (-not $conn) { return $null }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
  [pscustomobject]@{
    Pid         = $conn.OwningProcess
    CommandLine = if ($proc) { $proc.CommandLine } else { '' }
  }
}

$owner = Get-ListenOwner -LocalPort $Port
if (-not $owner) {
  Write-Host "[port] $Port is free"
  exit 0
}

if ($owner.CommandLine -notmatch $MatchPattern) {
  Write-Host "[port] $Port is held by another program (pid $($owner.Pid)):"
  Write-Host "       $($owner.CommandLine)"
  exit 2
}

Write-Host "[port] stopping stale explorer server (pid $($owner.Pid))"
Stop-Process -Id $owner.Pid -Force -ErrorAction SilentlyContinue

$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  $still = Get-ListenOwner -LocalPort $Port
  if (-not $still) {
    Write-Host "[port] $Port released"
    exit 0
  }
  Start-Sleep -Milliseconds 200
}

Write-Host "[port] $Port is still in use after stopping pid $($owner.Pid)"
exit 1
