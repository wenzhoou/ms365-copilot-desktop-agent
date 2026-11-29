import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginHost } from '../src/main/plugins/host';
import { seedExamples } from '../src/main/plugins/examples';
import { classify } from '../src/main/agent/policy';
import type { HostBridge } from '../src/main/plugins/context';

const dirs: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm365-plugin-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeBridge(): { bridge: HostBridge; cards: any[]; logs: string[] } {
  const cards: any[] = [];
  const logs: string[] = [];
  return {
    cards,
    logs,
    bridge: {
      emit: (event) => cards.push(event),
      log: (source, message) => logs.push(`${source}: ${message}`),
      state: () => ({ workspace: 'C:\\work', running: false, lastEvent: undefined }),
    },
  };
}

function writePlugin(
  root: string,
  name: string,
  opts: { main?: string; renderer?: string; manifest?: Record<string, unknown> },
): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ name, main: 'main.cjs', ...opts.manifest }),
    'utf8',
  );
  if (opts.main !== undefined) fs.writeFileSync(path.join(dir, 'main.cjs'), opts.main, 'utf8');
  if (opts.renderer !== undefined) fs.writeFileSync(path.join(dir, 'renderer.mjs'), opts.renderer, 'utf8');
  return dir;
}

describe('PluginHost', () => {
  it('激活插件、转发事件、发自定义卡片', async () => {
    const root = tmp();
    writePlugin(root, 'demo', {
      main: `module.exports = {
        activate(ctx) {
          ctx.log('hello');
          ctx.card('demo', { a: 1 }, '标题');
          ctx.onAgentEvent(function (e) { if (e.type === 'result') ctx.card('after', e.step); });
        },
      };`,
    });
    const { bridge, cards } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();

    const list = host.list();
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe('active');
    expect(cards[0]).toMatchObject({ type: 'custom', kind: 'demo', title: '标题' });

    host.dispatch({ type: 'result', step: 3 });
    expect(cards[1]).toMatchObject({ type: 'custom', kind: 'after', payload: 3 });

    await host.disposeAll();
  });

  it('单个插件抛错不影响其他插件', async () => {
    const root = tmp();
    writePlugin(root, 'broken', { main: `module.exports = { activate() { throw new Error('boom'); } };` });
    writePlugin(root, 'good', { main: `module.exports = { activate(ctx) { ctx.log('ok'); } };` });

    const { bridge } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();

    const byName = Object.fromEntries(host.list().map((p) => [p.name, p]));
    expect(byName.broken.status).toBe('error');
    expect(byName.broken.error).toContain('boom');
    expect(byName.good.status).toBe('active');

    await host.disposeAll();
  });

  it('重载会真的重新求值新代码', async () => {
    const root = tmp();
    const dir = writePlugin(root, 'v1', {
      main: `module.exports = { activate(ctx) { ctx.card('ver', 1); } };`,
    });
    const { bridge, cards } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();
    expect(cards[0].payload).toBe(1);

    // 改内容并把 mtime 往前推，保证 URL 上的 ?v= 变了
    fs.writeFileSync(path.join(dir, 'main.cjs'), `module.exports = { activate(ctx) { ctx.card('ver', 2); } };`, 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'main.cjs'), future, future);

    const info = await host.reload('v1');
    expect(info?.status).toBe('active');
    expect(cards[1].payload).toBe(2);

    await host.disposeAll();
  });

  it('声明了 renderer 的插件会被标记，并能取到源码', async () => {
    const root = tmp();
    writePlugin(root, 'withcard', {
      main: `module.exports = { activate() {} };`,
      renderer: `export function activate(ui) { ui.registerCard('x', function () { return document.createElement('div'); }); }`,
      manifest: { renderer: 'renderer.mjs' },
    });
    const { bridge } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();

    expect(host.list()[0].hasRenderer).toBe(true);
    expect(host.rendererSources().withcard).toContain('registerCard');

    await host.disposeAll();
  });

  it('没有 plugin.json 的目录被忽略，清单坏了标错误', async () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'no-manifest'), { recursive: true });
    writePlugin(root, 'bad-manifest', { main: `module.exports = {};` });
    fs.writeFileSync(path.join(root, 'bad-manifest', 'plugin.json'), '{ not json', 'utf8');

    const { bridge } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();

    const names = host.list().map((p) => p.name);
    expect(names).not.toContain('no-manifest');
    expect(names).toContain('bad-manifest');
    expect(host.list().find((p) => p.name === 'bad-manifest')?.status).toBe('error');

    await host.disposeAll();
  });

  it('插件追加的规则真的会影响分级判定', async () => {
    expect(classify('tar -xzf a.tgz').risk).toBe('write'); // 未识别的命令 → 保守当写入

    const root = tmp();
    writePlugin(root, 'tar-rule', {
      main: `module.exports = { activate(ctx) { ctx.addRule('danger', '\\\\btar\\\\s+-', 'tar 解包'); } };`,
    });
    const { bridge } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();

    expect(classify('tar -xzf a.tgz')).toMatchObject({ risk: 'danger', rule: expect.stringContaining('tar 解包') });

    await host.disposeAll();
  });
});

describe('seedExamples', () => {
  it('空目录才种示例，第二次不再覆盖', () => {
    const root = tmp();
    const first = seedExamples(root);
    expect(first.length).toBeGreaterThan(1);
    expect(fs.existsSync(path.join(root, 'step-summary', 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'step-summary', 'renderer.mjs'))).toBe(true);

    const second = seedExamples(root);
    expect(second).toHaveLength(0);
  });

  it('种出来的示例插件能被正常激活', async () => {
    const root = tmp();
    seedExamples(root);
    const { bridge, cards } = makeBridge();
    const host = new PluginHost(root, bridge);
    await host.loadAll();

    const byName = Object.fromEntries(host.list().map((p) => [p.name, p]));
    expect(byName['step-summary'].status).toBe('active');
    expect(byName['docker-rules'].status).toBe('active');

    // step-summary 在任务结束时结算：跑一遍事件流，最后应该有一张 run-summary
    host.dispatch({ type: 'status', status: 'running', message: '发送任务…' });
    host.dispatch({ type: 'assistant', step: 0, text: 'x'.repeat(100) });
    host.dispatch({ type: 'command', step: 0, command: 'Get-ChildItem .' });
    host.dispatch({ type: 'result', step: 0, ok: true, exitCode: 0, errCount: 0, elapsedMs: 12, output: 'y'.repeat(200) });
    host.dispatch({ type: 'done', steps: 1, sends: 2 });

    const card = cards.find((c) => c.kind === 'run-summary');
    expect(card).toBeTruthy();
    expect(card.payload.turns).toBe(1);
    expect(card.payload.tools).toBe(1);
    expect(card.payload.seconds).toBeGreaterThanOrEqual(0);
    expect(card.payload.tokens).toBeGreaterThan(0);

    await host.disposeAll();
  });
});
