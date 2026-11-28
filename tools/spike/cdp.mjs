/**
 * 极简 CDP 客户端（Node 24 自带 WebSocket + fetch，无第三方依赖）。
 * 只做 M0/M3 探针需要的事：连上、evaluate、点按、按键。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export { sleep };

export function connect(wsUrl, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), timeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}, ms = 15000) {
          return new Promise((res, rej) => {
            const id = ++seq;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} 超时`));
            }, ms);
            pending.set(id, (msg) => {
              clearTimeout(t);
              msg.error ? rej(new Error(`${method}: ${JSON.stringify(msg.error)}`)) : res(msg.result);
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
      let msg;
      try {
        msg = JSON.parse(ev.data);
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
      reject(new Error('CDP WebSocket 错误'));
    });
  });
}

export async function evaluate(client, expression) {
  const r = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    throw new Error(`页面脚本异常: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
  }
  return r.result?.value;
}

/** 用真实指针事件点一个坐标 */
export async function clickAt(client, x, y) {
  const base = { x, y, button: 'left', clickCount: 1 };
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
}

/** 按 Enter（keyDown + char + keyUp，React 里都能收到） */
export async function pressEnter(client) {
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await client.send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** 元素中心点坐标（视口坐标） */
export async function centerOf(client, expression) {
  const raw = await evaluate(
    client,
    `(() => { const el = (${expression}); if (!el) return null;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }); })()`,
  );
  return raw ? JSON.parse(raw) : null;
}
