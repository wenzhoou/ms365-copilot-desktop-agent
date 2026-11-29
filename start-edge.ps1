# M0 启动器：用独立 profile 起 Edge 并打开调试端口。
# 本文件必须保存为 UTF-8 with BOM，Windows PowerShell 5.1 才能正确读出中文。
# .cmd 只负责转调本脚本，因为 cmd.exe 按 OEM 代码页解析 .cmd，中文会直接把命令行撑坏。
param([string]$DataRoot = '')

$ErrorActionPreference = 'Continue'

function Ensure-Dir([string]$dir) {
  try {
    New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null
    return $true
  } catch {
    return $false
  }
}

if (-not $DataRoot) { $DataRoot = Join-Path $env:LOCALAPPDATA 'Ms365DesktopAgent' }

if (-not (Ensure-Dir $DataRoot)) {
  $fallback = Join-Path $env:TEMP 'Ms365DesktopAgent'
  Write-Host "[!] 无法写入 $DataRoot" -ForegroundColor Yellow
  Write-Host "[!] 改用 $fallback" -ForegroundColor Yellow
  if (-not (Ensure-Dir $fallback)) {
    Write-Host '[x] 找不到可写的数据目录，脚本无法继续。' -ForegroundColor Red
    exit 1
  }
  $DataRoot = $fallback
}

$profileDir = Join-Path $DataRoot 'edge-profile'
if (-not (Ensure-Dir $profileDir)) {
  Write-Host "[x] 无法创建 profile 目录：$profileDir" -ForegroundColor Red
  exit 1
}

$candidates = @()
if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') }
if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe') }
if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe') }
$edge = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $edge) {
  Write-Host '[x] 找不到 msedge.exe，请确认这台机器装了 Edge。' -ForegroundColor Red
  exit 1
}

$portFile = Join-Path $profileDir 'DevToolsActivePort'
Remove-Item $portFile -Force -ErrorAction SilentlyContinue

$edgeArgs = @(
  "--user-data-dir=`"$profileDir`""
  '--remote-debugging-port=0'
  '--remote-allow-origins=*'
  '--no-first-run'
  '--no-default-browser-check'
  '--disable-blink-features=AutomationControlled'
  '--disable-background-timer-throttling'
  '--disable-backgrounding-occluded-windows'
  '--disable-renderer-backgrounding'
  '--disable-features=CalculateNativeWinOcclusion'
  '--accept-lang=zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7'
  'https://m365.cloud.microsoft/chat'
)

Write-Host ''
Write-Host '[i] Edge     : ' -NoNewline; Write-Host $edge
Write-Host '[i] DataRoot : ' -NoNewline; Write-Host $DataRoot
Write-Host '[i] Profile  : ' -NoNewline; Write-Host $profileDir
Write-Host '[i] 请在打开的窗口里登录 Microsoft 365（含 MFA）。' -ForegroundColor Cyan
Write-Host '[i] 登录完成后：Edge 窗口和本控制台窗口都请保持打开，然后回到对话里告诉助手。' -ForegroundColor Cyan
Write-Host ''

Start-Process -FilePath $edge -ArgumentList $edgeArgs

$port = $null
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 700
  if (Test-Path $portFile) {
    $candidate = (Get-Content $portFile -TotalCount 1)
    try {
      Invoke-RestMethod -Uri "http://127.0.0.1:$candidate/json/version" -TimeoutSec 2 | Out-Null
      $port = $candidate
      break
    } catch { }
  }
}

if ($port) {
  Write-Host "[ok] 调试端口已就绪：$port" -ForegroundColor Green
  Write-Host "[ok] DataRoot 记下来：$DataRoot" -ForegroundColor Green
} else {
  Write-Host '[x] 调试端口未就绪。可能原因：安全软件拦截、企业策略禁用远程调试、或 Edge 启动失败。' -ForegroundColor Red
}
