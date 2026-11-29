/**
 * 命令分级与决策。
 *
 * 分级顺序：
 *   1. 危险原语（正则，含引号内容也照样匹配）
 *   2. 语法级危险（把引号内容抹掉后看 `&` 调用、dot-source）
 *   3. 写入原语（正则）
 *   4. 只读白名单（按「命令头」判断）
 *   5. 其余一律算写入 —— 未知写法宁可多问一次，也不静默执行
 *
 * 第 5 条是这一版的关键：枚举写入写法永远会漏（`[IO.File]::WriteAllText`、
 * `> file`、`New-Object StreamWriter` …），所以改成「认得的只读才放行」。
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
  [/\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:File|Command|EncodedCommand)\b/i, '调用脚本'],
  [/\bcmd(?:\.exe)?\s+\/[ck]\b/i, '调用 cmd'],
];

/**
 * 语法级危险：必须先把引号内容抹掉再判断，
 * 否则 `git commit -m "a & b"` 会被误判成调用运算符。
 */
const SYNTAX_DANGER: Array<[RegExp, string]> = [
  [/(?<![&\w>])&(?![&])\s*[^\s&|;]/, '调用表达式/脚本'],
  [/(?:^|[;|(]\s*)\.\s+[^\s&|;]+\.(?:ps1|bat|cmd|vbs|js|py)/i, 'dot-source 脚本'],
];

/** 写入原语：会改文件系统/仓库，但通常可控 */
const WRITE: Array<[RegExp, string]> = [
  [/Set-Content|Add-Content|Out-File|Export-Csv|ConvertTo-Json\s*\|\s*Out-File/i, '写文件'],
  [/New-Item|New-ItemProperty/i, '新建'],
  [/Copy-Item|Move-Item|Rename-Item|Tee-Object/i, '移动/复制/改名'],
  [/Set-ItemProperty/i, '改属性'],
  [/\b(?:copy|xcopy|robocopy)\b/i, '复制'],
  [/git\s+(add|commit|checkout|switch|merge|push|pull|tag)/i, 'git 写操作'],
  [/npm\s+(install|ci|run\s+build)/i, 'npm 写操作'],
];

/** 语法级写入：重定向（同样先抹引号，`2>&1` 不算） */
const SYNTAX_WRITE: Array<[RegExp, string]> = [
  [/(?<![0-9])>{1,2}(?![>&])/, '输出重定向到文件'],
];

/**
 * 只读命令头白名单（小写）。只收「不改文件、不执行外部代码」的：
 * 查询类 cmdlet、管道里的加工/格式化、纯字符串/JSON 转换。
 * 白名单之外就是写入（保守）。
 */
const READ_HEADS = new Set([
  'get-childitem', 'gci', 'ls', 'dir', 'get-content', 'gc', 'cat', 'type',
  'get-item', 'gi', 'get-itemproperty', 'gp', 'get-acl',
  'get-command', 'get-help', 'get-member', 'get-module', 'get-variable', 'get-host',
  'get-process', 'gps', 'get-service', 'get-date', 'get-location', 'gl', 'pwd',
  'get-culture', 'get-random', 'get-filehash', 'get-eventlog', 'get-winevent',
  'test-path', 'test-connection', 'where', 'which',
  'select-object', 'select', 'where-object', 'sort-object', 'sort',
  'measure-object', 'measure', 'measure-command', 'group-object', 'compare-object', 'diff',
  'format-table', 'ft', 'format-list', 'fl', 'format-wide', 'fw',
  'out-string', 'out-host', 'out-null', 'write-output', 'write-host', 'echo', 'write',
  'convertto-json', 'convertto-csv', 'convertfrom-json', 'convertfrom-csv', 'import-csv',
  'join-path', 'split-path', 'resolve-path', 'convert-path',
  'select-string', 'sls', 'findstr', 'foreach-object', 'foreach', '%',
  'start-sleep', 'sleep', 'whoami', 'hostname', 'systeminfo', 'dir',
]);

/** 只读的 git 子命令 */
const READ_GIT = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse', 'ls-files',
  'blame', 'describe', 'config', 'cat-file', 'show-ref', 'for-each-ref', 'shortlog', 'reflog',
]);

