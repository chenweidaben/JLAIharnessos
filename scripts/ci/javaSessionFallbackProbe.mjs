#!/usr/bin/env node
/**
 * 健澜科技 jlmedaios - Java monolith 侧「Cookie/会话兜底」可判定实验（r81/S62 第 10 批）
 *
 * 背景：第 9 批只用 BFF（TS 侧）证了「不存在 Cookie 会话兜底」，Java monolith 侧未验证。
 * 本探针把这件事变成**可判定**的：
 *
 *   ① 断言集（A1..A6）逐条落在 monolith 源码上，输出每个断言的 ok/证据行号；
 *   ② 负样本夹具（negative control）：在临时目录造一份「会兜底」的实现（ALWAYS 会话 +
 *      读 JSESSIONID + 拦截器里 setAuthentication），同一套断言必须**全部判红**——
 *      否则探针本身是空转（vacuous），整体 FAIL；
 *   ③ 运行态：monolith pom 要求 Java 21，本机只有 17 → `runtimeVerdict=NOT_EXECUTED`，
 *      **不冒充跑过**。这一步是本实验的已知盲区，写在证据里。
 *
 * 为什么静态断言在这儿是可判定的：Spring Security 的会话兜底不是"运行时玄学"，
 * 它只能来自三处可枚举的代码事实——会话策略、认证装配点、Cookie 读取点。
 * 三者都被断言覆盖，且负样本能证明断言不是空转。
 *
 * 用法：
 *   node scripts/ci/javaSessionFallbackProbe.mjs --json=reports/ci/java-session-fallback-probe.json
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const MONOLITH_SRC = join(repoRoot, 'services-java', 'jlmedaios-monolith', 'src', 'main', 'java');
const MONOLITH_POM = join(repoRoot, 'services-java', 'jlmedaios-monolith', 'pom.xml');
const COMMON = join(MONOLITH_SRC, 'com', 'jlmedaios', 'monolith', 'common');

const args = new Map();
for (const raw of process.argv.slice(2)) {
  const [k, v] = raw.replace(/^--/, '').split('=');
  args.set(k, v ?? 'true');
}

/** 单文件读取（缺文件即失败，不许静默跳过） */
function readOrNull(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** 递归收集 .java（不引第三方依赖） */
const { readdirSync, statSync } = await import('node:fs');
function collect(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) collect(full, acc);
    else if (name.endsWith('.java')) acc.push(full);
  }
  return acc;
}

const COOKIE_SESSION_TOKENS = [
  'getCookies(',
  'JSESSIONID',
  'getSession(',
  'HttpSession',
  'SecurityContextRepository',
  'SecurityContextHolderAwareRequestWrapper',
];

