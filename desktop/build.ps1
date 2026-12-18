param([switch]$WithGlass, [string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) { $OutputDirectory = $project }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
if ($WithGlass) {
    $dotnet = if ($env:PIP_DOTNET) { $env:PIP_DOTNET } else { 'dotnet.exe' }
    & $dotnet publish (Join-Path $PSScriptRoot 'Glass/Glass.csproj') -c Release -r win-x64 -o (Join-Path $OutputDirectory 'glass')
    if ($LASTEXITCODE -ne 0) { throw 'Glass build failed.' }
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
# Restore the signed Microsoft WebView2 SDK. The Evergreen runtime is provided by Windows.
$version = '1.0.3650.58'
$archive = Join-Path ([IO.Path]::GetTempPath()) ('pip-webview-' + [guid]::NewGuid() + '.zip')
try {
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive
    if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne '911a472128c82ac8baa0c486c23342cc9dd6e7dc50d754e676726642ca065c60') { throw 'WebView2 SDK integrity check failed.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        foreach ($name in @('lib/net462/Microsoft.Web.WebView2.Core.dll','lib/net462/Microsoft.Web.WebView2.WinForms.dll','runtimes/win-x64/native/WebView2Loader.dll','LICENSE.txt')) {
            $file = if ($name -eq 'LICENSE.txt') { 'WebView2-LICENSE.txt' } else { Split-Path $name -Leaf }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($zip.GetEntry($name),(Join-Path $OutputDirectory $file),$true)
        }
    } finally { $zip.Dispose() }
} finally { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
$output = Join-Path $OutputDirectory 'Pip.exe'
$icon = Join-Path $PSScriptRoot 'Pip.ico'
$mark = Join-Path $PSScriptRoot 'Pip.png'
$github = Join-Path $PSScriptRoot 'github-mark.png'
$iconResources = foreach ($name in 'wifi', 'world', 'settings') {
    "/resource:$(Join-Path $PSScriptRoot "icons/$name.png"),Pip.Icons.$name.png"
}
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/out:$output" `
    "/win32manifest:$(Join-Path $PSScriptRoot 'app.manifest')" `
    "/win32icon:$icon" "/resource:$(Join-Path $PSScriptRoot 'window-controls.js'),Pip.WindowControls.js" "/resource:$mark,Pip.Mark.png" "/resource:$github,GitHub.Mark.png" @iconResources `
    "/resource:$(Join-Path $PSScriptRoot 'icons/LICENSE.txt'),Pip.Icons.LICENSE.txt" `
    "/reference:$(Join-Path $OutputDirectory 'Microsoft.Web.WebView2.Core.dll')" `
    "/reference:$(Join-Path $OutputDirectory 'Microsoft.Web.WebView2.WinForms.dll')" `
    /reference:System.Net.Http.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll /reference:Microsoft.VisualBasic.dll `
    (Join-Path $PSScriptRoot 'RunAlerts.cs') `
    (Join-Path $PSScriptRoot 'ControlPanel.cs') (Join-Path $PSScriptRoot 'RemotePages.cs') (Join-Path $PSScriptRoot 'GlassHost.cs') (Join-Path $PSScriptRoot 'Workbench.cs') (Join-Path $PSScriptRoot 'UiLanguage.cs') (Join-Path $PSScriptRoot 'DownloadTarget.cs')
exit $LASTEXITCODE
