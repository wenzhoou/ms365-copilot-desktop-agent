import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveTitle, SessionStore } from '../src/main/sessions';

const dirs: string[] = [];

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm365-session-'));
  dirs.push(dir);
  return path.join(dir, 'sessions.json');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('deriveTitle', () => {
  it('取第一行并截断', () => {
    const long = '统计这个目录下所有文件的行数，然后按扩展名分组汇总一下哪个占的空间最多';
    expect(long.length).toBeGreaterThan(24);
    expect(deriveTitle(long)).toContain('…');
    expect(deriveTitle('第一行\n第二行')).toBe('第一行');
  });

  it('空任务给个兜底名', () => {
    expect(deriveTitle('   ')).toBe('未命名会话');
  });
});

describe('SessionStore', () => {
  it('空库也会造一个当前会话', () => {
    const store = new SessionStore(tmpFile());
    expect(store.current().title).toBe('新会话');
    expect(store.list()).toHaveLength(1);
  });

  it('任务自动起标题，结论写到最后一条', () => {
    const store = new SessionStore(tmpFile());
    const s1 = store.addTask('把 test.csv 复制一份');
    expect(s1.title).toBe('把 test.csv 复制一份');
    expect(s1.tasks).toHaveLength(1);

    store.addTask('统计行数');
    const updated = store.setAnswer('共 128 行');
    expect(updated?.tasks).toHaveLength(2);
    expect(updated?.tasks[0].answer).toBeUndefined();
    expect(updated?.tasks[1].answer).toBe('共 128 行');
  });

  it('开新会话保留旧会话，新会话独立', () => {
    const store = new SessionStore(tmpFile());
    const first = store.addTask('第一个会话的任务');
    const fresh = store.startNew();
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.tasks).toHaveLength(0);
    expect(store.list()).toHaveLength(2);
    expect(store.current().id).toBe(fresh.id);

    store.addTask('新会话的任务');
    expect(store.get(first.id)?.tasks).toHaveLength(1);
    expect(store.get(fresh.id)?.tasks).toHaveLength(1);
  });

  it('重新打开同一个文件能读回来', () => {
    const file = tmpFile();
    const a = new SessionStore(file);
    a.addTask('落盘测试');
    a.setAnswer('写完了');

    const b = new SessionStore(file);
    const list = b.list();
    expect(list).toHaveLength(1);
    expect(list[0].tasks[0]).toMatchObject({ task: '落盘测试', answer: '写完了' });
  });

  it('最近更新的会话排在前面', () => {
    const store = new SessionStore(tmpFile());
    const first = store.addTask('老会话');
    const fresh = store.startNew();
    store.addTask('新会话');
    // 刚新建并写入的会话更新更晚
    expect(store.list()[0].id).toBe(fresh.id);
    expect(store.list().map((s) => s.id)).toContain(first.id);
  });

  it('协议注入状态跟着会话走，重启后不再重复注入', () => {
    const file = tmpFile();
    const a = new SessionStore(file);
    expect(a.current().protocolInjected).toBeFalsy();
    a.addTask('第一个任务');
    a.markProtocol();
    expect(a.current().protocolInjected).toBe(true);

    const b = new SessionStore(file);
    expect(b.current().protocolInjected).toBe(true);
    // 新会话是新的 Copilot 对话，得重新注入
    const fresh = b.startNew();
    expect(fresh.protocolInjected).toBeFalsy();
    expect(b.get(a.current().id)?.protocolInjected).toBe(true);
  });
});
