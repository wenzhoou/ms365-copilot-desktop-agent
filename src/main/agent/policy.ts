/**
 * 命令分级与决策。
 *
 * 分级不靠穷举命令名，而是「危险原语 + 写入原语 + 其余算只读」：
 *   - 未知的写法会被当成写入/危险（保守），而不是放行。
 * 真正决定跑不跑的，是策略 + 工作区分析（见 decide）。
 */
import type { CommandAnalysis } from '../workspace';

export type PolicyName = 'readonly' | 'workspace' | 'allow';
export type Risk = 'read' | 'write' | 'danger';
export type Action = 'run' | 'ask' | 'deny';

/** 危险原语：删除 / 任意执行 / 提权 / 持久化 / 外联 */
const DANGER: Array<[RegExp, string]> = [
  [/Remove-Item/i, 'Remove-Item'],
  [/\bru?m\b\s+-/i, 'rm'],
  [/\bdel\b/i, 'del'],
  [/rmdir|(?<!\w)rd\s/i, 'rmdir'],
  [/\[IO\.File\]::Delete|\[System\.IO\.File\]::Delete/i, '.NET Delete'],
  [/Format-Volume|Format-Disk|Clear-Disk|diskpart/i, '磁盘操作'],
  [/Initialize-Disk|Set-Disk/i, '磁盘操作'],
  [/Stop-Process|taskkill|Stop-Service/i, '结束进程/服务'],
  [/Restart-Computer|Stop-Computer|shutdown/i, '关机/重启'],
  [/Invoke-Expression|\biex\b/i, 'Invoke-Expression'],
  [/\[scriptblock\]::Create/i, 'scriptblock'],
  [/-EncodedCommand/i, 'EncodedCommand'],
  [/Add-Type/i, 'Add-Type'],
  [/Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|Net\.WebClient|\biwr\b|\birm\b/i, '网络请求'],
  [/Start-Process/i, 'Start-Process'],
  [/schtasks|New-Service|sc\.exe\s+create/i, '计划任务/服务'],
  [/reg\s+(add|delete)|Set-ItemProperty\s+-Path\s+HKLM|New-ItemProperty/i, '注册表'],
  [/Set-ExecutionPolicy/i, '执行策略'],
  [/git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f/i, 'git 破坏性操作'],
  // 调用脚本/子进程 = 绕过本层的命令分析（脚本内容不会被检查）
  [/(?:^|[;&|(]\s*)&\s*\S/i, '调用表达式/脚本'],
  [/(?:^|[;|(]\s*)\.\s+[^\s&|;]+\.(?:ps1|bat|cmd|vbs|js|py)/i, 'dot-source 脚本'],
  [/\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:File|Command|EncodedCommand)\b/i, '调用脚本'],
  [/\bcmd(?:\.exe)?\s+\/[ck]\b/i, '调用 cmd'],
];

/** 写入原语：会改文件系统/仓库，但通常可控 */
const WRITE: Array<[RegExp, string]> = [
  [/Set-Content|Add-Content|Out-File|Export-Csv|ConvertTo-Json\s*\|\s*Out-File/i, '写文件'],
  [/New-Item|New-ItemProperty/i, '新建'],
  [/Copy-Item|Move-Item|Rename-Item/i, '移动/复制/改名'],
  [/Set-ItemProperty/i, '改属性'],
  [/git\s+(add|commit|checkout|switch|merge|push|pull|tag)/i, 'git 写操作'],
  [/npm\s+(install|ci|run\s+build)/i, 'npm 写操作'],
];

export interface Classification {
  risk: Risk;
  rule?: string;
}

/** 文本分级：只回答「这条命令属于哪一类」，不回答「能不能跑」 */
export function classify(command: string): Classification {
  for (const [re, rule] of DANGER) if (re.test(command)) return { risk: 'danger', rule };
  for (const [re, rule] of WRITE) if (re.test(command)) return { risk: 'write', rule };
  return { risk: 'read' };
}

export interface Decision {
  action: Action;
  risk: Risk;
  rule?: string;
  reason: string;
}

/**
 * 三档策略：
 *   readonly  —— 只有 read 能跑，其余直接拒（不打扰）
 *   workspace —— read 直接跑；写入/危险若「全在区内且无动态路径」则写入直接跑、危险仍问；
 *                越界或算不出来的，一律问
 *   allow     —— 全跑
 */
export function decide(
  command: string,
  policy: PolicyName,
  analysis: CommandAnalysis,
): Decision {
  const { risk, rule } = classify(command);

  if (policy === 'allow') return { action: 'run', risk, rule, reason: '全放开模式' };

  if (risk === 'read') return { action: 'run', risk, rule, reason: '只读命令' };

  if (policy === 'readonly') {
    return { action: 'deny', risk, rule, reason: `只读模式：拦截「${rule ?? risk}」` };
  }

  // workspace 模式
  const unknown = analysis.outside.length > 0 || analysis.dynamic.length > 0;
  if (unknown) {
    const why = analysis.outside.length
      ? `工作区外路径 ${analysis.outside.length} 处`
      : '命令里有静态算不出的路径（$env: / Split-Path / $HOME 等），无法确认是否在区内';
    return { action: 'ask', risk, rule, reason: why };
  }
  if (risk === 'danger') {
    return { action: 'ask', risk, rule, reason: `高危操作：${rule ?? 'danger'}` };
  }
  return { action: 'run', risk, rule, reason: '工作区内写入' };
}

/** 会话级免问的 key：按规则类别，而不是整条命令 */
export function sessionKey(decision: Decision): string {
  return decision.rule ?? decision.risk;
}
