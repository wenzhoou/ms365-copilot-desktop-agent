/**
 * Copilot 页面适配层：写进去 / 发出去 / 读回来 / 拆命令。
 * 所有选择器集中在 SELECTORS，改版只改这一处。
 */
import { clipboard } from 'electron';
import { CdpClient, connectCdp, evaluate, sleep } from './cdp';

export const SELECTORS = {
  composer: `#m365-chat-editor-target-element`,
  composerFallback: `document.querySelector('span[contenteditable="true"]')`,
  sendButton: `[...document.querySelectorAll('button,[role="button"]')].find((b) => {
    const t = ((b.getAttribute('aria-label') || '') + '|' + (b.innerText || '')).trim();
    return /^(发送|Send|送信)\\|?/.test(t);
  })`,
  assistant: `[role="article"].fai-CopilotMessage`,
  stopButton: `[aria-label*="停止"],[aria-label*="Stop"]`,
};

export const DEFAULT_PACING = {
  minIntervalMs: 6000,
  jitter: 0.35,
  chunkMin: 8,
  chunkMax: 18,
  chunkDelayMin: 35,
  chunkDelayMax: 80,
  maxPerHour: 40,
  longPauseEvery: 8,
  longPauseMin: 45000,
  longPauseMax: 90000,
};

export type Pacing = typeof DEFAULT_PACING;

const rand = (min: number, max: number): number => min + Math.random() * (max - min);

