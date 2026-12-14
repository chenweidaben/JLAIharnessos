/**
 * S30-C2 画像域运维手册棘轮：开关登记双向一致 + 处置口径齐备
 *
 * 断言链：
 *  1) runbook「开关与环境变量矩阵」的每个名字都在画像域代码里被真实读取（拼错即红）；
 *  2) 画像域代码里的每个环境变量都在矩阵里登记（新增开关不登记即红）；
 *  3) 六类读失败原因码逐个在处置表里有行（且 HTTP 状态与代码一致：503/500）；
 *  4) 503/500 客户可见语义、回滚（fast-forward + 不可回退项）、值班 5 分钟清单齐备；
 *  5) 反证：矩阵写一个代码里不存在的名字 → 红；矩阵漏登一个真实开关 → 红。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  checkOpsEndpointTriageText,
  checkRunbook,
  checkRunbookText,
  checkSwitchChecklistText,
  checkTestDbPreflightText,
  collectProfileEnvNames,
  ENV_MATRIX_SECTION,
  OPS_ENDPOINT_TRIAGE_ITEMS,
  OPS_ENDPOINT_TRIAGE_SECTION,
  parseNumberedItems,
  parseRunbookEnvNames,
  parseSwitchChecklistItems,
  RUNBOOK_PATH,
  SWITCH_CHECKLIST_ITEMS,
  SWITCH_CHECKLIST_SECTION,
  TEST_DB_PREFLIGHT_ITEMS,
  TEST_DB_PREFLIGHT_SECTION,
  TEST_DB_PREFLIGHT_TOKENS,
} from '../../scripts/ci/healthProfileRunbookPolicy';
import { PROFILE_READ_FAILURE_REASONS, PROFILE_READ_TIMEOUT_MAX_MS } from '../../src/bff/agents/healthProfileSource';

const REPO_ROOT = join(import.meta.dir, '..', '..');

function readRunbook(): string {
  return readFileSync(join(REPO_ROOT, RUNBOOK_PATH), 'utf8');
}

describe('S30-C2 画像域运维手册 · 开关登记双向棘轮', () => {
  it('runbook 存在且矩阵节齐备，双向校验全绿', () => {
    const result = checkRunbook(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.documentedEnvNames.length).toBe(result.codeEnvNames.length);
  });

  it('矩阵登记了他域必需开关：数据源 / 读护栏 / 映射 / 访问审计 / FHIR 网关桩', () => {
    const names = parseRunbookEnvNames(readRunbook());
    for (const name of [
      'HEALTH_PROFILE_SOURCE',
      'TEST_DATABASE_URL',
      'PROFILE_READ_TIMEOUT_MS',
      'PROFILE_READ_MAX_ROWS',
      'MEDMUSE_FHIR_MAPPING',
      'MEDMUSE_PROFILE_ACCESS_LOG',
      'FHIR_GATEWAY_BASE_URL',
      'FHIR_GATEWAY_TOKEN',
    ]) {
      expect(names).toContain(name);
    }
    expect(names.length).toBe(8);
  });

  it('超时硬上限写进手册：30000 上限与「超过即回落」与代码常量一致', () => {
    const doc = readRunbook();
    expect(PROFILE_READ_TIMEOUT_MAX_MS).toBe(30_000);
    expect(doc).toContain('`30000`（硬上限）');
    expect(doc).toContain('超过 30000** 一律回落默认');
  });

  it('默认值即生产口径：矩阵里 3000 / 500 / off / memory 逐字出现', () => {
    const doc = readRunbook();
    expect(doc).toContain('| `PROFILE_READ_TIMEOUT_MS` | `3000` |');
    expect(doc).toContain('| `PROFILE_READ_MAX_ROWS` | `500` |');
    expect(doc).toContain('| `MEDMUSE_FHIR_MAPPING` | `off` |');
    expect(doc).toContain('| `MEDMUSE_PROFILE_ACCESS_LOG` | `off` |');
    expect(doc).toContain('| `HEALTH_PROFILE_SOURCE` | `memory`');
    // FHIR 网关桩两个开关默认「未配置」，不在矩阵里写成已启用
    expect(doc).toContain('| `FHIR_GATEWAY_BASE_URL` | 空（未配置） |');
    expect(doc).toContain('| `FHIR_GATEWAY_TOKEN` | 空（未配置） |');
  });

  it('六类读失败原因码在处置表里逐行出现，且 503/500 划分与代码一致', () => {
    const doc = readRunbook();
    const serviceNotReady = ['TIMEOUT', 'CONNECTION', 'CLOSE', 'SOURCE_CLOSED'];
    const internalError = ['QUERY', 'TRUNCATED'];
    for (const reason of PROFILE_READ_FAILURE_REASONS) {
      expect(doc).toContain(`| \`${reason}\` |`);
    }
    expect(PROFILE_READ_FAILURE_REASONS.length).toBe(6);
    for (const reason of serviceNotReady) expect(doc).toContain(`| \`${reason}\` | 503 / \`SERVICE_NOT_READY\` |`);
    for (const reason of internalError) expect(doc).toContain(`| \`${reason}\` | 500 / \`INTERNAL_ERROR\` |`);
    // 处置表必须给出「谁看 / 看什么 / 做什么」三列
    expect(doc).toContain('| 原因码 | HTTP / 业务码 | 谁看 | 看什么 | 做什么 |');
  });

  it('客户可见语义 / 回滚步骤 / 值班清单齐备', () => {
    const doc = readRunbook();
    expect(doc).toContain('## 客户可见语义（503 / 500）');
    expect(doc).toContain('## 回滚步骤');
    expect(doc).toContain('reset --hard');
    expect(doc).toContain('revert --no-edit');
    expect(doc).toContain('merge --ff-only');
    expect(doc).toContain('不可回退项');
    expect(doc).toContain('## 值班 5 分钟检查清单');
    expect(doc).toContain('尚无读取样本');
    expect(doc).toContain('服务未就绪');
  });

  it('反证：矩阵写一个代码里不存在的开关 → 红', () => {
    const drifted = readRunbook().replace(
      '| `PROFILE_READ_MAX_ROWS` |',
      '| `PROFILE_READ_MAX_ROWS_TYPO` |',
    );
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('PROFILE_READ_MAX_ROWS_TYPO');
  });

  it('反证：矩阵漏登一个真实开关 → 红（新增开关不同步手册必被发现）', () => {
    const drifted = readRunbook()
      .split('\n')
      .filter((line) => !line.startsWith('| `MEDMUSE_PROFILE_ACCESS_LOG` |'))
      .join('\n');
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('代码里的开关未登记到 runbook：MEDMUSE_PROFILE_ACCESS_LOG');
  });

  it('反证：删掉矩阵节 → 红', () => {
    const drifted = readRunbook().replace(`${ENV_MATRIX_SECTION}\n`, '');
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('缺少');
  });

  it('代码扫描出的开关全集稳定（新增开关会让本用例与 runbook 断言同时变红）', () => {
    expect(collectProfileEnvNames(REPO_ROOT)).toEqual([
      'FHIR_GATEWAY_BASE_URL',
      'FHIR_GATEWAY_TOKEN',
      'HEALTH_PROFILE_SOURCE',
      'MEDMUSE_FHIR_MAPPING',
      'MEDMUSE_PROFILE_ACCESS_LOG',
      'PROFILE_READ_MAX_ROWS',
      'PROFILE_READ_TIMEOUT_MS',
      'TEST_DATABASE_URL',
    ]);
  });
});

describe('S32-C3 数据源切换 checklist · 6 项齐备与双向棘轮', () => {
  it('runbook 含「切换数据源前必须过的 6 项」节，且 6 项逐字等于规范清单', () => {
    const doc = readRunbook();
    expect(doc).toContain(SWITCH_CHECKLIST_SECTION);
    expect(SWITCH_CHECKLIST_ITEMS.length).toBe(6);
    expect(parseSwitchChecklistItems(doc)).toEqual([...SWITCH_CHECKLIST_ITEMS]);
    expect(checkSwitchChecklistText(doc)).toEqual([]);
    // 已并入总棘轮：总校验同时覆盖开关矩阵与 checklist
    expect(checkRunbook(REPO_ROOT).problems).toEqual([]);
  });

  it('每项都带「证据命令」而不是只有口号（六项各自点名可复跑的命令/用例）', () => {
    const doc = readRunbook();
    const section = doc.slice(doc.indexOf(SWITCH_CHECKLIST_SECTION));
    for (const evidence of [
      'bun test tests/unit/healthProfileSourcePort.test.ts',
      'assertNoWriteStatements',
      'FHIR_HTTP_MAX_BODY_BYTES=8MiB',
      'healthProfileFhirTransport.test.ts',
      'Retry-After',
      'HEALTH_PROFILE_SOURCE` 置回 `memory`',
    ]) {
      expect(section).toContain(evidence);
    }
  });

  it('反证：删掉整个 checklist 节 → 红（删节即视为守护失效）', () => {
    const drifted = readRunbook().replace(`${SWITCH_CHECKLIST_SECTION}\n`, '');
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('缺少「## 切换数据源前必须过的 6 项」节');
  });

  it('反证：删掉其中一项 → 红（必须逐项点名）', () => {
    const drifted = readRunbook()
      .split('\n')
      .filter((line) => !line.startsWith('4. **探针零外发**'))
      .join('\n');
    expect(checkSwitchChecklistText(drifted).join('\n')).toContain('切换 checklist 缺少项：探针零外发');
  });

  it('反证：私自加第 7 项 → 红（清单口径变更必须走代码与测试）', () => {
    const drifted = readRunbook().replace(
      `${SWITCH_CHECKLIST_SECTION}`,
      `${SWITCH_CHECKLIST_SECTION}\n\n0. **顺手加的第 7 项**：不是规范清单。`,
    );
    // 该项会出现在节首、被解析为未登记项
    expect(checkSwitchChecklistText(drifted).join('\n')).toContain('未登记项：顺手加的第 7 项');
  });

  it('反证：重复登记同一项 → 红', () => {
    const drifted = readRunbook().replace(
      '6. **回滚到 memory 一行装配**',
      '6. **回滚到 memory 一行装配**\n6. **回滚到 memory 一行装配**',
    );
    expect(checkSwitchChecklistText(drifted).join('\n')).toContain('重复项');
  });

  it('FHIR 两行不再声称「桩 / SOURCE_NOT_IMPLEMENTED / 零网络」，改为真实传输但仍未装配的口径', () => {
    const doc = readRunbook();
    expect(doc).not.toContain('SOURCE_NOT_IMPLEMENTED');
    expect(doc).not.toContain('本阶段为**桩**');
    expect(doc).toContain('默认未装配、`configured=false`、路由仍走 `memory`');
    expect(doc).toContain('`redirect:\'error\'` 禁跟随');
    expect(doc).toContain('application/fhir+json');
    expect(doc).toContain('响应体上限 8MiB');
    expect(doc).toContain('分页跳数上限 3');
    expect(doc).not.toContain('已启用');
  });

  it('FHIR 两行带 S33-C2 配置自检口径：https 或 loopback、token ≥16、禁 userinfo/查询/片段、尾斜杠归一', () => {
    const doc = readRunbook();
    expect(doc).toContain('只允许 `https://`，或 `http://` + loopback 主机');
    expect(doc).toContain('禁 userinfo、禁查询串、禁片段');
    expect(doc).toContain('路径尾斜杠归一且不得出现 `//`');
    expect(doc).toContain('长度 ≥ 16 字符');
    expect(doc).toContain('构造期自检 fail-closed');
    expect(doc).toContain('`FHIR_GATEWAY_TOKEN_MIN_LENGTH=16`');
  });
});

describe('S35-C2 `/source` 与 `/transport` 值班处置 · 节与码表齐备（双向棘轮）', () => {
  it('节存在且 5 项逐字等于规范清单', () => {
    const doc = readRunbook();
    expect(doc).toContain(OPS_ENDPOINT_TRIAGE_SECTION);
    expect(OPS_ENDPOINT_TRIAGE_ITEMS.length).toBe(5);
    expect(parseNumberedItems(doc, OPS_ENDPOINT_TRIAGE_SECTION)).toEqual([...OPS_ENDPOINT_TRIAGE_ITEMS]);
    expect(checkOpsEndpointTriageText(doc)).toEqual([]);
    // 已并入总棘轮
    expect(checkRunbook(REPO_ROOT).problems).toEqual([]);
  });

  it('reason 码表覆盖真实原因码：直连三类 + FHIR 配置全码 + 装配等价码', () => {
    const doc = readRunbook();
    for (const code of [
      'TEST_DATABASE_URL_MISSING',
      'FORBIDDEN_DATABASE',
      'INVALID_CONNECTION_STRING',
      'base-url-missing',
      'token-missing',
      'base-url-scheme-not-https-or-loopback',
      'base-url-has-userinfo',
      'base-url-has-query',
      'base-url-has-fragment',
      'base-url-has-double-slash',
      'base-url-unparsable',
      'token-too-short-min-16',
      'SOURCE_NOT_CONFIGURED',
    ]) {
      expect(doc).toContain(`\`${code}\``);
    }
    expect(doc).toContain('| `reasonCode` | 含义 | 谁看 | 做什么 |');
  });

  it('写明审计口径（患者维度不适用）与「禁止外发」红线', () => {
    const doc = readRunbook();
    expect(doc).toContain('`not-applicable`');
    expect(doc).toContain('`endpoint:<path>`');
    expect(doc).toContain('绝不伪造 patientRef');
    expect(doc).toContain('不新增第五码');
    expect(doc).toContain('禁止把 `baseOrigin` 或令牌状态发到外部群');
    expect(doc).toContain('令牌原文、长度、`Authorization` 头在任何场景都不得出现');
  });

  it('反证：删掉整个处置节 → 红', () => {
    const drifted = readRunbook().replace(`${OPS_ENDPOINT_TRIAGE_SECTION}\n`, '');
    const result = checkRunbookText(drifted, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain(`缺少「${OPS_ENDPOINT_TRIAGE_SECTION}」节`);
  });

  it('反证：删掉「禁止外发」一项 → 红（红线项不得被稀释）', () => {
    const drifted = readRunbook()
      .split('\n')
      .filter((line) => !line.startsWith('5. **禁止把 `baseOrigin`'))
      .join('\n');
    expect(checkOpsEndpointTriageText(drifted).join('\n')).toContain('运维端点处置缺少项：禁止把 `baseOrigin` 或令牌状态发到外部群');
  });

  it('反证：私自加第 6 项 → 红（口径变更必须走代码与测试）', () => {
    const drifted = readRunbook().replace(
      `${OPS_ENDPOINT_TRIAGE_SECTION}`,
      `${OPS_ENDPOINT_TRIAGE_SECTION}\n\n6. **顺手加的一项**：不是规范清单。`,
    );
    expect(checkOpsEndpointTriageText(drifted).join('\n')).toContain('未登记项：顺手加的一项');
  });

  it('反证：重复登记同一项 → 红', () => {
    const drifted = readRunbook().replace(
      '3. **`/transport` 先分清三态**',
      '3. **`/transport` 先分清三态**\n3. **`/transport` 先分清三态**',
    );
    expect(checkOpsEndpointTriageText(drifted).join('\n')).toContain('重复项');
  });
});

describe('S39-C3 集成测试库前置检查 · 节与证据字面齐备（双向棘轮）', () => {
  it('节存在且 4 项逐字等于规范清单，正文含 pg_isready / accepting connections / pg_ctl / 测试库库名', () => {
    const text = readRunbook();
    expect(text).toContain(TEST_DB_PREFLIGHT_SECTION);
    expect(parseNumberedItems(text, TEST_DB_PREFLIGHT_SECTION)).toEqual([...TEST_DB_PREFLIGHT_ITEMS]);
    for (const token of TEST_DB_PREFLIGHT_TOKENS) expect(text).toContain(token);
    expect(checkTestDbPreflightText(text)).toEqual([]);
  });

  it('checkRunbook 整体把新节并入棘轮：删节即红（不是“另开一套”旁路校验）', () => {
    const text = readRunbook();
    const removed = text.slice(0, text.indexOf(TEST_DB_PREFLIGHT_SECTION));
    const result = checkRunbookText(removed, REPO_ROOT);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain(TEST_DB_PREFLIGHT_SECTION);
  });

  it('反证：删掉「停止态先 pg_ctl start」一项 → 红', () => {
    const drifted = readRunbook().replace('2. **停止态先 `pg_ctl start -D C:\\postgres\\data2`**', '2. **随便先看看**');
    expect(checkTestDbPreflightText(drifted).join('\n')).toContain('测试库前置检查缺少项');
  });

  it('反证：私自加第 5 项 → 红（口径变更必须走代码与测试）', () => {
    const drifted = readRunbook().replace(
      '4. **环境阻塞不得写成通过**',
      '4. **环境阻塞不得写成通过**\n5. **顺手加的一项**：无出处',
    );
    expect(checkTestDbPreflightText(drifted).join('\n')).toContain('未登记项：顺手加的一项');
  });

  it('反证：重复登记同一项 → 红', () => {
    const drifted = readRunbook().replace(
      '3. **只对 `jl_s10_it` 跑集成**',
      '3. **只对 `jl_s10_it` 跑集成**\n3. **只对 `jl_s10_it` 跑集成**',
    );
    expect(checkTestDbPreflightText(drifted).join('\n')).toContain('重复项');
  });

  it('反证：把 pg_isready 证据字面删掉（改写为模糊措辞）→ 红', () => {
    const drifted = readRunbook().replaceAll('pg_isready', '检查一下');
    expect(checkTestDbPreflightText(drifted).join('\n')).toContain('缺少关键证据字面');
  });
});

