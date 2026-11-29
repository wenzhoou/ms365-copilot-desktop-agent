/**
 * 审批闸门：主进程里的「等用户点头」。
 *
 * 三条硬规则：
 *  1. 默认拒绝 —— 超时、窗口消失、异常，一律按拒绝处理（fail closed）
 *  2. 一次批准只覆盖这一次执行（除非用户显式选「本会话允许同类」）
 *  3. 拒绝必须把原因回传给模型，否则它会一直重试
 */
import { randomUUID } from 'node:crypto';
import type { Risk } from './policy';

export type ApprovalDecision = 'once' | 'session' | 'deny';

export interface ApprovalRequest {
  id: string;
  step: number;
  command: string;
  risk: Risk;
  rule?: string;
  reason: string;
  outside: string[];
  dynamic: string[];
}

interface Pending {
  resolve: (d: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

export class ApprovalBroker {
  private pending = new Map<string, Pending>();
  private sessionAllowed = new Set<string>();

  constructor(
    private readonly send: (req: ApprovalRequest) => void,
    private readonly timeoutMs = 5 * 60 * 1000,
  ) {}

  /** 会话级白名单（按规则类别，不是整条命令） */
  isSessionAllowed(key: string): boolean {
    return this.sessionAllowed.has(key);
  }

  request(payload: Omit<ApprovalRequest, 'id'>, key: string): Promise<ApprovalDecision> {
    if (this.sessionAllowed.has(key)) return Promise.resolve('session');

    const id = randomUUID();
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve('deny');
      }, this.timeoutMs);

      this.pending.set(id, {
        timer,
        resolve: (d) => {
          clearTimeout(timer);
          this.pending.delete(id);
          if (d === 'session') this.sessionAllowed.add(key);
          resolve(d);
        },
      });

      this.send({ ...payload, id });
    });
  }

  resolve(id: string, decision: ApprovalDecision): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    p.resolve(decision);
    return true;
  }

  /** 窗口关闭 / 任务中止时，把所有等待中的请求按拒绝处理 */
  cancelAll(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve('deny');
    }
    this.pending.clear();
  }
}