/** 在若干源文件里找 token，返回命中清单（文件:行号） */
function scan(files, tokens) {
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const token of tokens) {
        if (line.includes(token)) {
          hits.push({ file: relative(repoRoot, file), line: i + 1, token, text: line.trim() });
        }
      }
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// 断言集：输入是一个"monolith 源码根 + 关键文件路径"的描述，便于对负样本复用
// ---------------------------------------------------------------------------
function runAssertions(target) {
  const securityConfig = readOrNull(target.securityConfig) ?? '';
  const jwtFilter = readOrNull(target.jwtFilter) ?? '';
  const authInterceptor = readOrNull(target.authInterceptor) ?? '';
  const webConfig = readOrNull(target.webConfig) ?? '';
  const javaFiles = collect(target.srcRoot);
  const cookieHits = scan(javaFiles, COOKIE_SESSION_TOKENS);
  const setAuthHits = scan(javaFiles, ['setAuthentication(']);

  const assertions = [];

  // A1 会话策略必须是 STATELESS
  assertions.push({
    id: 'A1_SESSION_STATELESS',
    ok: /SessionCreationPolicy\.STATELESS/.test(securityConfig),
    detail: /SessionCreationPolicy\.STATELESS/.test(securityConfig)
      ? 'SecurityConfig 显式声明 SessionCreationPolicy.STATELESS'
      : 'SecurityConfig 未声明 STATELESS —— 会话可能被容器创建并参与鉴权',
  });

  // A2 不得出现 ALWAYS / IF_REQUIRED（会创建会话）
  const stateful = /SessionCreationPolicy\.(ALWAYS|IF_REQUIRED)/.test(securityConfig);
  assertions.push({
    id: 'A2_NO_STATEFUL_SESSION_POLICY',
    ok: !stateful,
    detail: stateful ? 'SecurityConfig 出现 ALWAYS/IF_REQUIRED 会话策略' : '未出现 ALWAYS/IF_REQUIRED',
  });

  // A3 认证装配点必须只来自 Authorization: Bearer
  const jwtReadsBearer = /getHeader\(\s*"Authorization"\s*\)/.test(jwtFilter) && /startsWith\(\s*"Bearer "\s*\)/.test(jwtFilter);
  assertions.push({
    id: 'A3_AUTH_ONLY_FROM_BEARER_HEADER',
    ok: jwtReadsBearer,
    detail: jwtReadsBearer
      ? 'JwtAuthenticationFilter 只从 Authorization 头取 Bearer 令牌'
      : '未在 JWT 过滤器里找到「只取 Authorization: Bearer」的取令牌逻辑',
  });

  // A4 认证装配点所在文件不得读 Cookie / 会话
  const assemblyFiles = [...new Set(setAuthHits.map((h) => h.file))];
  const assemblyCookieHits = cookieHits.filter((h) => assemblyFiles.includes(h.file));
  assertions.push({
    id: 'A4_NO_COOKIE_IN_AUTH_ASSEMBLY',
    ok: assemblyCookieHits.length === 0,
    detail:
      assemblyCookieHits.length === 0
        ? `认证装配文件 ${assemblyFiles.length} 个，均无 Cookie/会话读取`
        : `认证装配文件里出现 Cookie/会话读取：${assemblyCookieHits.map((h) => `${h.file}:${h.line}`).join(', ')}`,
  });

  // A5 全量 monolith 源码零 Cookie/会话读取
  assertions.push({
    id: 'A5_NO_COOKIE_SESSION_ANYWHERE',
    ok: cookieHits.length === 0,
    detail:
      cookieHits.length === 0
        ? `扫描 ${javaFiles.length} 个 .java 文件，零 Cookie/会话读取点`
        : `出现 ${cookieHits.length} 处 Cookie/会话读取：${cookieHits.map((h) => `${h.file}:${h.line}(${h.token})`).join(', ')}`,
  });

  // A6 废弃拦截器必须是空壳且未注册（否则可能是"看起来没用、其实兜底"的暗道）
  const interceptorIsShell = /return true;/.test(authInterceptor) && !/setAuthentication\(/.test(authInterceptor);
  const interceptorRegistered = /addInterceptor\(\s*authInterceptor\s*\)/.test(webConfig);
  assertions.push({
    id: 'A6_LEGACY_INTERCEPTOR_SHELL_AND_UNREGISTERED',
    ok: interceptorIsShell && !interceptorRegistered,
    detail:
      interceptorIsShell && !interceptorRegistered
        ? 'AuthInterceptor 为空壳且未在 WebConfig 注册'
        : `AuthInterceptor shell=${interceptorIsShell}｜registered=${interceptorRegistered}`,
  });

  // A7 受保护路径必须走 authenticated()/RoleGate（无 Bearer 的裸请求没有别的入口）
  const guarded = /requestMatchers\(\s*"\/api\/\*\*"\s*\)\.authenticated\(\)/.test(securityConfig);
  assertions.push({
    id: 'A7_PROTECTED_PATH_REQUIRES_AUTHENTICATION',
    ok: guarded,
    detail: guarded ? '/api/** 走 authenticated()，无 Bearer 即无 authentication' : '未找到 /api/** 的 authenticated() 规则',
  });

  return assertions;
}

// ---------------------------------------------------------------------------
// 负样本夹具：故意造一份"会兜底"的实现，断言必须全红，否则探针空转
// ---------------------------------------------------------------------------
function buildNegativeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'jlsession-neg-'));
  const common = join(root, 'common');
  mkdirSync(common, { recursive: true });

  writeFileSync(
    join(common, 'SecurityConfig.java'),
    [
      'class SecurityConfig {',
      '  void chain(HttpSecurity http) {',
      '    http.sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.ALWAYS));',
      '    http.authorizeHttpRequests(a -> a.requestMatchers("/api/**").permitAll());',
      '  }',
      '}',
    ].join('\n'),
  );
  writeFileSync(
    join(common, 'JwtAuthenticationFilter.java'),
    [
      'class JwtAuthenticationFilter {',
      '  void doFilter(HttpServletRequest request) {',
      '    for (Cookie c : request.getCookies()) {',
      '      if ("JSESSIONID".equals(c.getName())) {',
      '        var s = request.getSession(false);',
      '        SecurityContextHolder.getContext().setAuthentication(fromSession(s));',
      '      }',
      '    }',
      '  }',
      '}',
    ].join('\n'),
  );
  writeFileSync(
    join(common, 'AuthInterceptor.java'),
    ['class AuthInterceptor {', '  boolean preHandle() {', '    SecurityContextHolder.getContext().setAuthentication(x);', '    return true;', '  }', '}'].join('\n'),
  );
  writeFileSync(
    join(common, 'WebConfig.java'),
    ['class WebConfig {', '  void add(InterceptorRegistry r) {', '    r.addInterceptor(authInterceptor);', '  }', '}'].join('\n'),
  );

  return {
    root,
    target: {
      srcRoot: root,
      securityConfig: join(common, 'SecurityConfig.java'),
      jwtFilter: join(common, 'JwtAuthenticationFilter.java'),
      authInterceptor: join(common, 'AuthInterceptor.java'),
      webConfig: join(common, 'WebConfig.java'),
    },
  };
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------
const mainAssertions = runAssertions({
  srcRoot: MONOLITH_SRC,
  securityConfig: join(COMMON, 'SecurityConfig.java'),
  jwtFilter: join(COMMON, 'JwtAuthenticationFilter.java'),
  authInterceptor: join(COMMON, 'AuthInterceptor.java'),
  webConfig: join(COMMON, 'WebConfig.java'),
});

