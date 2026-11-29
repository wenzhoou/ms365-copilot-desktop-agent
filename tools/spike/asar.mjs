/**
 * 极简 asar 读取器（只读，够用就好）。
 *   node tools/spike/asar.mjs list <asar> <正则>     列出匹配的条目
 *   node tools/spike/asar.mjs cat  <asar> <内部路径> 输出文件内容
 *
 * 用途：从 DeepSeek Harness 的 app.asar 里把 Web 界面的 CSS/HTML 抠出来，
 * 好让我们的工作台界面往里靠。不要拿它干别的。
 */
import fs from 'node:fs';
import process from 'node:process';

const [cmd, asarPath, arg] = process.argv.slice(2);
if (!cmd || !asarPath || !arg) {
  console.error('用法: node asar.mjs <list|cat> <app.asar> <正则|内部路径>');
  process.exit(1);
}

const fd = fs.openSync(asarPath, 'r');
/**
 * 头部布局（实测这个 asar）：
 *   [0..4)   pickle 长度 = 4
 *   [4..8)   第二个 pickle 的总长度
 *   [8..12)  同上（pickle 头）
 *   [12..16) JSON 字符串长度
 *   [16..)   JSON 正文，之后 4 字节对齐就是文件数据起点
 */
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const jsonLen = head.readUInt32LE(12);
if (jsonLen <= 0 || jsonLen > 64 * 1024 * 1024) {
  console.error(`asar 头部长度异常: ${jsonLen}`);
  process.exit(3);
}
const jsonBuf = Buffer.alloc(jsonLen);
fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
const header = JSON.parse(jsonBuf.toString('utf8'));
const dataOffset = Math.ceil((16 + jsonLen) / 4) * 4;

/** 把 asar 的树摊平成 [{ path, size, offset, unpacked }] */
function walk(node, prefix = '') {
  const out = [];
  for (const [name, value] of Object.entries(node.files ?? {})) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (value.files) out.push(...walk(value, p));
    else out.push({ path: p, size: value.size ?? 0, offset: Number(value.offset ?? 0), unpacked: !!value.unpacked });
  }
  return out;
}

const entries = walk(header);

if (cmd === 'list') {
  const re = new RegExp(arg, 'i');
  const hits = entries.filter((e) => re.test(e.path));
  for (const h of hits.slice(0, 400)) {
    console.log(`${(h.size / 1024).toFixed(1).padStart(9)} KB  ${h.unpacked ? '[unpacked] ' : ''}${h.path}`);
  }
  console.log(`\n共 ${hits.length} 个，显示 ${Math.min(hits.length, 400)} 个`);
} else {
  const hit = entries.find((e) => e.path === arg.replace(/^\/+/, ''));
  if (!hit) {
    console.error(`没找到: ${arg}`);
    process.exit(2);
  }
  if (hit.unpacked) {
    process.stdout.write(fs.readFileSync(`${asarPath}.unpacked/${hit.path}`));
  } else {
    const buf = Buffer.alloc(hit.size);
    fs.readSync(fd, buf, 0, hit.size, dataOffset + hit.offset);
    process.stdout.write(buf);
  }
}

fs.closeSync(fd);
