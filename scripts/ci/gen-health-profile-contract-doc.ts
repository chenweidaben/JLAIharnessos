/**
 * scripts/ci/gen-health-profile-contract-doc.ts — 健康画像契约文档生成器（S28-C3）
 *
 * 目标：把「画像契约」以代码为唯一事实源导出成文档片段，禁止手改漂移。
 *
 * 用法：
 *   bun run scripts/ci/gen-health-profile-contract-doc.ts            # 生成/覆盖 docs/api/health-profile-contract.generated.md
 *   bun run scripts/ci/gen-health-profile-contract-doc.ts --check     # 只校验，不一致退出码 1（CI 用）
 *
 * 同源保证：
 *   - 键集合 / 六维字段 / 原因码 / 标签全部来自 `src/bff/agents/*` 的导出常量，不在此处复写；
 *   - 每类键的人读注释用 `Record<KeyUnion, string>` 声明：**新增键不补注释即编译失败**；
 *   - 生成结果与仓库内文件逐字比对由 `tests/unit/healthProfileContractDoc.test.ts` 棘轮守住。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司。Apache-2.0。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  PROFILE_COMPLETENESS_VALUES,
  PROFILE_CONTRACT_ENVELOPE_KEYS,
  PROFILE_CONTRACT_VERSION,
  PROFILE_DIMENSION_FIELDS,
  PROFILE_MISSING_CODES,
  PROFILE_MISSING_FIELDS,
  PROFILE_REDACTION_FIELDS,
  PROFILE_SNAPSHOT_KEYS,
  type ProfileSnapshotKey,
} from '../../src/bff/agents/healthProfileContract.js';
import { PROFILE_DIMENSIONS } from '../../src/bff/agents/healthProfile.js';
import { buildProfileLabelRegistryExport, PROFILE_LABEL_REGISTRY_VERSION, type ProfileLabelRegistryExport } from '../../src/bff/agents/healthProfileLabels.js';
import {
  PROFILE_NEAR_LIMIT_RATIO,
  PROFILE_READ_DEFAULTS,
  PROFILE_READ_FAILURE_REASONS,
  PROFILE_READ_STATS_KEYS,
  PROFILE_READ_TIMEOUT_MAX_MS,
  type ProfileReadFailureReason,
  type ProfileReadStatsKey,
} from '../../src/bff/agents/healthProfileSource.js';
import {
  PROFILE_READ_METRICS_OUTCOMES,
  PROFILE_READ_METRICS_REPORT_KEYS,
  PROFILE_READ_METRICS_WINDOW_KEYS,
  PROFILE_READ_METRICS_WINDOW_SIZE,
  type ProfileReadOutcome,
} from '../../src/bff/agents/profileReadMetrics.js';
import {
  PROFILE_SOURCE_DESCRIPTOR_KEYS,
  PROFILE_SOURCE_DESCRIPTOR_REASON_CODES,
  type ProfileSourceDescriptorKey,
} from '../../src/bff/agents/healthProfileSourceDescriptor.js';
import {
  FHIR_TRANSPORT_REPORT_KEYS,
  FHIR_TRANSPORT_WINDOW_KEYS,
  type FhirTransportReportKey,
  type FhirTransportWindowKey,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics.js';
import {
  PROFILE_READ_BUSY_REASON,
  PROFILE_READ_CONCURRENCY_DEFAULT,
  PROFILE_READ_CONCURRENCY_HARD_MAX,
  PROFILE_READ_QUEUE_CAPACITY,
} from '../../src/bff/agents/healthProfileReadConcurrency.js';
import {
  PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
  PROFILE_READ_BREAKER_COOLDOWN_MS_HARD_MAX,
  PROFILE_READ_BREAKER_FAILURE_CODES,
  PROFILE_READ_BREAKER_FAILURES_DEFAULT,
  PROFILE_READ_BREAKER_FAILURES_HARD_MAX,
  PROFILE_READ_BREAKER_MODE_DEFAULT,
  PROFILE_READ_BREAKER_REASON,
} from '../../src/bff/agents/healthProfileReadBreaker.js';
import {
  PROFILE_READ_QUERY_BAD_REQUEST_REASONS,
  PROFILE_READ_QUERY_BAD_REQUEST_TEXT,
  PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS,
  PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS,
  PROFILE_READ_QUERY_PARAMS,
  type ProfileReadQueryBadRequestReason,
} from '../../src/bff/agents/healthProfileReadQuery.js';
import {
  PROFILE_EVIDENCE_BUCKET_MAX_KEYS,
  PROFILE_EVIDENCE_BUCKET_OTHER,
  profileEvidenceBucketCodes,
  profileEvidencePaginationCodes,
} from '../../src/bff/agents/healthProfileEvidenceBuckets.js';

export const GENERATED_DOC_PATH = 'docs/api/health-profile-contract.generated.md';

type EnvelopeKey = (typeof PROFILE_CONTRACT_ENVELOPE_KEYS)[number];

/** 快照顶层键注释：键集合来自代码，注释按联合类型穷举（新增键缺注释 → tsc 报错） */
const SNAPSHOT_KEY_NOTES: Readonly<Record<ProfileSnapshotKey, string>> = {
  version: '契约版本（= PROFILE_CONTRACT_VERSION）',
  patientRef: '患者引用（非直接标识符；直接标识符在 redaction 中剥离）',
  asOf: '快照口径时点（ISO-8601 UTC）',
  demographics: '人口学维度（birthDate / gender / ageYears，ageYears 由服务端算）',
  diagnoses: '诊断维度条目数组',
  medications: '用药维度条目数组',
  labs: '检验维度条目数组（含 conflict 冲突标记）',
  followups: '随访维度条目数组',
  risk: '风险分层（level / score / basis）',
  missing: '缺失项数组（结构与 code 见下文原因码字典）',
  completeness: '六维完整性（present / partial / absent）',
  redaction: '脱敏段（strippedFields）',
};

