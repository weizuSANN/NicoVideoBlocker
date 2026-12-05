$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$firefoxDir = Join-Path $root 'firefox'

if (-not (Test-Path $firefoxDir)) {
    New-Item -ItemType Directory -Path $firefoxDir | Out-Null
}

$sharedFiles = @('content.js', 'popup.html', 'popup.js')
foreach ($file in $sharedFiles) {
    Copy-Item -Path (Join-Path $root $file) -Destination (Join-Path $firefoxDir $file) -Force
}

Write-Host 'Synced shared extension files to firefox/.'
