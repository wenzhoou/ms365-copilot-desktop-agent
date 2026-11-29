import { describe, expect, it } from 'vitest';
import { extractProposal, clean } from '../src/main/edge/page';
import { decide } from '../src/main/agent/policy';
import type { CommandAnalysis } from '../src/main/workspace';

describe('extractProposal', () => {
  it('识别「语言标签 + 命令」', () => {
    const p = extractProposal("PowerShell\nGet-ChildItem 'C:\\x'");
    expect(p.kind).toBe('command');
    if (p.kind === 'command') expect(p.command).toBe("Get-ChildItem 'C:\\x'");
  });

  it('多行命令全部保留', () => {
    const p = extractProposal('PowerShell\n$a = 1\n$b = 2\n$a + $b');
    expect(p.kind).toBe('command');
    if (p.kind === 'command') expect(p.command.split('\n')).toHaveLength(3);
  });

  it('识别 ANSWER', () => {
    const p = extractProposal('ANSWER: 一共 1174 行');
    expect(p.kind).toBe('answer');
    if (p.kind === 'answer') expect(p.body).toBe('一共 1174 行');
  });

  it('没有标签但像命令也接受', () => {
    const p = extractProposal("Get-ChildItem 'C:\\' | Select-Object -First 3");
    expect(p.kind).toBe('command');
  });

  it('纯解释性文字不当作命令', () => {
    const p = extractProposal('我无法访问你的本地文件。');
    expect(p.kind).toBe('other');
  });

  it('清掉零宽字符', () => {
    expect(clean('abc\u200B\u200C')).toBe('abc');
  });
});

const noPaths: CommandAnalysis = { hits: [], outside: [], dynamic: [], insideCount: 0 };
const outsideOne: CommandAnalysis = {
  hits: [{ raw: 'D:\\x', resolved: 'D:\\x', inside: false, dynamic: false }],
  outside: [{ raw: 'D:\\x', resolved: 'D:\\x', inside: false, dynamic: false }],
  dynamic: [],
  insideCount: 0,
};

describe('policy', () => {
  it('只读模式：写入直接拒，不打扰', () => {
    expect(decide("'x' | Set-Content 'a.txt'", 'readonly', noPaths).action).toBe('deny');
    expect(decide('Remove-Item a.txt', 'readonly', noPaths).action).toBe('deny');
  });

  it('只读模式：读操作放行', () => {
    expect(decide("Get-ChildItem 'C:\\' | Measure-Object", 'readonly', noPaths).action).toBe('run');
    expect(decide("(Get-Content 'a.json' -Raw | ConvertFrom-Json).version", 'readonly', noPaths).action).toBe('run');
  });

  it('工作区模式：区内写入直接跑，不问', () => {
    expect(decide("'a,b' | Set-Content 'C:\\work\\proj\\a.csv'", 'workspace', noPaths).action).toBe('run');
  });

  it('工作区模式：越界写入要审批', () => {
    expect(decide("Set-Content 'D:\\x' 'a'", 'workspace', outsideOne).action).toBe('ask');
  });

  it('工作区模式：高危操作即使区内也要审批', () => {
    expect(decide("Remove-Item 'C:\\work\\proj\\x' -Recurse", 'workspace', noPaths).action).toBe('ask');
  });

  it('工作区模式：含环境变量路径的写入算不出来，要审批', () => {
    const dyn: CommandAnalysis = {
      hits: [{ raw: '$env:TEMP\\a.txt', resolved: null, inside: true, dynamic: true }],
      outside: [],
      dynamic: [{ raw: '$env:TEMP\\a.txt', resolved: null, inside: true, dynamic: true }],
      insideCount: 0,
    };
    expect(decide("Set-Content \"$env:TEMP\\a.txt\" 'x'", 'workspace', dyn).action).toBe('ask');
  });

  it('allow 模式全部放行', () => {
    expect(decide('Remove-Item a.txt', 'allow', noPaths).action).toBe('run');
  });
});
