$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$root = Join-Path $env:LOCALAPPDATA 'Programs/Pip'
# The runner owns this installation. Never modify an existing desktop install.
if (Test-Path -LiteralPath $root) { throw 'Run the install smoke test on a clean Windows user profile.' }
$installer = Start-Process -FilePath (Join-Path $repo 'dist/Pip-Setup.exe') -ArgumentList '/quiet' -Wait -PassThru
if ($installer.ExitCode) { throw "Installer exited $($installer.ExitCode)." }
if (!(Test-Path (Join-Path $root 'desktop/session.mjs'))) { throw 'Native session helper missing from installer.' }
if (!(Test-Path (Join-Path $root 'scripts/import-link.mjs'))) { throw 'Migration helper missing from installer.' }
$codexRoot = Join-Path $env:RUNNER_TEMP 'pip-codex'
& npm.cmd install --prefix $codexRoot --no-audit --no-fund @openai/codex
if ($LASTEXITCODE) { throw 'Codex CLI installation failed.' }
$cli = Get-ChildItem (Join-Path $codexRoot 'node_modules') -Recurse -Filter 'codex.exe' -File |
    Where-Object { $_.FullName -notmatch 'aarch64' } | Select-Object -First 1
if (!$cli) { throw 'Could not locate installed Windows Codex CLI.' }
$env:CODEX_LINK_EXECUTABLE = $cli.FullName
# CI enables the accessibility tree for both the WebView document and native chrome.
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
function Has-WebView {
    foreach ($registry in @('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients', 'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients','HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients')) {
        if (!(Test-Path $registry)) { continue }
        foreach ($entry in (Get-ChildItem $registry)) {
            if ((Get-ItemProperty $entry.PSPath).name -match 'WebView2') { return $true }
        }
    }
    return $false
}
if (!(Has-WebView)) {
    $bootstrap = Join-Path $env:RUNNER_TEMP 'webview2-setup.exe'
    Invoke-WebRequest -UseBasicParsing 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrap
    $signature = Get-AuthenticodeSignature -FilePath $bootstrap
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') { throw 'Unexpected WebView2 bootstrapper signature.' }
    $install = Start-Process $bootstrap -ArgumentList '/silent','/install' -PassThru -Wait
    if ($install.ExitCode) { throw "WebView2 setup failed ($($install.ExitCode))." }
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$process = Start-Process (Join-Path $root 'Pip.exe') -PassThru
try {
    $deadline = (Get-Date).AddSeconds(110)
    $condition = New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::ProcessIdProperty),$process.Id
    $title = New-Object System.Windows.Automation.PropertyCondition -ArgumentList ([System.Windows.Automation.AutomationElement]::NameProperty),'Bot 团队'
    $scope = [System.Windows.Automation.TreeScope]::Descendants
    $loaded = $false
    do {
        if ($process.HasExited) { throw "Pip closed before showing its workbench ($($process.ExitCode))." }
        $windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,$condition)
        foreach ($window in $windows) {
            if ($window.Current.Name -eq 'Pip' -and $window.FindFirst($scope,$title)) { $loaded = $true; break }
        }
        if (!$loaded) { Start-Sleep -Milliseconds 650 }
    } until ($loaded -or (Get-Date) -ge $deadline)
    if (!$loaded) {
        $log = Join-Path $root '.runtime/server-error.log'
        if (Test-Path $log) { Get-Content $log -Tail 12 }
        throw 'The installed WebView2 window did not render the authenticated Bot team.'
    }
    # Pair through native local IPC, then require a real App Server project/list and thread/start.
    $js = @'
const {control} = await import('./desktop/session.mjs');
const {cookie} = await control('desktop-session',8765);
const origin = 'http://127.0.0.1:8765';
async function api(path, body) {
  const response = await fetch(origin + path,{method: body ? 'POST' : 'GET',headers:{
    Origin:origin, Cookie:cookie.split(';')[0], 'Content-Type':'application/json'},body:body ? JSON.stringify(body) : undefined});
  if (!response.ok) throw Error(path + ' returned ' + response.status + ': ' + (await response.json()).error);
  return response.json();
}
const {projects} = await api('/api/projects');
if (!Array.isArray(projects)) throw Error('project/list response invalid');
const bot = await api('/api/workbench/bots', {name:'Windows Smoke',skills:[],instructions:'Native test'});
const binding = await api('/api/workbench/bindings',{botId:bot.id});
if (!binding.threadId) throw Error('Codex thread was not created');
console.log('Installed Codex CLI listed projects and bound a real thread.');
'@
    Push-Location $root
    try {
        $js | & '.\runtime\node.exe' --input-type=module
        if ($LASTEXITCODE) { throw 'Real Windows Codex handshake failed.' }
    } finally { Pop-Location }
    Write-Host 'Installed Pip.exe rendered its Bot management workspace.'
    Stop-Process -Id $process.Id
    $html = Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8765/'
    if ($html.Content -notmatch 'Pip · Bot 工作台') { throw 'Gateway stopped after closing desktop.' }
} finally {
    if (!$process.HasExited) { Stop-Process -Id $process.Id -Force }
    if (Test-Path (Join-Path $root '.runtime/service-8765.json')) {
        & (Join-Path $root 'stop.ps1') -Port 8765 -SharedBackend
    }
}
