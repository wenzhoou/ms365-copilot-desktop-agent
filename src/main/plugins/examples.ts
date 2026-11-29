/**
 * 内置示例插件：首次运行时写到 <数据目录>/plugins 下，随便改。
 *
 * 做成代码里的字符串而不是随包文件，是为了不管打包成 asar 还是便携版，
 * 都能稳定「种」到用户目录里——用户看到的就是普通文件，改完点重载就能生效。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface ExamplePlugin {
  name: string;
  files: Record<string, string>;
}

const STEP_SUMMARY_MAIN = `/**
 * 示例插件①：一个任务跑完，汇总一轮的账。
 *   轮数（模型来回几次）、工具调用次数、总耗时、大概花了多少 token。
 * 演示：onAgentEvent 订阅事件 + ctx.card 发自定义卡片 + 渲染层自定义外观。
 *
 * token 是估算：拿不到官方计数，只能按「中日文约 1.6 字/token、英文约 4 字/token」
 * 混着算个量级，所以显示时带 ≈。
 */
module.exports = {
  activate(ctx) {
    ctx.log('已启用：任务结算卡片');
    var startedAt = 0;
    var tools = 0;
    var turns = 0;
    var chars = 0;

    function reset() {
      startedAt = 0;
      tools = 0;
      turns = 0;
      chars = 0;
    }

    function settle(ok) {
      if (!startedAt) return;
      var seconds = Math.round((Date.now() - startedAt) / 100) / 10;
      var tokens = Math.max(0, Math.round(chars / 1.6 / 10) * 10);
      ctx.card(
        'run-summary',
        {
          ok: ok,
          turns: turns,
          tools: tools,
          seconds: seconds,
          tokens: tokens,
        },
        ok ? '本轮结算' : '本轮中断'
      );
      reset();
    }

    ctx.onAgentEvent(function (e) {
      if (!e || !e.type) return;
      if (e.type === 'status' && e.status === 'running' && !startedAt) {
        startedAt = Date.now();
      } else if (e.type === 'assistant') {
        turns += 1;
        chars += String(e.text || '').length;
      } else if (e.type === 'command') {
        tools += 1;
        chars += String(e.command || '').length;
      } else if (e.type === 'result') {
        chars += String(e.output || '').length;
      } else if (e.type === 'done') {
        settle(true);
      } else if (e.type === 'error') {
        settle(false);
      }
    });
  },
  deactivate() {},
};
`;

const STEP_SUMMARY_RENDERER = `/**
 * 渲染层插件：把一个 kind 映射成 DOM。
 * 注意：这里是单文件模块，不能相对 import 别的文件（用 Blob URL 加载的）。
 */
export function activate(ui) {
  ui.registerCard('run-summary', function (payload) {
    var box = document.createElement('div');

    var grid = document.createElement('div');
    grid.style.display = 'flex';
    grid.style.flexWrap = 'wrap';
    grid.style.gap = '18px';

    var stats = [
      ['轮数', String(payload.turns)],
      ['工具调用', String(payload.tools) + ' 次'],
      ['耗时', String(payload.seconds) + ' 秒'],
      ['≈ token', String(payload.tokens)],
    ];

    for (var i = 0; i < stats.length; i++) {
      var cell = document.createElement('div');
      cell.style.display = 'flex';
      cell.style.flexDirection = 'column';
      cell.style.gap = '2px';

      var label = document.createElement('span');
      label.style.fontSize = '10.5px';
      label.style.color = 'rgb(129,133,140)';
      label.textContent = stats[i][0];

      var value = document.createElement('span');
      value.style.fontSize = '16px';
      value.style.fontWeight = '600';
      value.style.color = payload.ok ? 'rgb(249,250,251)' : 'rgb(242,90,90)';
      value.textContent = stats[i][1];

      cell.appendChild(label);
      cell.appendChild(value);
      grid.appendChild(cell);
    }

    box.appendChild(grid);
    return box;
  });
}

export function deactivate() {}
`;

const DOCKER_RULE_MAIN = `/**
 * 示例插件②：给分级规则加两条。
 * 演示：插件只能「追加」规则，删不掉核心的闸门。
 */
module.exports = {
  activate(ctx) {
    ctx.addRule('danger', '\\\\bdocker\\\\s+(run|rm|system\\\\s+prune)', 'docker 容器操作');
    ctx.addRule('write', '\\\\bdocker\\\\s+(build|pull|tag)', 'docker 镜像操作');
    ctx.log('docker 相关命令已归入高危 / 写入');
  },
  deactivate() {},
};
`;

export const EXAMPLE_PLUGINS: ExamplePlugin[] = [
  {
    name: 'step-summary',
    files: {
      'plugin.json': JSON.stringify(
        {
          name: 'step-summary',
          version: '0.2.0',
          description: '一个任务跑完，汇总轮数 / 工具调用 / 耗时 / 大致 token（演示自定义卡片）',
          main: 'main.cjs',
          renderer: 'renderer.mjs',
        },
        null,
        2,
      ),
      'main.cjs': STEP_SUMMARY_MAIN,
      'renderer.mjs': STEP_SUMMARY_RENDERER,
    },
  },
  {
    name: 'docker-rules',
    files: {
      'plugin.json': JSON.stringify(
        {
          name: 'docker-rules',
          version: '0.1.0',
          description: '把 docker 的容器操作归为高危、镜像操作归为写入（演示追加规则）',
          main: 'main.cjs',
        },
        null,
        2,
      ),
      'main.cjs': DOCKER_RULE_MAIN,
    },
  },
];

/** 只在插件目录为空时种示例，绝不覆盖用户改过的文件 */
export function seedExamples(rootDir: string): string[] {
  fs.mkdirSync(rootDir, { recursive: true });
  const existing = fs.readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (existing.length > 0) return [];

  const created: string[] = [];
  for (const plugin of EXAMPLE_PLUGINS) {
    const dir = path.join(rootDir, plugin.name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(plugin.files)) {
      fs.writeFileSync(path.join(dir, file), content, 'utf8');
    }
    created.push(plugin.name);
  }
  return created;
}
