/**
 * S28-C3 画像契约文档同源棘轮
 *
 * 断言链：
 *  1) 仓库内 `docs/api/health-profile-contract.generated.md` 与生成器逐字一致（代码改了不重生成 → 红）；
 *  2) 12 快照键 / 9 信封键 / 4 缺失码 / 6 读隔离原因码 / 9 标签键全部出现在文档中（键集合不靠人工抄）；
 *  3) 人为漂移（追加行 / 改一个键）必须被捕获（反证，证明棘轮不是摆设）；
 *  4) 标签 slug canonical 一律 `_`，`-` 只是语法层接受面（未登记 → UNKNOWN_LABEL），与文档 §6 表述一致。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  assertDocMatchesContent,
  GENERATED_DOC_PATH,
  renderHealthProfileContractDoc,
} from '../../scripts/ci/gen-health-profile-contract-doc';
import {
  PROFILE_CONTRACT_ENVELOPE_KEYS,
  PROFILE_MISSING_CODES,
  PROFILE_SNAPSHOT_KEYS,
} from '../../src/bff/agents/healthProfileContract';
import { listProfileLabels, migrateLabelsToV1, PROFILE_LABELS_V1 } from '../../src/bff/agents/healthProfileLabels';
import { PROFILE_READ_FAILURE_REASONS, PROFILE_READ_STATS_KEYS } from '../../src/bff/agents/healthProfileSource';
import {
  PROFILE_READ_METRICS_OUTCOMES,
  PROFILE_READ_METRICS_REPORT_KEYS,
  PROFILE_READ_METRICS_WINDOW_KEYS,
} from '../../src/bff/agents/profileReadMetrics';
import {
  describeProfileSource,
  PROFILE_SOURCE_DESCRIPTOR_KEYS,
  PROFILE_SOURCE_DESCRIPTOR_REASON_CODES,
} from '../../src/bff/agents/healthProfileSourceDescriptor';
import {
  FHIR_TRANSPORT_REPORT_KEYS,
  FHIR_TRANSPORT_WINDOW_KEYS,
  getFhirTransportReport,
  markFhirTransportAssembled,
  recordFhirTransportRequestStarted,
  recordFhirTransportResponse,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import {
  PROFILE_READ_BUSY_REASON,
  PROFILE_READ_CONCURRENCY_DEFAULT,
  PROFILE_READ_CONCURRENCY_HARD_MAX,
  PROFILE_READ_QUEUE_CAPACITY,
} from '../../src/bff/agents/healthProfileReadConcurrency';
import {
  PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT,
  PROFILE_READ_BREAKER_COOLDOWN_MS_HARD_MAX,
  PROFILE_READ_BREAKER_FAILURE_CODES,
  PROFILE_READ_BREAKER_FAILURES_DEFAULT,
  PROFILE_READ_BREAKER_FAILURES_HARD_MAX,
  PROFILE_READ_BREAKER_MODE_DEFAULT,
  PROFILE_READ_BREAKER_REASON,
} from '../../src/bff/agents/healthProfileReadBreaker';

const REPO_ROOT = join(import.meta.dir, '..', '..');

function readDoc(): string {
  return readFileSync(join(REPO_ROOT, GENERATED_DOC_PATH), 'utf8');
}

describe('S28-C3 契约文档 · 与代码同源', () => {
  it('仓库内生成文档与逐字渲染结果完全一致', () => {
    assertDocMatchesContent(readDoc());
    expect(readDoc()).toBe(renderHealthProfileContractDoc());
  });

  it('文档声明「禁止手改」并给出重生成/校验命令', () => {
    const doc = readDoc();
    expect(doc).toContain('**禁止手改**');
    expect(doc).toContain('bun run docs:health-profile-contract');
    expect(doc).toContain('--check');
  });

  it('12 快照键 + 9 信封键逐键出现，且表格行数与键数相等', () => {
    const doc = readDoc();
    for (const key of PROFILE_SNAPSHOT_KEYS) expect(doc).toContain(`\`${key}\``);
    for (const key of PROFILE_CONTRACT_ENVELOPE_KEYS) expect(doc).toContain(`\`${key}\``);
    expect(PROFILE_SNAPSHOT_KEYS.length).toBe(12);
    expect(PROFILE_CONTRACT_ENVELOPE_KEYS.length).toBe(9);
    const numberedRows = doc.match(/^\| \d+ \| `/gm) ?? [];
    // 带序号的表格：快照 12 + 信封 9 + 读可观测 report 3 + window 8 + read 运行解剖面 3
    // + S36-C3 追加：/source descriptor 12 + /transport report 3 + /transport window 10
    expect(numberedRows.length).toBe(
      PROFILE_SNAPSHOT_KEYS.length + PROFILE_CONTRACT_ENVELOPE_KEYS.length +
        PROFILE_READ_METRICS_REPORT_KEYS.length + PROFILE_READ_METRICS_WINDOW_KEYS.length +
        PROFILE_READ_STATS_KEYS.length +
        PROFILE_SOURCE_DESCRIPTOR_KEYS.length + FHIR_TRANSPORT_REPORT_KEYS.length + FHIR_TRANSPORT_WINDOW_KEYS.length,
    );
  });

  it('S30-C1 read 运行解剖面：3 键逐字入文档，且 7 结局码字典齐全', () => {
    const doc = readDoc();
    PROFILE_READ_STATS_KEYS.forEach((key, i) => {
      expect(doc).toContain(`| ${i + 1} | \`${key}\` |`);
    });
    expect(PROFILE_READ_STATS_KEYS.length).toBe(3);
    expect(doc).toContain('PatientProfileResponse.read');
    expect(doc).toContain('PROFILE_NEAR_LIMIT_RATIO=0.8');
    expect(doc).toContain('PROFILE_READ_MAX_ROWS=500');
    expect(doc).toContain('PROFILE_READ_TIMEOUT_MS=3000');
    // 截断语义必须显式写成「不含 truncated 布尔 + TRUNCATED 失败码」，不允许含糊
    expect(doc).toContain('**不含** `truncated` 布尔');
    for (const outcome of PROFILE_READ_METRICS_OUTCOMES) {
      expect(doc).toContain(`| \`${outcome}\` |`);
    }
    expect(PROFILE_READ_METRICS_OUTCOMES.length).toBe(7);
  });

  it('S29-C1 读可观测契约（report 3 键 / window 8 键）逐键入文档', () => {
    const doc = readDoc();
    for (const key of PROFILE_READ_METRICS_REPORT_KEYS) expect(doc).toContain(`\`${key}\``);
    for (const key of PROFILE_READ_METRICS_WINDOW_KEYS) expect(doc).toContain(`\`${key}\``);
    expect(doc).toContain('no-reads-yet');
    expect(doc).toContain('不返回假零');
  });

  it('4 缺失码 + 6 读隔离原因码 + 9 标签键全部入文档（键集合来自代码）', () => {
    const doc = readDoc();
    for (const code of PROFILE_MISSING_CODES) expect(doc).toContain(`\`${code}\``);
    for (const reason of PROFILE_READ_FAILURE_REASONS) expect(doc).toContain(`| \`${reason}\` |`);
    expect(PROFILE_MISSING_CODES.length).toBe(4);
    expect(PROFILE_READ_FAILURE_REASONS.length).toBe(6);

    const labels = listProfileLabels();
    expect(labels.length).toBe(9);
    for (const label of labels) expect(doc).toContain(`| \`${label.key}\` |`);
    // 标签表数据行数 = registry 长度（表头/分隔行不计）
    const labelRows = doc.split('\n').filter((line) => /^\| `[a-z_]+:[a-z_]+:v1` \|/.test(line));
    expect(labelRows.length).toBe(labels.length);
  });

  it('生成器无时间戳/环境依赖：连续两次渲染逐字相同', () => {
    expect(renderHealthProfileContractDoc()).toBe(renderHealthProfileContractDoc());
  });
});

describe('S28-C3 契约文档 · 漂移反证', () => {
  it('手改追加一行 → 断言抛出且定位到首个差异行', () => {
    const drifted = `${readDoc()}\n| 13 | \`handWritten\` | 手改追加 |\n`;
    expect(() => assertDocMatchesContent(drifted)).toThrow(/不同源/);
    try {
      assertDocMatchesContent(drifted);
    } catch (err) {
      // 追加行落在原文末尾换行之后的下一行（正文行数 + 1）；行号随文档增长自动跟随
      expect(String(err)).toContain(`第 ${readDoc().split('\n').length + 1} 行`);
    }
  });

  it('手改替换一个键（risk → riskScore）→ 断言抛出', () => {
    const drifted = readDoc().replace('| 9 | `risk` |', '| 9 | `riskScore` |');
    expect(drifted).not.toBe(readDoc());
    expect(() => assertDocMatchesContent(drifted)).toThrow(/不同源/);
  });

  it('删掉一个键所在行 → 断言抛出', () => {
    const drifted = readDoc()
      .split('\n')
      .filter((line) => !line.startsWith('| 12 | `redaction` |'))
      .join('\n');
    expect(() => assertDocMatchesContent(drifted)).toThrow(/不同源/);
  });
});

describe('S28-C3 标签 slug 分隔符口径', () => {  it('registry canonical slug 一律下划线，不含连字符', () => {
    for (const label of PROFILE_LABELS_V1) {
      expect(label.slug).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
      expect(label.slug.includes('-')).toBe(false);
    }
  });

  it('`-` 写法只通过语法校验、按登记键逐字比对仍判 UNKNOWN_LABEL（与文档 §6 一致）', () => {
    const hyphen = migrateLabelsToV1(['diagnoses:chronic-condition']);
    expect(hyphen.ok).toBe(false);
    if (hyphen.ok) return;
    expect(hyphen.code).toBe('UNKNOWN_LABEL');
    expect(hyphen.accepted.length).toBe(0);

    const canonical = migrateLabelsToV1(['diagnoses:chronic_condition']);
    expect(canonical.ok).toBe(true);
  });

  it('文档 §6 明确 canonical 用 `_` 且统一口径待拍板，不出现「只允许连字符」的旧表述', () => {
    const doc = readDoc();
    expect(doc).toContain('registry canonical 一律用 `_`');
    expect(doc).toContain('待拍板');
    expect(doc).not.toContain('只允许小写字母、数字、连字符');
  });
});

// ---------------------------------------------------------------------------
// S36-C3：两新端点章节**只追加不改旧**，既有 177 行以 SHA-256 逐字冻结
// ---------------------------------------------------------------------------

/** 既有 §1–§8 的行数（r54 交付时 `--check` 报的 177 行） */
const LEGACY_SECTION_LINES = 177;

