#!/usr/bin/env node
/**
 * M0 通道探针
 *
 * 目标：验证「启动真实 Edge + 独立 profile + CDP 调试端口 → 读到 m365 Copilot 页面」这条链路。
 *
 * 用法：
 *   node tools/spike/attach.mjs                 # 启动并等待登录/页面就绪（默认 180s）
 *   node tools/spike/attach.mjs --timeout=30    # 只等 30s
 *   node tools/spike/attach.mjs --no-launch     # 不启动新浏览器，连已有端点
 *   node tools/spike/attach.mjs --probe         # 打印 DOM 探测结果后退出
 *
 * 退出码：0=就绪；2=超时/需人工登录；3=找不到浏览器；4=其他错误
 *
 * 注意：不实现任何自动登录。MFA/条件访问一律由人工在窗口里完成。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TARGET_URL = 'https://m365.cloud.microsoft/chat';
// 登录后可能落在 m365.cloud.microsoft 或 copilot.cloud.microsoft（2026 年两个域名并存）
const HOST_RE = /(m365|copilot)\.cloud\.microsoft/i;
const LOG_FILE = path.resolve('docs/spike-log.md');

const opts = parseArgs(process.argv.slice(2));
const DATA_HOME = resolveDataHome(opts.dataDir);
const PROFILE_DIR = path.join(DATA_HOME, 'edge-profile');

/**
 * 数据根解析顺序（与正式版一致）：
 *   1. --data-dir
 *   2. MS365AGENT_HOME
 *   3. C:\Users\Public\Ms365DesktopAgent   ← 永远 ASCII，且不需要管理员
 *   4. %LOCALAPPDATA%\Ms365DesktopAgent
 *   5. %TEMP%\Ms365DesktopAgent
 * 选第一个「存在且可写」的。
 */
function resolveDataHome(explicit) {
  // 显式指定 / 环境变量：允许「只读」——探测阶段需要读别人（用户会话）启动的 profile
  const fixed = [explicit, process.env.MS365AGENT_HOME].filter(Boolean);
  for (const dir of fixed) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      /* 不能建不代表不能读 */
    }
    try {
      fs.accessSync(dir, fs.constants.R_OK);
      return dir;
    } catch {
      /* 下一个 */
    }
  }

  const candidates = [
    'C:\\Users\\Public\\Ms365DesktopAgent',
    path.join(process.env.LOCALAPPDATA || '', 'Ms365DesktopAgent'),
    path.join(process.env.TEMP || '.', 'Ms365DesktopAgent'),
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      /* try next */
    }
  }
  throw new Error('找不到可写的数据目录，请用 --data-dir 指定');
}

function parseArgs(argv) {
  const out = { timeout: 180, launch: true, probe: false, url: TARGET_URL, dataDir: null, keepOpen: true, closeBrowser: false };
  for (const a of argv) {
    if (a === '--no-launch') out.launch = false;
    else if (a === '--probe') out.probe = true;
    else if (a === '--keep-open') out.keepOpen = true;
    else if (a === '--close-browser') out.closeBrowser = true;
    else if (a.startsWith('--timeout=')) out.timeout = Number(a.split('=')[1]) || 180;
    else if (a.startsWith('--url=')) out.url = a.split('=')[1];
    else if (a.startsWith('--data-dir=')) out.dataDir = a.slice('--data-dir='.length);
  }
  return out;
}

