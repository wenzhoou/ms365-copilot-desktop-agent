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
 * 示例插件①：每步执行完，额外发一张「命令摘要」卡片。
 * 演示：onAgentEvent 订阅事件 + ctx.card 发自定义卡片 + 渲染层自定义外观。
 */
module.exports = {
  activate(ctx) {
    ctx.log('已启用：命令摘要卡片');
    ctx.onAgentEvent(function (event) {
      if (!event || event.type !== 'result') return;
      var lines = String(event.output || '').trim().split(/\\r?\\n/).slice(0, 3);
      ctx.card(
        'step-summary',
        {
          step: event.step,
          ok: event.ok,
          elapsedMs: event.elapsedMs,
          head: lines.join('\\n') || '(无输出)',
        },
        '命令摘要'
      );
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
  ui.registerCard('step-summary', function (payload) {
    var box = document.createElement('div');

    var meta = document.createElement('div');
    meta.className = 'analysis';
    meta.textContent =
      (payload.ok ? '成功' : '失败') + ' · ' + payload.elapsedMs + 'ms · 第 ' + (payload.step + 1) + ' 步';
    box.appendChild(meta);

    var pre = document.createElement('pre');
    pre.className = 'card-body';
    pre.textContent = payload.head;
    box.appendChild(pre);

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
          version: '0.1.0',
          description: '每步执行完额外发一张命令摘要卡片（演示自定义卡片）',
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
