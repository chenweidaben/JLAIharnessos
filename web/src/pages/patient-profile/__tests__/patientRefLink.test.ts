/**
 * S43-C2 深链解析/校验纯函数单测（`patientRefLink.ts`）
 *
 * 覆盖：合法 ref 放行；缺参 / 非法字符 / 超长；查询串携带 PHI 整链拒挂；
 * asOf / lookbackDays 合法透传与各非法口径；href 构造往返一致且绝不携带 PHI。
 * 纯函数测试不读 DOM、不打网络，仅注入固定时钟判定未来值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'vitest';

import {
  buildPatientProfileHref,
  resolvePatientProfileLink,
} from '@/pages/patient-profile/patientRefLink';

const FIXED_NOW = new Date('2026-12-13T00:00:00.000Z');
const LEGAL_ASOF = '2026-12-13T10:00:00Z';

describe('resolvePatientProfileLink · 放行口径', () => {
  it('合法 ref、空查询串：放行且 query 不补任何默认键', () => {
    const resolved = resolvePatientProfileLink({ param: 'p-s28', search: '' });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.patientRef).toBe('p-s28');
      expect(resolved.query).toEqual({});
    }
  });

  it('合法 asOf + lookbackDays：查询串原文原样透传，不改写、不补默认', () => {
    const resolved = resolvePatientProfileLink({
      param: 'Patient-p-s28',
      search: `asOf=${encodeURIComponent(LEGAL_ASOF)}&lookbackDays=30`,
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.patientRef).toBe('Patient-p-s28');
      expect(resolved.query).toEqual({ asOf: LEGAL_ASOF, lookbackDays: '30' });
    }
  });

  it('仅 asOf（无 lookbackDays）：query 只出现 asOf 键', () => {
    const resolved = resolvePatientProfileLink({ param: 'p-1', search: `asOf=${encodeURIComponent(LEGAL_ASOF)}` });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.query).toEqual({ asOf: LEGAL_ASOF });
  });
});

describe('resolvePatientProfileLink · patientRef 形状拦截（零请求口径）', () => {
  it.each([null, undefined, '', '   '])('缺参（%p）→ PATIENT_REF_MISSING', (param) => {
    const resolved = resolvePatientProfileLink({ param, search: '' });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.reason).toBe('PATIENT_REF_MISSING');
      expect(resolved.text).not.toBe('');
    }
  });

  it.each(['a b', 'a/b', '中文患者', 'p@ss', 'p#s', 'p+s'])(
    '字符集非法（%p）→ PATIENT_REF_INVALID',
    (param) => {
      const resolved = resolvePatientProfileLink({ param, search: '' });
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.reason).toBe('PATIENT_REF_INVALID');
        expect(resolved.text).not.toBe('');
      }
    },
  );

  it('长度 > 64 → PATIENT_REF_TOO_LONG（合法字符集也拒）', () => {
    const tooLong = 'a'.repeat(65);
    const resolved = resolvePatientProfileLink({ param: tooLong, search: '' });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('PATIENT_REF_TOO_LONG');
  });

  it('长度恰好 64 的合法字符集 → 放行', () => {
    const ok = 'a'.repeat(64);
    const resolved = resolvePatientProfileLink({ param: ok, search: '' });
    expect(resolved.ok).toBe(true);
  });
});

describe('resolvePatientProfileLink · PHI 键整链拒挂', () => {
  const phiKeys = [
    'name',
    'patientName',
    'idCard',
    'idNumber',
    'phone',
    'mobile',
    'tel',
    'address',
    'birthDate',
    'ssn',
    'email',
  ];

  it.each(phiKeys)('查询串携带 PHI 键 %s → LINK_CARRIES_PHI', (key) => {
    const resolved = resolvePatientProfileLink({ param: 'p-s28', search: `${key}=x` });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.reason).toBe('LINK_CARRIES_PHI');
      expect(resolved.text).not.toBe('');
    }
  });

  it('PHI 键大小写不敏感（NAME / Phone / EMAIL）', () => {
    for (const key of ['NAME', 'Phone', 'EMAIL']) {
      const resolved = resolvePatientProfileLink({ param: 'p-s28', search: `${key}=x` });
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) expect(resolved.reason).toBe('LINK_CARRIES_PHI');
    }
  });

  it('PHI 命中优先于查询参数放行判定', () => {
    const resolved = resolvePatientProfileLink({
      param: 'p-s28',
      search: `name=zhang&asOf=${encodeURIComponent(LEGAL_ASOF)}`,
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('LINK_CARRIES_PHI');
  });
});

describe('resolvePatientProfileLink · 查询参数非法口径（与页面/BFF 同源）', () => {
  it('重复 asOf → ASOF_DUPLICATE', () => {
    const resolved = resolvePatientProfileLink({
      param: 'p-s28',
      search: `asOf=${encodeURIComponent(LEGAL_ASOF)}&asOf=${encodeURIComponent('2026-12-13T11:00:00Z')}`,
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('ASOF_DUPLICATE');
  });

  it('晚于当前时刻的 asOf → ASOF_IN_FUTURE（注入固定时钟）', () => {
    const resolved = resolvePatientProfileLink(
      { param: 'p-s28', search: `asOf=${encodeURIComponent('2026-12-13T10:00:00Z')}` },
      FIXED_NOW,
    );
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('ASOF_IN_FUTURE');
  });

  it('日期-only asOf（无时区）→ ASOF_INVALID', () => {
    const resolved = resolvePatientProfileLink({ param: 'p-s28', search: 'asOf=2026-12-13' });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('ASOF_INVALID');
  });

  it('lookbackDays 非整数（小数/指数/符号/空值）→ LOOKBACK_DAYS_NOT_INTEGER', () => {
    for (const raw of ['3.5', '1e3', '-1', '']) {
      const resolved = resolvePatientProfileLink({
        param: 'p-s28',
        search: `asOf=${encodeURIComponent(LEGAL_ASOF)}&lookbackDays=${raw}`,
      });
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) expect(resolved.reason).toBe('LOOKBACK_DAYS_NOT_INTEGER');
    }
  });

  it('缺 asOf 仅给 lookbackDays → LOOKBACK_DAYS_WITHOUT_ASOF', () => {
    const resolved = resolvePatientProfileLink({ param: 'p-s28', search: 'lookbackDays=30' });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('LOOKBACK_DAYS_WITHOUT_ASOF');
  });

  it('lookbackDays 越界（3651）→ LOOKBACK_DAYS_OUT_OF_RANGE', () => {
    const resolved = resolvePatientProfileLink({
      param: 'p-s28',
      search: `asOf=${encodeURIComponent(LEGAL_ASOF)}&lookbackDays=3651`,
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('LOOKBACK_DAYS_OUT_OF_RANGE');
  });

  it('重复 lookbackDays → LOOKBACK_DAYS_DUPLICATE', () => {
    const resolved = resolvePatientProfileLink({
      param: 'p-s28',
      search: `asOf=${encodeURIComponent(LEGAL_ASOF)}&lookbackDays=7&lookbackDays=30`,
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.reason).toBe('LOOKBACK_DAYS_DUPLICATE');
  });

  it('失败文案为固定码表文案，不回显入参原文', () => {
    const resolved = resolvePatientProfileLink({ param: 'p-s28', search: 'asOf=not-a-date' });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.text).toBe(
        'asOf 必须是带时区的 ISO-8601 时刻，例如 2026-12-13T10:00:00Z 或 2026-12-13T18:00:00+08:00',
      );
      expect(resolved.text).not.toContain('not-a-date');
    }
  });
});

describe('buildPatientProfileHref · 构造与往返', () => {
  it('仅 ref：href 不带任何查询键', () => {
    expect(buildPatientProfileHref('p-s28')).toBe('/patient-profile/p-s28');
  });

  it('href 只携带 asOf / lookbackDays，值经 encodeURIComponent', () => {
    const href = buildPatientProfileHref('p-s28', { asOf: LEGAL_ASOF, lookbackDays: 30 });
    expect(href).toBe(`/patient-profile/p-s28?asOf=${encodeURIComponent(LEGAL_ASOF)}&lookbackDays=30`);
    expect(href).not.toContain('name=');
    expect(href).not.toContain('phone=');
  });

  it('构造时传入的未知键一律丢弃，绝不进入 href', () => {
    const extra = { asOf: LEGAL_ASOF, lookbackDays: 7, name: 'zhang', phone: 'nope' };
    const href = buildPatientProfileHref('p-s28', extra);
    expect(href).not.toContain('name=');
    expect(href).not.toContain('phone=');
    expect(href).not.toContain('address=');
  });

  it('往返一致：build 产物可被 resolve 原样解析（ref 与两个查询键不漂移）', () => {
    const href = buildPatientProfileHref('Patient-p-s28', { asOf: LEGAL_ASOF, lookbackDays: 30 });
    const [, search = ''] = href.split('?');
    const resolved = resolvePatientProfileLink({ param: 'Patient-p-s28', search });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.patientRef).toBe('Patient-p-s28');
      expect(resolved.query).toEqual({ asOf: LEGAL_ASOF, lookbackDays: '30' });
    }
  });

  it('无查询参数的 href 往返：query 为空对象', () => {
    const href = buildPatientProfileHref('p-s28');
    const [, search = ''] = href.split('?');
    const resolved = resolvePatientProfileLink({ param: 'p-s28', search });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.query).toEqual({});
  });
});