/** 信封键注释：同上，穷举声明 */
const ENVELOPE_KEY_NOTES: Readonly<Record<EnvelopeKey, string>> = {
  contractVersion: '契约版本',
  snapshotKeys: '快照 12 顶层键（顺序即契约）',
  dimensions: '六维维度名清单',
  dimensionFields: '六维字段集',
  missingFields: 'missing 项结构字段',
  missingCodes: '缺失原因码字典',
  redactionFields: '脱敏段结构字段',
  mappingMode: 'FHIR 映射生效模式（off / enforce，默认 off）',
  labelRegistryVersion: '标签 registry 版本（当前 v1）',
};

/** 缺失原因码字典（穷举声明） */
const MISSING_CODE_NOTES: Readonly<Record<(typeof PROFILE_MISSING_CODES)[number], string>> = {
  NO_ENTRIES: '该维度无任何条目（空集，不等于缺失字段）',
  UNSUPPORTED_RESOURCE: 'FHIR 资源类型暂不支持映射',
  CONFLICTING_VALUES: '同字段多来源取值冲突，保留冲突标记不合并',
  INVALID_FIELD: '字段取值不满足契约类型/枚举，拒绝入快照',
};

/** 读隔离失败原因码字典（穷举声明；与 classifyProfileReadFailure 一一对应） */
const READ_FAILURE_NOTES: Readonly<Record<ProfileReadFailureReason, { text: string; http: string; biz: string }>> = {
  TIMEOUT: { text: '读取超过 PROFILE_READ_TIMEOUT_MS', http: '503', biz: 'SERVICE_NOT_READY' },
  CONNECTION: { text: '连接被拒/中断/套接字关闭', http: '503', biz: 'SERVICE_NOT_READY' },
  QUERY: { text: 'SQL/查询执行异常（语法、类型、权限）', http: '500', biz: 'INTERNAL_ERROR' },
  TRUNCATED: { text: '返回行数超过 maxRows 上限（拒绝返回截断结果）', http: '500', biz: 'INTERNAL_ERROR' },
  CLOSE: { text: '连接关闭过程异常（close 抛错，仍保证幂等）', http: '503', biz: 'SERVICE_NOT_READY' },
  SOURCE_CLOSED: { text: '数据源已关闭（超时/异常后的后续读取快速失败）', http: '503', biz: 'SERVICE_NOT_READY' },
};

/** 标签迁移失败码（穷举声明） */
const MIGRATION_CODE_NOTES: Readonly<Record<'UNKNOWN_LABEL' | 'NEWER_VERSION' | 'MALFORMED_LABEL', string>> = {
  UNKNOWN_LABEL: '未登记标签：整批失败，拒绝而非静默丢弃',
  NEWER_VERSION: 'v2+ 标签：不得用旧口径解释新标签',
  MALFORMED_LABEL: '结构不合法（空串 / 非 dimension:slug[:version] / slug 字符非法）',
};

/** 读可观测 report 顶层键注释（穷举声明；新增键缺注释即 tsc 失败） */
const METRICS_REPORT_KEY_NOTES: Readonly<Record<(typeof PROFILE_READ_METRICS_REPORT_KEYS)[number], string>> = {
  available: '是否有可信样本；false 时 window=null，调用方必须降级展示',
  reason: '不可用原因（当前仅 no-reads-yet）',
  window: '近窗聚合；available=false 时为 null（不返回假零）',
};

/** 读可观测 window 键注释（穷举声明） */
const METRICS_WINDOW_KEY_NOTES: Readonly<Record<(typeof PROFILE_READ_METRICS_WINDOW_KEYS)[number], string>> = {
  windowSize: '近窗容量（按读次数滚动）',
  reads: '窗口内读次数（≤ windowSize）',
  successes: '成功读次数',
  failures: '失败读次数（reads - successes）',
  byReason: '六类失败原因码逐一计数（键恒含 6 项，真实 0 不等于缺数）',
  successRate: 'successes / reads；reads=0 时为 null，不编造百分比',
  lastReadAt: '最近一次读取值时刻',
  lastOutcome: '最近一次读的结局（OK 或六类原因码之一）',
};

/** `read` 段键注释（穷举声明；新增键缺注释即 tsc 失败） */
const READ_STATS_KEY_NOTES: Readonly<Record<ProfileReadStatsKey, string>> = {
  rows: '本次读取中单条查询返回的最大行数（服务端实测行数）',
  maxRows: '本次读取生效的行数上限（PROFILE_READ_MAX_ROWS 或默认值）',
  nearLimit: 'rows ≥ maxRows × 接近阈值时为 true（阈值固定 0.8，服务端整数比较判定，前端不重算）',
};

/** 读结局注释（穷举声明） */
const READ_OUTCOME_NOTES: Readonly<Record<ProfileReadOutcome, string>> = {  OK: '读取成功（返回快照）',
  TIMEOUT: '超时失败',
  CONNECTION: '连接失败',
  QUERY: '查询失败',
  TRUNCATED: '超限失败（拒绝返回截断结果）',
  CLOSE: '关闭异常失败',
  SOURCE_CLOSED: '数据源已关闭后快速失败',
};

/** `/source` descriptor 键注释（穷举声明；新增键缺注释即 tsc 失败） */
const SOURCE_DESCRIPTOR_KEY_NOTES: Readonly<Record<ProfileSourceDescriptorKey, string>> = {
  kind: '数据源类别（memory / test-db-readonly / fhir-gateway / unknown）',
  transport: '传输方式（none / pg-readonly / http-fhir）',
  authMode: '鉴权方式（none / bearer-token）',
  configured: '配置是否可用（false 时 read 必失败，装配期 fail-closed）',
  servingReads: '是否正在接真实读流量（fhir-gateway 仅真实装配后为 true）',
  timeoutMs: '单次读取超时（生效值，落在 (0, 硬上限] 内）',
  maxRows: '单条查询行数上限（生效值）',
  limitsEnforced: '该源是否真的应用 PROFILE_READ_* 护栏（memory 零 IO 不落护栏）',
  writePolicy: '只读承诺（恒 read-only）',
  baseOrigin: '基址只回 protocol//host:port（去 userinfo / 路径 / 查询串 / 片段）',
  tokenPresent: '令牌「有没有」布尔（绝不回显内容与长度）',
  reasonCode: '配置不可用时的稳定机器码（码表见下）',
};

