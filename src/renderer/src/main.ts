interface SessionTask {
  task: string;
  answer?: string;
  at: string;
}

interface Session {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  url?: string;
  tasks: SessionTask[];
}

type AgentEvent =
  | { type: 'status'; status: string; message?: string }
  | { type: 'assistant'; step: number; text: string }
  | { type: 'command'; step: number; command: string; analysis?: { outside: string[]; dynamic: string[]; insideCount: number } }
  | { type: 'blocked'; step: number; command: string; rule: string }
  | { type: 'result'; step: number; ok: boolean; exitCode: number; errCount: number; elapsedMs: number; output: string }
  | { type: 'answer'; text: string; raw?: boolean }
  | { type: 'custom'; kind: string; title?: string; payload?: unknown; inline?: boolean; plugin?: string }
  | { type: 'error'; message: string }
  | { type: 'done'; steps: number; sends: number };

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/**
 * 插件卡片注册表：kind → 渲染函数。
 * 插件用 Blob URL 动态 import（单文件模块），调 ui.registerCard 注册。
 */
type CardRenderer = (payload: any) => Node;
const cardRenderers = new Map<string, CardRenderer>();

/** 插件渲染层能用的接口（尽量小，别把整个 window 递出去） */
const cardUi = {
  registerCard(kind: string, render: CardRenderer): void {
    if (typeof kind !== 'string' || typeof render !== 'function') return;
    cardRenderers.set(kind, render);
  },
  /** 拿一个已经套好卡片外壳的容器，插件只往里塞内容 */
  frame(kind: string, title?: string): HTMLElement {
    return card('custom', title ?? kind);
  },
};

const statusEl = $('status');
const dataPathEl = $('data-path');
const edgeStateEl = $('edge-state');
const logEl = $('log');
const traceEl = $('trace');
const historyEl = $('history');
const sessionListEl = $('session-list');
const tabChat = $<HTMLButtonElement>('tab-chat');
const tabTrace = $<HTMLButtonElement>('tab-trace');
const tabHistory = $<HTMLButtonElement>('tab-history');
const mainEl = document.querySelector('.main') as HTMLElement;

/** 主区三个 tab 共用同一块地方，切 tab 只改 .main 上的类 */
type Tab = 'chat' | 'trace' | 'history';

function showTab(which: Tab): void {
  mainEl.classList.remove('tab-chat', 'tab-trace', 'tab-history');
  mainEl.classList.add(`tab-${which}`);
  tabChat.classList.toggle('active', which === 'chat');
  tabTrace.classList.toggle('active', which === 'trace');
  tabHistory.classList.toggle('active', which === 'history');
  if (which === 'history') renderHistory();
}
const taskEl = $<HTMLTextAreaElement>('task');
const policyEl = $<HTMLSelectElement>('policy');
const intervalEl = $<HTMLInputElement>('interval');
const btnStart = $<HTMLButtonElement>('btn-start');
const btnStop = $<HTMLButtonElement>('btn-stop');
const btnEdge = $<HTMLButtonElement>('btn-edge');
const btnSnap = $<HTMLButtonElement>('btn-snap');
const btnToggle = $<HTMLButtonElement>('btn-toggle-edge');
/** Copilot 窗口当前是否收起（决定切换按钮的文案） */
let edgeHidden = false;
const wsPath = $('ws-path');
const btnWs = $<HTMLButtonElement>('btn-ws');
const pluginListEl = $('plugin-list');
const btnPluginDir = $<HTMLButtonElement>('btn-plugin-dir');
const sessionBadge = $('session-badge');
const btnNewSession = $<HTMLButtonElement>('btn-new-session');
/** 插件名 → 是否显示它的卡片（默认显示） */
let cardPrefs: Record<string, boolean> = {};

