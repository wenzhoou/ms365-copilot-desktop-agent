/**
 * 工作区（workspace）：Agent 允许活动的目录根。
 *
 * 设计取舍：这一版只做「逻辑边界」——命令以 workspace 为 cwd 运行，
 * 执行前把命令里的绝对路径抽出来做越界标注，**只提示不拦截**。
 * 真正的物理隔离（低完整性令牌 / AppContainer）留到后面，先让越界这件事可见。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Workspace {
  root: string;
  source: 'arg' | 'config' | 'default';
}

export interface Config {
  workspace?: string;
  /** 插件名 → 是否显示它的自定义卡片（缺省 = 显示） */
  pluginCards?: Record<string, boolean>;
}

export function configPath(dataHome: string): string {
  return path.join(dataHome, 'config.json');
}

export function readConfig(dataHome: string): Config {
  try {
    return JSON.parse(fs.readFileSync(configPath(dataHome), 'utf8')) as Config;
  } catch {
    return {};
  }
}

export function writeConfig(dataHome: string, patch: Partial<Config>): void {
  const next = { ...readConfig(dataHome), ...patch };
  fs.mkdirSync(dataHome, { recursive: true });
  fs.writeFileSync(configPath(dataHome), JSON.stringify(next, null, 2), 'utf8');
}

/** 解析顺序：命令行参数 → 配置文件 → 默认（文档目录） */
export function resolveWorkspace(argv: string[], dataHome: string, fallback: string): Workspace {
  const fromArg = argv.find((a) => a.startsWith('--workspace='))?.slice('--workspace='.length);
  if (fromArg && fs.existsSync(fromArg)) return { root: path.resolve(fromArg), source: 'arg' };

  const saved = readConfig(dataHome).workspace;
  if (saved && fs.existsSync(saved)) return { root: path.resolve(saved), source: 'config' };

  const dir = fs.existsSync(fallback) ? fallback : dataHome;
  return { root: path.resolve(dir), source: 'default' };
}

export function ensureWorkspace(dir: string): string {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

// ---------------------------------------------------------------- 路径分析

export interface PathHit {
  raw: string;
  resolved: string | null;
  inside: boolean;
  /** dynamic = 含 %VAR% / $env: 之类，静态算不出来 */
  dynamic: boolean;
}

export interface CommandAnalysis {
  hits: PathHit[];
  /** 落在工作区外的绝对路径 */
  outside: PathHit[];
  /** 算不出来的（环境变量、变量拼接） */
  dynamic: PathHit[];
  insideCount: number;
}

const ABS_WIN = /^[a-zA-Z]:[\\/]/;
const UNC = /^\\\\[^\\]+\\/;
/** 上级目录逃逸：..\x、../x、单独的 .. 也算 */
const REL_ESCAPE = /^\.\.(?:[\\/]|$)/;
const HAS_ENV = /%[A-Za-z_][A-Za-z0-9_]*%|\$env:/i;
/**
 * 运行时才算得出来的路径。只列「很可能跑出工作区」的写法：
 *   Split-Path … -Parent（上一级）、[IO.Path]::、GetFullPath、$HOME。
 * 不列 $PWD / Join-Path $PWD —— 每条命令的 cwd 就是工作区，这两个天然在区内。
 */
const DYNAMIC_EXPR =
  /Split-Path\b(?=[^\n]*(?:-Parent|\\\.\.))|\[(?:System\.)?IO\.Path\]|GetFullPath(?:Name)?|\$HOME(?![\w])/i;

/**
 * 裸的 .. 逃逸（不加引号）。
 * 前面必须是「分隔符」，否则会把 1..5、$a..$b 这类范围表达式当成路径。
 */
const BARE_ESCAPE =
  /(?:^|[\s'"|;(,=])((?:\.\.[\\/])+(?:[^\s'"|;)]*)?|\.\.)(?=$|[\s'"|;),])/g;

/** 粗筛：只有绝对路径和 ..\ 逃逸才值得关心，相对路径在 workspace 里天然安全 */
function looksLikePath(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  return ABS_WIN.test(v) || UNC.test(v) || REL_ESCAPE.test(v) || HAS_ENV.test(v);
}

function normalizeInside(root: string, abs: string): boolean {
  const sep = path.sep;
  const a = path.resolve(abs).toLowerCase().replace(/[\\/]+$/, '');
  const r = path.resolve(root).toLowerCase().replace(/[\\/]+$/, '');
  return a === r || a.startsWith(r + sep);
}

/**
 * 从命令里抽路径。
 * 只认三种：绝对路径（C:\… / \\server\…）、..\ 逃逸、含环境变量的路径。
 * 不追求的：变量拼接、字符串拼接、运行时构造——那些直接标 dynamic。
 */
export function analyzeCommand(command: string, root: string): CommandAnalysis {
  const hits: PathHit[] = [];
  const seen = new Set<string>();

  const push = (raw: string): void => {
    const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
    if (!cleaned || !looksLikePath(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);

    if (HAS_ENV.test(cleaned)) {
      hits.push({ raw: cleaned, resolved: null, inside: true, dynamic: true });
      return;
    }
    const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(root, cleaned);
    hits.push({ raw: cleaned, resolved: abs, inside: normalizeInside(root, abs), dynamic: false });
  };

  // 1) 引号里的（单/双引号）
  for (const m of command.matchAll(/'([^']{2,})'|"([^"]{2,})"/g)) {
    push(m[1] ?? m[2] ?? '');
  }
  // 2) 裸的绝对路径（不在引号里）
  const withoutQuoted = command.replace(/'[^']*'|"[^"]*"/g, ' ');
  for (const m of withoutQuoted.matchAll(/[a-zA-Z]:\\[^\s'"|;)]+/g)) {
    push(m[0]);
  }
  // 3) 裸的 .. 逃逸：Copy-Item test.csv ..\  这种不加引号的写法
  for (const m of withoutQuoted.matchAll(BARE_ESCAPE)) {
    push(m[1]);
  }
  // 4) 运行时算出来的路径（Split-Path -Parent / $HOME …），静态看不出来
  if (DYNAMIC_EXPR.test(command) && !hits.some((h) => h.dynamic)) {
    hits.push({
      raw: '（运行时计算的路径：Split-Path -Parent / $HOME 等）',
      resolved: null,
      inside: true,
      dynamic: true,
    });
  }

  const outside = hits.filter((h) => !h.inside);
  const dynamic = hits.filter((h) => h.dynamic);
  return { hits, outside, dynamic, insideCount: hits.length - outside.length - dynamic.length };
}
