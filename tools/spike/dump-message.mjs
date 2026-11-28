#!/usr/bin/env node
/** 定位「回复正文」与「代码块」的真实节点 */
import { attach } from './page.mjs';
import { evaluate } from './cdp.mjs';

const dataDir = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);
const { client } = await attach(dataDir);

const report = await evaluate(
  client,
  `(() => {
    const replies = [...document.querySelectorAll('[data-testid="markdown-reply"]')];
    const out = { replyCount: replies.length, items: [] };
    for (const r of replies.slice(-3)) {
      out.items.push({
        text: (r.innerText || '').slice(0, 200),
        preCount: r.querySelectorAll('pre').length,
        codeCount: r.querySelectorAll('code').length,
        tableCount: r.querySelectorAll('table').length,
        html: r.innerHTML.slice(0, 900),
      });
    }
    const arts = [...document.querySelectorAll('[role="article"].fai-CopilotMessage')];
    out.articleCount = arts.length;
    out.articleTexts = arts.slice(-3).map((a) => (a.innerText || '').slice(0, 120));
    return JSON.stringify(out);
  })()`,
);

const j = JSON.parse(report);
console.log('articles:', j.articleCount, ' replies:', j.replyCount);
console.log('articleTexts:', JSON.stringify(j.articleTexts, null, 1));
for (const [i, it] of j.items.entries()) {
  console.log(`\n[${i}] text=${JSON.stringify(it.text)} pre=${it.preCount} code=${it.codeCount} table=${it.tableCount}`);
  console.log(it.html);
}
client.close();