// ---------------------------------------------------------------- 图标
// 通用线性图标，stroke 用 currentColor。够看就行，不在图标上花时间。
const ICONS: Record<string, string> = {
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z|M3 12h18|M12 3c2.6 2.8 2.6 15.2 0 18',
  columns: 'M4 5h16v14H4z|M12 5v14',
  collapse: 'M6 9l6 6 6-6',
  expand: 'M6 15l6-6 6 6',
  plus: 'M12 5v14|M5 12h14',
  play: 'M8 5l11 7-11 7z',
  stop: 'M6 6h12v12H6z',
  plug: 'M10 3h4v3a2 2 0 1 0 0 4h3v4h-3a2 2 0 1 0-4 0H7v-4h3a2 2 0 1 0 0-4z',
  chat: 'M4 5h16v10H9l-5 4z',
  list: 'M8 6h12|M8 12h12|M8 18h12|M4 6h1|M4 12h1|M4 18h1',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z|M12 8v4l3 2',
};

function icon(name: string): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of (ICONS[name] ?? '').split('|').filter(Boolean)) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function setButton(el: HTMLButtonElement, iconName: string, label: string): void {
  el.replaceChildren(icon(iconName));
  if (label) {
    const span = document.createElement('span');
    span.textContent = label;
    el.appendChild(span);
  }
}

let running = false;
let stopping = false;
/** 上一次 answer 是不是「模型没按 ANSWER: 格式的普通回复」 */
let lastAnswerRaw = false;

function setStatus(text: string, kind: 'idle' | 'busy' | 'ok' | 'err' = 'idle'): void {
  statusEl.textContent = text;
  statusEl.className = `pill ${kind}`;
}

function setRunning(value: boolean): void {
  running = value;
  btnStart.disabled = value;
  btnStop.disabled = !value;
  btnEdge.disabled = value;
}

/** 卡片落到哪一栏：chat = 任务与结论（简洁），trace = 执行细节 */
type Where = 'chat' | 'trace';

/** 对话栏只保留最近 N 轮，更早的去「历史」tab 里翻 */
const MAX_CHAT_TURNS = 10;
let currentTurn: HTMLElement | null = null;
const turns: HTMLElement[] = [];

function chatHost(): HTMLElement {
  return currentTurn ?? logEl;
}

/** 一轮 = 一个任务 + 它的结论，后来的卡片都塞进这一轮里 */
function beginTurn(task: string): void {
  const turn = document.createElement('section');
  turn.className = 'turn';
  logEl.appendChild(turn);
  turns.push(turn);
  while (turns.length > MAX_CHAT_TURNS) turns.shift()?.remove();
  currentTurn = turn;
  logEl.scrollTop = logEl.scrollHeight;
  card('task', '任务', task);
}

function endTurn(): void {
  currentTurn = null;
}

function card(kind: string, title: string, body?: string | Node, where: Where = 'chat'): HTMLElement {
  const el = document.createElement('article');
  el.className = `card ${kind}`;

  const head = document.createElement('div');
  head.className = 'card-head';
  head.textContent = title;
  el.appendChild(head);

  if (typeof body === 'string') {
    const pre = document.createElement('pre');
    pre.className = 'card-body';
    pre.textContent = body;
    el.appendChild(pre);
  } else if (body) {
    el.appendChild(body);
  }

  const host = where === 'trace' ? traceEl : chatHost();
  host.appendChild(el);
  host.scrollTop = host.scrollHeight;
  return el;
}

/**
 * 内联卡片：贴到最近一张结论卡的标题右侧。
 * 没有结论卡（比如任务中断）就贴到本轮末尾，再不行才退回一张普通卡片。
 * 结算、统计这类「一眼看过」的信息走这条，别单独占一张卡抢注意力。
 */
function appendInline(body: Node | string, title: string): void {
  const host = chatHost();
  // 只在「最后一轮」里找，别把中断的结算贴到上一轮的结论上
  const turn = host.querySelector('.turn:last-child');
  const scope: Element = turn ?? host;
  const answers = scope.querySelectorAll('.card.answer');
  const target: Element | null =
    answers.length > 0
      ? answers[answers.length - 1]
      : (scope.querySelector('.card.error') ?? scope.querySelector('.card.task') ?? turn);

  if (!target) {
    card('custom', title || '插件卡片', body);
    return;
  }

  const line = document.createElement('span');
  line.className = 'settle';
  if (title) line.title = title;
  if (typeof body === 'string') line.textContent = body;
  else line.append(body);

  const head = target.querySelector('.card-head');
  (head ?? target).appendChild(line);
  host.scrollTop = host.scrollHeight;
}

