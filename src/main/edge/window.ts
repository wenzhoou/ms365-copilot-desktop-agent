/**
 * Edge 窗口控制：贴靠 / 收起 / 显示。
 *
 * 为什么不做「真内嵌」：把别的进程的窗口 SetParent 进 Electron 里，
 * Chromium 多进程渲染 + DWM 合成会白屏、输入法失效、DPI 错乱，Edge 一升级就碎。
 * 所以这里只做「摆位」——窗口还是那个窗口，只是不用 Alt-Tab。
 *
 * 实现方式：用 PowerShell + user32 找到本 profile 的 Edge 主窗口，
 * 调 MoveWindow / ShowWindow。脚本走 -EncodedCommand（base64 UTF-16LE），
 * 彻底躲开引号转义问题。
 */
import { execFile } from 'node:child_process';

export type WindowAction = 'snap' | 'hide' | 'show' | 'restore' | 'status';

export interface Place {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EdgeWindowInfo {
  ok: boolean;
  hwnd?: string;
  pid?: number;
  title?: string;
  minimized?: boolean;
  visible?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  error?: string;
}

const CS = `
using System;
using System.Runtime.InteropServices;

public class EdgeWin32
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int x, int y, int w, int h, bool repaint);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
`;

const SW_MINIMIZE = 6;
const SW_RESTORE = 9;

function q(value: string): string {
  // PowerShell 单引号字符串：内部单引号写两遍
  return `'${value.replace(/'/g, "''")}'`;
}

function buildScript(opts: {
  profileDir: string;
  action: WindowAction;
  place?: Place;
  cachedHwnd?: string;
}): string {
  const { profileDir, action, place, cachedHwnd } = opts;
  const x = place ? Math.round(place.x) : 0;
  const y = place ? Math.round(place.y) : 0;
  const w = place ? Math.round(place.width) : 0;
  const h = place ? Math.round(place.height) : 0;

  return [
    `$ErrorActionPreference = 'Stop'`,
    `Add-Type -TypeDefinition @'`,
    CS,
    `'@`,
    // 让本进程按 per-monitor v2 解释坐标，否则高 DPI 下 MoveWindow 会偏
    `try { [void][EdgeWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}`,
    `$profile = ${q(profileDir)}`,
    `$cached = ${q(cachedHwnd ?? '0')}`,
    `$hwnd = [IntPtr]::Zero`,
    `$procId = 0`,
    `$title = ''`,
    `if ($cached -ne '0' -and $cached -ne '') {`,
    `  try { $h = [IntPtr][int64]$cached; if ([EdgeWin32]::IsWindow($h)) { $hwnd = $h } } catch {}`,
    `}`,
    `if ($hwnd -eq [IntPtr]::Zero) {`,
    `  $procs = @()`,
    `  try { $procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" } catch { $procs = @() }`,
    `  foreach ($p in $procs) {`,
    `    $cl = [string]$p.CommandLine`,
    `    if ($cl -eq '' -or $cl.IndexOf($profile, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }`,
    `    $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue`,
    `    if ($gp -ne $null -and $gp.MainWindowHandle -ne [IntPtr]::Zero) {`,
    `      $hwnd = $gp.MainWindowHandle; $procId = [int]$p.ProcessId; $title = [string]$gp.MainWindowTitle; break`,
    `    }`,
    `  }`,
    `}`,
    `if ($hwnd -eq [IntPtr]::Zero) {`,
    `  '{"ok":false,"error":"没找到 Edge 窗口（可能还没启动，或被收起成了托盘）"}'`,
    `  exit 0`,
    `}`,
    `switch (${q(action)}) {`,
    `  'snap'    { [void][EdgeWin32]::ShowWindow($hwnd, ${SW_RESTORE}); [void][EdgeWin32]::MoveWindow($hwnd, ${x}, ${y}, ${w}, ${h}, $true); [void][EdgeWin32]::SetForegroundWindow($hwnd) }`,
    `  'hide'    { [void][EdgeWin32]::ShowWindow($hwnd, ${SW_MINIMIZE}) }`,
    `  'show'    { [void][EdgeWin32]::ShowWindow($hwnd, ${SW_RESTORE}); [void][EdgeWin32]::SetForegroundWindow($hwnd) }`,
    `  'restore' { [void][EdgeWin32]::ShowWindow($hwnd, ${SW_RESTORE}) }`,
    `}`,
    `$r = [EdgeWin32+RECT]::new()`,
    `try { [void][EdgeWin32]::GetWindowRect($hwnd, [ref]$r) } catch {}`,
    `[pscustomobject]@{`,
    `  ok = $true`,
    `  hwnd = [int64]$hwnd`,
    `  pid = $procId`,
    `  title = $title`,
    `  minimized = [bool][EdgeWin32]::IsIconic($hwnd)`,
    `  visible = [bool][EdgeWin32]::IsWindowVisible($hwnd)`,
    `  left = $r.Left; top = $r.Top; right = $r.Right; bottom = $r.Bottom`,
    `} | ConvertTo-Json -Compress`,
  ].join('\n');
}

interface RawResult {
  ok?: boolean;
  hwnd?: number;
  pid?: number;
  title?: string;
  minimized?: boolean;
  visible?: boolean;
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  error?: string;
}

function runScript(script: string, timeoutMs = 20000): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message} ${stderr}`.trim()));
        else resolve(stdout);
      },
    );
  });
}

/** 找到本 profile 的 Edge 主窗口并执行动作；hwnd 会缓存进返回值，调用方自己存 */
export async function controlEdgeWindow(opts: {
  profileDir: string;
  action: WindowAction;
  place?: Place;
  cachedHwnd?: string;
}): Promise<EdgeWindowInfo> {
  try {
    const stdout = await runScript(buildScript(opts));
    const line = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    if (!line) return { ok: false, error: 'PowerShell 没有输出' };
    const raw = JSON.parse(line) as RawResult;
    if (!raw.ok) return { ok: false, error: raw.error ?? '未知错误' };

    const rect =
      raw.left !== undefined && raw.right !== undefined && raw.right > (raw.left ?? 0)
        ? {
            x: raw.left,
            y: raw.top ?? 0,
            width: (raw.right ?? 0) - raw.left,
            height: (raw.bottom ?? 0) - (raw.top ?? 0),
          }
        : undefined;

    return {
      ok: true,
      hwnd: raw.hwnd ? String(raw.hwnd) : undefined,
      pid: raw.pid,
      title: raw.title,
      minimized: raw.minimized,
      visible: raw.visible,
      rect,
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
