/**
 * 插件运行时上下文。
 *
 * 设计要点：**所有资源都必须在 ctx 上登记**。
 * 热重载 99% 的事故来自「插件注册了 setInterval / ipcMain.handle，卸载时没人清」，
 * 所以 ctx 只提供带登记的 API，插件拿不到裸的 setInterval / ipcMain。
 */
import { ipcMain } from 'electron';
import { addReadHead, addRule, RuleKind } from '../agent/policy';

export interface PluginState {
  workspace: string;
  running: boolean;
  /** 最近一次发给界面的 agent 事件（只读快照） */
  lastEvent: unknown;
}

export interface PluginContext {
  readonly name: string;
  readonly dir: string;
  log(message: string): void;
  /**
   * 发一张自定义卡片到消息流。
   * inline = true 时不单独占一张卡，而是作为一行小字贴到最近一张结论卡的右侧
   * （结算、统计这类「看一眼就行」的信息用这个，别抢正文的注意力）。
   */
  card(kind: string, payload: unknown, title?: string, opts?: { inline?: boolean }): void;
  addRule(kind: RuleKind, pattern: string, label: string): void;
  addReadHead(name: string): void;
  ipc(channel: string, handler: (...args: never[]) => unknown): void;
  every(ms: number, fn: () => void): void;
  after(ms: number, fn: () => void): void;
  onCleanup(fn: () => void): void;
  /** 每收到一条 agent 事件调用一次（返回的函数用于取消） */
  onAgentEvent(fn: (event: unknown) => void): void;
  readonly state: PluginState;
}

export interface HostBridge {
  emit(event: unknown): void;
  log(source: string, message: string): void;
  state(): PluginState;
}

export interface PluginInstance {
  context: PluginContext;
  /** 宿主把 agent 事件转给插件（插件通过 ctx.onAgentEvent 订阅） */
  dispatch(event: unknown): void;
  dispose(): void;
}

/** 建一个上下文；dispose 时按逆序清干净所有登记过的东西 */
export function createPluginContext(name: string, dir: string, bridge: HostBridge): PluginInstance {
  const cleanups: Array<() => void> = [];
  const eventSubs = new Set<(e: unknown) => void>();
  const ownedChannels = new Set<string>();

  const ctx: PluginContext = {
    name,
    dir,
    log: (message) => bridge.log(name, message),
    card(kind, payload, title, opts) {
      // 带上插件名：界面按插件单独开关卡片，也方便出问题时定位来源
      bridge.emit({ type: 'custom', kind, title, payload, inline: opts?.inline === true, plugin: name });
    },
    addRule(kind, pattern, label) {
      addRule(kind, pattern, `[${name}] ${label}`);
      ctx.log(`已追加${kind === 'danger' ? '高危' : '写入'}规则：${label}`);
    },
    addReadHead(head) {
      addReadHead(head);
      ctx.log(`已追加只读命令头：${head}`);
    },
    ipc(channel, handler) {
      const full = `plugin:${name}:${channel}`;
      ipcMain.handle(full, handler as never);
      ownedChannels.add(full);
      cleanups.push(() => {
        try {
          ipcMain.removeHandler(full);
        } catch {
          /* ignore */
        }
      });
    },
    every(ms, fn) {
      const id = setInterval(fn, ms);
      cleanups.push(() => clearInterval(id));
    },
    after(ms, fn) {
      const id = setTimeout(fn, ms);
      cleanups.push(() => clearTimeout(id));
    },
    onCleanup(fn) {
      cleanups.push(fn);
    },
    onAgentEvent(fn) {
      eventSubs.add(fn);
      cleanups.push(() => eventSubs.delete(fn));
    },
    get state() {
      return bridge.state();
    },
  };

  return {
    context: ctx,
    dispatch(event) {
      for (const fn of eventSubs) {
        try {
          fn(event);
        } catch (err) {
          bridge.log(name, `事件回调出错：${(err as Error).message}`);
        }
      }
    },
    dispose() {
      // 先把事件订阅摘掉，避免清理过程中还在回调插件
      eventSubs.clear();
      for (const fn of cleanups.reverse()) {
        try {
          fn();
        } catch (err) {
          bridge.log(name, `清理失败：${(err as Error).message}`);
        }
      }
      cleanups.length = 0;
      ownedChannels.clear();
    },
  };
}
