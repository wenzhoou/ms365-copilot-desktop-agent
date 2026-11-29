import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeCommand, readConfig, resolveWorkspace, writeConfig } from '../src/main/workspace';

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

  // 回归：Copy-Item test.csv ..\ 曾经完全没被识别，导致越界复制静默执行
  it('裸的 ..\\ 逃逸（不加引号）算 outside', () => {
    const r = analyzeCommand('Copy-Item test.csv ..\\', ROOT);
    expect(r.outside.map((h) => h.raw)).toEqual(['..\\']);
    expect(r.outside[0].resolved).toBe('C:\\work');
  });

  it('裸的 .. 单独出现也算 outside', () => {
    const r = analyzeCommand('Move-Item test.csv ..', ROOT);
    expect(r.outside).toHaveLength(1);
  });

  it('多级逃逸 ..\\..\\ 抓得到', () => {
    const r = analyzeCommand('Copy-Item a.txt ..\\..\\out', ROOT);
    expect(r.outside.map((h) => h.raw)).toEqual(['..\\..\\out']);
  });

  it('-Destination=..\\ 这种写法也抓', () => {
    const r = analyzeCommand('Copy-Item -Path a.txt -Destination=..\\', ROOT);
    expect(r.outside).toHaveLength(1);
  });

  it('管道后、分号后的 .. 也能抓', () => {
    expect(analyzeCommand('Copy-Item a.txt ..\\; Write-Output ok', ROOT).outside).toHaveLength(1);
    expect(analyzeCommand('x | Copy-Item -Destination ..\\', ROOT).outside).toHaveLength(1);
  });

  it('范围表达式 1..5 不会被当成路径', () => {
    const r = analyzeCommand('1..5 | ForEach-Object { $_ }', ROOT);
    expect(r.hits).toHaveLength(0);
  });

  it('工作区内的相对路径不当作逃逸', () => {
    const r = analyzeCommand('Copy-Item test.csv out\\test.csv', ROOT);
    expect(r.hits).toHaveLength(0);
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

describe('配置读写', () => {
  it('插件卡片开关能存能读', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'm365-cfg-'));
    try {
      expect(readConfig(home).pluginCards).toBeUndefined();
      writeConfig(home, { pluginCards: { 'step-summary': false } });
      expect(readConfig(home).pluginCards).toEqual({ 'step-summary': false });
      writeConfig(home, { pluginCards: { 'step-summary': true } });
      expect(readConfig(home).pluginCards).toEqual({ 'step-summary': true });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
