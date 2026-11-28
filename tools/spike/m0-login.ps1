param([int]$TimeoutSec = 900)

# M0 登录探针：受限环境下由 PowerShell 起 Edge（node spawn 不稳），再由 node 用 CDP 挂上去探测。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File tools\spike\m0-login.ps1 -TimeoutSec 900

chcp 65001 > $null
$ErrorActionPreference = 'Continue'

$data    = Join-Path $env:TEMP 'ms365agent-dev'
$profile = Join-Path $data 'edge-profile'
New-Item -ItemType Directory -Force -Path $profile | Out-Null

$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
if (-not (Test-Path $edge)) { Write-Host "[m0] 找不到 Edge: $edge"; exit 3 }

$edgeArgs = @(
  "--user-data-dir=$profile"
  '--remote-debugging-port=0'
  '--remote-allow-origins=*'
  '--no-first-run'
  '--no-default-browser-check'
  '--disable-features=msEdgeTranslate'
  '--accept-lang=zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7'
  'https://m365.cloud.microsoft/chat'
)

Write-Host "[m0] 启动 Edge"
Write-Host "[m0] profile = $profile"
Start-Process -FilePath $edge -ArgumentList $edgeArgs

$port = $null
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 700
  $f = Join-Path $profile 'DevToolsActivePort'
  if (Test-Path $f) {
    $candidate = (Get-Content $f -TotalCount 1)
    try {
      Invoke-RestMethod -Uri "http://127.0.0.1:$candidate/json/version" -TimeoutSec 2 | Out-Null
      $port = $candidate
      break
    } catch { }
  }
}
if (-not $port) { Write-Host '[m0] 调试端口未就绪，退出'; exit 2 }

Write-Host "[m0] 调试端口 $port 就绪"
Write-Host '[m0] >>> 请在打开的窗口里登录 Microsoft 365（含 MFA）。登录完成后脚本自动继续。'
node tools/spike/attach.mjs --no-launch --timeout=$TimeoutSec --data-dir=$data
exit $LASTEXITCODE
