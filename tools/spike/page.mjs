/**
 * 页面操作封装：发一条消息 + 等回复。
 * 选择器全部集中在 SELECTORS，改版只改这里。
 */
import fs from 'node:fs';
import path from 'node:path';
import { centerOf, clickAt, connect, evaluate, sleep } from './cdp.mjs';

export const SELECTORS = {
  composer: `#m365-chat-editor-target-element`,
  composerFallback: `document.querySelector('span[contenteditable="true"]')`,
  sendButton: `[...document.querySelectorAll('button,[role="button"]')].find((b) => {
    const t = ((b.getAttribute('aria-label') || '') + '|' + (b.innerText || '')).trim();
    return /^(发送|Send|送信)\\|?/.test(t);
  })`,
  assistant: `[role="article"].fai-CopilotMessage, div[class*="fai-CopilotMessage"]`,
  assistantContent: `.fai-CopilotMessage__content`,
  userMessage: `[role="article"].fai-UserMessage`,
  loading: `[data-testid="loading-message"]`,
  response: `[data-testid="chat-response-message"]`,
  stopButton: `[aria-label*="停止"],[aria-label*="Stop"]`,
};

/** 零宽字符会让文本比较/JSON 解析莫名其妙，读回来先清掉 */
export function clean(text) {
  return (text || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

export async function attach(dataDir) {
  const portFile = path.join(dataDir, 'edge-profile', 'DevToolsActivePort');
  const port = Number(fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page' && /(m365|copilot)\.cloud\.microsoft/.test(t.url));
  if (!page) throw new Error('找不到 Copilot 页面');
  const client = await connect(page.webSocketDebuggerUrl);
  return { client, page, port };
}

export async function composerReady(client) {
  return evaluate(client, `!!(document.querySelector('${SELECTORS.composer}') || ${SELECTORS.composerFallback})`);
}

export async function assistantCount(client) {
  return evaluate(client, `document.querySelectorAll('[role="article"].fai-CopilotMessage').length`);
}

export async function readLastAssistant(client) {
  const raw = await evaluate(
    client,
    `(() => {
      const nodes = [...document.querySelectorAll('[role="article"].fai-CopilotMessage')];
      const last = nodes[nodes.length - 1];
      if (!last) return '';
      const content = last.querySelector('.fai-CopilotMessage__content');
      return (content ? content.innerText : last.innerText) || '';
    })()`,
  );
  return clean(raw);
}

// ---------------------------------------------------------------- 节奏控制
// 目的：不要把 Copilot 当 API 猛打。所有发送都走这里，统一限速。
let lastSendAt = 0;

export const DEFAULT_PACING = {
  minIntervalMs: 6000, // 两次发送之间的最小间隔
  jitter: 0.35, // ±35% 抖动，避免固定节拍
  chunkMin: 8, // 打字分块：每块字符数下限
  chunkMax: 18,
  chunkDelayMin: 35, // 每块之间的停顿（毫秒）
  chunkDelayMax: 80,
  maxPerHour: 40, // 硬上限：滚动一小时最多发多少条
  longPauseEvery: 8, // 每 N 条强制长休息一次
  longPauseMin: 45000,
  longPauseMax: 90000,
};

const rand = (min, max) => min + Math.random() * (max - min);
const between = (min, max) => rand(min, max);

const HOUR = 3_600_000;
const sendLog = [];

/** 滚动一小时内的发送次数上限——这是「别被封」的最后一道闸 */
function enforceBudget(maxPerHour) {
  const now = Date.now();
  while (sendLog.length && now - sendLog[0] > HOUR) sendLog.shift();
  if (sendLog.length >= maxPerHour) {
    const waitMin = Math.ceil((HOUR - (now - sendLog[0])) / 60000);
    throw new Error(`已达每小时 ${maxPerHour} 次上限，请等约 ${waitMin} 分钟再继续`);
  }
  return sendLog.length;
}

async function pace(minIntervalMs) {
  const wait = lastSendAt + minIntervalMs - Date.now();
  if (wait > 0) await sleep(wait);
}

/**
 * 像人一样分批输入，而不是一次性灌进去。
 * 注意：CDP 的 Input.insertText 会**吃掉换行**（实测 "A\nB\nC" → "AC"），
 * 所以多行文本必须逐行输入，行与行之间用 Shift+Enter 造软换行。
 */
export async function typeHumanized(client, text, pacing = DEFAULT_PACING) {
  const lines = text.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let i = 0;
    while (i < line.length) {
      const size = Math.round(between(pacing.chunkMin, pacing.chunkMax));
      await client.send('Input.insertText', { text: line.slice(i, i + size) });
      i += size;
      if (i < line.length) await sleep(between(pacing.chunkDelayMin, pacing.chunkDelayMax));
    }
    if (li < lines.length - 1) {
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        modifiers: 8, // Shift
      });
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        modifiers: 8,
      });
      await sleep(between(15, 40));
    }
  }
}

