#!/usr/bin/env node
/**
 * M5 诊断 + 协议 v2 试验：
 *  1) 看「回复什么时候算结束」到底该用什么信号（每秒采样一次 DOM）
 *  2) 用「你出命令、我来执行」的框定代替「你有工具」，看命中率是否变高
 */
import { attach, composerReady, readLastAssistant, send } from './page.mjs';
import { evaluate, sleep } from './cdp.mjs';

const dataDir = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);
const PROMPT =
  process.argv.find((a) => a.startsWith('--text='))?.slice('--text='.length) ??
  `你没有本地文件访问能力，这没关系，我负责执行。
规则：收到任务后只输出一个 \`\`\`powershell 代码块，里面是要执行的命令，不要解释。
我会把命令输出贴回来，你再继续下一步或给结论。

任务：列出 C:\\work\\ms365-desktop-agent 目录下的文件。`;

async function main() {
  const { client, page } = await attach(dataDir);
  console.log(`页面: ${page.title}`);
  if (!(await composerReady(client))) throw new Error('输入框不可用');

  console.log('--- 发送 ---');
  const s = await send(client, PROMPT);
  console.log(`输入 ${s.typed.length} 字，${s.usedButton ? '点击发送按钮' : '回车发送'}`);

  const probeJs = `(() => {
    const arts = [...document.querySelectorAll('[role="article"].fai-CopilotMessage')];
    const last = arts[arts.length - 1];
    const content = last && last.querySelector('.fai-CopilotMessage__content');
    const text = (content ? content.innerText : (last ? last.innerText : '')) || '';
    const vis = (sel) => { const el = document.querySelector(sel); if (!el) return false;
      const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return JSON.stringify({
      articles: arts.length,
      len: text.length,
      head: text.slice(0, 60),
      tail: text.slice(-60),
      loading: vis('[data-testid="loading-message"]'),
      stop: vis('[aria-label*="停止"],[aria-label*="Stop"]'),
      bodyLen: document.body.innerText.length,
    });
  })()`;

  let lastLen = -1;
  let lastTail = '';
  let lastChange = Date.now();
  for (let i = 1; i <= 30; i++) {
    await sleep(1000);
    const p = JSON.parse(await evaluate(client, probeJs));
    if (p.len !== lastLen || p.tail !== lastTail) {
      lastLen = p.len;
      lastTail = p.tail;
      lastChange = Date.now();
    }
    const stableMs = Date.now() - lastChange;
    console.log(
      `t=${String(i).padStart(2)}s len=${String(p.len).padStart(4)} art=${p.articles} ` +
        `load=${p.loading ? 'Y' : 'n'} stop=${p.stop ? 'Y' : 'n'} stable=${stableMs}ms tail=${JSON.stringify(p.tail)}`,
    );
    if (p.len > 0 && !p.stop && !p.loading && stableMs >= 2500) {
      console.log('=> 判定结束');
      break;
    }
  }

  const final = await readLastAssistant(client);
  console.log('\n--- 最终回复 ---\n' + final);
  client.close();
}

main().catch((e) => {
  console.error(`失败: ${e.stack || e.message}`);
  process.exitCode = 1;
});