function clearLog(): void {
  logEl.replaceChildren();
  traceEl.replaceChildren();
  historyEl.replaceChildren();
  turns.length = 0;
  currentTurn = null;
}

function renderEvent(e: AgentEvent): void {
  switch (e.type) {
    case 'status':
      if (e.status === 'running') setStatus(e.message ?? '运行中', 'busy');
      else if (e.status === 'stopped') {
        setStatus('已停止', 'idle');
        setRunning(false);
        card('status', '已停止', e.message ?? '');
      } else {
        setStatus('启动中', 'busy');
        card('status', '状态', e.message ?? e.status);
      }
      break;
    case 'assistant':
      card('assistant', `第 ${e.step + 1} 步 · Copilot 回复`, e.text, 'trace');
      break;
    case 'command': {
      const wrap = document.createElement('div');
      const pre = document.createElement('pre');
      pre.className = 'card-body';
      pre.textContent = e.command;
      wrap.appendChild(pre);

      const a = e.analysis;
      if (a) {
        const note = document.createElement('div');
        note.className = 'analysis';
        if (a.outside.length) {
          note.classList.add('warn');
          note.textContent = `⚠ 工作区外路径 ${a.outside.length} 处：${a.outside.join('   ·   ')}`;
        } else if (a.dynamic.length) {
          note.textContent = `工作区内；另有 ${a.dynamic.length} 处路径含环境变量，静态判断不了`;
        } else {
          note.textContent = `工作区内（${a.insideCount} 个路径）`;
        }
        wrap.appendChild(note);
      }

      card('command', `第 ${e.step + 1} 步 · 要执行的命令`, wrap, 'trace');
      break;
    }
    case 'blocked':
      card('blocked', `第 ${e.step + 1} 步 · 已拦截`, `${e.rule}\n\n${e.command}`, 'trace');
      break;
    case 'result': {
      const head = e.ok
        ? `第 ${e.step + 1} 步 · 执行成功（${e.elapsedMs}ms）`
        : `第 ${e.step + 1} 步 · 执行失败（exit=${e.exitCode}，${e.errCount} 条错误）`;
      card(e.ok ? 'result-ok' : 'result-err', head, e.output || '(无输出)', 'trace');
      break;
    }
    case 'answer':
      lastAnswerRaw = Boolean(e.raw);
      card('answer', e.raw ? 'Copilot 的回复（未按 ANSWER: 格式）' : '结论', e.text);
      setStatus(e.raw ? '已回复' : '完成', e.raw ? 'idle' : 'ok');
      endTurn();
      break;
    case 'custom': {
      // 插件卡片可以在侧栏单独关掉；关掉的一律不显示
      if (e.plugin && cardPrefs[e.plugin] === false) break;
      const render = cardRenderers.get(e.kind);
      let body: Node | string;
      if (render) {
        try {
          body = render(e.payload ?? {});
        } catch (err) {
          body = `插件卡片渲染失败：${(err as Error).message}`;
        }
      } else {
        body = JSON.stringify(e.payload ?? {}, null, 2);
      }
      if (e.inline) {
        appendInline(body, e.title ?? '');
        break;
      }
      card('custom', e.title ?? `插件卡片 · ${e.kind}`, body);
      break;
    }
    case 'error':
      card('error', '出错了', e.message);
      setStatus('出错', 'err');
      endTurn();
      break;
    case 'done':
      if (lastAnswerRaw) setStatus('已回复', 'idle');
      else setStatus('完成', 'ok');
      card('status', '回合结束', `共 ${e.steps + 1} 步，${e.sends} 次发送`, 'trace');
      setRunning(false);
      endTurn();
      break;
  }
}

