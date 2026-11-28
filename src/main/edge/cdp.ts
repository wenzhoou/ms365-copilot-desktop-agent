/**
 * 极简 CDP 客户端：连上 Edge 的调试端口，发命令、读结果。
 * 不用 puppeteer —— 我们只需要 Runtime.evaluate / Input.*，自己写反而可控。
 */

export interface CdpClient {
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  close(): void;
}

export function connectCdp(wsUrl: string, timeoutMs = 10000): Promise<CdpClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map<number, (msg: any) => void>();
    let seq = 0;

    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), timeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}, ms = 20000) {
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} 超时`));
            }, ms);
            pending.set(id, (msg) => {
              clearTimeout(t);
              if (msg.error) rej(new Error(`${method}: ${JSON.stringify(msg.error)}`));
              else res(msg.result);
            });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      let msg: any;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const cb = msg.id && pending.get(msg.id);
      if (cb) {
        pending.delete(msg.id);
        cb(msg);
      }
    });

    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket 连接失败'));
    });
  });
}

export async function evaluate(client: CdpClient, expression: string): Promise<unknown> {
  const r = (await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })) as any;
  if (r?.exceptionDetails) {
    throw new Error(`页面脚本异常: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  }
  return r?.result?.value;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
