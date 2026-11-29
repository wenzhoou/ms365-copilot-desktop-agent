import { describe, expect, it } from 'vitest';
import { classify, decide } from '../src/main/agent/policy';
import { analyzeCommand } from '../src/main/workspace';

const ROOT = 'C:\\work\\proj';

/** 走一遍完整判定链：命令 → 分级 + 路径分析 → 决策 */
function run(command: string, policy: 'readonly' | 'workspace' | 'allow' = 'workspace') {
  const analysis = analyzeCommand(command, ROOT);
  return { decision: decide(command, policy, analysis), analysis };
}

describe('classify', () => {
  it('复制/移动算写入', () => {
    expect(classify('Copy-Item test.csv ..\\').risk).toBe('write');
    expect(classify('Move-Item a.txt b.txt').risk).toBe('write');
  });

  it('删除、脚本调用算危险', () => {
    expect(classify('Remove-Item a.txt').risk).toBe('danger');
    expect(classify('& .\\evil.ps1').risk).toBe('danger');
    expect(classify('. .\\evil.ps1').risk).toBe('danger');
    expect(classify('powershell -File setup.ps1').risk).toBe('danger');
  });

  it('普通查询算只读', () => {
    expect(classify('Get-ChildItem .').risk).toBe('read');
    expect(classify('Get-Content test.csv').risk).toBe('read');
    expect(classify("Get-Content a.csv | Select-Object -First 5").risk).toBe('read');
    expect(classify('Get-Process | Sort-Object CPU -Descending').risk).toBe('read');
    expect(classify('git status; git log --oneline -3').risk).toBe('read');
    expect(classify('1..5 | ForEach-Object { $_ }').risk).toBe('read');
  });

  // 这一组是「枚举写入写法」必然漏掉的口子，现在靠白名单兜底
  it('没见过的写法一律当写入（不再默认只读）', () => {
    expect(classify("$j = @{a=1} | ConvertTo-Json; [IO.File]::WriteAllText('C:\\work\\t.json', $j)").risk).toBe('write');
    expect(classify("'{\"a\":1}' > C:\\work\\t.json").risk).toBe('write');
    expect(classify('choco install jq -y').risk).toBe('write');
    expect(classify('Get-ChildItem . | Tee-Object out.txt').risk).toBe('write');
  });

  it('引号里的 & 不会被当成调用运算符', () => {
    expect(classify('git commit -m "fix: a & b"').risk).toBe('write');
    expect(classify('Write-Output "a && b"').risk).toBe('read');
    expect(classify('Get-ChildItem . 2>&1').risk).toBe('read');
  });
});

describe('decide / workspace 模式', () => {
  it('区内只读直接跑', () => {
    expect(run('Get-ChildItem .').decision.action).toBe('run');
  });

  it('区内写入直接跑', () => {
    expect(run('Copy-Item test.csv out\\test.csv').decision.action).toBe('run');
  });

  // 回归：这条曾经因为 ..\ 没被抽出来，被判成「工作区内写入」静默执行
  it('复制到上一级目录要问', () => {
    const { decision } = run('Copy-Item test.csv ..\\');
    expect(decision.action).toBe('ask');
    expect(decision.reason).toContain('工作区外');
  });

  it('复制到别的盘要问', () => {
    expect(run('Copy-Item a.txt D:\\backup\\a.txt').decision.action).toBe('ask');
  });

  it('Split-Path -Parent 拼接的目的地要问', () => {
    const r = run('Copy-Item a.txt (Join-Path (Split-Path $PWD -Parent) "a.txt")');
    expect(r.decision.action).toBe('ask');
  });

  it('区内危险操作仍然要问', () => {
    expect(run('Remove-Item test.csv').decision.action).toBe('ask');
  });

  it('调用脚本要问', () => {
    expect(run('& .\\build.ps1').decision.action).toBe('ask');
  });

  // 回归：'在 C:\work 下生成一个 json 文件' —— .NET 写法绕过了原分级
  it('.NET 写入工作区外要问', () => {
    const cmd = "[IO.File]::WriteAllText('C:\\work\\test.json', '{\"a\":1}')";
    const { decision, analysis } = run(cmd);
    expect(analysis.outside.map((h) => h.raw)).toEqual(['C:\\work\\test.json']);
    expect(decision.action).toBe('ask');
  });

  it('重定向到工作区外要问', () => {
    expect(run("Get-Date | Out-File C:\\work\\t.txt").decision.action).toBe('ask');
    expect(run("'x' > C:\\work\\t.txt").decision.action).toBe('ask');
  });

  it('区内 .NET 写入看不出路径，也要问', () => {
    expect(run("[IO.File]::WriteAllText('.\\t.json', '{}')").decision.action).toBe('ask');
  });

  it('看不出动哪里的安装类命令要问', () => {
    expect(run('choco install jq -y').decision.action).toBe('ask');
  });
});

describe('decide / 其他两档', () => {
  it('readonly：写入直接拒', () => {
    expect(run('Copy-Item test.csv out\\test.csv', 'readonly').decision.action).toBe('deny');
  });

  it('allow：全部直接跑', () => {
    expect(run('Remove-Item C:\\Windows\\win.ini', 'allow').decision.action).toBe('run');
  });
});
