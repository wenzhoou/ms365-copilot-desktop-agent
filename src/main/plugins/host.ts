/**
 * 插件宿主：扫描目录、校验清单、激活 / 卸载 / 重载，并把事件转给插件。
 *
 * 边界说明（重要，别指望它是沙箱）：
 *   - 主进程插件是 **全权代码**，加载进来就等于把整台机器交给它；
 *   - 但它**不能绕过审批闸门**：执行入口和 decide() 都在核心里，插件只能追加规则；
 *   - 插件抛错只影响它自己，会变成一条 error 状态，不会拖垮主进程。
 *
 * 加载方式：给入口文件 URL 挂 `?v=<mtime>` 再 `import()`。
 * 这样同一份代码改完能真正重新求值（实测 .cjs 也吃这一套），
 * 代价是每次重载在模块表里多留一条记录——开发期够用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPluginContext, HostBridge, PluginInstance, PluginState } from './context';

export interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
  /** 主进程入口（相对插件目录），默认 main.cjs */
  main?: string;
  /** 渲染层入口（可选），用于自定义卡片 */
  renderer?: string;
}

export interface PluginInfo {
  name: string;
  dir: string;
  version?: string;
  description?: string;
  status: 'active' | 'error';
  error?: string;
  hasRenderer: boolean;
}

interface PluginModule {
  activate?: (ctx: unknown) => void | Promise<void>;
  deactivate?: () => void | Promise<void>;
}

interface Entry {
  info: PluginInfo;
  instance?: PluginInstance;
  mod?: PluginModule;
}

function readManifest(dir: string): PluginManifest | null {
  const file = path.join(dir, 'plugin.json');
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PluginManifest>;
  const name = String(raw.name ?? path.basename(dir)).trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error(`插件名不合法：${name}`);
  return { ...raw, name };
}

export class PluginHost {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly rootDir: string,
    private readonly bridge: HostBridge,
  ) {}

  list(): PluginInfo[] {
    return [...this.entries.values()].map((e) => e.info).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 扫描并激活所有插件；单个失败只标记自己 */
  async loadAll(): Promise<void> {
    fs.mkdirSync(this.rootDir, { recursive: true });
    let dirs: string[] = [];
    try {
      dirs = fs
        .readdirSync(this.rootDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(this.rootDir, d.name));
    } catch (err) {
      this.bridge.log('plugins', `读取插件目录失败：${(err as Error).message}`);
      return;
    }
    for (const dir of dirs) await this.activateDir(dir);
  }

  async reload(name: string): Promise<PluginInfo | null> {
    const entry = [...this.entries.values()].find((e) => e.info.name === name);
    if (!entry) return null;
    await this.unload(entry);
    await this.activateDir(entry.info.dir);
    return this.entries.get(entry.info.dir)?.info ?? null;
  }

  /** 把事件转给所有已激活插件 */
  dispatch(event: unknown): void {
    for (const entry of this.entries.values()) entry.instance?.dispatch(event);
  }

  /** 渲染层插件源码：{ 插件名: 源码 }，界面用 Blob URL 动态 import */
  rendererSources(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of this.entries.values()) {
      if (entry.info.status !== 'active' || !entry.info.hasRenderer) continue;
      try {
        const manifest = JSON.parse(
          fs.readFileSync(path.join(entry.info.dir, 'plugin.json'), 'utf8'),
        ) as PluginManifest;
        const file = path.join(entry.info.dir, manifest.renderer ?? 'renderer.mjs');
        out[entry.info.name] = fs.readFileSync(file, 'utf8');
      } catch (err) {
        this.bridge.log(entry.info.name, `读渲染层失败：${(err as Error).message}`);
      }
    }
    return out;
  }

  async disposeAll(): Promise<void> {
    for (const entry of this.entries.values()) await this.unload(entry);
    this.entries.clear();
  }

  // ------------------------------------------------------------ 内部

  private async activateDir(dir: string): Promise<void> {
    let manifest: PluginManifest | null = null;
    try {
      manifest = readManifest(dir);
    } catch (err) {
      this.entries.set(dir, {
        info: {
          name: path.basename(dir),
          dir,
          status: 'error',
          error: `plugin.json 有问题：${(err as Error).message}`,
          hasRenderer: false,
        },
      });
      return;
    }
    if (!manifest) return; // 没有清单的目录直接忽略

    const mainFile = path.join(dir, manifest.main ?? 'main.cjs');
    const rendererFile = path.join(dir, manifest.renderer ?? 'renderer.mjs');
    const hasRenderer = fs.existsSync(rendererFile);

    const info: PluginInfo = {
      name: manifest.name,
      dir,
      version: manifest.version,
      description: manifest.description,
      status: 'active',
      hasRenderer,
    };

    if (!fs.existsSync(mainFile)) {
      this.entries.set(dir, { info: { ...info, status: 'error', error: `找不到入口：${path.basename(mainFile)}` } });
      return;
    }

    const instance = createPluginContext(manifest.name, dir, this.bridge);
    try {
      const stamp = fs.statSync(mainFile).mtimeMs;
      const url = `${pathToFileURL(mainFile).href}?v=${Math.round(stamp)}`;
      const loaded = (await import(url)) as PluginModule & { default?: PluginModule };
      const mod: PluginModule = (loaded.default ?? loaded) as PluginModule;
      if (typeof mod.activate !== 'function') throw new Error('插件必须导出 activate(ctx)');
      await mod.activate(instance.context);

      const originalDispose = instance.dispose;
      instance.dispose = () => {
        try {
          const r = mod.deactivate?.();
          if (r instanceof Promise) r.catch(() => undefined);
        } catch (err) {
          this.bridge.log(manifest.name, `deactivate 出错：${(err as Error).message}`);
        }
        originalDispose();
      };

      this.entries.set(dir, { info, instance, mod });
      this.bridge.log(manifest.name, `已激活${hasRenderer ? '（含自定义卡片）' : ''}`);
    } catch (err) {
      instance.dispose();
      this.entries.set(dir, {
        info: { ...info, status: 'error', error: (err as Error).message },
      });
      this.bridge.log(manifest.name, `激活失败：${(err as Error).message}`);
    }
  }

  private async unload(entry: Entry): Promise<void> {
    if (!entry.instance) return;
    try {
      entry.instance.dispose();
    } finally {
      entry.instance = undefined;
      entry.mod = undefined;
    }
  }
}

export type { PluginState };
