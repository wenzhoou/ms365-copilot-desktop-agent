/**
 * 用 CDP 控制 Edge 窗口（Browser 域）：贴靠、最小化、还原。
 *
 * 比 Win32 那套（见 window.ts）更干净：
 *   - 不用找 HWND、不用 WMI、不用 spawn PowerShell
 *   - 坐标就是 DIP，和 Electron 的 workArea 同一套单位，高 DPI 不会偏
 *   - 天然只作用于「我们连着的那个浏览器」
 * 拿不到浏览器级调试地址或 Browser 域不可用时，调用方退回 window.ts。
 */
import { connectCdp } from './cdp';
import type { WindowAction } from './window';

export interface WindowBounds {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  windowState?: 'normal' | 'minimized' | 'maximized' | 'fullscreen';
}

export interface CdpWindowResult {
  ok: boolean;
  windowId?: number;
  bounds?: WindowBounds;
  error?: string;
}

async function browserWsUrl(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
  const json = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!json.webSocketDebuggerUrl) throw new Error('拿不到浏览器级调试地址');
  return json.webSocketDebuggerUrl;
}

/**
 * Browser.getWindowForTarget 在浏览器连接上必须显式带 targetId，
 * 否则报 "No web contents in the target"（实测 Edge 158）。
 */
async function copilotTargetId(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  const list = (await res.json()) as Array<{ id: string; type: string; url: string }>;
  const pages = list.filter((t) => t.type === 'page');
  const hit = pages.find((t) => t.url.includes('cloud.microsoft')) ?? pages[0];
  if (!hit) throw new Error('找不到 Copilot 标签页');
  return hit.id;
}

/** 让目标标签页/窗口到最前。activateTarget 是浏览器级的，不需要页面会话。 */
async function activate(client: Awaited<ReturnType<typeof connectCdp>>, targetId: string): Promise<void> {
  try {
    await client.send('Target.activateTarget', { targetId }, 3000);
  } catch {
    // 少数情况下被前台窗口锁拒绝；位置已经改好了，不因为这个失败
  }
}

export async function controlWindowViaCdp(
  port: number,
  action: WindowAction,
  place?: { x: number; y: number; width: number; height: number },
): Promise<CdpWindowResult> {
  let client: Awaited<ReturnType<typeof connectCdp>> | null = null;
  try {
    const targetId = await copilotTargetId(port);
    client = await connectCdp(await browserWsUrl(port), 5000);

    const first = (await client.send('Browser.getWindowForTarget', { targetId }, 5000)) as {
      windowId: number;
      bounds?: WindowBounds;
    };
    const windowId = first.windowId;
    const state = first.bounds?.windowState;

    if (action === 'snap' && place) {
      if (state && state !== 'normal') {
        await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, 5000);
        await new Promise((r) => setTimeout(r, 150));
      }
      await client.send(
        'Browser.setWindowBounds',
        { windowId, bounds: { left: place.x, top: place.y, width: place.width, height: place.height } },
        5000,
      );
      // 只改位置不激活窗口的话，用户看着像「没反应」——把目标窗口提到最前
      await activate(client, targetId);
    } else if (action === 'hide') {
      await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } }, 5000);
    } else if (action === 'show') {
      await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, 5000);
    } else if (action === 'restore') {
      if (state === 'minimized') {
        await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, 5000);
      }
    }

    const after = (await client.send('Browser.getWindowForTarget', { targetId }, 5000)) as { bounds?: WindowBounds };
    return { ok: true, windowId, bounds: after.bounds };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    try {
      client?.close();
    } catch {
      /* ignore */
    }
  }
}
