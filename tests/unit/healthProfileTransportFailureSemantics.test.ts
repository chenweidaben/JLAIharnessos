import { beforeEach, describe, expect, it } from 'bun:test';
import {
  FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE,
  getFhirTransportReport,
  markFhirTransportAssembled,
  recordFhirTransportFailure,
  recordFhirTransportOperationOutcome,
  recordFhirTransportRequestStarted,
  recordFhirTransportResponse,
  resetFhirTransportMetrics,
} from '../../src/bff/agents/healthProfileFhirTransportMetrics';
import { getProfileEvidenceBucketReport } from '../../src/bff/agents/healthProfileEvidenceBuckets';
import { OPERATION_OUTCOME_ISSUE_CODES } from '../../src/bff/agents/healthProfileOperationOutcome';

/**
 * r80 / S61-C2 反证：**本地失败分类必须映射成 FHIR 语义码进分桶**，不许全塌成上游自称的 `processing`。
 *
 * r79 实测 `c-breaker-state`：`lastOperationOutcomeCode="processing"` + `codes={processing:3}`，
 * 而三次其实是 `CONNECTION` 失败 —— 监控看不出病因。本文件锁死两条并存口径：
 *  ① 上游声称码照记（证据）；
 *  ② 本地分类映射码另记（病因），且两者互不覆盖。
 */

describe('S61-C2 映射表本身：逐类对码，且全部落在 FHIR issue-type 白名单内', () => {
  it('六类映射齐全且右列都是 OPERATION_OUTCOME_ISSUE_CODES 成员', () => {
    const mapping = FHIR_TRANSPORT_FAILURE_TO_ISSUE_CODE;
    expect(mapping).toEqual({
      timeout: 'timeout',
      'redirect-rejected': 'exception',
      'body-too-large': 'too-long',
      connection: 'transient',
      'rate-limited': 'throttled',
      'server-error': 'transient',
    });
    const whitelist = new Set<string>(OPERATION_OUTCOME_ISSUE_CODES as readonly string[]);
    for (const code of Object.values(mapping)) expect(whitelist.has(code)).toBe(true);
  });
});

describe('S61-C2 失败四类 → 分桶语义码（每条单独取证，其余不动）', () => {
  beforeEach(() => resetFhirTransportMetrics());

  it('timeout → buckets{timeout:1}，window 只涨 timeouts，lastErrorCode 逐字保留', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportFailure('timeout', 'PROFILE_READ_TIMEOUT');
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ timeout: 1 });
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      timeouts: 1,
      status429: 0,
      redirectRejected: 0,
      bodyTooLarge: 0,
      status5xx: 0,
      lastErrorCode: 'PROFILE_READ_TIMEOUT',
    });
  });

  it('redirect-rejected → buckets{exception:1}，window 只涨 redirectRejected', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportFailure('redirect-rejected', 'PROFILE_READ_QUERY');
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ exception: 1 });
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      redirectRejected: 1,
      timeouts: 0,
      bodyTooLarge: 0,
      status429: 0,
      status5xx: 0,
      lastErrorCode: 'PROFILE_READ_QUERY',
    });
  });

  it('body-too-large → buckets{too-long:1}，window 只涨 bodyTooLarge', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportFailure('body-too-large', 'PROFILE_READ_LIMIT_EXCEEDED');
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ 'too-long': 1 });
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      bodyTooLarge: 1,
      timeouts: 0,
      redirectRejected: 0,
      lastErrorCode: 'PROFILE_READ_LIMIT_EXCEEDED',
    });
  });

  it('connection → buckets{transient:1}，window 计数器全部不动（连接失败没状态码、没字节）', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportFailure('connection', 'PROFILE_READ_CONNECTION');
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ transient: 1 });
    expect(getFhirTransportReport().window).toMatchObject({
      requests: 1,
      status429: 0,
      status5xx: 0,
      timeouts: 0,
      redirectRejected: 0,
      bodyTooLarge: 0,
      responseBytes: 0,
      lastErrorCode: 'PROFILE_READ_CONNECTION',
    });
  });
});

describe('S61-C2 响应类（429 / 5xx）在 `recordFhirTransportResponse` 就地分类', () => {
  beforeEach(() => resetFhirTransportMetrics());

  it('429 → buckets{throttled:1} 且 status429 只涨 1', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportResponse(429, 0);
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ throttled: 1 });
    expect(getFhirTransportReport().window).toMatchObject({ status429: 1, status5xx: 0, lastErrorCode: 'PROFILE_READ_CONNECTION' });
  });

  it('5xx → buckets{transient:1} 且 status5xx 只涨 1（429 不涨）', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportResponse(503, 0);
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ transient: 1 });
    expect(getFhirTransportReport().window).toMatchObject({ status429: 0, status5xx: 1, lastErrorCode: 'PROFILE_READ_CONNECTION' });
  });

  it('2xx 成功响应不产生任何分类键（反向：不是"凡响应都记码"）', () => {
    markFhirTransportAssembled();
    recordFhirTransportRequestStarted(0);
    recordFhirTransportResponse(200, 42);
    expect(getProfileEvidenceBucketReport()).toBeNull();
    expect(getFhirTransportReport().window).toMatchObject({ status429: 0, status5xx: 0, responseBytes: 42 });
  });
});

describe('S61-C2 双轴并存：上游声称码与本地分类码互不覆盖（r79 塌陷现象的根治）', () => {
  beforeEach(() => resetFhirTransportMetrics());

  it('三次"上游回 processing + 本地实测连接失败" → {processing:3, transient:3}，病因可见', () => {
    markFhirTransportAssembled();
    for (let i = 0; i < 3; i += 1) {
      recordFhirTransportRequestStarted(0);
      recordFhirTransportOperationOutcome('processing');
      recordFhirTransportFailure('connection', 'PROFILE_READ_CONNECTION');
    }
    const codes = getProfileEvidenceBucketReport()?.codes;
    expect(codes).toEqual({ processing: 3, transient: 3 });
    // 上游证据轴语义不变：`lastOperationOutcomeCode` 仍是上游声称的那个码
    expect(getFhirTransportReport().lastOperationOutcomeCode).toBe('processing');
    // 病因轴在 window 上仍可辨：权威错误码 + 六类原因码
    expect(getFhirTransportReport().window?.lastErrorCode).toBe('PROFILE_READ_CONNECTION');
  });

  it('反向：不对分页拒绝码做任何"再分类"（端口层拒绝不产生分类键）', () => {
    markFhirTransportAssembled();
    recordFhirTransportOperationOutcome('PAGINATION_MULTIPLE_NEXT');
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ PAGINATION_MULTIPLE_NEXT: 1 });
  });

  it('反向：未登记的"上游自由文本码"仍只进 OTHER，映射表不会被它绕过', () => {
    markFhirTransportAssembled();
    recordFhirTransportOperationOutcome('CONNECTION-UPSTREAM-SAYS-5xx');
    expect(getProfileEvidenceBucketReport()?.codes).toEqual({ OTHER: 1 });
  });
});