const fixture = buildNegativeFixture();
let negative = [];
try {
  negative = runAssertions(fixture.target);
} finally {
  rmSync(fixture.root, { recursive: true, force: true });
}

const negativeAllRed = negative.length > 0 && negative.every((a) => a.ok === false);
const allGreen = mainAssertions.every((a) => a.ok);

// 运行态：monolith 要求 Java 21，本机只有 17 → 明确记「未执行」，不冒充跑过
const pom = readOrNull(MONOLITH_POM) ?? '';
const requiredJava = (pom.match(/<java\.version>\s*([^<\s]+)\s*<\/java\.version>/) ?? [])[1] ?? 'unknown';
const head = (() => {
  try {
    return readFileSync(join(repoRoot, '.git', 'HEAD'), 'utf8').trim();
  } catch {
    return 'unknown';
  }
})();

const report = {
  schema: 'java-session-fallback-probe/v1',
  generatedAt: new Date().toISOString(),
  host: process.platform === 'win32' ? 'local-windows' : 'other',
  repoHeadRef: head,
  target: 'services-java/jlmedaios-monolith（Spring Security + JwtAuthenticationFilter）',
  scopeNote: '本探针判定「受保护端点是否存在 Cookie/会话兜底」；BFF 侧结论见 reports/ci/cookie-fallback-probe-20261223.json',
  assertions: mainAssertions,
  negativeControl: {
    fixtureKind: '合成：ALWAYS 会话 + 读 JSESSIONID + 拦截器里 setAuthentication',
    allRed: negativeAllRed,
    assertions: negative,
  },
  runtime: {
    verdict: 'NOT_EXECUTED',
    requiredJava,
    availableJava: process.env.JAVA_HOME ?? 'unknown',
    reason:
      'monolith pom 要求 Java 21；本机仅装 JDK17（C:\\Program Files\\Microsoft\\jdk-17.0.19.10-hotspot）。' +
      '未装 JDK、未伪造运行态证据，故记 NOT_EXECUTED，不写成通过。',
  },
  verdict: allGreen && negativeAllRed ? 'PASS' : 'FAIL',
  meaning:
    'PASS 的含义：在**源码事实**层面，monolith 的会话策略为 STATELESS、认证只来自 Authorization: Bearer、' +
    '全源码零 Cookie/会话读取、受保护路径走 authenticated()；且负样本能被判红（断言非空转）。' +
    '它**不等于**「已在真实进程上观测到 401」——运行态仍是 NOT_EXECUTED。',
};

const out = args.get('json');
if (out) {
  writeFileSync(resolve(repoRoot, out), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

console.log(`[java-session] 断言 ${mainAssertions.filter((a) => a.ok).length}/${mainAssertions.length} PASS`);
for (const a of mainAssertions) console.log(`  ${a.ok ? '✓' : '✗'} ${a.id}：${a.detail}`);
console.log(`[java-session] 负样本全红=${negativeAllRed}（断言 ${negative.filter((a) => !a.ok).length}/${negative.length} 判红）`);
console.log(`[java-session] 运行态=${report.runtime.verdict}（要求 Java ${requiredJava}，本机 JDK17）`);
console.log(`[java-session] 结论=${report.verdict}`);
if (out) console.log(`[java-session] 证据=${out}`);
process.exit(report.verdict === 'PASS' ? 0 : 1);
