$ErrorActionPreference = 'Stop'
$desktop = Split-Path -Parent $PSScriptRoot
Add-Type -Path @((Join-Path $desktop 'DownloadTarget.cs'),(Join-Path $PSScriptRoot 'WindowsDownloadCheck.cs'))
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('pip-download-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $scratch | Out-Null
try { [WindowsDownloadCheck]::Run($scratch) }
finally {
    Get-ChildItem -LiteralPath $scratch -File -Force | Remove-Item -Force
    Remove-Item -LiteralPath $scratch
}