/** 未识别命令的规则名（decide 里要单独处理） */
const UNKNOWN_RULE = '未识别的命令（保守按写入处理）';

// ---------------------------------------------------------------- 插件扩展点
// 插件只能「加」规则，不能删、不能改判定顺序——闸门本身不开给插件。

export type RuleKind = 'danger' | 'write';

/**
 * 追加一条分级规则。正则按不区分大小写编译；写错了直接抛，让插件激活失败，
 * 而不是悄悄少一条规则。
 */
export function addRule(kind: RuleKind, pattern: string, label: string): void {
  const re = new RegExp(pattern, 'i');
  re.test(''); // 触发一次，语法错在这里就炸
  if (kind === 'danger') DANGER.push([re, label]);
  else WRITE.push([re, label]);
}

/** 追加一个只读命令头（默认视为只读，不改文件、不执行外部代码） */
export function addReadHead(name: string): void {
  const clean = name.trim().toLowerCase();
  if (clean) READ_HEADS.add(clean);
}

/** 当前规则条数，插件面板用得上 */
export function ruleStats(): { danger: number; write: number; readHeads: number } {
  return { danger: DANGER.length, write: WRITE.length, readHeads: READ_HEADS.size };
}

/**
 * 只读动词前缀：PowerShell 的 Get-/Test-/Select- 这类动词天然不落盘，
 * 白名单没枚举到的（Get-CimInstance、Get-Volume …）也不会被误伤。
 */
const READ_PREFIX =
  /^(?:get|test|measure|select|where|sort|group|compare|convertto|convertfrom|import|join|split|resolve|format|foreach)-/;

/** 把一个管道/分号段归一化成命令头 + 参数 */
function normalizeHead(segment: string): { name: string; args: string[] } {
  let s = segment.trim().replace(/^[\s(]+/, '');
  s = s.replace(/^\$[\w:.]+\s*(?:[+\-*/%])?=\s*/, ''); // 去掉 `$x =`
  s = s.replace(/^[@(]+/, '');
  const parts = s.split(/\s+/).filter(Boolean);
  // 去掉尾巴上的括号与属性访问：(Get-Content x | ConvertFrom-Json).version → convertfrom-json
  const name = (parts[0] ?? '').toLowerCase().split(')')[0].replace(/[()]+$/, '');
  return { name, args: parts.slice(1) };
}

function isReadSegment(segment: string): boolean {
  const { name, args } = normalizeHead(segment);
  if (!name) return true;
  if (name.startsWith('$')) return true; // 变量/表达式引用
  if (/^[\d.]+(?:\.\.[\d.]+)?$/.test(name)) return true; // 1..5、5 这类纯数字/区间
  if (name === 'git') {
    const sub = (args.find((a) => !a.startsWith('-')) ?? '').toLowerCase();
    if (sub === 'stash') return (args[1] ?? '').toLowerCase() === 'list';
    return READ_GIT.has(sub);
  }
  if (READ_PREFIX.test(name)) return true;
  return READ_HEADS.has(name);
}

export interface Classification {
  risk: Risk;
  rule?: string;
}

/** 文本分级：只回答「这条命令属于哪一类」，不回答「能不能跑」 */
export function classify(command: string): Classification {
  const bare = command.replace(/'[^']*'|"[^"]*"/g, ' ');

  for (const [re, rule] of DANGER) if (re.test(command)) return { risk: 'danger', rule };
  for (const [re, rule] of SYNTAX_DANGER) if (re.test(bare)) return { risk: 'danger', rule };
  for (const [re, rule] of WRITE) if (re.test(command)) return { risk: 'write', rule };
  for (const [re, rule] of SYNTAX_WRITE) if (re.test(bare)) return { risk: 'write', rule };

  const segments = bare.split(/;|\|(?![|])|&&|\r?\n/).filter((s) => s.trim());
  if (segments.every(isReadSegment)) return { risk: 'read' };
  return { risk: 'write', rule: UNKNOWN_RULE };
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
  // 完全没见过的命令，而且连一个路径都抽不出来 —— 看不出它动哪里（例如 choco install）
  if (rule === UNKNOWN_RULE && analysis.hits.length === 0) {
    return { action: 'ask', risk, rule, reason: '不认识的命令，也看不出它要动哪些路径' };
  }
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