/** 零宽字符会让文本比较和 JSON 解析莫名其妙 */
export function clean(text: string | null | undefined): string {
  return (text ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

const LANGS = /^(powershell|pwsh|ps1|ps|bash|sh|shell|cmd|bat|console|terminal)$/i;

/** 「最后一条回复」的快照：条数 + 正文 */
export interface ReplySnapshot {
  count: number;
  text: string;
}

/**
 * 这一轮的回复有没有露头。
 *
 * 判据是「比发送前多了一条」或者「同一条的内容变了」。
 * 只比正文会漏掉两种情况：新消息先以空正文出现（旧正文被顶掉要等它渲染）、
 * 以及模型把两段话塞进同一条消息。所以条数也要比。
 */
export function isNewReply(snap: ReplySnapshot, base: ReplySnapshot): boolean {
  return snap.count > base.count || snap.text !== base.text;
}

export type Proposal =
  | { kind: 'command'; lang: string | null; command: string }
  | { kind: 'answer'; body: string }
  | { kind: 'other'; body: string }
  | { kind: 'none' };

/**
 * 从回复正文里抽命令。实测代码块不是 <pre><code>，innerText 形如：
 *   "PowerShell\nGet-ChildItem ..."
 */
export function extractProposal(text: string): Proposal {
  const raw = clean(text);
  if (!raw) return { kind: 'none' };
  if (/^ANSWER\s*[:：]/i.test(raw)) return { kind: 'answer', body: raw.replace(/^ANSWER\s*[:：]\s*/i, '') };

  const lines = raw.split(/\r?\n/);
  const idx = lines.findIndex((l) => LANGS.test(l.trim()));
  if (idx >= 0) {
    const body = lines.slice(idx + 1).join('\n').trim();
    if (body) return { kind: 'command', lang: lines[idx].trim(), command: body };
  }
  if (/^(Get-|Set-|New-|Remove-|Start-|Stop-|Test-Path|Write-|Copy-|Move-|Add-|Invoke-|Select-|Where-|ForEach-|\$|cd |dir |ls )/m.test(raw)) {
    return { kind: 'command', lang: null, command: raw };
  }
  return { kind: 'other', body: raw };
}

export class CopilotPage {
  private lastSendAt = 0;
  private sendLog: number[] = [];
  /** 最近一次 send 之前「最后一条回复」的快照，用来认出这一轮的新回复 */
  private baseline: { count: number; text: string } | null = null;

  private constructor(
    private readonly client: CdpClient,
    private readonly pacing: Pacing,
  ) {}

  static async attach(port: number, pacing: Partial<Pacing> = {}): Promise<CopilotPage> {
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
      type: string;
      url: string;
      webSocketDebuggerUrl: string;
    }>;
    const page = targets.find((t) => t.type === 'page' && /(m365|copilot)\.cloud\.microsoft/.test(t.url));
    if (!page) throw new Error('没有找到 Copilot 页面，请先在浏览器里打开并登录');
    const client = await connectCdp(page.webSocketDebuggerUrl);
    const instance = new CopilotPage(client, { ...DEFAULT_PACING, ...pacing });
    await instance.enableFocusEmulation();
    return instance;
  }

  /**
   * 让页面「始终认为自己有焦点」。
   * Windows 下窗口被最小化/收起时，渲染进程会失去焦点，剪贴板粘贴这类
   * 依赖焦点的操作会失败（实测 EAgent 也是这么解决的）。失败不影响主流程。
   */
  private async enableFocusEmulation(): Promise<void> {
    try {
      await this.client.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 5000);
    } catch {
      /* 老版本浏览器没有这个命令，忽略 */
    }
  }

  close(): void {
    this.client.close();
  }

  /** 输入框可见 = 已登录且页面就绪 */
  async ready(): Promise<boolean> {
    return (await evaluate(
      this.client,
      `!!(document.querySelector('${SELECTORS.composer}') || ${SELECTORS.composerFallback})`,
    )) as boolean;
  }

  async currentUrl(): Promise<string> {
    return (await evaluate(this.client, 'location.href')) as string;
  }

  /**
   * 开一个新会话：把当前标签页导航回 /chat，等输入框重新出现。
   * 页面上的旧对话会消失——这正是「新会话」该有的效果。
   */
  async newConversation(): Promise<void> {
    await this.client.send('Page.navigate', { url: 'https://m365.cloud.microsoft/chat' }, 15000);
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      try {
        if (await this.ready()) return;
      } catch {
        /* 导航过程中取不到 DOM，继续等 */
      }
    }
    throw new Error('新会话没打开：页面一直没就绪，可能被登录页拦住了');
  }

  private get composerExpr(): string {
    return `(document.querySelector('${SELECTORS.composer}') || ${SELECTORS.composerFallback})`;
  }

  private async centerOf(expression: string): Promise<{ x: number; y: number } | null> {
    const raw = (await evaluate(
      this.client,
      `(() => { const el = (${expression}); if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()`,
    )) as string | null;
    return raw ? (JSON.parse(raw) as { x: number; y: number }) : null;
  }

  private async clickAt(x: number, y: number): Promise<void> {
    const base = { x, y, button: 'left', clickCount: 1 };
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  }

  private enforceBudget(): void {
    const now = Date.now();
    const hour = 3_600_000;
    while (this.sendLog.length && now - this.sendLog[0] > hour) this.sendLog.shift();
    if (this.sendLog.length >= this.pacing.maxPerHour) {
      const waitMin = Math.ceil((hour - (now - this.sendLog[0])) / 60000);
      throw new Error(`已达每小时 ${this.pacing.maxPerHour} 次上限，请等约 ${waitMin} 分钟`);
    }
  }

  /** 逐行输入（备选方案）：CDP 的 insertText 会吃掉换行，必须行间补 Shift+Enter */
  private async typeText(text: string): Promise<void> {
    const lines = text.split('\n');
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      let i = 0;
      while (i < line.length) {
        const size = Math.round(rand(20, 40));
        await this.client.send('Input.insertText', { text: line.slice(i, i + size) });
        i += size;
        if (i < line.length) await sleep(rand(120, 220));
      }
      if (li < lines.length - 1) {
        const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 };
        await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
        await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
        await sleep(rand(60, 120));
      }
    }
  }

  /**
   * 主方案：写系统剪贴板 + Ctrl+V。
   * 为什么不用 insertText：分块插入时 Lexical 的异步状态更新会互相打架，
   * 表现为「字符丢失 / 顺序错乱 / 行被吞」（实测把 3 行路径粘成了乱的）。
   * 粘贴是一次原子操作，且保留换行。
   */
  private async pasteText(text: string): Promise<boolean> {
    let previous = '';
    try {
      previous = await clipboard.readText();
    } catch {
      /* ignore */
    }
    await clipboard.writeText(text);
    await evaluate(this.client, `${this.composerExpr}.focus()`);
    await sleep(120);
    const key = { key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 };
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    await sleep(450);
    const ok = await this.verify(text);
    // 尽量把用户原来的剪贴板还回去
    try {
      if (previous && previous !== text && previous.length < 20000) await clipboard.writeText(previous);
    } catch {
      /* ignore */
    }
    return ok;
  }

  private normalize(text: string): string {
    return clean(text).replace(/\s+/g, ' ').trim();
  }

  /** 校验输入框里的内容是否和预期一致（忽略空白差异） */
  private async verify(expected: string): Promise<boolean> {
    const actual = this.normalize((await evaluate(this.client, `${this.composerExpr}.innerText`)) as string);
    const want = this.normalize(expected);
    if (actual === want) return true;
    // 编辑器对空行的处理可能不同，退一步比长度与首尾
    return actual.length === want.length && actual.startsWith(want.slice(0, 20)) && actual.endsWith(want.slice(-20));
  }

  private async clearComposer(): Promise<void> {
    await evaluate(
      this.client,
      `(() => { const el = ${this.composerExpr}; el.focus();
        const sel = window.getSelection(); const r = document.createRange();
        r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r); document.execCommand('delete'); })()`,
    );
    await sleep(120);
  }

  async send(text: string, override: Partial<Pacing> = {}): Promise<{ typed: string; usedButton: boolean }> {
    const pacing = { ...this.pacing, ...override };
    this.enforceBudget();

    const interval = pacing.minIntervalMs * (1 + (Math.random() * 2 - 1) * pacing.jitter);
    const wait = this.lastSendAt + interval - Date.now();
    if (wait > 0) await sleep(wait);

    await evaluate(this.client, `${this.composerExpr}.focus()`);
    const rect = await this.centerOf(this.composerExpr);
    if (rect) await this.clickAt(rect.x, rect.y);
    await sleep(200);

    await this.clearComposer();

    // 方案 1：剪贴板粘贴（原子、保留换行）
    let ok = await this.pasteText(text);

    // 方案 2：粘贴失败就退回慢速逐行输入，并再校验一次
    if (!ok) {
      await this.clearComposer();
      await this.typeText(text);
      await sleep(300);
      ok = await this.verify(text);
    }

    // 校验不过就不发，避免把坏内容送出去污染对话
    if (!ok) {
      const actual = clean((await evaluate(this.client, `${this.composerExpr}.innerText`)) as string);
      throw new Error(
        `输入框内容与预期不一致（编辑器吞字），已中止发送。\n预期 ${text.length} 字符，实际 ${actual.length} 字符。`,
      );
    }

    const typed = clean((await evaluate(this.client, `${this.composerExpr}.innerText`)) as string);

    // 发送前给「最后一条回复」拍张快照。waitReply 靠它判断这一轮有没有
    // 真的来新回复——否则模型只回一句「好的，请给出任务」时，下一轮会在
    // 新回复出现之前就把那条旧的当成答案，任务当场「完成」。
    // 快照读不到就别发：宁可这次不发，也不要拿错基线把后面的判定全带偏。
    let base: ReplySnapshot | null = null;
    for (let i = 0; i < 3 && !base; i++) {
      base = await this.readLast();
      if (!base) await sleep(250);
    }
    if (!base) throw new Error('读不到对话状态（页面可能正在加载），这次没有发送');
    this.baseline = base;

    const hasSend = (await evaluate(this.client, `!!(${SELECTORS.sendButton})`)) as boolean;
    if (hasSend) {
      const r = await this.centerOf(SELECTORS.sendButton);
      if (r) await this.clickAt(r.x, r.y);
    } else {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
      await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    }

    this.lastSendAt = Date.now();
    this.sendLog.push(this.lastSendAt);
    return { typed, usedButton: hasSend };
  }

  /**
   * 读最后一条助手消息：条数 + 正文。
   * 条数也要，因为「这一轮到底有没有新回复」只能靠它和发送前的快照比。
   * 读不到（页面正在重渲染 / 在导航）返回 null，让调用方跳过这一轮，
   * 而不是拿一个假的空快照去比对。
   */
  private async readLast(): Promise<ReplySnapshot | null> {
    try {
      const raw = await evaluate(
        this.client,
        `(() => {
          const arts = [...document.querySelectorAll('${SELECTORS.assistant}')];
          const last = arts[arts.length - 1];
          const content = last ? last.querySelector('.fai-CopilotMessage__content') || last : null;
          return JSON.stringify({ count: arts.length, text: (content && content.innerText) || '' });
        })()`,
      );
      const o = JSON.parse(String(raw ?? '{}')) as { count?: number; text?: string };
      if (typeof o?.count !== 'number') return null;
      return { count: o.count, text: clean(o.text ?? '') };
    } catch {
      return null;
    }
  }

  /**
   * 结束信号：停止按钮不可见 + 正文 2.5s 不变（loading 节点会常驻，不能用它）。
   *
   * 两个阶段：
   *   ① 先等「这一轮的回复出现」——最后一条回复的条数或正文必须相对发送前的
   *      快照变过；没变就一直等，绝不拿上一轮那条交差。
   *   ② 出现了之后才开始判稳定。
   * 少了①，凡是模型先回一句短话的场景（协议注入后的「请给出任务」）都会
   * 在 2.5s 内把旧回复当成本轮答案，任务看上去「发出规则就中断了」。
   */
  async waitReply({
    timeoutMs = 90000,
    settleMs = 2500,
    shouldAbort,
    baseline,
    onTick,
  }: {
    timeoutMs?: number;
    settleMs?: number;
    shouldAbort?: () => boolean;
    /** 发送前的最后一条回复快照；不传就用 send() 记下的那份 */
    baseline?: { count: number; text: string };
    /** 每约 15 秒报一次已等待时长，界面用来看出「没卡死」 */
    onTick?: (waitedMs: number) => void;
  } = {}): Promise<{ text: string; timedOut?: boolean; stale?: boolean; aborted?: boolean }> {
    const t0 = Date.now();
    const base = baseline ?? this.baseline ?? { count: 0, text: '' };
    let lastText = '';
    let lastChange = 0;
    let lastTick = 0;
    /** 这一轮的回复是否已经露头 */
    let newReplySeen = false;

    const stopVisible = `(() => { const el = document.querySelector('${SELECTORS.stopButton}');
      if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`;

    while (Date.now() - t0 < timeoutMs) {
      if (shouldAbort?.()) return { text: lastText, aborted: true };
      await sleep(700);
      // 页面在重渲染或导航时两边都可能读失败，这轮跳过就行，别让一次抖动打断整个任务
      const [snapR, stopR] = await Promise.allSettled([this.readLast(), evaluate(this.client, stopVisible)]);
      const snap = snapR.status === 'fulfilled' ? snapR.value : null;
      const stopping = stopR.status === 'fulfilled' ? (stopR.value as boolean) : false;

      if (onTick && Date.now() - t0 - lastTick >= 15000) {
        lastTick = Date.now() - t0;
        onTick(lastTick);
      }

      if (!snap) continue;

      if (!newReplySeen) {
        if (isNewReply(snap, base)) {
          newReplySeen = true;
          lastText = snap.text;
          lastChange = Date.now();
        }
        continue;
      }

      if (snap.text !== lastText) {
        lastText = snap.text;
        lastChange = Date.now();
        continue;
      }
      if (lastText && !stopping && Date.now() - lastChange >= settleMs) return { text: lastText };
    }
    // stale = 一直没等到新回复（消息大概率没送进 Copilot）
    return { text: lastText, timedOut: true, stale: !newReplySeen };
  }
}
