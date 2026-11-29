import { describe, expect, it } from 'vitest';
import { isNewReply } from '../src/main/edge/page';

/**
 * 回归：0.7.0 里「协议注入后任务当场完成」的根因。
 * waitReply 原来只看最后一条正文是否 2.5s 没变，于是模型先回一句
 * 「请给出任务。」、2.5s 稳定之后，下一轮（真正的任务）还没开始生成，
 * 就把那句话当成了本轮答案。
 */
describe('isNewReply', () => {
  it('完全没变 → 不是新回复（旧回复还在原地）', () => {
    expect(isNewReply({ count: 3, text: '请给出任务。' }, { count: 3, text: '请给出任务。' })).toBe(false);
  });

  it('多了一条 → 是新回复', () => {
    expect(isNewReply({ count: 4, text: '' }, { count: 3, text: '请给出任务。' })).toBe(true);
  });

  it('条数不变但正文变了 → 是新回复（模型把内容塞进同一条）', () => {
    expect(isNewReply({ count: 3, text: '请给出任务。现在开始。' }, { count: 3, text: '请给出任务。' })).toBe(true);
  });

  it('新消息先以空正文露头 → 也算新回复', () => {
    expect(isNewReply({ count: 4, text: '' }, { count: 3, text: '上一条' })).toBe(true);
  });

  it('正文有任何差异都算新回复（clean 只去首尾空白，不做归一化）', () => {
    expect(isNewReply({ count: 1, text: 'a b' }, { count: 1, text: 'a  b' })).toBe(true);
  });

  it('首个会话（基线为空）里出现第一条回复 → 是新回复', () => {
    expect(isNewReply({ count: 1, text: 'PowerShell\nGet-ChildItem' }, { count: 0, text: '' })).toBe(true);
  });
});
