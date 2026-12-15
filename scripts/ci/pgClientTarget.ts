/**
 * r71 / S52-C1：PG 客户端「连接目标身份」守卫 —— 缺 user 一律显式报错，禁止靠默认值补全
 *
 * 背景（r70 → r71 取证）：`C:\postgres\data2\startup-r7x.log` 里反复出现
 * `致命错误:  角色 "lenovo" 不存在`（lenovo 是本机 OS 用户名）。复现证明它由
 * **没给 `-U`、连接串里也没有 userinfo** 的 libpq 客户端产生：libpq 回落 OS 用户名，
 * PG 侧按 "lenovo" 这个不存在的角色拒绝连接。
 *
 * 最要命的一点：`pg_isready -h 127.0.0.1 -p 5433`（不带 `-U`）在这种拒绝之后**仍然**打印
 * `accepting connections` 且退出码 0 —— 该探测只证明「TCP 通」，不证明「身份可用」。
 * 这与 `pool.ts` 曾经 `PGDATABASE ?? 'jlmedaios'` 猜库名是同一类病：**靠默认值补全缺失配置**。
 *
 * 本模块把这类病变成可机检的不变式：
 *  1) `parseConnTarget()` 解析连接目标（URI 与 keyword 两种形态），只取身份/位置，**不保留口令**；
 *  2) `resolveExplicitUser()` 依次认显式 `--user`、连接串 userinfo、非空 `PGUSER`，
 *     三者都没有就抛 `PgClientTargetError`（`missing=['user']`），文案点名缺哪一项与后果，
 *     **绝不回显连接串原文/口令**；
 *  3) `assertProbeArgs()` 对 `psql` / `pg_isready` / `pg_dump` 等命令行做同样判定；
 *  4) `findProbeViolations()` 把「文档/脚本里怎么写的命令」也扫进来 —— 运维手册里一条
 *     不带 `-U` 的示例命令，就是下一次事故的模板。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 判定码闭集（新增码必须同步改本数组与用例） */
export const PG_TARGET_ERROR_CODES = [
  'PG_TARGET_USER_MISSING',
  'PG_TARGET_USER_EMPTY',
  'PG_TARGET_UNPARSABLE',
] as const;

export type PgTargetErrorCode = (typeof PG_TARGET_ERROR_CODES)[number];

/** 需要显式身份才能连库的客户端工具（`postgres` 服务端本体不在列：它不认证自己） */
export const PG_CLIENT_TOOLS = [
  'psql',
  'pg_isready',
  'pg_dump',
  'pg_dumpall',
  'pg_restore',
  'createdb',
  'dropdb',
  'vacuumdb',
  'reindexdb',
  'clusterdb',
  'pgbench',
  'pg_basebackup',
  'pg_amcheck',
  'pg_recvlogical',
] as const;

export type PgClientTool = (typeof PG_CLIENT_TOOLS)[number];

/** 连接目标：只保留身份与位置，**不含口令**（口令不进任何返回值、错误、日志） */
export interface PgClientTarget {
  user: string | null;
  host: string | null;
  port: number | null;
  database: string | null;
  /** `postgres` / `postgresql` / `null`（keyword 形态） */
  scheme: string | null;
}

export class PgClientTargetError extends Error {
  readonly code: PgTargetErrorCode;
  /** 缺失项清单（如 `['user']`）；只说字段名，不贴连接串 */
  readonly missing: readonly string[];

  constructor(code: PgTargetErrorCode, missing: readonly string[], message: string) {
    super(message);
    this.name = 'PgClientTargetError';
    this.code = code;
    this.missing = missing;
  }
}

/**
 * 缺 user 的统一文案：点名缺哪一项 + 说清后果 + 给修法，
 * **不出现**连接串原文与任何凭据。
 */
