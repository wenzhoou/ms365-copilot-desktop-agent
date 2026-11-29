# MS365 Copilot 桌面代理

> 用 Electron 驱动**真实 Edge** 里的 Microsoft 365 Copilot：让它出命令，本地执行，再把结果贴回去。
> A desktop agent that drives Microsoft 365 Copilot in a real Edge instance over CDP.

> [!WARNING]
> 这是一个**个人自用**的概念验证项目。用 UI 自动化驱动 M365 Copilot 不符合微软服务条款的精神，账号风险由使用者自负；
> 不要用于团队分发、生产环境或无人值守批量任务。企业场景请走官方 [Work IQ / Copilot APIs](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/copilot-apis-overview)。

## 它解决什么问题

M365 Copilot 没有能「跑本地命令」的官方接口：

- Graph 的 Copilot Chat API 还在 preview，只回文本、不能执行动作；
- 自己接模型（OpenAI/DeepSeek）又要额外付费，还拿不到 Copilot 的企业数据 grounding。

所以这里走另一条路：**把网页版 Copilot 当成会写命令的顾问**，命令在本机执行，输出回贴给它。整个循环就是：

```
任务 → Copilot 输出一条 PowerShell → 本地执行 → TOOL_RESULT 回贴 → 下一步 / 结论
```

## 工作原理

```
┌──────────────┐   CDP(WebSocket)   ┌────────────────────┐
│ Electron 主进程 │ ◄────────────────► │ 真实 Edge（独立 profile）│
│  · 写/读输入框  │                    │  copilot.cloud.microsoft │
│  · 解析命令     │                    └────────────────────┘
│  · 执行 PowerShell │
└──────────────┘
        │ 事件流（每一步都推给界面）
        ▼
   卡片式 UI：Copilot 说了什么 → 要跑什么 → 结果 → 结论
```

关键点：

- **不打包 Chromium、不用 puppeteer**，只连本机已有的 Edge（`--remote-debugging-port`），登录态、MFA、条件访问都走正常浏览器；
- **不要求模型「假装有工具」**——它会否认。改成「你出命令、我执行、结果我贴回来」，服从率从 0/5 变 5/5；
- **输入用剪贴板粘贴**而不是逐字注入（详见下文踩坑记录）；
- 所有发送统一限速，避免被风控当机器人。

## 工作目录（workspace）

Agent 有一个明确的活动边界：所有命令都以**工作目录**为 `cwd` 运行，命令里出现的绝对路径会被抽出来做越界标注。

