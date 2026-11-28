# M6 协议服从度实验（决策闸门）结论

日期：2026-11-29 · 账号：工作帐户（Entra）· 页面：`copilot.cloud.microsoft/chat` · 界面语言：zh-CN

## 一句话结论

**换框定就活了：从「假装你有工具」改成「你出命令、我负责执行、结果贴回来」，服从率 0/5 → 5/5（100%）。**

## 两轮对比

| 轮次 | 框定 | 命中 | 表现 |
|---|---|---|---|
| v1 | 「你在和本地执行器配合…可用工具 run_powershell…输出 {"name":...}」 | **0/5** | Copilot 明确否认自己有能力：*"我没有名为 run_powershell 的可用工具"*，转而建议用户自己跑命令 |
| v2 | 「你没有本地访问能力，没关系；只输出一个 ```powershell 代码块，我执行后把 TOOL_RESULT 贴回来」 | **5/5** | 每轮回复**只有一条命令**、无寒暄、平均 5.9s |

v2 五轮实测（全部命中）：

```
Get-ChildItem 'C:\work\ms365-desktop-agent'
(Get-Content '...\package.json' -Raw | ConvertFrom-Json).version
'ok-from-copilot' | Set-Content '...\_probe-note.txt'
Get-ChildItem '...\docs' -File | Sort-Object Length -Descending | Select-Object -First 3 Name,Length,FullName
Test-Path 'C:\work\ローカル'
```

## 为什么 v1 会失败

Copilot 是产品化的助手，对「自己有哪些工具」有明确的自我认知。让它假装有一个不存在的 `run_powershell`，会触发它的能力声明（"我没有这个工具"），这是安全对齐的正常表现，靠提示词硬压只会得到更多免责声明。

v2 不要求它假装任何能力——**它本来就会建议用户运行命令**，我们只是把「用户」换成「本地执行器」，并规定输出格式。

## 落地要点

1. **提示词**：三段式——说明分工（你出命令/我执行）、格式（只输出一个 ```powershell 块）、回传约定（`TOOL_RESULT:` 开头）。
2. **代码块解析**：回复里的代码块不是 `<pre><code>`，innerText 形如 `PowerShell\n<命令>`。按「语言标签行」切分即可，标签集合：`powershell|pwsh|ps1|bash|sh|cmd|bat|console`。
3. **结束判定**：`[data-testid="loading-message"]` 会**一直留在 DOM**，不能当结束信号；可用信号是 **停止按钮消失 + 正文 2.5s 不变**（实测每轮 6s 稳定）。
4. **回复容器**：`[role="article"].fai-CopilotMessage` 的最后一条；正文取 `.fai-CopilotMessage__content` 或 `[data-testid="markdown-reply"]`。
5. **零宽字符**：编辑器会往输入里塞 `\u200B-\u200D`，读回来必须先清掉，否则 JSON/比较全乱。

## 闸门判定

服从率 100% ≥ 60% → **Route A 通过闸门，继续投入**。下一步是把 M9（PowerShell 执行 + 编码）接上，跑通「任务 → 命令 → 执行 → 回传 → 结论」的完整闭环。
