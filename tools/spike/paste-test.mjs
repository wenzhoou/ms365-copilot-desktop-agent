#!/usr/bin/env node
/**
 * 验证「剪贴板 + Ctrl+V」能否把多行中日文路径原样贴进 Copilot 输入框。
 * 剪贴板内容由外部（PowerShell Set-Clipboard）提前设置。
 *
 * 用法：node tools/spike/paste-test.mjs --data-dir=... --expect=期望文本文件
 */
import fs from 'node:fs';
import { attach, clean } from './page.mjs';
import { evaluate, sleep } from './cdp.mjs';

const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const dataDir = arg('data-dir');
const expectFile = arg('expect');
const expected = fs.readFileSync(expectFile, 'utf8');

const norm = (s) => clean(s).replace(/\s+/g, ' ').trim();

const { client, page } = await attach(dataDir);
console.log('页面:', page.title);

const composer = `(document.querySelector('#m365-chat-editor-target-element'))`;
const clear = `(() => { const el = ${composer}; el.focus();
  const s = window.getSelection(); const r = document.createRange();
  r.selectNodeContents(el); s.removeAllRanges(); s.addRange(r); document.execCommand('delete'); })()`;

await evaluate(client, `${composer}.focus()`);
await evaluate(client, clear);
await sleep(200);

await client.send('Input.dispatchKeyEvent', {
  type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2,
});
await client.send('Input.dispatchKeyEvent', {
  type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2,
});
await sleep(700);

const actual = await evaluate(client, `${composer}.innerText`);
const ok = norm(actual) === norm(expected);

console.log(JSON.stringify({
  ok,
  expectedLen: norm(expected).length,
  actualLen: norm(actual).length,
  expectedLines: norm(expected).split(/\n|\s{2,}/).length,
}, null, 2));
console.log('--- 实际粘贴结果 ---');
console.log(actual);

await evaluate(client, clear);
client.close();