/** `/source` reasonCode 注释（穷举声明：13 个码） */
const SOURCE_REASON_CODE_NOTES: Readonly<Record<(typeof PROFILE_SOURCE_DESCRIPTOR_REASON_CODES)[number], string>> = {
  TEST_DATABASE_URL_MISSING: '只读库源缺 TEST_DATABASE_URL（不回落到 .env 的 DATABASE_URL）',
  FORBIDDEN_DATABASE: '连接串指向院内主库或其他禁用库（只允许 jl_s10_it）',
  INVALID_CONNECTION_STRING: '连接串不可解析 / host 非 loopback / 与 .env 逐字相同',
  SOURCE_NOT_CONFIGURED: '网关未配置（网关装配期 fail-closed，零请求）',
  'base-url-missing': 'FHIR_GATEWAY_BASE_URL 缺失或空白',
  'base-url-unparsable': '基址无法解析为 URL',
  'base-url-scheme-not-https-or-loopback': '协议既非 https，也不是 loopback 的 http',
  'base-url-has-userinfo': '基址带 user:pass@（凭据不进基址）',
  'base-url-has-query': '基址带查询串（令牌/参数不得写进基址）',
  'base-url-has-fragment': '基址带片段',
  'base-url-has-double-slash': '归一后路径仍含 //（拼接会出现双斜杠）',
  'token-missing': 'FHIR_GATEWAY_TOKEN 缺失或空白',
  'token-too-short-min-16': '令牌长度 < 16（只判长度，不判内容、不落明文）',
};

/** `/transport` report 键注释（穷举声明：9 键；S39-C1 追加第 8、S40-C2 追加第 9，前八键口径不变） */
const TRANSPORT_REPORT_KEY_NOTES: Readonly<Record<FhirTransportReportKey, string>> = {
  available: '是否有可信的传输样本；false 时 window=null',
  reason: '不可用原因（transport-not-assembled / no-transport-samples；可用时为 null）',
  window: '近窗传输计数；不可用时为 null（绝不补零）',
  breakerOpen: '读路径熔断是否打开（含半开探测期）；与 window 三态**解耦**，无样本时也可读',
  breakerOpenedAt: '熔断打开时刻（ISO-8601）；未打开/已闭合/未启用为 null',
  breakerOpenCount: 'S38-C2 追加：熔断累计打开次数（closed→open、half-open→open 各 +1；off 时恒 0，进程重启清零）',
  breakerHalfOpenSuccess: 'S38-C2 追加：半开探测成功并闭合的累计次数（off 时恒 0；与 breakerOpenCount 分开计数，不互相推算）',
  lastOperationOutcomeCode:
    'S39-C1 追加：最近一次失败响应里 OperationOutcome 的结构化证据——只取 FHIR issue-type 白名单 code（如 `not-found`），读不懂/未知 code 记 `UNPARSEABLE`/`UNKNOWN_ISSUE_CODE`；**绝不**取 `diagnostic`/`details.text`/`expression` 原文；无失败体为 null；**不改 `lastErrorCode`**（错误码仍由 `FHIR_HTTP_STATUS_TO_CODE` 唯一决定）',
  evidenceBuckets:
    'S40-C2 追加：证据码有界分桶（`{ codes, keyCount, otherCount }`）——只含**真实观测过**的码（OperationOutcome 证据码 + 分页拒绝的两个稳定码），键数上限 32、超出并入 `OTHER`；**无任何样本时为 null**（不返回 `{}`、不补零）；进程内存态、重启清零',
};

/** `/transport` window 键注释（穷举声明：10 键） */
const TRANSPORT_WINDOW_KEY_NOTES: Readonly<Record<FhirTransportWindowKey, string>> = {
  requests: '实际发出的 HTTP 请求数（含分页后续页）',
  hops: '分页后续页数（hopIndex>0；与 requests 各记各的，不互相推算）',
  status429: '上游限流响应数',
  status5xx: '上游 5xx 响应数',
  timeouts: 'AbortController 超时数',
  redirectRejected: '3xx 被判错的次数（禁重定向）',
  bodyTooLarge: '声明或流式累计超过 8MiB 上限的次数',
  responseBytes: '成功响应体累计字节',
  lastErrorCode: '最近一次失败的后端错误码（无失败为 null）',
  lastRequestAt: '最近一次请求时刻（ISO-8601；无请求为 null）',
};

/** 读路由查询参数 400 原因码（穷举声明：新增码缺注释即 tsc 失败） */
const READ_QUERY_BAD_REQUEST_NOTES: Readonly<Record<ProfileReadQueryBadRequestReason, string>> = {
  ASOF_DUPLICATE: 'asOf 重复出现（不在多个值之间裁决）',
  ASOF_INVALID: 'asOf 不是带时区的 ISO-8601 时刻（日期-only / 无时区 / 空格分隔一律拒绝）',
  ASOF_IN_FUTURE: 'asOf 晚于当前时刻（回溯快照不允许穿越到未来）',
  LOOKBACK_DAYS_DUPLICATE: 'lookbackDays 重复出现',
  LOOKBACK_DAYS_NOT_INTEGER: 'lookbackDays 不是十进制整数（小数 / 指数 / 正负号 / 空值一律拒绝）',
  LOOKBACK_DAYS_OUT_OF_RANGE: 'lookbackDays 不在 1..3650（路由层不静默回落，回落只存在于纯函数层）',
  LOOKBACK_DAYS_WITHOUT_ASOF: 'lookbackDays 未与 asOf 同时给出（窗口基准时点不得由服务端时钟顶替）',
};

