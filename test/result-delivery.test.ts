import { describe, expect, it } from 'vitest';
import { INLINE_LIMIT, PREVIEW_CHARS, planDelivery } from '../src/main/agent/result-delivery';

const FILE = '.agent-results\\tool-1.txt';

describe('planDelivery', () => {
  it('短输出直接贴回，不落盘', () => {
    const plan = planDelivery('共 42 行', { filePath: FILE });
    expect(plan.mode).toBe('inline');
    expect(plan.payload).toBe('共 42 行');
    expect(plan.fileText).toBeUndefined();
  });

  it('刚好等于上限也贴回', () => {
    const text = 'x'.repeat(INLINE_LIMIT);
    expect(planDelivery(text, { filePath: FILE }).mode).toBe('inline');
  });

  it('超过上限改成落盘，并带路径与读取命令', () => {
    const text = 'y'.repeat(INLINE_LIMIT + 1);
    const plan = planDelivery(text, { filePath: FILE });
    expect(plan.mode).toBe('file');
    expect(plan.fileText).toBe(text); // 全文要给落盘用
    expect(plan.payload).toContain('TOOL_RESULT:');
    expect(plan.payload).toContain(FILE);
    expect(plan.payload).toContain(`Get-Content ${FILE}`);
    expect(plan.payload).toContain(`共 ${text.length} 字符`);
  });

  it('预览只给前 N 字，并说明被截断', () => {
    const text = `${'a'.repeat(INLINE_LIMIT + PREVIEW_CHARS + 100)}尾巴`;
    const plan = planDelivery(text, { filePath: FILE });
    expect(plan.mode).toBe('file');
    expect(plan.payload).toContain('预览截断');
    expect(plan.payload).not.toContain('尾巴');
    expect(plan.payload.length).toBeLessThan(text.length);
  });

  it('路径里的正斜杠会换成反斜杠（PowerShell 友好）', () => {
    const plan = planDelivery('z'.repeat(INLINE_LIMIT + 5), { filePath: '.agent-results/tool-2.txt' });
    expect(plan.payload).toContain('.agent-results\\tool-2.txt');
  });
});
