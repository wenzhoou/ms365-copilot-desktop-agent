/**
 * 找到并启动真实 Edge（独立 profile + CDP 调试端口）。
 *
 * 只在用户会话里跑才可靠：Chromium 在受限/沙箱进程里会直接崩（0x80000003）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TARGET_URL = 'https://m365.cloud.microsoft/chat';

export function findEdge(): string | null {
  const env = process.env;
  const candidates = [
    env['ProgramFiles'] && path.join(env['ProgramFiles'], 'Microsoft\\Edge\\Application\\msedge.exe'),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Microsoft\\Edge\\Application\\msedge.exe'),
    env['LOCALAPPDATA'] && path.join(env['LOCALAPPDATA'], 'Microsoft\\Edge\\Application\\msedge.exe'),
  ].filter(Boolean) as string[];

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function readPort(profileDir: string): number | null {
  try {
    const raw = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    const port = Number(raw[0]);
    return port > 0 ? port : null;
  } catch {
    return null;
  }
}

export async function portAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export interface EdgeHandle {
  port: number;
  launched: boolean;
}

/**
 * 复用已在跑的调试实例；没有就起一个新的。
 * Edge 的行为：同 user-data-dir 已有实例时，新进程只转发 URL 然后退出，不会重写端口文件。
 */
export async function ensureEdge(profileDir: string, { timeoutMs = 30000 } = {}): Promise<EdgeHandle> {
  fs.mkdirSync(profileDir, { recursive: true });

  const existing = readPort(profileDir);
  if (existing && (await portAlive(existing))) return { port: existing, launched: false };

  const exe = findEdge();
  if (!exe) throw new Error('找不到 msedge.exe，请先安装 Edge');

  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    // 少一个「我是被自动化驱动的」特征
    '--disable-blink-features=AutomationControlled',
    // 关掉后台节流：窗口被最小化/收起时，Chromium 默认会把渲染和定时器降频，
    // 导致「收起 Copilot」之后注入文本、等回复都变得不可靠。
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    '--accept-lang=zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
    TARGET_URL,
  ];

  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const port = readPort(profileDir);
    if (port && (await portAlive(port))) return { port, launched: true };
  }
  throw new Error('Edge 没有写出调试端口：可能被安全软件拦截，或该 profile 已有实例在运行');
}