function renderApproval(req: {
  id: string;
  step: number;
  command: string;
  risk: string;
  rule?: string;
  reason: string;
  outside: string[];
  dynamic: string[];
}): void {
  const wrap = document.createElement('div');

  const reason = document.createElement('div');
  reason.className = `analysis ${req.risk === 'danger' ? 'warn' : ''}`;
  reason.textContent = `${req.risk === 'danger' ? '⚠ 高危操作' : '写入操作'} · ${req.reason}`;
  wrap.appendChild(reason);

  const pre = document.createElement('pre');
  pre.className = 'card-body';
  pre.textContent = req.command;
  wrap.appendChild(pre);

  if (req.outside.length) {
    const o = document.createElement('div');
    o.className = 'analysis warn';
    o.textContent = `工作区外路径 ${req.outside.length} 处：${req.outside.join('   ·   ')}`;
    wrap.appendChild(o);
  }

  const actions = document.createElement('div');
  actions.className = 'approval-actions';

  const mk = (label: string, decision: 'once' | 'session' | 'deny', cls: string): HTMLButtonElement => {
    const b = document.createElement('button');
    b.className = `btn ${cls}`.trim();
    b.textContent = label;
    b.addEventListener('click', async () => {
      actions.querySelectorAll('button').forEach((x) => ((x as HTMLButtonElement).disabled = true));
      await window.agent.decide(req.id, decision);
      const done = document.createElement('div');
      done.className = 'analysis';
      done.textContent =
        decision === 'deny' ? '已拒绝' : decision === 'session' ? '已允许（本会话同类）' : '已允许这一次';
      wrap.appendChild(done);
    });
    return b;
  };

  actions.append(mk('拒绝', 'deny', 'danger'), mk('允许这一次', 'once', 'primary'), mk('本会话允许同类', 'session', ''));
  wrap.appendChild(actions);

  card('approval', `第 ${req.step + 1} 步 · 需要你确认`, wrap);
  setStatus('等待确认', 'busy');
}

async function refreshEdge(): Promise<void> {
  const st = await window.agent.edgeStatus();
  if (!st.ready) {
    edgeStateEl.textContent = '浏览器未连接 —— 点上面那个按钮启动';
    setStatus('未连接', 'idle');
    return;
  }
  edgeStateEl.textContent = st.signedIn ? `已连接（端口 ${st.port}）` : `已连接，还没登录（端口 ${st.port}）`;
  setStatus(st.signedIn ? '就绪' : '待登录', st.signedIn ? 'ok' : 'busy');
}

btnEdge.addEventListener('click', async () => {
  btnEdge.disabled = true;
  try {
    const st = await window.agent.edgeStart();
    if (!st.ok) {
      card('error', '浏览器启动失败', st.error ?? '未知错误');
      setStatus('连接失败', 'err');
      return;
    }
    if (st.signedIn) {
      card('status', '浏览器已就绪', `端口 ${st.port}，已登录`);
      setStatus('就绪', 'ok');
    } else {
      card('status', '请登录', '浏览器已打开，请在窗口里登录 Microsoft 365（含 MFA），登录完再点「开始」。');
      setStatus('待登录', 'busy');
    }
    await refreshEdge();
  } finally {
    btnEdge.disabled = false;
  }
});

function syncToggleLabel(): void {
  setButton(btnToggle, edgeHidden ? 'expand' : 'collapse', edgeHidden ? '显示 Copilot' : '收起 Copilot');
}

async function runWindowAction(action: 'snap' | 'hide' | 'show'): Promise<void> {
  try {
    const info = await window.agent.edgeWindow(action);
    if (!info.ok) {
      card('error', '窗口操作失败', info.error ?? '未知错误');
      return;
    }
    edgeHidden = Boolean(info.minimized);
    syncToggleLabel();
    if (action === 'snap') {
      card('status', '已并排贴靠', `这台屏幕左边是代理、右边是 Copilot${info.title ? `（${info.title}）` : ''}。`);
    } else if (action === 'hide') {
      card('status', 'Copilot 已收起', '需要看的时候点「显示 Copilot」。收起期间如果发送失败，把它放出来再试一次。');
    } else {
      card('status', 'Copilot 已显示', '');
    }
  } catch (err) {
    card('error', '窗口操作失败', (err as Error).message);
  }
}

btnSnap.addEventListener('click', () => void runWindowAction('snap'));
btnToggle.addEventListener('click', () => void runWindowAction(edgeHidden ? 'show' : 'hide'));

