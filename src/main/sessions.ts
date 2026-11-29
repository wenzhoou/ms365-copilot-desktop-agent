/**
 * 会话存储：一次 Copilot 对话 = 一个 Session，里面按顺序放若干个任务。
 *
 * 为什么要落盘：以前每点「开始」就把界面清空，历史全靠脑子记。
 * 现在任务进会话、会话进侧栏，关掉应用再打开也还在。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface SessionTask {
  task: string;
  answer?: string;
  at: string;
}

export interface Session {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Copilot 对话页的真实地址（能拿到就存，方便以后做恢复） */
  url?: string;
  /**
   * 操作规则是否已经在这个 Copilot 对话里注入过。
   * 落盘是为了别在重启应用后又往同一个对话里灌一遍协议——
   * 那既浪费一次发送，也正是「发出规则就中断」容易被触发的地方。
   */
  protocolInjected?: boolean;
  tasks: SessionTask[];
}

const MAX_SESSIONS = 50;
const MAX_TASKS = 50;

function makeId(): string {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`;
}

/** 会话标题：第一句话的前 24 个字，去掉换行 */
export function deriveTitle(task: string): string {
  const first = task.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ');
  return first.length > 24 ? `${first.slice(0, 24)}…` : first || '未命名会话';
}

export class SessionStore {
  private sessions: Session[] = [];
  /** 保证时间戳严格递增：同一毫秒内连着建会话时排序才不会乱 */
  private lastStamp = 0;

  constructor(private readonly file: string) {
    this.load();
  }

  private stamp(): string {
    const t = Math.max(Date.now(), this.lastStamp + 1);
    this.lastStamp = t;
    return new Date(t).toISOString();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { sessions?: Session[] };
      this.sessions = Array.isArray(raw.sessions) ? raw.sessions : [];
    } catch {
      this.sessions = [];
    }
    if (this.sessions.length === 0) this.sessions = [this.blank()];
  }

  private blank(): Session {
    const at = this.stamp();
    return { id: makeId(), title: '新会话', createdAt: at, updatedAt: at, tasks: [] };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ sessions: this.sessions }, null, 2), 'utf8');
    } catch {
      /* 存不下来也不能让主流程崩 */
    }
  }

  /** 按更新时间倒序，最新在前 */
  list(): Session[] {
    return [...this.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** 「当前会话」= 最近有活动的那个；空库时造一个 */
  current(): Session {
    const latest = this.list()[0];
    if (latest) return latest;
    const fresh = this.blank();
    this.sessions.push(fresh);
    this.save();
    return fresh;
  }

  get(id: string): Session | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  /** 开新会话：老会话留在列表里，不清 */
  startNew(): Session {
    const fresh = this.blank();
    this.sessions.push(fresh);
    // 只保留最近 N 个，避免文件无限长
    const sorted = this.list();
    if (sorted.length > MAX_SESSIONS) {
      const keep = new Set(sorted.slice(0, MAX_SESSIONS).map((s) => s.id));
      this.sessions = this.sessions.filter((s) => keep.has(s.id));
    }
    this.save();
    return fresh;
  }

  /** 记录一次任务；标题用第一句话自动起 */
  addTask(task: string): Session {
    const session = this.current();
    session.tasks.push({ task, at: this.stamp() });
    if (session.title === '新会话') session.title = deriveTitle(task);
    if (session.tasks.length > MAX_TASKS) session.tasks.splice(0, session.tasks.length - MAX_TASKS);
    session.updatedAt = this.stamp();
    this.save();
    return session;
  }

  /** 把结论写到最后一个任务上 */
  setAnswer(answer: string): Session | null {
    const session = this.current();
    const last = session.tasks[session.tasks.length - 1];
    if (!last) return null;
    last.answer = answer;
    session.updatedAt = this.stamp();
    this.save();
    return session;
  }

  setUrl(url: string): void {
    const session = this.current();
    if (!url || session.url === url) return;
    session.url = url;
    this.save();
  }

  /** 协议已注入这个对话，后续任务不再重复发送 */
  markProtocol(): void {
    const session = this.current();
    if (session.protocolInjected) return;
    session.protocolInjected = true;
    this.save();
  }
}
