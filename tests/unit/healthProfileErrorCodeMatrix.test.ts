/**
 * S33-C3 错误码三侧贯通棘轮（自证 + 反证）
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { HEALTH_PROFILE_SOURCE_ERROR_CODES } from '../../src/bff/agents/healthProfileSource';
import {
  buildMatrix,
  checkErrorCodeMatrix,
  collectAndCheck,
  deriveRow,
  HTTP_ONLY_FRONT_REASONS,
  parseWebContract,
  renderMarkdown,
  ROUTE_CODE_WIRING,
} from '../../scripts/ci/healthProfileErrorCodeMatrix';

const ROOT = resolve(import.meta.dir, '../..');
const WEB_PATH = resolve(ROOT, 'web/src/api/healthProfile.ts');
const ROUTE_PATH = resolve(ROOT, 'src/bff/routes/healthProfile.ts');
const DOC_PATH = resolve(ROOT, 'docs/api/health-profile-error-codes.generated.md');

const webText = readFileSync(WEB_PATH, 'utf8');
const routeText = readFileSync(ROUTE_PATH, 'utf8');
const web = parseWebContract(webText);

function checkWith(overrides: { matrix?: ReturnType<typeof buildMatrix>; backendCodes?: string[]; webText?: string; routeText?: string }) {
  return checkErrorCodeMatrix({
    matrix: overrides.matrix ?? buildMatrix(),
    backendCodes: overrides.backendCodes ?? HEALTH_PROFILE_SOURCE_ERROR_CODES,
    web: overrides.webText ? parseWebContract(overrides.webText) : web,
    webText: overrides.webText ?? webText,
    routeText: overrides.routeText ?? routeText,
  });
}

describe('S33-C3 错误码矩阵 · 自证', () => {
  it('后端 16 码全登记，且每行声明与运行时实算一致（无手抄漂移）', () => {
    const { matrix, problems } = collectAndCheck();
    expect(problems).toEqual([]);
    expect(matrix.length).toBe(16);
    expect(new Set(matrix.map((row) => row.code)).size).toBe(16);
    for (const row of matrix) expect(deriveRow(row.code)).toEqual(row);
  });

  it('前端联合类型 = 文案表键 = 6 个，且矩阵/HTTP 层双向覆盖（无未登记码）', () => {
    expect(web.reasons.length).toBe(6);
    expect(new Set(web.reasons)).toEqual(new Set(web.textKeys));
    const targets = new Set([...buildMatrix().map((row) => row.front), ...HTTP_ONLY_FRONT_REASONS.map((item) => item.reason)]);
    expect(new Set<string>([...targets])).toEqual(new Set(web.reasons));
  });

  it('HTTP 层独有码（401/403、404、无状态）在源码里有分支字面证据', () => {
    for (const item of HTTP_ONLY_FRONT_REASONS) expect(webText).toContain(item.evidence);
  });

  it('新码（SOURCE_NOT_CONFIGURED / SOURCE_NOT_IMPLEMENTED）落点明确：503 未就绪 / 500 未归类', () => {
    const notConfigured = deriveRow('SOURCE_NOT_CONFIGURED');
    expect(notConfigured).toMatchObject({ httpStatus: 503, businessCode: 'SERVICE_NOT_READY', front: 'SERVICE_NOT_READY' });
    const notImplemented = deriveRow('SOURCE_NOT_IMPLEMENTED');
    expect(notImplemented).toMatchObject({ httpStatus: 500, businessCode: 'INTERNAL_ERROR', front: 'UNKNOWN' });
    // 用户可见文案不得写成已启用/已同步
    expect(webText).not.toContain('已启用');
    expect(webText).not.toContain('已同步');
    expect(webText).not.toContain('已就绪');
  });

  it('路由落码单一来源表达式存在（businessCode → SERVICE_UNAVAILABLE/INTERNAL_ERROR）', () => {
    expect(routeText).toContain(ROUTE_CODE_WIRING);
  });

  it('生成文档与当前矩阵逐字一致（--check 语义）', () => {
    const rendered = renderMarkdown(buildMatrix());
    expect(readFileSync(DOC_PATH, 'utf8')).toBe(rendered);
  });
});

describe('S33-C3 错误码矩阵 · 反证（漂移必须变红）', () => {
  it('后端新增码未登记矩阵 → 红', () => {
    const problems = checkWith({ backendCodes: [...HEALTH_PROFILE_SOURCE_ERROR_CODES, 'NEW_CODE_S34'] });
    expect(problems.join('\n')).toContain('后端枚举码未登记到矩阵：NEW_CODE_S34');
  });

  it('矩阵声明与运行时实算不一致（把 503 改成 500）→ 红', () => {
    const drifted = buildMatrix();
    drifted[0] = { ...drifted[0], httpStatus: 503 };
    const problems = checkWith({ matrix: drifted });
    expect(problems.join('\n')).toContain('矩阵声明与运行时实算不一致');
  });

  it('前端文案表漏一个原因 → 红（覆盖全集，缺一即失败）', () => {
    const driftedWeb = webText.replace("  UNKNOWN: '画像加载失败（未归类错误）：不做推测性展示，请携 traceId 反馈运维定位。',\n", '');
    const problems = checkWith({ webText: driftedWeb });
    expect(problems.join('\n')).toContain('前端失败原因缺文案：UNKNOWN');
  });

  it('前端私自加原因（未登记来源）→ 红（反向棘轮）', () => {
    const driftedUnion = webText.replace("  | 'UNKNOWN';", "  | 'UNKNOWN'\n  | 'SYNCED';");
    const unionProblems = checkWith({ webText: driftedUnion }).join('\n');
    expect(unionProblems).toContain('前端失败原因缺文案：SYNCED');
    expect(unionProblems).toContain('前端原因无后端来源登记：SYNCED');

    const driftedTable = webText.replace(
      "  UNKNOWN: '画像加载失败（未归类错误）：不做推测性展示，请携 traceId 反馈运维定位。',",
      "  UNKNOWN: '画像加载失败（未归类错误）：不做推测性展示，请携 traceId 反馈运维定位。',\n  SYNCED: '数据已同步完成。',",
    );
    expect(checkWith({ webText: driftedTable }).join('\n')).toContain('前端文案表出现未登记原因：SYNCED');
  });

  it('文案出现假绿灯「已启用 / 已同步」→ 红', () => {
    const driftedWeb = webText.replace(
      '画像服务暂未就绪（503/50300）：请稍后重试，不降级展示缓存或历史数据。',
      '画像服务已启用并已同步：请稍后重试。',
    );
    const problems = checkWith({ webText: driftedWeb });
    expect(problems.join('\n')).toContain('假绿灯表述「已启用」');
  });

  it('路由删掉单一来源表达式 → 红', () => {
    const problems = checkWith({ routeText: routeText.replace(ROUTE_CODE_WIRING, 'undefined') });
    expect(problems.join('\n')).toContain('businessCode → 响应码的单一来源表达式');
  });

  it('前端删掉 HTTP 层独有分支证据（404 分支）→ 红', () => {
    const driftedWeb = webText.replace('status === 404 || code === ApiErrorCode.NOT_FOUND', 'status === 404');
    const problems = checkWith({ webText: driftedWeb });
    expect(problems.join('\n')).toContain('缺少 HTTP 层独有码的分支证据（NO_ENTRIES）');
  });
});

