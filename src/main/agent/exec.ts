/**
 * PowerShell 执行器：UTF-8 全链路、超时、错误计数、输出截断。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PS_EXE = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');

const WRAPPER = `$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$cmdFile = '<CMD>'
$outFile = '<OUT>'
$cmd = [IO.File]::ReadAllText($cmdFile, [Text.UTF8Encoding]::new($false))
$text = ''
try {
  $sb = [scriptblock]::Create($cmd)
  $text = (& $sb 2>&1 | Out-String)
} catch {
  $text = 'EXCEPTION: ' + $_.Exception.Message
}
$code = $LASTEXITCODE
if ($null -eq $code) { $code = 0 }
[IO.File]::WriteAllText($outFile, $text, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($outFile + '.code', ("{0}|{1}" -f $code, $Error.Count), [Text.UTF8Encoding]::new($false))
`;

export interface ExecResult {
  ok: boolean;
  exitCode: number;
  errCount: number;
  timedOut: boolean;
  elapsedMs: number;
  truncated: boolean;
  output: string;
}

export function runPowerShell(
  command: string,
  { timeoutMs = 60000, maxChars = 6000, cwd }: { timeoutMs?: number; maxChars?: number; cwd?: string } = {},
): Promise<ExecResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm365-exec-'));
  const cmdFile = path.join(dir, 'cmd.ps1');
  const outFile = path.join(dir, 'out.txt');
  const wrapperFile = path.join(dir, 'wrapper.ps1');

  fs.writeFileSync(cmdFile, command, 'utf8');
  fs.writeFileSync(wrapperFile, '\uFEFF' + WRAPPER.replace('<CMD>', cmdFile).replace('<OUT>', outFile), 'utf8');

  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      PS_EXE,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', wrapperFile],
      { timeout: timeoutMs, windowsHide: true, cwd, maxBuffer: 8 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        const elapsedMs = Date.now() - started;
        let output = '';
        try {
          output = fs.readFileSync(outFile, 'utf8');
        } catch {
          output = stderr || String(err?.message ?? 'no output');
        }
        let exitCode = 0;
        let errCount = 0;
        try {
          const [code, errs] = fs.readFileSync(outFile + '.code', 'utf8').trim().split('|');
          exitCode = Number(code) || 0;
          errCount = Number(errs) || 0;
        } catch {
          /* ignore */
        }
        const timedOut = !!err && (err.killed || err.signal === 'SIGTERM');
        const truncated = output.length > maxChars;
        fs.rmSync(dir, { recursive: true, force: true });
        resolve({
          ok: !err && exitCode === 0 && errCount === 0,
          exitCode,
          errCount,
          timedOut,
          elapsedMs,
          truncated,
          output: truncated ? `${output.slice(0, maxChars)}\n…（已截断，原长 ${output.length} 字符）` : output,
        });
      },
    );
  });
}

/** 回传给 Copilot 的结果块：短、有状态、有内容 */
export function formatToolResult(r: ExecResult): string {
  const flags = [r.timedOut ? '超时' : null, r.errCount ? `${r.errCount} 条错误` : null].filter(Boolean).join(', ');
  const head = r.ok ? 'TOOL_RESULT: 成功' : `TOOL_RESULT: 失败（exit=${r.exitCode}${flags ? `, ${flags}` : ''}）`;
  return `${head}\n${r.output.trim() || '(无输出)'}`;
}
