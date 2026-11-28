#!/usr/bin/env node
/**
 * 完整回合闭环：任务 → Copilot 出命令 → 本地执行 → TOOL_RESULT 回传 → … → ANSWER
 *
 * 节奏控制：每次发送至少间隔 minInterval（默认 6s，±35% 抖动），输入按块模拟人工打字。
 * 安全：默认 readonly 策略，任何写入/删除/进程/网络类命令一律拒绝执行，只把拒绝原因回传。
 *
 * 用法：
 *   node tools/spike/agent-loop.mjs --data-dir="C:\Users\you\AppData\Local\Ms365DesktopAgent" \
 *     --task="统计 ... 目录下 .mjs 文件的行数"
 */
import { attach, composerReady, extractProposal, send, waitReply } from './page.mjs';
import { formatToolResult, runPowerShell } from './exec.mjs';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const dataDir = arg('data-dir');
const task = arg('task');
const policy = arg('policy', 'readonly');
const maxSteps = Number(arg('max-steps', '6'));
const minInterval = Number(arg('min-interval', '6000'));
const timeoutMs = Number(arg('timeout', '60000'));
const verbose = process.argv.includes('--verbose');

if (!dataDir || !task) {
  console.error('用法：--data-dir=... --task="..." [--policy=readonly|allow] [--max-steps=6] [--min-interval=6000]');
  process.exit(2);
}

const PREAMBLE = `接下来你当我的本地操作顾问。你没有直接访问我电脑的能力，但我会把你给的命令执行掉，并把结果贴回来。
规则：
1. 收到任务后，只输出一个 \`\`\`powershell 代码块（里面是要执行的命令），不要写解释。
2. 我回复 "TOOL_RESULT:" 开头的内容，就是执行输出。
3. 看到结果后：要么再给一段命令，要么用 "ANSWER:" 开头给最终结论。
4. 命令输出越短越好：能用一个数字就别输出表格；必须列清单时加 | Select-Object -First 20。`;

const DENY = [
  /Remove-Item/i, /\brm\b/i, /\bdel\b/i, /\brd\b/i, /rmdir/i,
  /Set-Content/i, /Out-File/i, /Add-Content/i, /New-Item/i, /Copy-Item/i, /Move-Item/i, /Rename-Item/i,
  /Set-ItemProperty/i, /New-ItemProperty/i, /Remove-ItemProperty/i,
  /reg\s+(add|delete)/i, /sc\s+(stop|delete|config)/i,
  /Stop-Process/i, /Stop-Service/i, /taskkill/i, /Restart-Computer/i,
  /Format-Volume/i, /Clear-Disk/i, /diskpart/i, /Initialize-Disk/i,
  /Invoke-WebRequest/i, /Invoke-RestMethod/i, /Start-BitsTransfer/i, /curl\s/i,
  /Start-Process/i, /schtasks/i, /Set-ExecutionPolicy/i,
  /git\s+reset\s+--hard/i, /git\s+clean/i,
];

const blockedBy = (cmd) => DENY.find((re) => re.test(cmd)) || null;

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (m) => console.log(`[${stamp()}] ${m}`);

/**
 * 截断也要保头保尾：表格的「合计行」通常在末尾，只砍尾巴会让模型看不到关键数字。
 */