/** 既有 177 行的逐字指纹（r55 起冻结；任何一字改动都会让本常量失配） */
const LEGACY_PREFIX_SHA256 = '256ffe67c32f20a659b00de699a52230dba440bfec2bbdbfad2661d4f3723701';

function prefixHash(text: string, lines: number): string {
  const prefix = `${text.split('\n').slice(0, lines).join('\n')}\n`;
  return createHash('sha256').update(prefix, 'utf8').digest('hex');
}

describe('S36-C3 契约文档 · 既有 177 行逐字冻结 + 两新端点章节', () => {
  it('前 177 行（§1–§8）逐字指纹等于冻结值：改一字即失败', () => {
    const doc = readDoc();
    const lines = doc.split('\n');
    expect(lines.length - 1).toBeGreaterThan(LEGACY_SECTION_LINES); // 确有追加
    expect(prefixHash(doc, LEGACY_SECTION_LINES)).toBe(LEGACY_PREFIX_SHA256);
    // §1–§8 标题仍在（不是靠删旧段凑哈希）
    for (let section = 1; section <= 8; section += 1) {
      expect(doc).toContain(`\n## ${section}. `);
    }
  });

  it('反证：改动旧段任何一个字 → 指纹变化（棘轮不是摆设）', () => {
    const doc = readDoc();
    const drifted = doc.replace('契约版本：`', '契约版本 ：`');
    expect(drifted).not.toBe(doc);
    expect(prefixHash(drifted, LEGACY_SECTION_LINES)).not.toBe(LEGACY_PREFIX_SHA256);
  });

  it('§9 /source descriptor：12 键逐行入文档，且运行时响应键集与清单逐字相等', () => {
    const doc = readDoc();
    PROFILE_SOURCE_DESCRIPTOR_KEYS.forEach((key, i) => {
      expect(doc).toContain(`| ${i + 1} | \`${key}\` |`);
    });
    expect(PROFILE_SOURCE_DESCRIPTOR_KEYS.length).toBe(12);

    // 运行时键集（memory / fhir-gateway 两条分支都必须同键序）
    const memory = describeProfileSource({ source: 'memory', testDatabaseUrl: null, envFileText: null, fhirBaseUrl: null, fhirToken: null });
    expect(JSON.stringify(Object.keys(memory))).toBe(JSON.stringify([...PROFILE_SOURCE_DESCRIPTOR_KEYS]));
    const gateway = describeProfileSource({
      source: 'fhir-gateway',
      testDatabaseUrl: null,
      envFileText: null,
      fhirBaseUrl: 'https://fhir.example.internal/r4',
      fhirToken: 'abcdefghijklmnop',
    });
    expect(JSON.stringify(Object.keys(gateway))).toBe(JSON.stringify([...PROFILE_SOURCE_DESCRIPTOR_KEYS]));
    const bad = describeProfileSource({ source: 'nope', testDatabaseUrl: null, envFileText: null, fhirBaseUrl: null, fhirToken: null });
    expect(JSON.stringify(Object.keys(bad))).toBe(JSON.stringify([...PROFILE_SOURCE_DESCRIPTOR_KEYS]));

    // 13 个 reasonCode 全部在码表里（漏一个即失败）
    expect(PROFILE_SOURCE_DESCRIPTOR_REASON_CODES.length).toBe(13);
    for (const code of PROFILE_SOURCE_DESCRIPTOR_REASON_CODES) expect(doc).toContain(`| \`${code}\` |`);
  });

  it('§10 /transport：report 9 键（S37-C2/S38-C2 四键 + S39-C1 第 8 + S40-C2 第 9 均末尾追加）+ window 10 键入文档，运行时键集逐字相等', () => {
    const doc = readDoc();
    FHIR_TRANSPORT_REPORT_KEYS.forEach((key, i) => expect(doc).toContain(`| ${i + 1} | \`${key}\` |`));
    FHIR_TRANSPORT_WINDOW_KEYS.forEach((key, i) => expect(doc).toContain(`| ${i + 1} | \`${key}\` |`));
    expect(FHIR_TRANSPORT_REPORT_KEYS.length).toBe(9);
    expect(FHIR_TRANSPORT_REPORT_KEYS.slice(0, 5)).toEqual(['available', 'reason', 'window', 'breakerOpen', 'breakerOpenedAt']);
    expect(FHIR_TRANSPORT_REPORT_KEYS.slice(5)).toEqual([
      'breakerOpenCount',
      'breakerHalfOpenSuccess',
      'lastOperationOutcomeCode',
      'evidenceBuckets',
    ]);
    expect(FHIR_TRANSPORT_WINDOW_KEYS.length).toBe(10);

    resetFhirTransportMetrics();
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0, '2026-12-14T00:00:00.000Z');
    recordFhirTransportRequestStarted(1, '2026-12-14T00:00:01.000Z');
    recordFhirTransportResponse(200, 128);
    const report = getFhirTransportReport();
    expect(JSON.stringify(Object.keys(report))).toBe(JSON.stringify([...FHIR_TRANSPORT_REPORT_KEYS]));
    if (report.window === null) throw new Error('有样本时 window 不应为 null');
    expect(JSON.stringify(Object.keys(report.window))).toBe(JSON.stringify([...FHIR_TRANSPORT_WINDOW_KEYS]));
    // 口径字面：requests 与 hops 各记各的（2 次请求里有 1 次是后续页）
    expect(report.window.requests).toBe(2);
    expect(report.window.hops).toBe(1);
    expect(typeof report.breakerOpen).toBe('boolean');
    // S38-C2：off 时两个累计计数键恒为 0（实测 0，不是占位），且与 window 解耦
    expect(report.breakerOpenCount).toBe(0);
    expect(report.breakerHalfOpenSuccess).toBe(0);
    // S39-C1：无失败体时为 null（不是空串，也不是 0）
    expect(report.lastOperationOutcomeCode).toBeNull();
    resetFhirTransportMetrics();
  });

  it('§11 并发闸：默认/硬上限/队列/BUSY 常量与实现同源', () => {
    const doc = readDoc();
    expect(doc).toContain(`\`${PROFILE_READ_CONCURRENCY_DEFAULT}\``);
    expect(doc).toContain(`\`${PROFILE_READ_CONCURRENCY_HARD_MAX}\``);
    expect(doc).toContain(PROFILE_READ_QUEUE_CAPACITY === 0 ? '固定常量' : '队列');
    expect(doc).toContain(`\`${PROFILE_READ_BUSY_REASON}\``);
    expect(doc).toContain('不并入');
  });

  it('§12 熔断：默认 off / 阈值 / 冷却 / 只计可用性失败与实现同源', () => {
    const doc = readDoc();
    expect(doc).toContain('## 12. 读路径熔断');
    expect(doc).toContain(`\`${PROFILE_READ_BREAKER_MODE_DEFAULT}\``);
    expect(doc).toContain(`\`${PROFILE_READ_BREAKER_FAILURES_DEFAULT}\``);
    expect(doc).toContain(`\`${PROFILE_READ_BREAKER_FAILURES_HARD_MAX}\``);
    expect(doc).toContain(`\`${PROFILE_READ_BREAKER_COOLDOWN_MS_DEFAULT}\``);
    expect(doc).toContain(`\`${PROFILE_READ_BREAKER_COOLDOWN_MS_HARD_MAX}\``);
    expect(doc).toContain(`\`${PROFILE_READ_BREAKER_REASON}\``);
    for (const code of PROFILE_READ_BREAKER_FAILURE_CODES) expect(doc).toContain(`\`${code}\``);
    expect(PROFILE_READ_BREAKER_FAILURE_CODES).not.toContain('PROFILE_READ_QUERY');
    expect(PROFILE_READ_BREAKER_FAILURE_CODES).not.toContain('PROFILE_READ_LIMIT_EXCEEDED');
    expect(doc).toContain('半开恰好 1 次');
    expect(doc).toContain('不写 `audit.*`');
  });
});
