import { describe, expect, it } from 'vitest';
import { extractProposal, clean } from '../src/main/edge/page';
import { checkCommand } from '../src/main/agent/policy';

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

describe('policy', () => {
  it('只读模式拦截写操作', () => {
    expect(checkCommand("'x' | Set-Content 'a.txt'", 'readonly').allowed).toBe(false);
    expect(checkCommand('Remove-Item a.txt', 'readonly').allowed).toBe(false);
    expect(checkCommand('Start-Process notepad', 'readonly').allowed).toBe(false);
  });

  it('只读模式放行读取操作', () => {
    expect(checkCommand("Get-ChildItem 'C:\\' | Measure-Object", 'readonly').allowed).toBe(true);
    expect(checkCommand("(Get-Content 'a.json' -Raw | ConvertFrom-Json).version", 'readonly').allowed).toBe(true);
  });

  it('allow 模式全部放行', () => {
    expect(checkCommand('Remove-Item a.txt', 'allow').allowed).toBe(true);
  });
});