function clipForPaste(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.62);
  const tail = Math.floor(max * 0.3);
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - head - tail} 字符）…\n${text.slice(-tail)}`;
}

async function main() {
  const { client, page } = await attach(dataDir);
  log(`页面: ${page.title}`);
  if (!(await composerReady(client))) throw new Error('输入框不可用');

  const pacing = { minIntervalMs: minInterval };
  let sends = 0;
  const exchange = async (text) => {
    await send(client, text, pacing);
    sends++;
    return waitReply(client, { timeoutMs: 90000 });
  };

  log('注入协议…');
  await exchange(PREAMBLE);
  log(`发送任务：${task}`);
  let reply = (await exchange(task)).text;

  const trace = [];
  const seen = new Map();
  let repeats = 0;
  for (let step = 1; step <= maxSteps; step++) {
    const proposal = extractProposal(reply);
    if (verbose) {
      console.log(`\n──────── 第 ${step} 步 · Copilot 原始回复 ────────`);
      console.log(reply.slice(0, 1200));
      console.log('─────────────────────────────────────────');
    }
    log(`第 ${step} 步：${proposal.kind}${proposal.command ? ' → ' + proposal.command.split('\n')[0].slice(0, 90) : ''}`);

    if (proposal.kind === 'answer') {
      trace.push({ step, kind: 'answer', text: proposal.body, reply });
      console.log('\n================ ANSWER ================');
      console.log(proposal.body);
      break;
    }

    if (proposal.kind === 'command') {
      const key = proposal.command.replace(/\s+/g, ' ').trim();
      if (seen.has(key)) {
        repeats++;
        log(`⚠ 检测到重复命令（第 ${repeats} 次），不再执行，改为催促给结论`);
        trace.push({ step, kind: 'repeat', command: proposal.command, reply });
        if (repeats >= 2) {
          console.log('\n（模型连续给出相同命令，判定为跑偏，中止）');
          break;
        }
        reply = (
          await exchange(
            `TOOL_RESULT: 这条命令和前面那条完全相同，已经执行过了，输出就是上面那份。` +
              `请不要重复同一条命令；要么换一种做法，要么直接用 "ANSWER:" 开头给结论。`,
          )
        ).text;
        continue;
      }
      seen.set(key, step);

      const blocked = policy === 'readonly' ? blockedBy(proposal.command) : null;
      let result;
      if (blocked) {
        log(`⛔ 策略拒绝：${blocked}`);
        result = { ok: false, exitCode: -1, output: `被本地只读策略拒绝（命中规则 ${blocked}）。本次未执行。` };
      } else {
        log('执行中…');
        result = await runPowerShell(proposal.command, { timeoutMs });
        log(`执行完成：exit=${result.exitCode} ${result.elapsedMs}ms ${result.truncated ? '(截断)' : ''}`);
      }
      trace.push({ step, kind: 'command', command: proposal.command, blocked: !!blocked, result, reply });

      const payload = blocked ? `TOOL_RESULT: 被拒绝\n${result.output}` : formatToolResult(result);
      reply = (await exchange(clipForPaste(payload, 5000))).text;
      continue;
    }

    trace.push({ step, kind: proposal.kind, text: reply.slice(0, 200) });
    console.log('\n（模型没有按约定输出命令，原文如下）\n' + reply.slice(0, 500));
    break;
  }

  log(`完成：${sends} 次发送，间隔 ≥ ${minInterval}ms`);
  try {
    const fs = await import('node:fs');
    fs.mkdirSync('docs', { recursive: true });
    fs.writeFileSync(
      'docs/loop-transcript.json',
      JSON.stringify({ task, policy, minInterval, sends, testedAt: new Date().toISOString(), trace }, null, 2),
      'utf8',
    );
    log('轨迹已写入 docs/loop-transcript.json');
  } catch (err) {
    log(`写轨迹失败: ${err.message}`);
  }
  console.log('\n--- 轨迹 ---');
  for (const t of trace) {
    if (t.kind === 'command') {
      console.log(`#${t.step} 命令${t.blocked ? '(被拒)' : ''}: ${t.command.split('\n')[0].slice(0, 80)}`);
      if (t.result) console.log(`     exit=${t.result.exitCode} ${String(t.result.output).slice(0, 160).replace(/\n/g, ' ⏎ ')}`);
    } else {
      console.log(`#${t.step} ${t.kind}`);
    }
  }
  client.close();
}

main().catch((err) => {
  console.error(`失败: ${err.stack || err.message}`);
  process.exitCode = 1;
});