btnStart.addEventListener('click', async () => {
  const task = taskEl.value.trim();
  if (!task) {
    taskEl.focus();
    return;
  }
  // 不再清空：新任务另起一轮，对话栏只保留最近 10 轮
  beginTurn(task);
  taskEl.value = '';
  stopping = false;
  setRunning(true);
  setStatus('运行中', 'busy');

  const res = await window.agent.startAgent({
    task,
    policy: policyEl.value as 'readonly' | 'workspace' | 'allow',
    minIntervalMs: Math.max(3, Number(intervalEl.value) || 7) * 1000,
  });

  // 无论成功失败都要把按钮放回去，否则会卡在「正在停止…」
  setRunning(false);
  if (!res.ok) {
    if (stopping || /停止/.test(res.error ?? '')) setStatus('已停止', 'idle');
    else setStatus('失败', 'err');
  } else if (stopping) {
    setStatus('已停止', 'idle');
  }
  stopping = false;
});

btnStop.addEventListener('click', () => {
  stopping = true;
  void window.agent.stopAgent();
  setStatus('正在停止…', 'busy');
  btnStop.disabled = true;
});

$('btn-data').addEventListener('click', () => void window.agent.openDataDir());

// Enter 发送、Shift+Enter 换行；输入法组词中不拦截
taskEl.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' || ev.shiftKey) return;
  if (ev.isComposing || ev.keyCode === 229) return;
  ev.preventDefault();
  btnStart.click();
});

/** 一次性把图标和文案装到按钮上（HTML 里只留空按钮） */
function initLabels(): void {
  setButton(btnWs, 'folder', '');
  setButton(btnEdge, 'globe', '启动 / 连接浏览器');
  setButton(btnSnap, 'columns', '并排贴靠');
  setButton(btnNewSession, 'plus', '新会话');
  setButton(tabChat, 'chat', '当前会话');
  setButton(tabTrace, 'list', '轨迹');
  setButton(tabHistory, 'clock', '历史');
  setButton(btnStart, 'play', '开始');
  setButton(btnStop, 'stop', '停止');
  setButton(btnPluginDir, 'plug', '打开插件目录');
  setButton($<HTMLButtonElement>('btn-data'), 'folder', '数据目录');
  syncToggleLabel();
}

btnWs.addEventListener('click', async () => {
  const res = await window.agent.chooseWorkspace();
  if (res.ok) {
    wsPath.textContent = res.workspace;
    wsPath.title = res.workspace;
    card('status', '工作目录已切换', res.workspace);
  }
});

// ---------------------------------------------------------------- 插件

async function loadPluginCards(): Promise<void> {
  // 插件是异步加载的，界面可能比它先起来：空的话重试几次再放弃
  for (let attempt = 0; attempt < 3; attempt++) {
    const sources = await window.agent.pluginRenderers();
    const names = Object.keys(sources);
    if (names.length === 0) {
      if (attempt < 2) await new Promise((r) => setTimeout(r, 400));
      continue;
    }
    for (const [name, code] of Object.entries(sources)) {
      try {
        const blob = new Blob([code], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        const mod = (await import(/* @vite-ignore */ url)) as { activate?: (ui: typeof cardUi) => void };
        mod.activate?.(cardUi);
        URL.revokeObjectURL(url);
      } catch (err) {
        card('error', `插件 ${name} 的卡片加载失败`, (err as Error).message, 'trace');
      }
    }
    return;
  }
}

async function refreshPlugins(): Promise<void> {
  const list = await window.agent.pluginList();
  pluginListEl.replaceChildren();
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'plugin-empty';
    empty.textContent = '插件目录还是空的';
    pluginListEl.appendChild(empty);
    return;
  }
  for (const p of list) {
    const row = document.createElement('div');
    row.className = `plugin-row ${p.status}`;
    row.title = p.error ?? p.description ?? p.dir;

    const name = document.createElement('span');
    name.className = 'plugin-name';
    name.textContent = p.name;

    const tag = document.createElement('span');
    tag.className = 'plugin-tag';
    tag.textContent = p.status === 'active' ? (p.hasRenderer ? '卡片' : '已启用') : '出错';

    const btn = document.createElement('button');
    btn.className = 'btn tiny ghost';
    btn.textContent = '重载';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const res = await window.agent.pluginReload(p.name);
        if (!res.ok) card('error', `插件 ${p.name} 重载失败`, res.error ?? '未知错误');
        await loadPluginCards();
        await refreshPlugins();
      } finally {
        btn.disabled = false;
      }
    });

    if (p.hasRenderer) {
      const label = document.createElement('label');
      label.className = 'plugin-toggle';
      label.title = '显示 / 隐藏这个插件发的卡片';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = cardPrefs[p.name] !== false;
      cb.addEventListener('change', async () => {
        cardPrefs[p.name] = cb.checked;
        await window.agent.pluginSetCard(p.name, cb.checked);
      });
      label.append(cb);
      row.append(name, tag, label, btn);
    } else {
      row.append(name, tag, btn);
    }
    pluginListEl.appendChild(row);
  }
}