- 工作目录在界面上可切换，选择后会记住（存在数据目录的 `config.json`）
- 区内路径 → 正常执行，卡片上标注「工作区内（N 个路径）」
- **区外路径 → 黄色高亮列出**，让你一眼看到「它要碰工作区外面的东西」
- 抽路径不只认绝对路径：`..\`、`..`、`..\..\out`、`-Destination=..\` 这类**相对逃逸**同样算越界
- 含 `%TEMP%` / `$env:`、或靠 `Split-Path $PWD -Parent` 之类**运行时才算出来**的路径，标为「静态判断不了」，不猜

这一版是**逻辑边界**（提示 + 流程），不是物理隔离——命令真去写 `C:\Windows` 仍然写得进去。物理隔离（低完整性令牌 / AppContainer）在后面。

## 界面与窗口

- 界面按 DeepSeek Harness 的暗色体系做：左侧栏（工作目录 / 策略 / 间隔 / 浏览器按钮）+ 居中的消息流 + 底部输入条
- **并排贴靠**：应用占左半边、Copilot 占右半边，并把它激活到最前（走 CDP 的 `Browser` 域，高 DPI 也不会偏）
- **收起 Copilot**：最小化而不关闭，标签页和登录态都还在；启动参数已关掉后台节流，最小化不影响继续跑
- 连上页面时开启 `Emulation.setFocusEmulationEnabled`，窗口失焦时页面仍认为自己有焦点，粘贴不会因此失败


## 三档策略与人工审批

| 模式 | 行为 |
|---|---|
| **工作区内可写**（默认） | 只读命令直接跑；**区内写入直接跑不问**；区内高危（删除/执行/网络/注册表…）弹窗确认；越界或含环境变量路径的写入一律确认 |
| **只读** | 只允许只读命令，其余直接拒绝（适合「看一眼别动」） |
| **完全放开** | 不拦不问（自担风险） |

审批卡片会列出：完整命令、危险类别、原因、越界路径；三个选项——**拒绝 / 允许这一次 / 本会话允许同类**（仅对普通写入开放）。

失败即拒绝：5 分钟无响应、窗口被关、任务被停止，一律按拒绝处理；拒绝原因会回传给 Copilot，让它换方案而不是死循环。

模型有时会反问或要求补充信息（不带 `ANSWER:` 前缀），这类回复会**原样展示**并把控制权交回给你，不会当成错误中断任务。点「停止」会立刻打断当前等待，而不是等这一轮回复说完。

## 已实现

- 启动/复用 Edge、独立 profile、调试端口对接
- 多行中日文文本的可靠输入（剪贴板粘贴 + 回读校验，不一致就不发）
- 回复读取、停止按钮消失 + 正文稳定的结束判定；普通回复（不带 `ANSWER:`）原样交回，不中断任务
- 命令解析（语言标签块）、重复命令熔断、最大步数
- PowerShell 执行：UTF-8 全链路、超时、`$Error.Count` 失败标记、保头保尾截断
- **分级判定**：只读白名单（Get-/Test-/Select- 动词 + 显式清单）之外一律当写入；写入再按路径判区内 / 越界 / 算不出 / 看不出
- 三档策略（工作区内可写 / 只读 / 完全放开）+ 人工审批弹窗，超时按拒绝；「停止」1 秒内真的停
- **长结果落盘**：超过 1500 字符写 `工作区\.agent-results\tool-N.txt`（UTF-8 带 BOM），只回贴预览 + 路径
- **窗口控制**：并排贴靠（含激活到最前）、收起 / 显示，CDP 优先、Win32 兜底
- 卡片式工作台 UI（暗色，对齐 DeepSeek Harness 设计令牌）+ 启动日志 + 异常弹框
- **插件系统**：`plugins\<name>\plugin.json` + `main.cjs`（可加规则 / 卡片 / IPC），渲染层可再挂一个单文件 `renderer.mjs`
- **会话**：一次 Copilot 对话 = 一个会话，任务与结论落盘 `sessions.json`；主区三个 tab（当前会话 / 轨迹 / 历史），重启后恢复上次对话与全部历史
- 节流：最小间隔 + 抖动、周期性长休、滚动小时上限
- 打包：`portable.exe` 与免安装 `zip`；80 个单元测试

## 快速开始

### 用打包版

最新版 **v0.7.3**。从 Releases 下载 `MS365DesktopAgent-0.7.3-x64.zip`，解压后双击 `MS365DesktopAgent.exe`（未签名，SmartScreen 需点「更多信息 → 仍要运行」）。

| 文件 | 大小 | SHA256 |
|---|---|---|
| `MS365DesktopAgent-0.7.3-x64.zip` | 146.4 MB | `b5650259…f62a29f8` |
| `MS365DesktopAgent-portable-0.7.3.exe` | 105.5 MB | `8d5910b6…7a0d79a` |

1. 点 **启动 / 连接浏览器**，在弹出的 Edge 里登录 Microsoft 365（含 MFA）
2. 状态变「就绪」后，输入任务 → **开始**

数据目录默认 `C:\Users\Public\Ms365DesktopAgent`（ASCII 路径，中日文用户名下也安全）。
Edge 登录态受 DPAPI 加密，**换机器必须重新登录**。

### 从源码

```powershell
npm install
npm run dev          # 开发
npm run typecheck && npm test
npm run dist:win     # 产出 portable.exe / zip
```

## 三个踩过的坑（都写进代码注释了）

1. **协议框定**：说「你有 run_powershell 工具」→ 它回答「我没有这个工具」。改成「你出命令、我执行、结果以 `TOOL_RESULT:` 贴回」→ 5/5 命中。
2. **输入会吞字**：`Input.insertText` 分块灌入时，Lexical 的异步状态更新互相打架，出现丢字、整行被吞、尾部字符错位。改成**写系统剪贴板 + Ctrl+V** 原子粘贴，并在发送前逐字符校验，不一致就中止。
3. **结束判定**：`[data-testid="loading-message"]` 会一直留在 DOM 里，不能当结束信号；可用信号是「停止按钮消失 + 正文 2.5s 不变」。

## 风控与节流

| 参数 | 默认值 | 作用 |
|---|---|---|
| 最小间隔 | 6s × ±35% 抖动 | 不留固定节拍 |
| 周期性长休 | 每 8 条休 45–90s | 打断持续高速节奏 |
| 滚动小时上限 | 40 条 | 硬闸，超了抛错停下 |

另外：同一时间只操作一个标签页，不做并行发送，不做夜间无人值守。

## 目录结构

```
src/main/edge/     CDP 客户端、Edge 启动器、页面适配（写/读/拆命令）
src/main/agent/    回合循环、PowerShell 执行器、命令策略
src/main/index.ts  Electron 主进程、IPC、启动日志
src/renderer/      卡片式界面
tools/spike/       研究用脚本（探针、协议实验、粘贴验证）
docs/              调研记录：协议服从度、循环行为、M0 通道笔记
```

## 限制

- 页面改版会让选择器失效（集中在 `src/main/edge/page.ts` 的 `SELECTORS`）
- 只支持 Windows（依赖 Edge + PowerShell）
- 工作区是**逻辑边界**（越界标注 + 审批），不是物理隔离：被批准的命令仍以你的完整权限运行
- 审批的分级靠「只读白名单 + 原语特征」，不是形式化证明；真正的兜底还缺（ConstrainedLanguage / 低完整性令牌）
- 每条命令都是新进程：`cd` 只在当次有效，环境变量不跨命令保留
- **日文 Windows / 日文 Edge 尚未实测**（中文环境下已验证）；用例见 [`docs/ja-test-plan.md`](docs/ja-test-plan.md)
- 一次只能跑一个任务，多步之间串行；没有会话历史与命令回放

## License

MIT，见 [LICENSE](LICENSE)。与 Microsoft 无关联，不代表微软立场。
