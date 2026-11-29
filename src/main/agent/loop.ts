/**
 * 回合循环：任务 → 出命令 → 本地执行 → 回传 → … → ANSWER
 * 每一步都往外发事件，界面据此实时渲染。
 */
import { formatToolResult, runPowerShell } from './exec';
import { decide, PolicyName, Risk, sessionKey } from './policy';
import { planDelivery } from './result-delivery';
import type { ApprovalDecision } from './approval';
import { analyzeCommand } from '../workspace';
import { CopilotPage, extractProposal } from '../edge/page';
import fs from 'node:fs';
import path from 'node:path';

export type AgentEvent =
  | { type: 'status'; status: string; message?: string }
  | { type: 'assistant'; step: number; text: string }
  | {
      type: 'command';
      step: number;
      command: string;
      analysis: { outside: string[]; dynamic: string[]; insideCount: number };
    }
  | { type: 'blocked'; step: number; command: string; rule: string }
  | { type: 'result'; step: number; ok: boolean; exitCode: number; errCount: number; elapsedMs: number; output: string }
  | { type: 'answer'; text: string; raw?: boolean }
  /** 插件发来的自定义卡片 */
  | { type: 'custom'; kind: string; title?: string; payload?: unknown; inline?: boolean }
  | { type: 'error'; message: string }
  | { type: 'done'; steps: number; sends: number };

export interface RunOptions {
  task: string;
  policy: PolicyName;
  minIntervalMs: number;
  maxSteps: number;
  timeoutMs: number;
  /** 工作区根：命令的 cwd，也是越界判定的基准 */
  workspace: string;
  /** 同一会话里的第一个任务才需要重新注入协议；后续任务直接发任务 */
  injectProtocol: boolean;
  /** 协议真的送进去了（哪怕任务随后失败，这个会话也不该再灌一遍） */
  onProtocolInjected?: () => void;
}

export interface LoopContext {
  emit(event: AgentEvent): void;
  isStopped(): boolean;
  /** 落到 startup.log，出问题时不用靠猜 */
  log?(message: string): void;
  /** 等待用户审批；超时或窗口消失都会返回 deny */
  approve(
    payload: { step: number; command: string; risk: Risk; rule?: string; reason: string; outside: string[]; dynamic: string[] },
    key: string,
  ): Promise<ApprovalDecision>;
}

const PREAMBLE = `接下来你当我的本地操作顾问。你没有直接访问我电脑的能力，但我会把你给的命令执行掉，并把结果贴回来。
规则：
1. 收到任务后，只输出一个 \`\`\`powershell 代码块（里面是要执行的命令），不要写解释。
2. 我回复 "TOOL_RESULT:" 开头的内容，就是执行输出。
3. 看到结果后：要么再给一段命令，要么用 "ANSWER:" 开头给最终结论。
4. 命令输出越短越好：能用一个数字就别输出表格；必须列清单时加 | Select-Object -First 20。
5. 只接受两种输出形式：一个 \`\`\`powershell 代码块，或 "ANSWER:" 开头的结论。不要用 XML、JSON 或别的工具调用语法，也不要用 bash / sh / cmd 之类的语言标签——我这台机器只有 Windows PowerShell。`;

/** 截断保头保尾——合计行通常在末尾 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.62);
  const tail = Math.floor(max * 0.3);
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - head - tail} 字符）…\n${text.slice(-tail)}`;
}

/** 结果落盘目录（相对工作区）：放在区内，模型读它才不会触发越界审批 */
export const RESULT_DIR = '.agent-results';