function log(msg) {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`[${t}] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- browser

function registryEdgePath() {
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe',
  ];
  for (const key of keys) {
    try {
      const out = execFileSync('reg', ['query', key, '/ve'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const m = out.match(/[A-Za-z]:\\[^\r\n]*?\.exe/i);
      if (m && fs.existsSync(m[0])) return m[0];
    } catch {
      /* key missing */
    }
  }
  return null;
}

function findBrowser() {
  const env = process.env;
  const candidates = [
    registryEdgePath(),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env['LOCALAPPDATA'] || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function launchBrowser(exe) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const portFile = path.join(PROFILE_DIR, 'DevToolsActivePort');

  const args = [
    `--user-data-dir=${PROFILE_DIR}`,
    '--remote-debugging-port=0', // 0 = 随机端口，从 DevToolsActivePort 读
    '--remote-allow-origins=*', // 允许 Node 的 WebSocket 连进来
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeTranslate,msEdgeSidebarV2',
    '--accept-lang=zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
    opts.url,
  ];
  log(`启动: ${exe}`);
  log(`参数: ${args.join(' ')}`);
  // 注意：stdio 必须是 ignore。受限环境（沙箱）下管道 stdio 会 EPERM。
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.on('error', (err) => log(`spawn 失败: ${err.message}`));
  child.on('exit', (code, signal) => log(`launcher 进程退出: code=${code} signal=${signal}（正常，通常是交棒给浏览器进程）`));
  child.unref();
  return { args, portFile };
}

function readPort(portFile) {
  try {
    const raw = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    const port = Number(raw[0]);
    return port > 0 ? { port, wsPath: raw[1] || '' } : null;
  } catch {
    return null;
  }
}

async function portAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 复用已在跑的本 profile 实例；没有就启动一个新的。
 * Edge 的行为：同 user-data-dir 已有实例时，新进程只是转发 URL 然后退出，
 * 不会重新写 DevToolsActivePort —— 所以必须先探测再启动。
 */
async function ensureBrowser(exe) {
  const portFile = path.join(PROFILE_DIR, 'DevToolsActivePort');
  const existing = readPort(portFile);
  if (existing && (await portAlive(existing.port))) {
    log(`复用已有实例: 端口 ${existing.port}`);
    return existing;
  }
  const launched = launchBrowser(exe);
  const found = await waitForPort(launched.portFile, 25000);
  if (!found) {
    throw new Error(
      `Edge 未写出调试端口（${launched.portFile}）。\n` +
        '可能原因：该 profile 已有实例在跑但没有调试端口。请先关闭本程序的 Edge 窗口后重试。',
    );
  }
  return found;
}

async function waitForPort(portFile, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = readPort(portFile);
    if (p && (await portAlive(p.port))) return p;
    await sleep(300);
  }
  return null;
}

async function httpJson(port, p) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${p}`);
  return res.json();
}