/** 原因码 → 语义文案（单一事实源 = `PROFILE_READ_QUERY_BAD_REQUEST_TEXT`，此处只补机器码本身不带的上下文） */
function READ_QUERY_BAD_REQUEST_REASON_TEXT(reason: ProfileReadQueryBadRequestReason): string {
  return `${PROFILE_READ_QUERY_BAD_REQUEST_TEXT[reason]}（${READ_QUERY_BAD_REQUEST_NOTES[reason]}）`;
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${r.join(' | ')} |`).join('\n');
  return [head, sep, body].join('\n');
}

/** §5 标签 registry 段：**只吃** `buildProfileLabelRegistryExport()` 的派生结果（可注入标签做反证） */
export function renderLabelRegistrySection(registry: ProfileLabelRegistryExport): string[] {
  const byDimension = Object.entries(registry.byDimension)
    .map(([dimension, count]) => `${dimension}=${count}`)
    .join(' / ');
  return [
    table(
      ['键', '维度', '展示名', '状态', '敏感', '二次授权', '派生字段', '口径摘要'],
      registry.labels.map((l) => [
        `\`${l.key}\``,
        `\`${l.dimension}\``,
        l.displayName,
        `\`${l.status}\``,
        l.sensitive ? '是' : '否',
        l.requiresSecondaryAuth ? '是（仅标记，不参与鉴权）' : '否',
        l.sourceFields.map((f) => `\`${f}\``).join('、'),
        l.definition.replace(/\|/g, '\\|'),
      ]),
    ),
    `以上 ${registry.count} 行由服务端 registry 派生出口 \`buildProfileLabelRegistryExport()\` 生成（按维度 ${byDimension}；按状态 defined=${registry.byStatus.defined} / reserved=${registry.byStatus.reserved} / deprecated=${registry.byStatus.deprecated}）——新增标签只要登记进 registry，本表与所有服务端标签输出自动跟上，不存在第二份硬编码清单。`,
  ];
}

