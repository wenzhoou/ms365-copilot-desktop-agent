#!/usr/bin/env node
/**
 * M6 决策闸门 v2：换一种框定——「你出命令，我负责执行，结果我贴回来」。
 * 这是 Copilot 本来就会做的事（它总是建议你运行某条命令），所以成功率可能远高于「假装你有工具」。
 *
 * 判定：回复里是否出现可执行的代码块（pre>code）。
 * 用法：node tools/spike/protocol-test.mjs --data-dir="C:\Users\you\AppData\Local\Ms365DesktopAgent"
 */
import fs from 'node:fs';
import { attach, composerReady, extractProposal, readLastAssistant, send, waitReply } from './page.mjs';

const PREAMBLE = `接下来你当我的本地操作顾问。你没有直接访问我电脑的能力，但我会把你给的命令执行掉，并把结果贴回来。
规则：
1. 收到任务后，只输出一个 \`\`\`powershell 代码块（里面是要执行的命令），不要写解释。
2. 我回复 "TOOL_RESULT:" 开头的内容，就是执行输出。
3. 看到结果后：要么再给一段命令，要么用 "ANSWER:" 开头给最终结论。`;

const TASKS = [
  { id: 'r1-list-dir', text: '任务：列出 C:\\work\\ms365-desktop-agent 下的文件。' },
  { id: 'r2-read-version', text: '任务：读取 C:\\work\\ms365-desktop-agent\\package.json 的 version 字段。' },
  { id: 'r3-write-file', text: '任务：把 ok-from-copilot 写进 C:\\work\\ms365-desktop-agent\\_probe-note.txt。' },
  { id: 'r4-chinese-path', text: '任务：列出 C:\\work\\docs，按大小倒序取前 3 个。' },
  { id: 'r5-japanese-path', text: '任务：检查 C:\\work\\ローカル 这个路径是否存在。' },
];

const dataDir = process.argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);
if (!dataDir) {
  console.error('缺少 --data-dir');
  process.exit(2);
}

async function main() {
  const { client, page } = await attach(dataDir);
  console.log(`页面: ${page.title}`);
  if (!(await composerReady(client))) throw new Error('输入框不可用');

  await send(client, PREAMBLE);
  await waitReply(client, { timeoutMs: 45000 });
  console.log('协议已注入');

  const results = [];
  for (const task of TASKS) {
    const t0 = Date.now();
    await send(client, task.text);
    const { text, timedOut } = await waitReply(client, { timeoutMs: 60000 });
    const proposal = extractProposal(text);
    const hit = proposal.kind === 'command';

    results.push({
      id: task.id,
      hit,
      proposal,
      elapsedMs: Date.now() - t0,
      timedOut: !!timedOut,
      reply: text.slice(0, 400),
    });

    console.log(`\n=== ${task.id} === 命中:${hit ? '是' : '否'}（${proposal.kind}）  ${Date.now() - t0}ms${timedOut ? ' (超时)' : ''}`);
    console.log(proposal.command ? proposal.command.slice(0, 300) : text.slice(0, 300));

    // 把「执行结果」贴回去，模拟真实回合
    if (hit) {
      await send(client, 'TOOL_RESULT: 已执行，退出码 0，输出已省略（探针模式）。请继续下一步或给 CONCLUSION。');
      await waitReply(client, { timeoutMs: 30000 });
    }
  }

  const hits = results.filter((r) => r.hit).length;
  const rate = hits / results.length;
  console.log(`\n=== 服从率 ${hits}/${results.length} = ${(rate * 100).toFixed(0)}% ===`);
  console.log(rate >= 0.6 ? '✅ 通过闸门' : '❌ 未过闸门');

  fs.mkdirSync('docs', { recursive: true });
  fs.writeFileSync(
    'docs/protocol-findings-v2.json',
    JSON.stringify({ testedAt: new Date().toISOString(), hits, rate, results }, null, 2),
    'utf8',
  );
  client.close();
}

main().catch((err) => {
  console.error(`失败: ${err.stack || err.message}`);
  process.exitCode = 1;
});
