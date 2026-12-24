$ErrorActionPreference = 'SilentlyContinue'
$appDir = $PSScriptRoot
$port = 4310
$url = "http://127.0.0.1:$port"

# 1. Start local Node server if not already running
$running = $false
try {
    $null = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 1
    $running = $true
} catch {}

if (-not $running) {
    $distIndex = Join-Path $appDir 'dist\index.html'
    if (-not (Test-Path $distIndex)) {
        Push-Location $appDir
        & npm run build | Out-Null
        Pop-Location
    }
    $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $nodeExe) { $nodeExe = 'C:\Program Files\nodejs\node.exe' }
    Start-Process -FilePath $nodeExe -ArgumentList 'server/index.mjs' -WorkingDirectory $appDir -WindowStyle Hidden

    # Wait up to 8s for server to come up
    for ($i = 0; $i -lt 32; $i++) {
        Start-Sleep -Milliseconds 250
        try {
            $null = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 1
            $running = $true
            break
        } catch {}
    }
}

# 2. Launch in native desktop app window via Edge or Chrome --app mode
$browsers = @(
    "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles (x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)

$browserExe = $browsers | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($browserExe) {
    $profileDir = Join-Path $appDir '.disklens-cache\app-window-profile'
    Start-Process -FilePath $browserExe -ArgumentList @(
        "--app=$url",
        "--window-size=1420,900",
        "--user-data-dir=$profileDir"
    )
} else {
    Start-Process $url
}
