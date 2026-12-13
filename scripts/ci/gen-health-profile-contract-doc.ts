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
