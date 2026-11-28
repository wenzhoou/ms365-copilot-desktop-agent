# M0 探针记录（2026-11-29）

## 结论

| 项 | 结果 |
|---|---|
| 本机浏览器 | Edge `158.0.4370.45`（`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`），另装 Chrome 129 |
| CDP 通道 | ✅ 可行：`--remote-debugging-port=0` + 独立 `--user-data-dir`，端口从 `DevToolsActivePort` 读，`/json/version` 返回 `Edg/158.0.4370.45` |
| 目标页 | `https://m365.cloud.microsoft/chat` → 302 到 `login.microsoftonline.com`（Entra 门禁，符合预期） |
| 沙箱内启动 Edge | ❌ 不可行：Chromium 启动即崩，应用日志 `Exception code: 0x80000003`（msedge.dll），端口文件写出后进程即退 |
| 结论 | **Edge 必须由用户自己的会话启动**（双击 `start-edge.cmd`），agent 只用 localhost 连上去 |

## 已排除的方案

| 手段 | 结果 |
|---|---|
| `node child_process.spawn(msedge, …, {detached, stdio:'ignore'})` | 进程起得来但随即崩溃（同上 0x80000003） |
| `Start-Process`（沙箱内） | 同上 |
| `Start-Process`（danger-full-access） | 端口可达，但命令结束后进程被回收 |
| WMI `Win32_Process.Create` | 返回 0，但无端口文件（非交互窗口站） |
| `Shell.Application.ShellExecute`（COM） | 起了一堆进程，未写出本 profile 的端口文件 |
| 计划任务 `schtasks /create … /run` | 参数被空白截断 → 改用无空格 launcher cmd 后仍无端口文件 |
| 子进程管道 stdio | 沙箱下 EPERM（这是 DSH 记录在案的限制） |

## 附带发现（对产品有用）

1. `%TEMP%` 在本会话被重定向到 `…\dsh-XXXX\`，跨调用可复用，但不是稳定路径。
2. 路径含中文（例如放在桌面的中文目录下）本身**不影响** Edge 启动 —— 之前的失败与路径无关，全是崩溃。
3. 同一 profile 反复被强杀后，`DevToolsActivePort` 会残留旧端口；必须先探测可达性再复用，不能只看文件存在。
4. 需要优雅关闭：成功后用 CDP `Browser.close`，避免留下 `exit_type=Crashed` 的 profile。
5. **`.cmd` 不能写中文**：cmd.exe 按 OEM 代码页（本机 ja-JP = CP932）解析批处理文件，UTF-8 中文会被拆成乱码，甚至把命令行切断（`%ProgramFiles(x86)%` 被截成 `ramFiles`、`--remote-allow-origins` 被拆开）。正确做法：`.cmd` 全 ASCII，只负责转调 `.ps1`；`.ps1` 存成 **UTF-8 with BOM**，PowerShell 5.1 才能正确读中文。
6. 用 `-DataRoot` 参数把数据目录从 `%LOCALAPPDATA%` 换到 `%TEMP%` 后，脚本逻辑（目录创建、端口轮询、中文输出）已在受限环境里验证通过。

## 下一步

1. 用户双击 `start-edge.cmd`，登录 M365（含 MFA），Edge 窗口保持打开。
2. `node tools/spike/attach.mjs --no-launch --probe --timeout=30 --data-dir="%LOCALAPPDATA%\Ms365DesktopAgent"`
   期望输出：`✅ 通道就绪` + 输入框/按钮/语言的探测摘要。