/** 打字并发送；返回是否成功点到了发送按钮 */
export async function send(client, text, opts = {}) {
  const pacing = { ...DEFAULT_PACING, ...opts };
  const sentSoFar = enforceBudget(pacing.maxPerHour);
  if (sentSoFar > 0 && sentSoFar % pacing.longPauseEvery === 0) {
    await sleep(between(pacing.longPauseMin, pacing.longPauseMax));
  }
  const interval = pacing.minIntervalMs * (1 + (Math.random() * 2 - 1) * pacing.jitter);
  await pace(interval);

  const composer = `(document.querySelector('${SELECTORS.composer}') || ${SELECTORS.composerFallback})`;
  await evaluate(client, `${composer}.focus()`);
  const rect = await centerOf(client, composer);
  if (rect) await clickAt(client, rect.x, rect.y);
  await sleep(200);

  // 清空可能残留的内容（全选 + 删除）
  await evaluate(
    client,
    `(() => { const el = ${composer}; el.focus();
      const sel = window.getSelection(); const r = document.createRange();
      r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r); document.execCommand('delete'); })()`,
  );
  await sleep(120);

  await typeHumanized(client, text, pacing);
  await sleep(300);

  const typed = clean(await evaluate(client, `${composer}.innerText`));
  if (!typed) throw new Error('输入框没有拿到文字（insertText 失败）');

  const hasSend = await evaluate(client, `!!(${SELECTORS.sendButton})`);
  if (hasSend) {
    const r = await centerOf(client, SELECTORS.sendButton);
    if (r) await clickAt(client, r.x, r.y);
  } else {
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  }
  lastSendAt = Date.now();
  sendLog.push(lastSendAt);
  return { typed, usedButton: hasSend };
}

/**
 * 从回复正文里抽出「命令」。
 * 实测结构：代码块不是 <pre><code>，而是一组 div，innerText 形如
 *   "PowerShell\nGet-ChildItem ..."
 * 所以先按「语言标签行」切，标签之后到结尾（或遇到 ANSWER:）都算命令。
 */
const LANGS = /^(powershell|pwsh|ps1|ps|bash|sh|shell|cmd|bat|console|terminal)$/i;

export function extractProposal(text) {
  const raw = clean(text);
  if (!raw) return { kind: 'none' };
  if (/^ANSWER\s*[:：]/i.test(raw)) return { kind: 'answer', body: raw.replace(/^ANSWER\s*[:：]\s*/i, '') };

  const lines = raw.split(/\r?\n/);
  const idx = lines.findIndex((l) => LANGS.test(l.trim()));
  if (idx >= 0) {
    const body = lines.slice(idx + 1).join('\n').trim();
    if (body) return { kind: 'command', lang: lines[idx].trim(), command: body };
  }
  // 没有标签行：如果整段看起来像命令（常见 cmdlet 开头），也接受
  if (/^(Get-|Set-|New-|Remove-|Start-|Stop-|Test-Path|Write-|Copy-|Move-|Add-|Invoke-|Select-|Where-|ForEach-|\$|cd |dir |ls )/m.test(raw)) {
    return { kind: 'command', lang: null, command: raw };
  }
  return { kind: 'other', body: raw };
}

/**
 * 等最后一条助手消息稳定。
 * 实测：`loading-message` 节点会一直留在 DOM 里（不能当结束信号），
 * 真正可用的是「停止按钮消失 + 文本 2.5s 不变」。
 */
export async function waitReply(client, { timeoutMs = 90000, settleMs = 2500 } = {}) {
  const started = Date.now();
  let lastText = '';
  let lastChange = Date.now();
  let polls = 0;

  const stopVisible = `(() => { const el = document.querySelector('[aria-label*="停止"],[aria-label*="Stop"]');
    if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`;

  while (Date.now() - started < timeoutMs) {
    await sleep(700);
    polls++;
    const [text, stopping] = await Promise.all([
      readLastAssistant(client),
      evaluate(client, stopVisible),
    ]);

    if (text !== lastText) {
      lastText = text;
      lastChange = Date.now();
      continue;
    }
    if (lastText && !stopping && Date.now() - lastChange >= settleMs) {
      return { text: lastText, elapsedMs: Date.now() - started, polls };
    }
    if (polls > 20 && !lastText) break;
  }
  return { text: lastText, elapsedMs: Date.now() - started, polls, timedOut: true };
}

/** 取最后一条助手消息里的代码块（不含 ``` 围栏，只取代码本体） */
export async function readCodeBlocks(client) {
  const raw = await evaluate(
    client,
    `(() => {
      const arts = [...document.querySelectorAll('[role="article"].fai-CopilotMessage')];
      const last = arts[arts.length - 1];
      if (!last) return '[]';
      const blocks = [...last.querySelectorAll('pre')].map((pre) => {
        const code = pre.querySelector('code');
        return (code ? code.innerText : pre.innerText) || '';
      });
      return JSON.stringify(blocks);
    })()`,
  );
  return JSON.parse(raw).map((b) => clean(b)).filter(Boolean);
}
