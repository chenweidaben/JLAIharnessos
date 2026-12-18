/**
 * r81 / S62-C2：画像读路径结构化变异 Fuzz —— 纯函数单测（变异器 / 判据器）
 *
 * 覆盖：
 *  - PRNG 确定性（同种子同序列，不依赖 Math.random）；
 *  - 案例生成：总数 ≥1000、每维 ≥100、id 唯一、种子可复现；
 *  - 信封形态分类、原因码抽取、枚举口径核对；
 *  - 四条恒定断言 A/B/C/D 的放行与判红路径。
 *
 * 不连真实 BFF、不触网、不碰库；真实子进程装配由 scripts/ci/profileBundleFuzz.ts 负责。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';

import {
  buildBaseBundle,
  classifyBodyShape,
  collectUnregisteredCodes,
  DIMENSIONS,
  evaluateAssertions,
  generateAllCases,
  mulberry32,
  reasonTagFromMessage,
  type FuzzObserved,
} from '../../scripts/ci/profileBundleFuzzCore.js';

const POLICY = { maxDurationMs: 5000, maxRssBytes: 256 * 1024 * 1024 };

function healthyObserved(overrides: Partial<FuzzObserved> = {}): FuzzObserved {
  return {
    fetchError: null,
    httpStatus: 200,
    bodyText: '{"code":0,"message":"ok","data":{"snapshot":{"missing":[]}}}',
    parsed: { code: 0, message: 'ok', data: { snapshot: { missing: [] } } },
    reasonTag: null,
    transport: { lastErrorCode: null, lastOperationOutcomeCode: null, evidenceBucketsCodes: [] },
    missingCodes: [],
    mockRequestCount: 1,
    externalRequests: 0,
    dbConnections: 0,
    durationMs: 12,
    rssPeakBytes: 80 * 1024 * 1024,
    childAlive: true,
    ...overrides,
  };
}

describe('mulberry32 确定性', () => {
  it('同种子两次产出逐值一致', () => {
    const a = mulberry32(810127);
    const b = mulberry32(810127);
    for (let i = 0; i < 100; i += 1) expect(a()).toEqual(b());
  });

  it('不同种子序列不同', () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    expect(a()).not.toEqual(b());
  });
});

describe('案例生成', () => {
  const cases = generateAllCases(810127);

  it('总数 ≥1000', () => {
    expect(cases.length).toBeGreaterThanOrEqual(1000);
  });

  it('每维 ≥100 例', () => {
    for (const dim of DIMENSIONS) {
      const count = cases.filter((c) => c.dimension === dim.id).length;
      expect(count).toBeGreaterThanOrEqual(100);
    }
  });

  it('案例 id 唯一且非空', () => {
    const ids = cases.map((c) => c.id);
    expect(new Set(ids).size).toEqual(ids.length);
    for (const id of ids) expect(id.length).toBeGreaterThan(0);
  });

  it('同一种子可复现（逐例 body 一致）', () => {
    const again = generateAllCases(810127);
    expect(again.length).toEqual(cases.length);
    for (let i = 0; i < cases.length; i += 1) {
      expect(again[i].body).toEqual(cases[i].body);
      expect(again[i].mutation).toEqual(cases[i].mutation);
    }
  });

  it('基准 Bundle 含六类资源', () => {
    const bundle = buildBaseBundle();
    const entries = bundle.entry as unknown[];
    expect(entries.length).toEqual(6);
  });
});

describe('信封形态分类', () => {
  it('空体 → empty', () => {
    expect(classifyBodyShape('   ')).toEqual('empty');
  });

  it('HTML → html', () => {
    expect(classifyBodyShape('<html><body>500</body></html>')).toEqual('html');
    expect(classifyBodyShape('<!doctype html>')).toEqual('html');
  });

  it('裸堆栈/错误 → stack', () => {
    expect(classifyBodyShape('TypeError: Cannot read properties of null')).toEqual('stack');
    expect(classifyBodyShape('    at handle (server.ts:12:3)')).toEqual('stack');
  });

  it('JSON → json', () => {
    expect(classifyBodyShape('{"code":0,"message":"ok","data":null}')).toEqual('json');
  });
});

describe('原因码抽取', () => {
  it('抽取括号内原因码', () => {
    expect(reasonTagFromMessage('上游不可用 [PROFILE_READ_TIMEOUT]')).toEqual('PROFILE_READ_TIMEOUT');
    expect(reasonTagFromMessage('参数非法 [ASOF_INVALID]')).toEqual('ASOF_INVALID');
  });

  it('无括号 → null', () => {
    expect(reasonTagFromMessage('ok')).toBeNull();
    expect(reasonTagFromMessage(42)).toBeNull();
  });
});

describe('枚举口径核对（判据 B）', () => {
  it('全部在枚举内 → 未登记码为空', () => {
    const bad = collectUnregisteredCodes(healthyObserved());
    expect(bad).toEqual([]);
  });

  it('注入未登记业务码/状态码/原因码/证据码/missing 码 → 逐条命中', () => {
    const observed = healthyObserved({
      httpStatus: 418,
      parsed: { code: 99999, message: 'x [FAKE_TAG]', data: { snapshot: { missing: [{ code: 'FAKE_MISSING' }] } } },
      reasonTag: 'FAKE_TAG',
      transport: {
        lastErrorCode: 'FAKE_SOURCE',
        lastOperationOutcomeCode: 'FAKE_OP',
        evidenceBucketsCodes: ['FAKE_BUCKET'],
      },
      missingCodes: ['FAKE_MISSING'],
    });
    const bad = collectUnregisteredCodes(observed);
    const fields = bad.map((b) => b.field);
    expect(fields).toContain('code');
    expect(fields).toContain('httpStatus');
    expect(fields).toContain('reasonTag');
    expect(fields).toContain('missing.code');
    expect(fields).toContain('lastErrorCode');
    expect(fields).toContain('lastOperationOutcomeCode');
    expect(fields).toContain('evidenceBucket');
  });

  it('传输层未装配（null）不产生未登记码', () => {
    const bad = collectUnregisteredCodes(healthyObserved({ transport: null }));
    expect(bad).toEqual([]);
  });
});

describe('四条恒定断言', () => {
  it('健康观测 → A/B/C/D 全绿', () => {
    const result = evaluateAssertions(healthyObserved(), POLICY);
    expect(result.passed).toBe(true);
    expect(result.assertions.map((a) => a.name)).toEqual(['A', 'B', 'C', 'D']);
    for (const a of result.assertions) expect(a.pass).toBe(true);
  });

  it('fetch 错误 / 进程退出 / 空体 / HTML / 堆栈 / 缺信封字段 → A 判红', () => {
    const a1 = evaluateAssertions(healthyObserved({ fetchError: 'ECONNREFUSED' }), POLICY);
    expect(a1.assertions[0].pass).toBe(false);

    const a2 = evaluateAssertions(healthyObserved({ childAlive: false }), POLICY);
    expect(a2.assertions[0].pass).toBe(false);

    const a3 = evaluateAssertions(healthyObserved({ bodyText: '', parsed: null }), POLICY);
    expect(a3.assertions[0].pass).toBe(false);

    const a4 = evaluateAssertions(healthyObserved({ bodyText: '<html>502</html>', parsed: null }), POLICY);
    expect(a4.assertions[0].pass).toBe(false);

    const a5 = evaluateAssertions(healthyObserved({ bodyText: 'SyntaxError: bad', parsed: null }), POLICY);
    expect(a5.assertions[0].pass).toBe(false);

    const a6 = evaluateAssertions(
      healthyObserved({ parsed: { code: 'x', message: 'm' } as unknown as Record<string, unknown> }),
      POLICY,
    );
    expect(a6.assertions[0].pass).toBe(false);
  });

  it('未登记码 → B 判红', () => {
    const observed = healthyObserved({
      reasonTag: 'FAKE_TAG',
      transport: { lastErrorCode: 'FAKE_SOURCE', lastOperationOutcomeCode: null, evidenceBucketsCodes: [] },
    });
    const result = evaluateAssertions(observed, POLICY);
    expect(result.assertions[1].pass).toBe(false);
  });

  it('真实出网 / 库连接非零 / mock 未收到请求 → C 判红', () => {
    const c1 = evaluateAssertions(healthyObserved({ externalRequests: 1 }), POLICY);
    expect(c1.assertions[2].pass).toBe(false);

    const c2 = evaluateAssertions(healthyObserved({ dbConnections: 2 }), POLICY);
    expect(c2.assertions[2].pass).toBe(false);

    const c3 = evaluateAssertions(healthyObserved({ mockRequestCount: 0 }), POLICY);
    expect(c3.assertions[2].pass).toBe(false);
  });

  it('时长越界 / RSS 越界 / RSS 读不到 → D 判红', () => {
    const d1 = evaluateAssertions(healthyObserved({ durationMs: 9000 }), POLICY);
    expect(d1.assertions[3].pass).toBe(false);

    const d2 = evaluateAssertions(healthyObserved({ rssPeakBytes: 400 * 1024 * 1024 }), POLICY);
    expect(d2.assertions[3].pass).toBe(false);

    const d3 = evaluateAssertions(healthyObserved({ rssPeakBytes: null }), POLICY);
    expect(d3.assertions[3].pass).toBe(false);
  });
});