// ---------------------------------------------------------------- cdp

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let seq = 0;
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 10000);

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}, timeoutMs = 15000) {
          return new Promise((res, rej) => {
            const id = ++seq;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method}: 超时 ${timeoutMs}ms`));
            }, timeoutMs);
            pending.set(id, (msg) => {
              clearTimeout(timer);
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
      reject(new Error('CDP WebSocket 错误（试过 --remote-allow-origins=* 了吗？）'));
    });
  });
}

async function evaluate(client, expression) {
  const r = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    throw new Error(`页面脚本异常: ${r.exceptionDetails.text || 'unknown'}`);
  }
  return r.result?.value;
}

const PROBE_JS = `(() => {
  const desc = (el) => el ? {
    tag: el.tagName,
    id: el.id || null,
    role: el.getAttribute('role'),
    ariaLabel: el.getAttribute('aria-label'),
    testid: el.getAttribute('data-testid'),
    cls: (typeof el.className === 'string') ? el.className.slice(0, 120) : null,
  } : null;
  const composer =
    document.querySelector('span[contenteditable="true"]') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[role="textbox"]') ||
    document.querySelector('textarea');
  const buttons = [...document.querySelectorAll('button,[role="button"]')]
    .map((b) => ({ ...desc(b), text: (b.innerText || '').trim().slice(0, 24) }))
    .slice(0, 60);
  const testids = [...new Set([...document.querySelectorAll('[data-testid]')]
    .map((e) => e.getAttribute('data-testid')))].slice(0, 60);
  const roleCounts = {};
  for (const el of document.querySelectorAll('[role]')) {
    const r = el.getAttribute('role');
    roleCounts[r] = (roleCounts[r] || 0) + 1;
  }
  return JSON.stringify({
    url: location.href,
    title: document.title,
    lang: navigator.language,
    composer: desc(composer),
    composerParent: desc(composer && composer.parentElement),
    main: desc(document.querySelector('main')),
    bodyChildren: [...document.body.children].map(desc),
    roleCounts,
    testids,
    buttons,
    textLen: ((document.body && document.body.innerText) || '').length,
  });
})()`;

async function closeBrowser(browserWsUrl) {
  if (!browserWsUrl) return;
  try {
    const c = await connectCdp(browserWsUrl);
    await c.send('Browser.close', {}, 3000);
  } catch {
    /* 关不掉就算了，进程会被外部回收 */
  }
}

// ---------------------------------------------------------------- main

async function main() {
  log(`数据根: ${DATA_HOME}`);
  let port;
  let wsPath;
  let browserArgs = [];

  if (opts.launch) {
    const exe = findBrowser();
    if (!exe) {
      console.error('未找到 Edge/Chrome。请在设置里手动指定浏览器路径。');
      process.exit(3);
    }
    ({ port, wsPath } = await ensureBrowser(exe));
    log(`调试端口: ${port}（profile: ${PROFILE_DIR}）`);
  } else {
    const existing = readPort(path.join(PROFILE_DIR, 'DevToolsActivePort'));
    if (!existing || !(await portAlive(existing.port))) {
      console.error('没有可连接的实例，去掉 --no-launch 先启动。');
      process.exit(3);
    }
    ({ port, wsPath } = existing);
    log(`附着已有实例: 端口 ${port}`);
  }

  const version = await httpJson(port, '/json/version');
  log(`浏览器: ${version.Browser}`);
  log(`CDP: ${version.webSocketDebuggerUrl}`);

  const deadline = Date.now() + opts.timeout * 1000;
  let pageTarget = null;
  let client = null;
  let lastProbe = null;

  while (Date.now() < deadline) {
    const targets = await httpJson(port, '/json/list');
    const pages = targets.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));

    const chatPage =
      pages.find((t) => /(m365|copilot)\.cloud\.microsoft/i.test(t.url)) || null;
    const loginPage = pages.find((t) => /login\.microsoftonline\.com|login\.live\.com|login\.microsoft\.com/i.test(t.url)) || null;
    const pick = chatPage || loginPage || pages[0] || null;

    if (pick && (!pageTarget || pageTarget.id !== pick.id)) {
      if (client) client.close();
      pageTarget = pick;
      client = await connectCdp(pick.webSocketDebuggerUrl);
      log(`附着页面: ${pick.title || '(无标题)'} → ${pick.url}`);
    }

    if (client) {
      try {
        const raw = await evaluate(client, PROBE_JS);
        lastProbe = JSON.parse(raw);
        const ready = !!lastProbe.composer && HOST_RE.test(lastProbe.url);
        log(
          `状态: url=${shorten(lastProbe.url)} | 输入框=${lastProbe.composer ? '有' : '无'} | ` +
            `页面文本=${lastProbe.textLen} | 语言=${lastProbe.lang}`,
        );
        if (ready) {
          log('✅ 通道就绪：已登录且输入框可见');
          writeLog({ version, browserArgs, targets: pages, probe: lastProbe, ok: true, profile: PROFILE_DIR });
          printSummary(lastProbe, pages);
          if (!opts.keepOpen && opts.closeBrowser) await closeBrowser(version.webSocketDebuggerUrl);
          try {
            client.close();
          } catch {
            /* ignore */
          }
          await sleep(150);
          process.exit(0);
        }
        if (/login\.microsoftonline\.com|login\.live\.com/i.test(lastProbe.url)) {
          log('⏳ 等待人工登录（MFA/条件访问请自行完成），完成后会自动继续…');
        }
      } catch (err) {
        log(`探测失败: ${err.message}`);
        try {
          client.close();
        } catch {
          /* ignore */
        }
        client = null;
        pageTarget = null;
      }
    }

    await sleep(2000);
  }

  log('⌛ 超时：未达到「已登录 + 输入框可见」');
  if (lastProbe) printSummary(lastProbe, []);
  writeLog({ version, browserArgs, targets: [], probe: lastProbe, ok: false, profile: PROFILE_DIR });
  process.exit(2);
}

function shorten(url, n = 90) {
  return url.length > n ? `${url.slice(0, n)}…` : url;
}

function printSummary(probe, pages) {
  const out = path.resolve('docs/dom-probe.json');
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ probe, pageTargets: pages?.map((p) => ({ id: p.id, title: p.title, url: p.url })) }, null, 2), 'utf8');
    log(`完整结构已写入 ${out}`);
  } catch (err) {
    log(`写 dump 失败: ${err.message}`);
  }

  const label = (b) => b.ariaLabel || b.text || b.testid || '(无标签)';
  const interesting = (probe?.buttons || []).filter((b) =>
    /发送|停止|复制|send|stop|copy|新聊天|新規|更多|模型|附件|上传/i.test(`${label(b)} ${b.testid ?? ''}`),
  );

  console.log('--- 探测摘要 ---');
  console.log(
    JSON.stringify(
      {
        url: probe?.url,
        title: probe?.title,
        lang: probe?.lang,
        composer: probe?.composer,
        composerParent: probe?.composerParent,
        textLen: probe?.textLen,
        roleCounts: probe?.roleCounts,
        testids: probe?.testids,
        关键按钮: interesting.map((b) => ({ label: label(b), tag: b.tag, role: b.role, testid: b.testid })),
        按钮总数: (probe?.buttons || []).length,
      },
      null,
      2,
    ),
  );
}

function writeLog(payload) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const block = [
      `\n## ${new Date().toISOString()}`,
      '',
      `- Browser: \`${payload.version?.Browser ?? 'n/a'}\``,
      `- Profile: \`${payload.profile}\``,
      `- Ready: ${payload.ok ? 'yes' : 'no'}`,
      `- Probe: \`\`\`json\n${JSON.stringify(payload.probe ?? null, null, 2)}\n\`\`\``,
      '',
    ].join('\n');
    fs.appendFileSync(LOG_FILE, block, 'utf8');
  } catch (err) {
    log(`写日志失败（不影响主流程）: ${err.message}`);
  }
}

main().catch((err) => {
  console.error(`致命错误: ${err.stack || err.message}`);
  process.exit(4);
});
