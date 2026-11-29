/**
 * TOOL_RESULT 的分发策略：短的直接贴回，长的写文件让模型自己读。
 *
 * 为什么不是一律粘贴：EAgent 的作者观察到「一次性往输入框粘贴大量文本」
 * 容易被网页端风控盯上（他把阈值设在 ~1k 字符，并改成文件上传）。
 * 我们取 1500 字符：绝大多数命令输出（行数、路径、错误摘要）仍然一眼能看完，
 * 只有真正的长输出才落盘，既降低粘贴风险，也省上下文。
 */
export const INLINE_LIMIT = 1500;
export const PREVIEW_CHARS = 400;

export interface DeliveryPlan {
  mode: 'inline' | 'file';
  /** 实际发给模型的那段文本 */
  payload: string;
  /** mode=file 时要落盘的完整内容 */
  fileText?: string;
}

export interface DeliveryOptions {
  /** 超过这个字符数就落盘 */
  limit?: number;
  /** 落盘时给模型看的预览长度 */
  preview?: number;
  /** 落盘后的相对路径（相对工作区），只用于提示文案 */
  filePath: string;
}

function head(text: string, n: number): string {
  if (text.length <= n) return text;
  return `${text.slice(0, n)}\n…（预览截断，共 ${text.length} 字符）`;
}

export function planDelivery(text: string, opts: DeliveryOptions): DeliveryPlan {
  const limit = opts.limit ?? INLINE_LIMIT;
  const previewLen = opts.preview ?? PREVIEW_CHARS;

  if (text.length <= limit) return { mode: 'inline', payload: text };

  const filePath = opts.filePath.replace(/\//g, '\\');
  const payload = [
    `TOOL_RESULT: 输出较长（共 ${text.length} 字符），已写入文件 ${filePath}（UTF-8 带 BOM）。`,
    `下面只是前 ${previewLen} 字预览，需要更多内容请自己用命令读取，例如：`,
    `Get-Content ${filePath} -Encoding UTF8 -TotalCount 50`,
    '',
    head(text, previewLen),
  ].join('\n');

  return { mode: 'file', payload, fileText: text };
}
