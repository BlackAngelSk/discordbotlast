# Prints the PIDs of node.exe processes that belong to this bot checkout.
# Matching the bot folder first avoids killing unrelated Node apps; the
# index.js fallback covers processes started as `node index.js` where the
# folder does not appear in the command line.
param(
  [Parameter(Mandatory = $true)]
  [string]$BotDir
)

$ErrorActionPreference = 'SilentlyContinue'
$bot = $BotDir.TrimEnd([char[]]@('\', '/'))

$all = Get-CimInstance Win32_Process -Filter 'Name="node.exe"' |
  Where-Object { $_.CommandLine }

if (-not $all) {
  exit 0
}

$byDir = $all | Where-Object {
  $_.CommandLine.IndexOf($bot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
}

$targets = if ($byDir) {
  $byDir
} else {
  $all | Where-Object { $_.CommandLine -match 'index\.js' }
}

foreach ($proc in $targets) {
  Write-Output $proc.ProcessId
}
