/**
 * 命令策略：readonly 模式下一律拒绝写/删/进程/网络类命令，
 * 并且把「命中了哪条规则」回传给模型，让它自己换方案。
 */
export type PolicyName = 'readonly' | 'allow';

const DENY: Array<[RegExp, string]> = [
  [/Remove-Item/i, 'Remove-Item'],
  [/\brm\b/i, 'rm'],
  [/\bdel\b/i, 'del'],
  [/\brd\b/i, 'rd'],
  [/rmdir/i, 'rmdir'],
  [/Set-Content/i, 'Set-Content'],
  [/Out-File/i, 'Out-File'],
  [/Add-Content/i, 'Add-Content'],
  [/New-Item/i, 'New-Item'],
  [/Copy-Item/i, 'Copy-Item'],
  [/Move-Item/i, 'Move-Item'],
  [/Rename-Item/i, 'Rename-Item'],
  [/Set-ItemProperty/i, 'Set-ItemProperty'],
  [/New-ItemProperty/i, 'New-ItemProperty'],
  [/Remove-ItemProperty/i, 'Remove-ItemProperty'],
  [/reg\s+(add|delete)/i, 'reg'],
  [/sc\s+(stop|delete|config)/i, 'sc'],
  [/Stop-Process/i, 'Stop-Process'],
  [/Stop-Service/i, 'Stop-Service'],
  [/taskkill/i, 'taskkill'],
  [/Restart-Computer/i, 'Restart-Computer'],
  [/Format-Volume/i, 'Format-Volume'],
  [/Clear-Disk/i, 'Clear-Disk'],
  [/diskpart/i, 'diskpart'],
  [/Invoke-WebRequest/i, 'Invoke-WebRequest'],
  [/Invoke-RestMethod/i, 'Invoke-RestMethod'],
  [/Start-BitsTransfer/i, 'Start-BitsTransfer'],
  [/Start-Process/i, 'Start-Process'],
  [/schtasks/i, 'schtasks'],
  [/Set-ExecutionPolicy/i, 'Set-ExecutionPolicy'],
  [/git\s+reset\s+--hard/i, 'git reset --hard'],
  [/git\s+clean/i, 'git clean'],
];

export interface PolicyVerdict {
  allowed: boolean;
  rule?: string;
}

export function checkCommand(command: string, policy: PolicyName): PolicyVerdict {
  if (policy === 'allow') return { allowed: true };
  for (const [re, name] of DENY) {
    if (re.test(command)) return { allowed: false, rule: name };
  }
  return { allowed: true };
}