/** 把执行结果交给模型：短就贴回，长就落盘成文件让它自己读 */
function deliverResult(workspace: string, step: number, text: string): string {
  const rel = path.join(RESULT_DIR, `tool-${step + 1}.txt`);
  const plan = planDelivery(text, { filePath: rel });
  if (plan.mode === 'file' && plan.fileText !== undefined) {
    try {
      const abs = path.join(workspace, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      // PowerShell 5.1 的 Get-Content 靠 BOM 猜编码，没有 BOM 中文会乱码
      fs.writeFileSync(abs, `\uFEFF${plan.fileText}`, 'utf8');
    } catch {
      // 写不进去就退回直接粘贴：宁可变慢，也别把结果丢了
      return clip(text, 3000);
    }
  }
  return plan.payload;
}

/** 日志里一行放得下的摘要 */
function oneLine(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export async function runAgentTask(ctx: LoopContext, page: CopilotPage, opts: RunOptions): Promise<void> {
  const log = (m: string) => ctx.log?.(m);
  let sends = 0;
  const exchange = async (text: string): Promise<string> => {
    if (ctx.isStopped()) throw new Error('已手动停止');
    log(`→ 发送 ${text.length} 字：${oneLine(text, 90)}`);
    await page.send(text, { minIntervalMs: opts.minIntervalMs });
    sends++;
    const { text: reply, timedOut, aborted, stale } = await page.waitReply({
      timeoutMs: 90000,
      shouldAbort: () => ctx.isStopped(),
      onTick: (ms) => {
        const s = Math.round(ms / 1000);
        ctx.emit({ type: 'status', status: 'running', message: `等待 Copilot 回复（${s} 秒）…` });
      },
    });
    if (aborted || ctx.isStopped()) throw new Error('已手动停止');
    if (stale) throw new Error('发了消息但 90 秒没有新回复：Copilot 可能没收到，或页面卡住了');
    if (timedOut && !reply) throw new Error('等待回复超时');
    log(`← 收到 ${reply.length} 字：${oneLine(reply, 120)}`);
    return reply;
  };

  if (opts.injectProtocol) {
    ctx.emit({ type: 'status', status: 'running', message: '注入协议…' });
    const ack = await exchange(`${PREAMBLE}\n6. 命令的当前目录是 ${opts.workspace}，尽量只在这个目录里操作。`);
    // 送达到就算注入过：哪怕后面的任务失败，也别在同一个会话里重复灌一遍
    opts.onProtocolInjected?.();
    log(`协议注入完成，模型回应：${oneLine(ack, 80)}`);
  }

  ctx.emit({ type: 'status', status: 'running', message: '发送任务…' });
  let reply = await exchange(opts.task);

  const seen = new Map<string, number>();
  let repeats = 0;
  /** 首轮「只回话不出命令」只纠正一次，避免死循环 */
  let nudged = false;
  let step = 0;

  for (; step < opts.maxSteps; step++) {
    if (ctx.isStopped()) {
      ctx.emit({ type: 'status', status: 'stopped', message: '已手动停止' });
      return;
    }

    const proposal = extractProposal(reply);
    ctx.emit({ type: 'assistant', step, text: reply });

    if (proposal.kind === 'answer') {
      ctx.emit({ type: 'answer', text: proposal.body });
      ctx.emit({ type: 'done', steps: step, sends });
      return;
    }

    if (proposal.kind === 'command') {
      log(`第 ${step + 1} 步 · 待执行：${oneLine(proposal.command, 140)}`);
      const key = proposal.command.replace(/\s+/g, ' ').trim();
      const prev = seen.get(key);
      if (prev !== undefined) {
        repeats++;
        ctx.emit({ type: 'blocked', step, command: proposal.command, rule: `重复命令（第 ${repeats} 次）` });
        if (repeats >= 2) {
          ctx.emit({ type: 'error', message: '模型连续给出相同命令，已中止' });
          return;
        }
        reply = await exchange(
          'TOOL_RESULT: 这条命令和前面完全相同，已经执行过，输出就是上面那份。请不要重复同一条命令；要么换一种做法，要么直接用 "ANSWER:" 开头给结论。',
        );
        step--;
        continue;
      }
      seen.set(key, step);

      const analysis = analyzeCommand(proposal.command, opts.workspace);
      ctx.emit({
        type: 'command',
        step,
        command: proposal.command,
        analysis: {
          outside: analysis.outside.map((h) => h.raw),
          dynamic: analysis.dynamic.map((h) => h.raw),
          insideCount: analysis.insideCount,
        },
      });

      const decision = decide(proposal.command, opts.policy, analysis);

      if (decision.action === 'deny') {
        ctx.emit({ type: 'blocked', step, command: proposal.command, rule: decision.reason });
        reply = await exchange(
          `TOOL_RESULT: 被本地策略拒绝（${decision.reason}）。本次没有执行。请换一种做法，或直接给 ANSWER:。`,
        );
        continue;
      }

      if (decision.action === 'ask') {
        const key = sessionKey(decision);
        const d = await ctx.approve(
          {
            step,
            command: proposal.command,
            risk: decision.risk,
            rule: decision.rule,
            reason: decision.reason,
            outside: analysis.outside.map((h) => h.raw),
            dynamic: analysis.dynamic.map((h) => h.raw),
          },
          key,
        );
        if (d === 'deny') {
          ctx.emit({
            type: 'blocked',
            step,
            command: proposal.command,
            rule: `用户拒绝：${decision.reason}`,
          });
          reply = await exchange(
            `TOOL_RESULT: 用户拒绝执行（原因：${decision.reason}）。请不要重复同一条命令；换一种范围更小的做法，或直接给 ANSWER:。`,
          );
          continue;
        }
      }

      const result = await runPowerShell(proposal.command, { timeoutMs: opts.timeoutMs, cwd: opts.workspace });
      ctx.emit({
        type: 'result',
        step,
        ok: result.ok,
        exitCode: result.exitCode,
        errCount: result.errCount,
        elapsedMs: result.elapsedMs,
        output: result.output,
      });

      reply = await exchange(deliverResult(opts.workspace, step, formatToolResult(result)));
      continue;
    }

    if (proposal.kind === 'other') {
      // 第一轮就「只回话、不给命令」：多半是模型还没把任务和协议对上
      //（典型就是协议注入后它回一句「请给出任务」）。再点它一次，
      // 而不是直接把这句当成任务结论收工。
      if (!nudged) {
        nudged = true;
        log('首轮既没有命令也没有 ANSWER，重述任务一次');
        ctx.emit({ type: 'status', status: 'running', message: '模型没接住任务，已重述一次…' });
        reply = await exchange(`请按约定处理下面这个任务，只输出一个 \`\`\`powershell 代码块：\n${opts.task}`);
        step--;
        continue;
      }
      // 还是没按约定，但确实说了话（例如反问、澄清）——
      // 当成最终回复交给你，而不是中断整个任务。
      ctx.emit({ type: 'answer', text: proposal.body, raw: true });
      ctx.emit({ type: 'done', steps: step, sends });
      return;
    }

    ctx.emit({
      type: 'error',
      message: `模型没有给出可执行内容：${reply.slice(0, 200) || '(空回复)'}`,
    });
    return;
  }

  ctx.emit({ type: 'error', message: `达到最大步数 ${opts.maxSteps}，任务未收敛` });
}