export function missingUserMessage(kind: 'missing' | 'empty'): string {
  const head =
    kind === 'empty'
      ? '[pg-client-target] 连接目标的 user 为空白（等价于未提供）'
      : '[pg-client-target] 连接目标缺少 user';
  return [
    `${head}（缺失项：user）。`,
    'libpq / node-postgres 在这种情况下会回落 OS 用户名（本机即 "lenovo"），',
    'PG 侧表现为 `致命错误: 角色 "lenovo" 不存在`；而 `pg_isready` 在这种拒绝之后',
    '**仍会**回 `accepting connections` —— 探测"通"不等于身份可用。',
    '修法：显式给 `-U <账号>` / `--username=<账号>`、连接串写成 `postgres://<账号>@host[:port]/<库>`，',
    '或设置非空 `PGUSER`。本条不打印连接串内容。',
  ].join('');
}

function failMissing(kind: 'missing' | 'empty'): never {
  throw new PgClientTargetError(
    kind === 'empty' ? 'PG_TARGET_USER_EMPTY' : 'PG_TARGET_USER_MISSING',
    ['user'],
    missingUserMessage(kind),
  );
}

const URI_HEAD = /^(postgres(?:ql)?):\/\//iu;

/** 从 authority 段（已去掉 query/fragment）拆出 user / host / port */
function splitAuthority(authority: string): Pick<PgClientTarget, 'user' | 'host' | 'port'> {
  let user: string | null = null;
  let hostPart = authority;
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    const cred = authority.slice(0, at);
    // userinfo 里出现 ':' 说明还带了口令 —— 只取 ':' 之前的部分，口令一律不保留
    user = cred.includes(':') ? cred.slice(0, cred.indexOf(':')) : cred;
    hostPart = authority.slice(at + 1);
  }
  let host: string | null = hostPart === '' ? null : hostPart;
  let port: number | null = null;
  if (host) {
    const colon = host.lastIndexOf(':');
    if (colon > 0) {
      const tail = host.slice(colon + 1);
      if (/^\d+$/u.test(tail)) {
        port = Number(tail);
        host = host.slice(0, colon);
      }
    }
  }
  return { user, host, port };
}

/**
 * 解析连接目标。`null` / 空白入参视为「没有目标」（返回全 null，不抛）；
 * 有内容但形态非法（`://` 前面不是 postgres 系 scheme、keyword 形态里出现无法配对的引号）抛 `PG_TARGET_UNPARSABLE`。
 */