// ---------------------------------------------------------------- 会话与面板

async function refreshSession(): Promise<void> {
  try {
    const st = await window.agent.sessionStatus();
    sessionBadge.textContent = st.protocolInjected ? '同一会话' : '新会话';
    sessionBadge.className = `badge ${st.protocolInjected ? 'on' : ''}`;
  } catch {
    /* ignore */
  }
}

let traceVisible = true;

btnNewSession.addEventListener('click', async () => {
  btnNewSession.disabled = true;
  try {
    const res = await window.agent.newSession();
    if (!res.ok) {
      card('error', '开新会话失败', res.error ?? '未知错误');
      return;
    }
    clearLog();
    viewingId = null;
    if (res.session) currentSessionId = res.session.id;
    sessions = await window.agent.sessionsList();
    renderSessions();
    renderHistory();
    showTab('chat');
    card('status', '新会话', '上一条会话已经收进左侧列表；下个任务会重新注入操作规则。');
    await refreshSession();
  } finally {
    btnNewSession.disabled = false;
  }
});

// ---------------------------------------------------------------- 会话与历史

let sessions: Session[] = [];
let currentSessionId = '';
/** 非空 = 正在历史 tab 里回看旧会话 */
let viewingId: string | null = null;
/** 历史 tab 一次最多铺多少个会话，太多了滚动会卡 */
const MAX_HISTORY_SESSIONS = 10;

function fmtTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 跨天的历史要带日期，光看时分分不清 */
function fmtDate(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return sameDay ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

function empty(text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'plugin-empty';
  el.textContent = text;
  return el;
}

function renderSessions(): void {
  sessionListEl.replaceChildren();
  if (sessions.length === 0) {
    sessionListEl.appendChild(empty('还没有会话'));
    return;
  }
  for (const s of sessions) {
    const row = document.createElement('button');
    row.className = 'session-row';
    if (s.id === currentSessionId && viewingId === null) row.classList.add('current');
    if (s.id === viewingId) row.classList.add('viewing');
    row.title = `${s.title}\n${s.tasks.length} 条任务 · 更新于 ${fmtTime(s.updatedAt)}`;

    const name = document.createElement('span');
    name.className = 'session-name';
    name.textContent = s.title;

    const meta = document.createElement('span');
    meta.className = 'session-meta';
    meta.textContent = `${s.tasks.length} 条 · ${fmtTime(s.updatedAt)}`;

    row.append(name, meta);
    row.addEventListener('click', () => {
      if (s.id === currentSessionId) {
        // 回到当前会话：看对话，而不是看历史列表
        viewingId = null;
        renderSessions();
        showTab('chat');
      } else {
        viewingId = s.id;
        renderSessions();
        renderHistory();
        showTab('history');
      }
    });
    sessionListEl.appendChild(row);
  }
}

function renderHistory(): void {
  historyEl.replaceChildren();

  // 回看某个旧会话：只显示它
  if (viewingId) {
    const target = sessions.find((s) => s.id === viewingId);
    if (!target) {
      historyEl.appendChild(empty('这个会话已经不在了'));
      return;
    }
    renderSessionBlock(target, false);
    return;
  }

  // 否则按更新时间列出全部会话，当前会话排在最前且高亮
  if (sessions.length === 0) {
    historyEl.appendChild(empty('还没有历史记录'));
    return;
  }
  const shown = sessions.slice(0, MAX_HISTORY_SESSIONS);
  for (const s of shown) renderSessionBlock(s, s.id === currentSessionId);
  const hidden = sessions.length - shown.length;
  if (hidden > 0) historyEl.appendChild(empty(`还有 ${hidden} 个更早的会话，左侧列表里都能翻到`));
  historyEl.scrollTop = 0;
}

function renderSessionBlock(s: Session, current: boolean): void {
  const block = document.createElement('section');
  block.className = `history-session${current ? ' current' : ''}`;

  const head = document.createElement('div');
  head.className = 'history-head';
  const title = document.createElement('span');
  title.textContent = s.title;
  const meta = document.createElement('span');
  meta.className = 'history-meta';
  meta.textContent = `${s.tasks.length} 条 · ${fmtDate(s.updatedAt)}${current ? ' · 当前会话' : ''}`;
  head.append(title, meta);
  block.appendChild(head);

  if (s.tasks.length === 0) block.appendChild(empty('这个会话还没有任务'));

  s.tasks.forEach((t, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'history-item';

    const label = document.createElement('div');
    label.className = 'history-task';
    label.textContent = `${i + 1}. ${t.task}`;

    const ans = document.createElement('pre');
    ans.className = 'card-body';
    ans.textContent = t.answer ?? '（没有结论：上次被停止或中断）';

    wrap.append(label, ans);
    block.appendChild(wrap);
  });

  historyEl.appendChild(block);
}

/**
 * 启动时把上次会话铺回「当前会话」。
 * 只铺最近 MAX_CHAT_TURNS 轮——更早的在「历史」里，不然一开窗就是一屏旧内容。
 */
function restoreChat(session: Session): void {
  logEl.replaceChildren();
  turns.length = 0;
  currentTurn = null;

  const shown = session.tasks.slice(-MAX_CHAT_TURNS);
  const hidden = session.tasks.length - shown.length;

  if (hidden > 0) {
    card('status', '更早的任务', `这个会话还有 ${hidden} 条更早的任务，切到「历史」能看到全部。`);
  }
  for (const t of shown) {
    beginTurn(t.task);
    if (t.answer) card('answer', '结论', t.answer);
    else card('status', '没有结论', '这条任务上次没收尾（被停止或中断）。');
    endTurn();
  }
  if (shown.length === 0) {
    card('status', '新会话', '这里还是空的，给 Copilot 一个任务试试。');
  }
  logEl.scrollTop = logEl.scrollHeight;
}

tabChat.addEventListener('click', () => showTab('chat'));
tabTrace.addEventListener('click', () => showTab('trace'));
tabHistory.addEventListener('click', () => showTab('history'));

window.agent.onSessionUpdated(({ session, sessions: all }) => {
  sessions = all;
  currentSessionId = session.id;
  renderSessions();
  if (viewingId === null) renderHistory();
});

// ---------------------------------------------------------------- 启动

window.agent.onAgentEvent(renderEvent);
window.agent.onApproval(renderApproval);

btnPluginDir.addEventListener('click', () => void window.agent.pluginOpenDir());

void (async () => {
  initLabels();
  showTab('chat');
  try {
    const info = await window.agent.getInfo();
    wsPath.textContent = info.workspace;
    wsPath.title = info.workspace;
    dataPathEl.textContent = `数据目录 ${info.dataHome.dir}`;
    dataPathEl.title = `数据目录：${info.dataHome.dir}`;
    await refreshEdge();
    cardPrefs = await window.agent.pluginCardPrefs();
    await refreshPlugins();
    await loadPluginCards();
    sessions = await window.agent.sessionsList();
    const current = await window.agent.sessionsCurrent();
    currentSessionId = current.id;
    renderSessions();
    // 恢复上次的对话与历史：不然一开窗是空的，还以为记录没了
    restoreChat(current);
    renderHistory();
    await refreshSession();
    // 浏览器已在跑的话，顺手读一下它的窗口状态，把「收起/显示」按钮文案对齐
    try {
      const w = await window.agent.edgeWindow('status');
      if (w.ok) {
        edgeHidden = Boolean(w.minimized);
        syncToggleLabel();
      }
    } catch {
      /* ignore */
    }
  } finally {
    // 启动屏收掉：无论初始化成功失败，都别让它一直挡着
    document.getElementById('boot')?.remove();
  }
})();