/** 生成文档全文（纯函数：同输入必同输出，无时间戳、无环境依赖） */
export function renderHealthProfileContractDoc(): string {
  const labelRegistry = buildProfileLabelRegistryExport();
  const labels = labelRegistry.labels;
  const lines: string[] = [];

  lines.push('# 健康画像契约（自动生成片段）');
  lines.push('');
  lines.push('> 本文件由 `scripts/ci/gen-health-profile-contract-doc.ts` 从代码常量生成，**禁止手改**。');
  lines.push('> 重新生成：`bun run docs:health-profile-contract`；校验：`bun run docs:health-profile-contract --check`。');
  lines.push('> 漂移由 `tests/unit/healthProfileContractDoc.test.ts` 逐字棘轮拦截（代码改了不重生成即失败）。');
  lines.push('');
  lines.push(`契约版本：\`${PROFILE_CONTRACT_VERSION}\` · 标签 registry 版本：\`${PROFILE_LABEL_REGISTRY_VERSION}\``);
  lines.push('');

  lines.push(`## 1. 快照顶层键（${PROFILE_SNAPSHOT_KEYS.length} 个，顺序即契约）`);
  lines.push('');
  lines.push(table(['#', '键', '口径'], PROFILE_SNAPSHOT_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, SNAPSHOT_KEY_NOTES[key]])));
  lines.push('');
  lines.push('新增/删除顶层键必须同步：`assertSnapshotMatchesContract()`、`tests/fixtures/health-profile-r43-baseline.json`、前端 `ProfileContractEnvelope` 与本文件（重生成）。');
  lines.push('');

  lines.push(`## 2. 契约信封键（${PROFILE_CONTRACT_ENVELOPE_KEYS.length} 个，顺序即契约）`);
  lines.push('');
  lines.push(table(['#', '键', '说明'], PROFILE_CONTRACT_ENVELOPE_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, ENVELOPE_KEY_NOTES[key]])));
  lines.push('');
  lines.push('信封键只增不改：快照顶层键不受信封扩展影响，r43 冻结基线逐字成立。');
  lines.push('');

  lines.push('## 3. 六维字段集');
  lines.push('');
  lines.push(table(
    ['维度', '字段'],
    PROFILE_DIMENSIONS.map((dim) => [`\`${dim}\``, PROFILE_DIMENSION_FIELDS[dim].map((f) => `\`${f}\``).join('、')]),
  ));
  lines.push('');
  lines.push(`缺失原因码（${PROFILE_MISSING_CODES.length}）：`);
  lines.push('');
  lines.push(table(['原因码', '含义'], PROFILE_MISSING_CODES.map((code) => [`\`${code}\``, MISSING_CODE_NOTES[code]])));
  lines.push('');
  lines.push(`missing 项结构字段：${PROFILE_MISSING_FIELDS.map((f) => `\`${f}\``).join('、')}`);
  lines.push(`脱敏段结构字段：${PROFILE_REDACTION_FIELDS.map((f) => `\`${f}\``).join('、')}`);
  lines.push(`完整性取值：${PROFILE_COMPLETENESS_VALUES.map((v) => `\`${v}\``).join('、')}`);
  lines.push('');

  lines.push('## 4. 读隔离原因码字典');
  lines.push('');
  lines.push(table(
    ['原因码', '触发条件', 'HTTP', '业务码'],
    PROFILE_READ_FAILURE_REASONS.map((reason) => {
      const note = READ_FAILURE_NOTES[reason];
      return [`\`${reason}\``, note.text, note.http, `\`${note.biz}\``];
    }),
  ));
  lines.push('');
  lines.push(`默认上限：\`PROFILE_READ_TIMEOUT_MS=${PROFILE_READ_DEFAULTS.timeoutMs}\`、\`PROFILE_READ_MAX_ROWS=${PROFILE_READ_DEFAULTS.maxRows}\`；取值非法（空串 / 0 / 负数 / 小数 / 非数字）一律回落默认，超限一律 \`TRUNCATED\` 而非静默截断。`);
  lines.push('');
  lines.push(`超时硬上限：\`PROFILE_READ_TIMEOUT_MS\` 超过 \`${PROFILE_READ_TIMEOUT_MAX_MS}\`（ms）按非法取值处理回落默认——任何实现都不得把单次画像读取拖到 30s 以上。`);
  lines.push('');

  lines.push(`## 5. 标签 v1 registry（${labels.length} 键）`);
  lines.push('');
  lines.push(...renderLabelRegistrySection(labelRegistry));
  lines.push('');
  lines.push(`标签迁移失败码（${Object.keys(MIGRATION_CODE_NOTES).length}）：`);
  lines.push('');
  lines.push(table(['失败码', '语义'], Object.entries(MIGRATION_CODE_NOTES).map(([code, note]) => [`\`${code}\``, note])));
  lines.push('');

  lines.push('## 6. 标签 slug 分隔符口径');
  lines.push('');
  lines.push('实现**同时接受** `-` 与 `_`：迁移解析正则 `^[a-z0-9_-]+$` 对两种分隔符都放行（语法层）。');
  lines.push('registry canonical 一律用 `_`（如 `chronic_condition` / `active_medication` / `abnormal_lab` / `high_risk`）；');
  lines.push('命中判定按登记键逐字比对，因此当前**未登记 `-` 变体**，`diagnoses:chronic-condition` 通过语法校验后仍判 `UNKNOWN_LABEL`。');
  lines.push('统一口径（是否收敛为单一分隔符）**待拍板**，本版不减低接受面、不改写已登记键。');
  lines.push('');

  lines.push('## 7. 读路径可观测契约（`GET /api/v1/patient-profile/metrics`）');
  lines.push('');
  lines.push(`report 顶层键（${PROFILE_READ_METRICS_REPORT_KEYS.length} 个，顺序即契约）：`);
  lines.push('');
  lines.push(table(
    ['#', '键', '说明'],
    PROFILE_READ_METRICS_REPORT_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, METRICS_REPORT_KEY_NOTES[key]]),
  ));
  lines.push('');
  lines.push(`window 键（${PROFILE_READ_METRICS_WINDOW_KEYS.length} 个，顺序即契约；近窗容量 ${PROFILE_READ_METRICS_WINDOW_SIZE} 次读）：`);
  lines.push('');
  lines.push(table(
    ['#', '键', '说明'],
    PROFILE_READ_METRICS_WINDOW_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, METRICS_WINDOW_KEY_NOTES[key]]),
  ));
  lines.push('');
  lines.push(`读结局字典（${PROFILE_READ_METRICS_OUTCOMES.length} 个：OK + 六类失败原因码）：`);
  lines.push('');
  lines.push(table(['结局', '含义'], PROFILE_READ_METRICS_OUTCOMES.map((outcome) => [`\`${outcome}\``, READ_OUTCOME_NOTES[outcome]])));
  lines.push('');
  lines.push('无样本时 `available=false` + `reason=\'no-reads-yet\'` + `window=null`，端点仍 200 但不返回假零；`successRate` 在 reads=0 时为 null。');
  lines.push('');

  lines.push(`## 8. 单次读取运行解剖面（\`PatientProfileResponse.read\`，${PROFILE_READ_STATS_KEYS.length} 键）`);
  lines.push('');
  lines.push(`\`GET /api/v1/patient-profile/{patientRef}\` 的响应体 ` + '`read` 段由服务端计算后下发（前端零重算）；键顺序即契约：');
  lines.push('');
  lines.push(table(
    ['#', '键', '说明'],
    PROFILE_READ_STATS_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, READ_STATS_KEY_NOTES[key]]),
  ));
  lines.push('');
  lines.push(
    `接近上限阈值：\`PROFILE_NEAR_LIMIT_RATIO=${PROFILE_NEAR_LIMIT_RATIO}\`（判定为整数比较 \`rows*10 >= maxRows*8\`，无浮点误差；\`maxRows<=0\` 时恒 false）。` +
      `上限与超时默认值：\`PROFILE_READ_MAX_ROWS=${PROFILE_READ_DEFAULTS.maxRows}\`、\`PROFILE_READ_TIMEOUT_MS=${PROFILE_READ_DEFAULTS.timeoutMs}\`（非法取值一律回落默认；超时另有硬上限 \`${PROFILE_READ_TIMEOUT_MAX_MS}\`ms，超过同样回落默认）。`,
  );
  lines.push('');
  lines.push(
    '`read` 段**不含** `truncated` 布尔：超限一律以 `TRUNCATED` 失败码表达（HTTP 500、不返回任何快照），' +
      '因此不存在「截断但标记为完整」的数据形态；`read` 段为 `null` 时表示数据源无行概念（内存源），前端不得推断接近上限。',
  );
  lines.push('');
  lines.push(`读结局字典（${PROFILE_READ_METRICS_OUTCOMES.length} 个：OK + 六类失败原因码；与上文 §4/§7 同一份常量）：`);
  lines.push('');
  lines.push(table(['结局', '含义'], PROFILE_READ_METRICS_OUTCOMES.map((outcome) => [`\`${outcome}\``, READ_OUTCOME_NOTES[outcome]])));
  lines.push('');
  lines.push(
    `本节为运行解剖面增补，**不改变**快照顶层键（仍 ${PROFILE_SNAPSHOT_KEYS.length} 键）与信封键（仍 ${PROFILE_CONTRACT_ENVELOPE_KEYS.length} 键）：` +
      '`read` 段与 `snapshot` **同级**（同在响应信封 `data` 内），不侵入快照本体，属运行期附带面，r43 冻结基线逐字成立。',
  );
  lines.push('');

  // -------------------------------------------------------------------------
  // S36-C3 追加章节：既有 §1–§8（177 行）一字未改，以下全部为新增内容
  // -------------------------------------------------------------------------

  lines.push('## 9. 数据源 descriptor 端点（`GET /api/v1/patient-profile/source`，S36-C3 追加）');
  lines.push('');
  lines.push('本节为**追加章节**：上方 §1–§8 一字未改，前 177 行的逐字指纹由 `tests/unit/healthProfileContractDoc.test.ts` 以 SHA-256 冻结（改一字即失败）。');
  lines.push('');
  lines.push(`响应键（${PROFILE_SOURCE_DESCRIPTOR_KEYS.length} 个，顺序即响应键序）：`);
  lines.push('');
  lines.push(
    table(
      ['#', '键', '口径'],
      PROFILE_SOURCE_DESCRIPTOR_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, SOURCE_DESCRIPTOR_KEY_NOTES[key]]),
    ),
  );
  lines.push('');
  lines.push('脱敏与口径红线：');
  lines.push('');
  lines.push('- `baseOrigin` 只回 `protocol//host:port`：userinfo、路径、查询串、片段一律丢弃，**绝不成为凭据出口**；');
  lines.push('- `tokenPresent` 只报「有没有」，不报长度、不报内容、不报前缀；');
  lines.push('- `servingReads` 如实标注：`memory` / `test-db-readonly` 恒 `true`；`fhir-gateway` 仅在端口真实装配成功后为 `true`（配置合法但未装配仍为 `false`）；');
  lines.push('- `reasonCode` 只回机器码，不回任何配置原文；配置不可用时 `configured=false` 且 `baseOrigin=null`。');
  lines.push('');
  lines.push(`reasonCode 码表（${PROFILE_SOURCE_DESCRIPTOR_REASON_CODES.length} 个，与 runbook 值班处置节同口径）：`);
  lines.push('');
  lines.push(
    table(
      ['机器码', '含义 / 处置'],
      PROFILE_SOURCE_DESCRIPTOR_REASON_CODES.map((code) => [`\`${code}\``, SOURCE_REASON_CODE_NOTES[code]]),
    ),
  );
  lines.push('');
  lines.push('三态与补零口径：该端点恒定 200（鉴权与权限码在同栈内先判），`configured=false` 不等于 HTTP 失败；任何字段都不以「0 / 空串」冒充真实值。');
  lines.push('');

  lines.push('## 10. 传输层可观测端点（`GET /api/v1/patient-profile/transport`，S36-C3 追加）');
  lines.push('');
  lines.push(`report 顶层键（${FHIR_TRANSPORT_REPORT_KEYS.length} 个，顺序即契约）：`);
  lines.push('');
  lines.push(
    table(['#', '键', '说明'], FHIR_TRANSPORT_REPORT_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, TRANSPORT_REPORT_KEY_NOTES[key]])),
  );
  lines.push('');
  lines.push(`window 键（${FHIR_TRANSPORT_WINDOW_KEYS.length} 个，顺序即契约）：`);
  lines.push('');
  lines.push(
    table(
      ['#', '键', '说明'],
      FHIR_TRANSPORT_WINDOW_KEYS.map((key, i) => [String(i + 1), `\`${key}\``, TRANSPORT_WINDOW_KEY_NOTES[key]]),
    ),
  );
  lines.push('');
  lines.push('三态语义（**绝不补零**）：');
  lines.push('');
  lines.push('1) 传输层未装配（默认 `memory`，或 FHIR 配置非法）→ `available=false` + `reason=transport-not-assembled` + `window=null`；');
  lines.push('2) 已装配但还没发过请求 → `available=false` + `reason=no-transport-samples` + `window=null`；');
  lines.push('3) 有样本 → `available=true` + `reason=null` + 真实计数（0 是实测 0，不是占位）。');
  lines.push('');
  lines.push('计数口径（全部来自传输层真实路径，不接受调用方自报；不记录 URL / 主机 / 令牌 / 请求头）：');
  lines.push('');
  lines.push('- `requests` 与 `hops` **各记各的**：单页请求 `requests+1 / hops+0`；翻页请求每页 `requests+1`、后续页另计 `hops+1`，两者不互相推算；');
  lines.push('- `status429` / `status5xx` / `timeouts` / `redirectRejected` / `bodyTooLarge` 分别对应上游限流、5xx、超时、重定向判错、响应体超限，互不合并；');
  lines.push('- `lastErrorCode` 只回后端错误码，不回原始异常文本；`lastRequestAt` 无请求时为 `null`；');
  lines.push('- 并发闸拒绝（`[BUSY]`）**不计入**任何传输计数：请求根本没发出，`requests` 不得被 busy 污染。');
  lines.push('- `breakerOpenCount` / `breakerHalfOpenSuccess` 与 `window` 三态**解耦**：它们是进程内累计值（off 时恒 0，这是实测 0），');
  lines.push('  无样本时同样可读；进程重启归零，不持久化、不写 `audit.*`。');
  lines.push('- `lastOperationOutcomeCode` 是**补充证据**而非错误码：同一个响应里 `lastErrorCode` 仍由 HTTP 状态映射唯一决定；');
  lines.push('  体积判据与传输层同源（8MiB 上限），只允许 JSON 且 `resourceType=OperationOutcome`；只取 `issue[].code`（白名单）与');
  lines.push('  `severity`，非白名单值一律不外传原文（未知 → `UNKNOWN_ISSUE_CODE`，非 JSON/超限/无 issue → `UNPARSEABLE`）；');
  lines.push('  进程重启归零、不持久化、不写 `audit.*`。');
  lines.push('- `evidenceBuckets`（S40-C2 追加）是同一批观测的**分布**视图：只含真实观测过的码（`OperationOutcome` 证据码 +');
  lines.push('  分页拒绝的 `PAGINATION_MULTIPLE_NEXT` / `PAGINATION_BUNDLE_MULTIPLE_NEXT`），键数上限 32、超出并入 `OTHER`；');
  lines.push('  **无样本时为 null**（不返回 `{}`、不补零），与 `lastOperationOutcomeCode` 单值互不推算。');
  lines.push('');

  lines.push(`## 11. 读路径有界并发闸（S36-C1，追加）`);
  lines.push('');
  lines.push('参数（钳制沿用既有范式：越界按非法值回落默认，不放大上限）：');
  lines.push('');
  lines.push(
    table(
      ['参数', '值', '口径'],
      [
        ['`PROFILE_READ_MAX_CONCURRENCY`', `默认 \`${PROFILE_READ_CONCURRENCY_DEFAULT}\``, '只接受 1..硬上限的整数；0 / 负数 / 小数 / 非数字 / 越界一律回落默认'],
        ['并发硬上限', `\`${PROFILE_READ_CONCURRENCY_HARD_MAX}\``, '任何配置都不得超过；超过同样回落默认（不夹到上限）'],
        ['等待队列容量', `\`${PROFILE_READ_QUEUE_CAPACITY}\``, '固定常量，不随请求数增长；0 = 不做排队，达到上限立即快失败'],
      ],
    ),
  );
  lines.push('');
  lines.push('三条不变量（`tests/unit/healthProfileReadConcurrency.test.ts` 逐条断言）：');
  lines.push('');
  lines.push('1) **槽位必归还**：成功 / 异常 / 超时三条路径都走 `finally` 归还；连续 20 次超时后仍能正常读，`active` 归零、无幽灵计数；');
  lines.push('2) **有界背压**：队列上限是固定常量，队列长度不随请求数增长；达到上限立即拒绝，不做无界排队；');
  lines.push('3) **计数解耦**：闸只在自己的快照里记 `active / peakActive / queued / rejected / completed`，**不写**传输层计数，**不写**读指标。');
  lines.push('');
  lines.push(
    `拒绝语义：固定原因码 \`${PROFILE_READ_BUSY_REASON}\`，HTTP 503 + 业务码 \`SERVICE_NOT_READY\`（响应文案带 \`[${PROFILE_READ_BUSY_REASON}]\` 标记）。` +
      '该拒绝是**独立错误类型**（`ProfileReadBusyError`），不并入上文 §4 的六类读取原因码：被闸拒的请求根本没走到数据源，' +
      '因此 `byReason` 六类计数（§7）不会被 busy 污染。',
  );
  lines.push('');

  lines.push('## 12. 读路径熔断（S37-C2，追加；默认 off）');
  lines.push('');
  lines.push('本节同样为**追加章节**：§1–§11 一字未改；`/transport` 的 report 键在 §10 表末尾**只追加** `breakerOpen` / `breakerOpenedAt` 两键，既有 3 键与 window 10 键口径不变。');
  lines.push('');
  lines.push(
    table(
      ['参数', '值', '口径'],
      [
        [
          '`PROFILE_READ_BREAKER`',
          `默认 \`${PROFILE_READ_BREAKER_MODE_DEFAULT}\``,
          '逐字 `on` 才启用；其余取值（含拼写错误 / 空串）一律 off，off 时每次读行为与接入前逐字一致',
        ],
        [
          '`PROFILE_READ_BREAKER_FAILURES`',
          `默认 \`${PROFILE_READ_BREAKER_FAILURES_DEFAULT}\``,
          `连续可用性失败阈值；只接受 1..\`${PROFILE_READ_BREAKER_FAILURES_HARD_MAX}\` 的整数，越界回落默认（不放大）`,
        ],
        [
          '`PROFILE_READ_BREAKER_COOLDOWN_MS`',
          `默认 \`${PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT}\`（60s）`,
          `冷却期；只接受 1..\`${PROFILE_READ_BREAKER_COOLDOWN_MS_HARD_MAX}\` 的整数毫秒，越界回落默认（不放大）`,
        ],
      ],
    ),
  );
  lines.push('');
  lines.push('状态机与三条不变量（时钟可注入，单测逐条断言）：');
  lines.push('');
  lines.push('1) **默认 off，零行为变化**：未启用时熔断器只是直通壳，`/transport` 的 `breakerOpen` 恒 `false`、`breakerOpenedAt` 恒 `null`；');
  lines.push(
    `2) **只计可用性失败**：${PROFILE_READ_BREAKER_FAILURE_CODES.map((code) => `\`${code}\``).join(' / ')} 累加连续失败；` +
      '`PROFILE_READ_QUERY` / `PROFILE_READ_LIMIT_EXCEEDED`（读到了但结果不合规）既不累加也不清零——数据问题不得伪装成网关故障；',
  );
  lines.push('3) **打开即零请求**：连续失败达阈值 → 打开；冷却期内 `tryAcquire()` 一律拒绝、数据源与传输层零调用；');
  lines.push('4) **半开恰好 1 次**：冷却结束放行**一个**探测（`probesInFlight` 恒 ≤ 1，其余请求立即拒绝、不排队）；探测成功即闭合、失败重新打开并重新计时；');
  lines.push('5) **内存态、重启清零**：不持久化、不写库、不写 `audit.*`（与既有告警出口熔断语义一致）。');
  lines.push('');
  lines.push(
    `拒绝语义：固定原因码 \`${PROFILE_READ_BREAKER_REASON}\`，HTTP 503 + 业务码 \`SERVICE_NOT_READY\`（响应文案带 \`[${PROFILE_READ_BREAKER_REASON}]\` 标记）；` +
      '独立错误类型 `ProfileReadBreakerOpenError`，**不并入** §4 六类读取原因码，`byReason`（§7）零污染、读指标不计次。',
  );
  lines.push('');
  lines.push('装配顺序：熔断在**外层**、并发闸在内层——熔断打开时连闸都不进（槽位不虚占）；真正放行的读才占用槽位。');
  lines.push('');

  lines.push('## 13. 读路由可选查询参数（`GET /api/v1/patient-profile/{patientRef}`，S40-C1 追加）');
  lines.push('');
  lines.push('本节为**追加章节**：§1–§11 与 §12 一字未改，信封本体仍为 9 键（`buildProfileContractEnvelope()` 未动），');
  lines.push('`asOf` / `lookbackDays` 的契约面以 `/contract` 响应的**追加段** `readQuery` 下发（信封键序不受影响）。');
  lines.push('');
  lines.push(table(
    ['参数', '口径', '不给时的行为'],
    [
      [
        `\`asOf\``,
        '带时区的 ISO-8601 时刻（`YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:MM)`）；**不得晚于当前时刻**；归一化为 UTC 后作为快照口径',
        '快照 `asOf` 仍取请求时刻（与接入前逐字一致）',
      ],
      [
        `\`lookbackDays\``,
        `十进制整数 \`${PROFILE_READ_QUERY_LOOKBACK_MIN_DAYS}..${PROFILE_READ_QUERY_LOOKBACK_MAX_DAYS}\`；<br>必须与 \`asOf\` 同时给出；窗口 = \`asOf - lookbackDays × 86400s\``,
        '**完全不启用**回溯：不新增任何响应段、不引入任何默认窗口',
      ],
    ],
  ));
  lines.push('');
  lines.push(`查询参数名清单（${PROFILE_READ_QUERY_PARAMS.length} 个）：${PROFILE_READ_QUERY_PARAMS.map((p) => `\`${p}\``).join('、')}；其它未知查询参数一律忽略（不因此 400）。`);
  lines.push('');
  lines.push(`400 原因码字典（${PROFILE_READ_QUERY_BAD_REQUEST_REASONS.length} 个，与 \`badRequestReasons\` 同源；HTTP 400 + 业务码 \`BAD_REQUEST\`）：`);
  lines.push('');
  lines.push(table(
    ['原因码', '语义'],
    PROFILE_READ_QUERY_BAD_REQUEST_REASONS.map((reason) => [`\`${reason}\``, READ_QUERY_BAD_REQUEST_REASON_TEXT(reason)]),
  ));
  lines.push('');
  lines.push('三条硬口径：');
  lines.push('');
  lines.push('1) **默认零变化**：两参数都不给时走原路径，响应体不新增任何键（`lookback` 段只在窗口开启时出现），r43 冻结快照逐字相等；');
  lines.push('2) **非法入参零请求**：校验发生在**触碰数据源之前**，400 时数据源读次数为 0（loopback 请求计数可反证）；');
  lines.push('3) **降级不静默**：路由层对越界/非整数一律 400；「回落默认 365 并记 `adjusted`」只保留在纯函数层（`healthProfileLookback.ts`），两者不混用。');
  lines.push('');
  lines.push('窗口段的计数口径（**不让前端重算**）：窗口开启时响应体追加 `lookback` 段，含');
  lines.push('`enabled/asOf/lookbackDays/windowStart/adjusted/totalEntries/retainedEntries/droppedFuture/droppedOlder/retainedUndated`；');
  lines.push('`totalEntries = retainedEntries + droppedFuture + droppedOlder`，无时间戳的条目保留并计 `retainedUndated`（不因缺时间丢数据）。');
  lines.push('');

  lines.push('## 14. 证据码有界分桶（`/transport.evidenceBuckets`，S40-C2 追加）');
  lines.push('');
  lines.push('落点决策（书面固定）：**追加 `/transport` 第 9 键**，不开独立端点。理由：证据码本就是传输层属性；另开端点需再注册静态路由于');
  lines.push('`:patientRef` 之前并复刻 `patient_profile:read` 权限面，收益为负；§10 冻结的是「既有键的类型与顺序」，末尾追加单键不动任何既有键。');
  lines.push('');
  lines.push(table(
    ['项', '口径'],
    [
      ['桶键上限', `\`${PROFILE_EVIDENCE_BUCKET_MAX_KEYS}\`（**含 \`${PROFILE_EVIDENCE_BUCKET_OTHER}\` 占的一席**：真实码键至多 ${PROFILE_EVIDENCE_BUCKET_MAX_KEYS - 1} 个，按首次观测顺序保留，其余并入 \`${PROFILE_EVIDENCE_BUCKET_OTHER}\`）`],
      ['未登记码', `不在码表内的任意字符串**不原样入库**，直接计入 \`${PROFILE_EVIDENCE_BUCKET_OTHER}\``],
      ['零样本', '`evidenceBuckets=null`（不返回 `{}`、不补任何 0）'],
      ['清零时机', '进程重启 / `resetFhirTransportMetrics()`（与熔断计数同一时机）'],
    ],
  ));
  lines.push('');
  lines.push(`可入桶码全集（${profileEvidenceBucketCodes().length} 个 = OperationOutcome 证据码 + 分页拒绝码 ${profileEvidencePaginationCodes().length} 个）；因全集大于上限 ${PROFILE_EVIDENCE_BUCKET_MAX_KEYS}，\`${PROFILE_EVIDENCE_BUCKET_OTHER}\` 归并是可达路径而非摆设。`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/**
 * 文档一致性断言（供单测与 --check 共用）：
 * 不一致时抛出含首个差异位置的错误，便于定位「代码改了没重生成」还是「有人手改了文档」。
 */
export function assertDocMatchesContent(actual: string): void {
  const expected = renderHealthProfileContractDoc();
  if (actual === expected) return;
  const actualLines = actual.split('\n');
  const expectedLines = expected.split('\n');
  const max = Math.max(actualLines.length, expectedLines.length);
  for (let i = 0; i < max; i += 1) {
    if (actualLines[i] !== expectedLines[i]) {
      throw new Error(
        `[health-profile-contract-doc] 文档与代码常量不同源（首个差异在第 ${i + 1} 行）：\n` +
          `  期望：${JSON.stringify(expectedLines[i] ?? '<EOF>')}\n` +
          `  实际：${JSON.stringify(actualLines[i] ?? '<EOF>')}\n` +
          `  处理：bun run docs:health-profile-contract 重新生成，禁止手改。`,
      );
    }
  }
  throw new Error('[health-profile-contract-doc] 文档与代码常量不同源（尾部换行差异）');
}

function main(): void {
  const repoRoot = path.resolve(import.meta.dir, '..', '..');
  const docPath = path.join(repoRoot, GENERATED_DOC_PATH);
  const check = process.argv.includes('--check');
  const generated = renderHealthProfileContractDoc();

  if (check) {
    if (!fs.existsSync(docPath)) {
      console.error(`[health-profile-contract-doc] 缺少生成文档：${GENERATED_DOC_PATH}`);
      process.exit(1);
    }
    try {
      assertDocMatchesContent(fs.readFileSync(docPath, 'utf8'));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    console.log(`[health-profile-contract-doc] PASS ${GENERATED_DOC_PATH}（${generated.split('\n').length - 1} 行，与代码同源）`);
    return;
  }

  fs.mkdirSync(path.dirname(docPath), { recursive: true });
  fs.writeFileSync(docPath, generated, 'utf8');
  console.log(`[health-profile-contract-doc] WROTE ${GENERATED_DOC_PATH}（${generated.split('\n').length - 1} 行）`);
}

/** 仅直接执行时走 CLI（被单测 import 时不产生副作用） */
const invokedDirectly =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]).endsWith('gen-health-profile-contract-doc.ts');
if (invokedDirectly) main();