export function parseConnTarget(raw: string | null | undefined): PgClientTarget {
  const empty: PgClientTarget = { user: null, host: null, port: null, database: null, scheme: null };
  const text = (raw ?? '').trim();
  if (text === '') return empty;

  const uriHead = URI_HEAD.exec(text);
  if (uriHead) {
    const scheme = uriHead[1].toLowerCase();
    let rest = text.slice(uriHead[0].length);
    const hash = rest.indexOf('#');
    if (hash >= 0) rest = rest.slice(0, hash);
    const q = rest.indexOf('?');
    let query = '';
    if (q >= 0) {
      query = rest.slice(q + 1);
      rest = rest.slice(0, q);
    }
    const slash = rest.indexOf('/');
    const authority = slash >= 0 ? rest.slice(0, slash) : rest;
    const database = slash >= 0 ? rest.slice(slash + 1) : null;
    const parts = splitAuthority(authority);
    // URI 形态的 query 里也可以带 user=（少见但合法），不覆盖 userinfo 的优先级
    let user = parts.user;
    if (user === null && query !== '') {
      for (const pair of query.split('&')) {
        const [k, v] = pair.split('=');
        if (decodeURIComponent(k ?? '').toLowerCase() === 'user' && v) user = decodeURIComponent(v);
      }
    }
    return {
      user: user === null || user === '' ? null : user,
      host: parts.host,
      port: parts.port,
      database: database === null || database === '' ? null : database,
      scheme,
    };
  }

  if (text.includes('://')) {
    throw new PgClientTargetError(
      'PG_TARGET_UNPARSABLE',
      ['scheme'],
      '[pg-client-target] 连接串 scheme 不在 postgres 系列（只认 postgres:// / postgresql://）；本条不打印连接串内容。',
    );
  }

  // keyword 形态：`host=... port=... user=... dbname=...` 或 `user 'x'`
  const tokens: string[] = [];
  const tokenRe = /(?:[^\s=']+(?:=(?:'(?:[^']*)'|"[^"]*"|[^\s']*))?)/gu;
  for (const m of text.matchAll(tokenRe)) tokens.push(m[0]);
  const fields = new Map<string, string>();
  for (const token of tokens) {
    const eq = token.indexOf('=');
    if (eq < 0) continue;
    const key = token.slice(0, eq).toLowerCase();
    let value = token.slice(eq + 1);
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    fields.set(key, value);
  }
  if (fields.size === 0) {
    throw new PgClientTargetError(
      'PG_TARGET_UNPARSABLE',
      ['key=value'],
      '[pg-client-target] 连接目标既不是 postgres URI，也解析不出 keyword=value 形态；本条不打印连接串内容。',
    );
  }
  const user = fields.get('user') ?? fields.get('username') ?? null;
  const host = fields.get('host') ?? fields.get('hostaddr') ?? null;
  const portRaw = fields.get('port');
  const database = fields.get('dbname') ?? fields.get('database') ?? null;
  return {
    user: user === null || user === '' ? null : user,
    host,
    port: portRaw !== undefined && /^\d+$/u.test(portRaw) ? Number(portRaw) : null,
    database: database === null || database === '' ? null : database,
    scheme: null,
  };
}

export interface ResolveUserInput {
  /** 连接串（URI 或 keyword 形态）；不传视为没给 */
  conninfo?: string | null;
  /** 显式账号（CLI `--user` / 调用方传入）；优先级最高 */
  username?: string | null;
  /** 环境变量来源；只读 `PGUSER`，空白视为未提供 */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * 取「显式身份」：显式 username → 连接串 userinfo → 非空 `PGUSER`，三者皆无即 fail-closed。
 * 返回值只含账号名（不含口令、不含连接串）。
 */
export function resolveExplicitUser(input: ResolveUserInput = {}): string {
  const explicit = (input.username ?? '').trim();
  if (explicit !== '') return explicit;

  const target = parseConnTarget(input.conninfo);
  if (target.user !== null) return target.user;

  const envUser = (input.env?.PGUSER ?? '').trim();
  if (envUser !== '') return envUser;

  // 区分「给了连接串但里面没有 user」与「给了空的 user 字段」
  const raw = (input.conninfo ?? '').trim();
  const emptyUserField = /(?:^|\s)(?:user|username)=(?:''|"")?(?:\s|$)/iu.test(raw);
  failMissing(emptyUserField ? 'empty' : 'missing');
}

/** 命令行参数里是否带了显式身份（`-U x` / `--username=x` / 含 userinfo 的连接串 / `user=x`） */
export function hasExplicitUserInArgs(args: readonly string[]): boolean {
  // 先对"整串"做一次正则判定：命令行里带引号时逐 token 分词会把 `-U 账号` 吞进同一个 token，
  // 直接按文本形态认更稳（三种合法形态：`-U x` / `--username=x` / 含 userinfo 的连接串 / `user=x`）。
  const joined = args.join(' ');
  if (/(?:^|[\s"'=(])-U\s+[^\s'"]+/u.test(joined)) return true;
  if (/--username(?:=|\s+)[^\s'"]+/u.test(joined)) return true;
  if (/(?:postgres(?:ql)?:\/\/)(?:[^@\s'"]*@)/u.test(joined)) return true;
  if (/(?:^|[\s"'=])(?:user|username)+=[^\s'"]+/u.test(joined)) return true;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-U' || arg === '--username') {
      const next = args[i + 1];
      if (next !== undefined && next.trim() !== '' && !next.startsWith('-')) return true;
      continue;
    }
    if (arg.startsWith('--username=')) {
      if (arg.slice('--username='.length).trim() !== '') return true;
      continue;
    }
    if (arg.startsWith('-U') && arg.length > 2) {
      if (arg.slice(2).trim() !== '') return true;
      continue;
    }
    if (URI_HEAD.test(arg)) {
      if (parseConnTarget(arg).user !== null) return true;
      continue;
    }
    if (/^(?:user|username)=/iu.test(arg) && arg.split('=')[1]?.trim()) return true;
  }
  return false;
}

/** 客户端命令行守卫：没有显式身份就抛错（文案不打印参数原文） */
export function assertProbeArgs(
  tool: PgClientTool | string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (hasExplicitUserInArgs(args)) return;
  const envUser = (env.PGUSER ?? '').trim();
  if (envUser !== '') return;
  const label = String(tool);
  throw new PgClientTargetError(
    'PG_TARGET_USER_MISSING',
    ['user'],
    `${missingUserMessage('missing')}（工具：${label}；参数里既无 -U/--username、也无含 userinfo 的连接串，且 PGUSER 为空）`,
  );
}

export interface ProbeViolation {
  /** 仓库内相对路径（分隔符统一成 `/`） */
  file: string;
  /** 1 起行号 */
  line: number;
  /** 命中的行原文（截断 160 字符，便于定位；不含连接串口令——口令本就在源码里） */
  text: string;
  reason: string;
}

const PROBE_TOKEN_RE = new RegExp(`\\b(?:${PG_CLIENT_TOOLS.join('|')})(?:\\.exe)?\\b`, 'iu');
/** 像「真的命令行」的特征：同一行里出现至少一个客户端 flag */
const LOOKS_LIKE_COMMAND_RE = /(?:^|\s)(?:-h|-p|-d|-U|--[a-z-]+)/u;

/**
 * 显式 OS 身份前缀：`sudo -u <账号> <工具>` 已经用 OS 级身份指定了账号，
 * libpq 在这种调用下取的是 sudo 目标用户而不是当前 OS 用户，因此不算"靠默认补全"。
 * 只认这一种写法（`--user=root` 之类不算：它指定的是 sudo 的目标权限，不是库账号语义）。
 */
const EXPLICIT_OS_IDENT_RE = /sudo\s+-u\s+[^\s'"]+/u;

function tokenizeArgs(rest: string): string[] {  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  for (const m of rest.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}

function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('--') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('"""')
  );
}

/**
 * 扫一段文本里「客户端工具 + 参数」的写法：只看像命令的行（同行有 `-h/-p/-d/-U/--x` 才算），
 * 纯散文里提到 `pg_isready` 不算。命中且没有显式身份 → 记一条 violation。
 */
export function findProbeViolationsInText(text: string, relPath: string): ProbeViolation[] {
  const violations: ProbeViolation[] = [];
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed === '' || isCommentLine(trimmed)) continue;
    const token = PROBE_TOKEN_RE.exec(trimmed);
    if (!token) continue;
    // `sudo -u <账号>` 已是显式 OS 身份，不算靠默认补全
    if (EXPLICIT_OS_IDENT_RE.test(trimmed)) continue;
    const rest = trimmed.slice((token.index ?? 0) + token[0].length);
    if (!LOOKS_LIKE_COMMAND_RE.test(` ${rest}`)) continue;
    const args = tokenizeArgs(rest);
    if (hasExplicitUserInArgs(args)) continue;
    violations.push({
      file: relPath,
      line: i + 1,
      text: trimmed.length > 160 ? `${trimmed.slice(0, 160)}…` : trimmed,
      reason: '客户端命令未带显式 -U/--username，也没有含 userinfo 的连接串：libpq 会回落 OS 用户名',
    });
  }
  return violations;
}

export interface ScanRoot {
  /** 扫描起点（绝对路径） */
  abs: string;
  /** 报告里用的标签前缀（如 `docs/ops`） */
  label: string;
}

const DEFAULT_SCAN_EXT = /\.(?:md|ps1|ts|mjs|cjs|js|sh|sql|yml|yaml)$/u;
const DEFAULT_SKIP_DIR = /^(?:node_modules|\.venv|venv|dist|build|target|__pycache__|\.git|web)$/u;

/** 目录递归收集（跳过依赖/构建目录） */
export function walkFiles(
  absDir: string,
  ext: RegExp = DEFAULT_SCAN_EXT,
  skipDir: RegExp = DEFAULT_SKIP_DIR,
): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(absDir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (skipDir.test(name)) continue;
    const full = join(absDir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...walkFiles(full, ext, skipDir));
    else if (ext.test(name)) out.push(full);
  }
  return out;
}

/**
 * CLI：`bun run scripts/ci/pgClientTarget.ts --root=docs/ops:docs/ops --root=scripts:scripts [--json=<path>]`
 *
 * 逐根打印"文件数 + 违规条数"，有违规则 exit=1；`--json` 落一份结构化结果（供简报引用）。
 * 注意：本 CLI 只读文件、不连库。
 */
/** 扫面自身的反例夹具：必须是"数据而非可执行命令"，逐条写明理由；CLI 只在本清单内放过 */
export const PROBE_SCAN_EXEMPTIONS: { prefix: string; reason: string }[] = [
  {
    prefix: 'tests/unit/pgClientTarget.test.ts',
    reason: '该用例刻意保留"缺 -U"的命令字符串作为反例夹具（被扫到才证明扫描有效），不是可执行命令',
  },
];
function runCli(argv: readonly string[]): number {
  const roots: ScanRoot[] = [];
  let jsonPath: string | null = null;
  let gateMode = false;
  let repoRoot = process.cwd();
  for (const arg of argv) {
    if (arg === '--gate') {
      gateMode = true;
    } else if (arg.startsWith('--repo=')) {
      repoRoot = arg.slice('--repo='.length);
    } else if (arg.startsWith('--root=')) {
      const spec = arg.slice('--root='.length);
      const colon = spec.indexOf(':');
      if (colon <= 0) {
        console.error(`[pg-client-target] --root 需要 <label>:<absPath>，收到：${spec}`);
        return 2;
      }
      roots.push({ label: spec.slice(0, colon), abs: spec.slice(colon + 1) });
    } else if (arg.startsWith('--json=')) {
      jsonPath = arg.slice('--json='.length);
    }
  }

  // 第 15 条门禁口径（r72）：五个目录 + 防伪绿下限，语义见 evaluateGateScan
  if (gateMode) {
    const result = evaluateGateScan(repoRoot);
    for (const p of result.problems) console.log(`[pg-client-target] GATE-PROBLEM ${p}`);
    for (const v of result.violations) {
      console.log(`[pg-client-target] VIOLATION ${v.file}:${v.line} ${v.reason}\n    ${v.text}`);
    }
    console.log(
      `[pg-client-target] gate 扫描：根=${result.roots.map((r) => r.label).join(',')} 文件=${result.filesScanned} 违规=${result.violations.length} 反例夹具豁免=${result.exemptedFixtures.length} 结论=${result.ok ? 'PASS' : 'FAIL'}`,
    );
    if (jsonPath) {
      const { writeFileSync } = require('node:fs') as typeof import('node:fs');
      writeFileSync(
        jsonPath,
        `${JSON.stringify({ generatedAt: new Date().toISOString(), mode: 'gate', repoRoot, ...result }, null, 2)}\n`,
        'utf8',
      );
    }
    return result.ok ? 0 : 1;
  }

  if (roots.length === 0) {
    console.error('[pg-client-target] 至少给一个 --root=<label>:<absPath>，或直接用 --gate');
    return 2;
  }
  const result = scanProbeFiles(roots);
  // 反例夹具豁免：只认登记过且理由够长的前缀；其余一律违规
  const exempted = result.violations.filter((v) => PROBE_SCAN_EXEMPTIONS.some((e) => v.file.startsWith(e.prefix)));
  const violations = result.violations.filter((v) => !exempted.some((e) => e.file === v.file && e.line === v.line));
  for (const v of violations) {
    console.log(`[pg-client-target] VIOLATION ${v.file}:${v.line} ${v.reason}\n    ${v.text}`);
  }
  console.log(
    `[pg-client-target] 文件=${result.filesScanned} 违规=${violations.length} 反例夹具豁免=${exempted.length} 根=${roots.map((r) => r.label).join(',')}`,
  );
  if (jsonPath) {
    const payload = {
      generatedAt: new Date().toISOString(),
      roots: roots.map((r) => r.label),
      filesScanned: result.filesScanned,
      violations,
      exemptedFixtures: exempted,
      exemptionPolicy: PROBE_SCAN_EXEMPTIONS,
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }
  return violations.length === 0 ? 0 : 1;
}


/** 扫多个根，返回文件数与全部 violation（文件数单独返回，"扫不到"不许被读成"没有"） */
export function scanProbeFiles(roots: readonly ScanRoot[]): {
  filesScanned: number;
  violations: ProbeViolation[];
} {
  let filesScanned = 0;
  const violations: ProbeViolation[] = [];
  for (const root of roots) {
    for (const abs of walkFiles(root.abs)) {
      filesScanned += 1;
      const rel = `${root.label}/${abs
        .slice(root.abs.length)
        .replace(/^[\\/]/u, '')
        .split('\\')
        .join('/')}`;
      let text: string;
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      violations.push(...findProbeViolationsInText(text, rel));
    }
  }
  return { filesScanned, violations };
}

/**
 * 第 15 条门禁（r72 / S53-C3）：扫面目录清单 —— 相对仓库根，与 `.github/workflows` 里的
 * step 一一对应。**扩面靠改这里**，不靠改命令行，免得清单散落两处。
 */
export const GATE_SCAN_DIRS: readonly { label: string; dir: string }[] = [
  { label: '.github/workflows', dir: '.github/workflows' },
  { label: 'deploy', dir: 'deploy' },
  { label: 'scripts', dir: 'scripts' },
  { label: 'docs', dir: 'docs' },
  { label: 'tests', dir: 'tests' },
];

/**
 * 扫面下限（防伪绿）：2026-12-16 实测五目录 3299 个文件，取 2500 作下限。
 * 低于下限 = 扫面空转（目录被挪走/版本库不完整），必须判红，不许"零违规"混过去。
 * 若未来仓体缩水到真低于下限，改这个常量时必须在简报里声明基线变动。
 */
export const GATE_MIN_FILES = 2500;

export interface GateScanResult {
  ok: boolean;
  /** 结构性/防伪绿问题（根缺失、扫面量不足）——与 violation 分开，便于人一眼分辨 */
  problems: string[];
  filesScanned: number;
  violations: ProbeViolation[];
  exemptedFixtures: ProbeViolation[];
  roots: readonly { label: string; dir: string; abs: string }[];
}

/** 第 15 条门禁的判定核心（纯函数式：只读文件，不连库、不写盘） */
export function evaluateGateScan(repoRoot: string, minFiles: number = GATE_MIN_FILES): GateScanResult {
  const problems: string[] = [];
  const roots = GATE_SCAN_DIRS.map((entry) => {
    const abs = join(repoRoot, entry.dir);
    if (!existsSync(abs)) problems.push(`扫面根缺失：${entry.label}（${abs}）—— 路径变了就把清单改对，不许静默变空扫`);
    return { label: entry.label, dir: entry.dir, abs };
  });
  const scanned = scanProbeFiles(roots);
  if (scanned.filesScanned < minFiles) {
    problems.push(`扫面量不足：${scanned.filesScanned} 个文件 < 下限 ${minFiles}（扫面空转，不许当"零违规"）`);
  }
  const exemptedFixtures = scanned.violations.filter((v) =>
    PROBE_SCAN_EXEMPTIONS.some((e) => v.file.startsWith(e.prefix)),
  );
  const violations = scanned.violations.filter(
    (v) => !exemptedFixtures.some((e) => e.file === v.file && e.line === v.line),
  );
  return {
    ok: problems.length === 0 && violations.length === 0,
    problems,
    filesScanned: scanned.filesScanned,
    violations,
    exemptedFixtures,
    roots,
  };
}


if (import.meta.main) {
  const code = runCli(process.argv.slice(2));
  // 用 exitCode 而不是 process.exit：Bun 下同步 exit 会丢掉 stdout 缓冲
  process.exitCode = code;
}