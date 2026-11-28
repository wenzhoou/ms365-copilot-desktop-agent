#!/usr/bin/env node
/**
 * M3 探针：往 Copilot 输入框里打字 → 发送 → 读回复。
 * 目的是摸清「输入/发送/读取」三个动作在真实页面上的可行做法，而不是做一个成品。
 *
 * 用法：
 *   node tools/spike/send-test.mjs --data-dir="C:\Users\you\AppData\Local\Ms365DesktopAgent" --text="你好"
 */
import fs from 'node:fs';
import path from 'node:path';
import { centerOf, clickAt, connect, evaluate, pressEnter, sleep } from './cdp.mjs';

const opts = { dataDir: '', text: '你好，这是一条连通性测试，请只回复“OK”。', timeout: 90 };
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--data-dir=')) opts.dataDir = a.slice('--data-dir='.length);
  else if (a.startsWith('--text=')) opts.text = a.slice('--text='.length);
  else if (a.startsWith('--timeout=')) opts.timeout = Number(a.split('=')[1]);
}

const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

const COMPOSER = `document.querySelector('#m365-chat-editor-target-element') ||
  document.querySelector('span[contenteditable="true"]')`;

const SEND_BUTTON = `[...document.querySelectorAll('button,[role="button"]')].find((b) => {
  const t = ((b.getAttribute('aria-label') || '') + ' ' + (b.innerText || '')).trim();
  return /^(发送|发送消息|Send|Send message|送信)$/i.test(t) || /发送|送信|send/i.test(t) && t.length <= 8;
})`;

async function main() {
  const portFile = path.join(opts.dataDir, 'edge-profile', 'DevToolsActivePort');
  const port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && /(m365|copilot)\.cloud\.microsoft/.test(t.url));
  if (!page) throw new Error('找不到 Copilot 页面');

  const client = await connect(page.webSocketDebuggerUrl);
  log(`已连接: ${page.title}`);

  // 1) 输入框就位
  const composerOk = await evaluate(client, `!!(${COMPOSER})`);
  if (!composerOk) throw new Error('找不到输入框');
  await evaluate(client, `(${COMPOSER}).focus()`);
  const rect = await centerOf(client, COMPOSER);
  if (rect) await clickAt(client, rect.x, rect.y);
  await sleep(300);

  // 2) 打字（走 CDP，绕开 IME）
  await client.send('Input.insertText', { text: opts.text });
  await sleep(500);
  const typed = await evaluate(client, `(${COMPOSER}).innerText`);
  log(`输入框内容: ${JSON.stringify(typed)}`);

  // 3) 打完之后才会出现发送按钮
  const buttons = JSON.parse(
    await evaluate(
      client,
      `JSON.stringify([...document.querySelectorAll('button,[role="button"]')].map((b) => ({
        label: ((b.getAttribute('aria-label') || '') + '|' + (b.innerText || '')).trim().slice(0, 32),
        testid: b.getAttribute('data-testid'),
      })))`,
    ),
  );
  const send = await evaluate(client, `!!(${SEND_BUTTON})`);
  log(`发送按钮: ${send ? '已出现' : '未找到'}；按钮总数 ${buttons.length}`);

  // 4) 发送
  const before = await evaluate(client, `document.body.innerText.length`);
  if (send) {
    const r = await centerOf(client, SEND_BUTTON);
    if (r) await clickAt(client, r.x, r.y);
    log('已点击发送按钮');
  } else {
    await pressEnter(client);
    log('未找到按钮，已按 Enter');
  }

  // 5) 等回复
  let lastLen = before;
  let lastChange = Date.now();
  let snapshot = null;
  const deadline = Date.now() + opts.timeout * 1000;
  while (Date.now() < deadline) {
    await sleep(1000);
    const probe = JSON.parse(
      await evaluate(
        client,
        `JSON.stringify({
          len: document.body.innerText.length,
          composing: !!document.querySelector('[aria-label*="停止"],[aria-label*="Stop"],[aria-label*="停止响应"]'),
          articles: [...document.querySelectorAll('[role="article"], article')].length,
          lists: [...document.querySelectorAll('[role="list"],[role="log"]')].length,
          tail: (document.body.innerText || '').slice(-300),
        })`,
      ),
    );
    if (probe.len !== lastLen) {
      lastLen = probe.len;
      lastChange = Date.now();
    }
    snapshot = probe;
    const stable = Date.now() - lastChange > 4000;
    if (probe.len > before + 20 && stable && !probe.composing) {
      log('回复已稳定');
      break;
    }
  }

  // 6) 抓结构
  const detail = JSON.parse(
    await evaluate(
      client,
      `JSON.stringify({
        articles: [...document.querySelectorAll('[role="article"], article')].slice(-3).map((e) => ({
          cls: (typeof e.className === 'string' ? e.className : '').slice(0, 100),
          text: (e.innerText || '').slice(0, 400),
        })),
        messageLike: [...document.querySelectorAll('[class*="message"],[class*="Message"],[data-testid*="message"]')]
          .slice(-6).map((e) => ({
            tag: e.tagName,
            cls: (typeof e.className === 'string' ? e.className : '').slice(0, 100),
            testid: e.getAttribute('data-testid'),
            text: (e.innerText || '').slice(0, 300),
          })),
        bodyText: (document.body.innerText || '').slice(-1200),
      })`,
    ),
  );

  const out = { typed, sendButtonFound: send, buttons, snapshot, detail };
  fs.mkdirSync('docs', { recursive: true });
  fs.writeFileSync('docs/send-probe.json', JSON.stringify(out, null, 2), 'utf8');

  console.log('--- 回复尾部 ---');
  console.log(detail.bodyText);
  console.log('--- messageLike ---');
  console.log(JSON.stringify(detail.messageLike, null, 2).slice(0, 2000));

  client.close();
}

main().catch((err) => {
  console.error(`失败: ${err.stack || err.message}`);
  process.exitCode = 1;
});
