import { describe, expect, it } from 'vitest';
import { analyzeCommand, resolveWorkspace } from '../src/main/workspace';

const ROOT = 'C:\\work\\proj';

describe('analyzeCommand', () => {
  it('工作区内的绝对路径算 inside', () => {
    const r = analyzeCommand(`Get-ChildItem 'C:\\work\\proj\\src'`, ROOT);
    expect(r.outside).toHaveLength(0);
    expect(r.insideCount).toBe(1);
  });

  it('工作区外的绝对路径算 outside', () => {
    const r = analyzeCommand(`Get-Content 'C:\\Windows\\win.ini'`, ROOT);
    expect(r.outside.map((h) => h.raw)).toEqual(['C:\\Windows\\win.ini']);
  });

  it('大小写不敏感', () => {
    const r = analyzeCommand(`Get-ChildItem 'c:\\WORK\\PROJ\\a'`, ROOT);
    expect(r.outside).toHaveLength(0);
  });

  it('../ 逃逸算 outside', () => {
    const r = analyzeCommand(`Get-ChildItem '..\\other'`, ROOT);
    expect(r.outside).toHaveLength(1);
  });

  it('裸的绝对路径（不加引号）也能抓到', () => {
    const r = analyzeCommand(`Copy-Item C:\\work\\proj\\a.txt D:\\backup\\a.txt`, ROOT);
    expect(r.outside.map((h) => h.raw)).toContain('D:\\backup\\a.txt');
  });

  it('含环境变量的标为 dynamic，不当作越界', () => {
    const r = analyzeCommand(`Get-Content "$env:TEMP\\x.log"`, ROOT);
    expect(r.dynamic).toHaveLength(1);
    expect(r.outside).toHaveLength(0);
  });

  it('普通字符串不会被误判为路径', () => {
    const r = analyzeCommand(`Write-Output 'hello world'`, ROOT);
    expect(r.hits).toHaveLength(0);
  });

  it('同一路径重复出现只记一次', () => {
    const r = analyzeCommand(`Get-Item 'C:\\work\\proj\\a'; Get-Item 'C:\\work\\proj\\a'`, ROOT);
    expect(r.hits).toHaveLength(1);
  });

  it('工作区根本身算 inside', () => {
    const r = analyzeCommand(`Get-ChildItem 'C:\\work\\proj'`, ROOT);
    expect(r.outside).toHaveLength(0);
  });
});

describe('resolveWorkspace', () => {
  it('命令行参数优先', () => {
    const ws = resolveWorkspace(['--workspace=C:\\'], 'C:\\tmp\\dataHome', 'C:\\');
    expect(ws.source).toBe('arg');
    expect(ws.root).toBe('C:\\');
  });
});
