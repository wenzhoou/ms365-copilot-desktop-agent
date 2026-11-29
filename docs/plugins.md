# 插件开发（v0.5.0 起）

插件目录：`<数据目录>\plugins\<插件名>\`，默认是
`C:\Users\Public\Ms365DesktopAgent\plugins\`（侧栏「打开插件目录」一键到）。

首次运行会往里面种两个示例，随便改：

| 插件 | 演示什么 |
|---|---|
| `step-summary` | 订阅事件 + 发自定义卡片（主进程 `main.cjs` + 渲染层 `renderer.mjs`） |
| `docker-rules` | 往分级判定里追加规则（`ctx.addRule`） |

改完在侧栏插件列表点 **重载**，不用重启应用。

---

## 插件长什么样

```
plugins/my-plugin/
  plugin.json     清单
  main.cjs        主进程入口（CJS，必须导出 activate）
  renderer.mjs    可选：自定义卡片（ESM 单文件）
```

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "description": "一句话说明",
  "main": "main.cjs",
  "renderer": "renderer.mjs"
}
```

`name` 只能用小写字母、数字、`. _ -`，且以字母或数字开头。

---

## 主进程 API

```js
module.exports = {
  activate(ctx) {
    // 启动逻辑
  },
  deactivate() {
    // 可选。ctx 上登记过的资源会自动清理，这里只放你自己的收尾
  },
};
```

`activate` 可以是 async 函数。**抛错只会让这个插件变成 error 状态，不影响其他插件和应用本身。**

| API | 说明 |
|---|---|
| `ctx.name` / `ctx.dir` | 插件名、插件目录绝对路径 |
| `ctx.log(msg)` | 写进启动日志（`logs\startup.log`），前缀 `plugin/<name>` |
| `ctx.card(kind, payload, title?, opts?)` | 往消息流发一张自定义卡片，`kind` 会和渲染层注册的名字对应；`opts.inline = true` 时不占一张卡，而是贴到最近一张结论卡标题右侧的一行小字里 |
| `ctx.addRule('danger'\|'write', 正则字符串, 标签)` | 追加一条分级规则；**只能加，删不掉核心规则** |
| `ctx.addReadHead('命令名')` | 把一个命令头加入只读白名单（慎用） |
| `ctx.ipc(channel, handler)` | 注册 IPC，实际通道名是 `plugin:<name>:<channel>`，卸载时自动 removeHandler |
| `ctx.every(ms, fn)` / `ctx.after(ms, fn)` | 定时器，卸载时自动 clear |
| `ctx.onAgentEvent(fn)` | 订阅每条 agent 事件（`status` / `command` / `result` / `answer` …） |
| `ctx.onCleanup(fn)` | 自定义清理 |
| `ctx.state` | `{ workspace, running, lastEvent }` 只读快照 |

> **为什么要绕一层 ctx**：热重载的坑几乎全在「插件注册了定时器 / IPC，卸载时没人清」。用了 `ctx.*` 就自动回收，不需要你记得。

---

## 渲染层 API（自定义卡片）

```js
export function activate(ui) {
  ui.registerCard('my-kind', (payload) => {
    const box = document.createElement('div');
    box.textContent = String(payload.value);
    return box;           // 返回一个 DOM 节点即可
  });
}

export function deactivate() {}
```

- 只给 `ui.registerCard(kind, render)` 和 `ui.frame(kind, title?)` 两个方法
- 渲染函数**返回 DOM 节点**，外层卡片壳由应用负责（标题、边框、间距）
- 渲染函数抛错会显示成「插件卡片渲染失败：…」，不会让消息流崩掉
- **限制**：渲染层插件是单文件模块（用 Blob URL 加载），**不能相对 import 其他文件**

没注册 renderer 的 `kind` 会退化成一张 JSON 卡片，方便调试。

---

## 信任模型（别误解）

- 主进程插件是**全权代码**：能 `require('node:fs')`，能做任何事。不要把来路不明的插件放进目录。
- 但它**绕不过审批闸门**：命令执行入口和 `decide()` 都在核心里，插件只能往里追加规则。
- 插件产生的卡片只发给界面，不会再回灌给插件自己，避免自激。

## 现在还没做的

- **文件监视 / 保存即热重载**：目前是手动点「重载」；下一步才上 `fs.watch` + 去抖
- **插件安装/分发**：现在就是「把文件夹拷进 plugins 目录」
- **渲染层热重载**：已经支持（点重载会重新加载 renderer 模块），但主进程模块每次重载会在模块表里留一条记录——开发期够用
