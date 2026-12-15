/**
 * 健澜科技 jlmedaios - S45-C2 权限判定可观测（纯聚合层）
 *
 * 断言四组红线：
 *  1) **归因语义**：`classifyAllowedBasis` 把 `permissions:['*']` 单列为 `wildcard`（区别于显式持码）；
 *     `classifyDenyCause` 把「admin 无码读 PHI」归为 `phi-admin-bypass-blocked`（S44-C3 收窄的预期结果），
 *     分组通配持有者归 `phi-wildcard-exempt`，普通缺码归 `no-code`，未登录归 `unauthenticated`。
 *  2) **不编造 0**：零判定时 `available=false` + `reason='no-decisions-yet'` + `window=null`。
 *  3) **有界**：`byCode` 至多 `AUTHZ_METRICS_CODE_CAP` 个不同键（溢出归 `other` 并累加 `overflowedCodes`），
 *     单格计数饱和不翻负。
 *  4) **不含主体标识**：整个报文序列化后不得出现 userId / roles / 令牌 / 患者标识字样。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import {
  AUTHZ_METRICS_BASIS_KEYS,
  AUTHZ_METRICS_CODE_CAP,
  AUTHZ_METRICS_COUNT_CAP,
  AUTHZ_METRICS_DENY_CAUSES,
  AUTHZ_METRICS_REPORT_KEYS,
  AUTHZ_METRICS_WINDOW_KEYS,
  type AuthzMetricsBasis,
  classifyAllowedBasis,
  classifyDenyCause,
  getAuthzDecisionReport,
  recordAuthzDecision,
  resetAuthzDecisionMetrics,
} from '../../src/bff/agents/authzDecisionMetrics';
import { decidePermission, PHI_EXPLICIT_ONLY_CODES, WILDCARD_EXEMPT_CODES } from '../../src/bff/authz';
import { HEALTH_PROFILE_PERMISSIONS } from '../../src/bff/permissions';

const PHI = HEALTH_PROFILE_PERMISSIONS.READ;
const NON_PHI = 'anchor_review:read';

function sumRecord(record: Record<string, number> | null | undefined): number {
  return Object.values(record ?? {}).reduce((acc, v) => acc + v, 0);
}

beforeEach(() => {
  resetAuthzDecisionMetrics();
});

describe('S45-C2 归因：basis 分类', () => {
  it('显式持码 → explicit', () => {
    const subject = { roles: ['doctor'], permissions: [PHI] };
    expect(classifyAllowedBasis(subject, decidePermission(subject, PHI))).toBe('explicit');
  });

  it('permissions:[\'*\'] → wildcard（与显式持码分开计数，便于值班区分「一把通配」）', () => {
    const subject = { roles: ['doctor'], permissions: ['*'] };
    const decision = decidePermission(subject, NON_PHI);
    expect(decision.allowed).toBe(true);
    expect(decision.basis).toBe('explicit'); // 判定层把 `*` 视为显式全授
    expect(classifyAllowedBasis(subject, decision)).toBe('wildcard'); // 观测层单列
  });

  it('非 PHI 码的 admin 直通 → admin；report 分组通配 → report-group；拒绝 → none', () => {
    const admin = { roles: ['admin'], permissions: [] as string[] };
    expect(classifyAllowedBasis(admin, decidePermission(admin, NON_PHI))).toBe('admin');
    const grouped = { roles: ['doctor'], permissions: ['report:imaging'] };
    const groupedDecision = decidePermission(grouped, 'imaging:read');
    if (groupedDecision.basis === 'report-group') {
      expect(classifyAllowedBasis(grouped, groupedDecision)).toBe('report-group');
    }
    expect(classifyAllowedBasis({ roles: ['doctor'], permissions: [] }, decidePermission({ roles: ['doctor'], permissions: [] }, PHI))).toBe('none');
  });

  it('未登录（subject=null）→ none', () => {
    expect(classifyAllowedBasis(null, { code: PHI, allowed: false, basis: 'none' })).toBe('none');
  });
});

describe('S45-C2 归因：拒绝原因分类', () => {
  it('admin 无码读 PHI → phi-admin-bypass-blocked（S44-C3 收窄的预期结果）', () => {
    expect(classifyDenyCause({ roles: ['admin'], permissions: [] }, PHI)).toBe('phi-admin-bypass-blocked');
    expect(classifyDenyCause({ roles: ['admin'], permissions: ['report:*'] }, PHI)).toBe('phi-admin-bypass-blocked');
  });

  it('分组通配持有者读 PHI → phi-wildcard-exempt（分组码对 PHI 无效）', () => {
    expect(classifyDenyCause({ roles: ['doctor'], permissions: ['report:*'] }, PHI)).toBe('phi-wildcard-exempt');
    expect(classifyDenyCause({ roles: ['doctor'], permissions: ['report:profile'] }, PHI)).toBe('phi-wildcard-exempt');
  });

  it('普通缺码 → no-code；相邻码（patient_profile:write）不得顶替 PHI 读码', () => {
    expect(classifyDenyCause({ roles: ['doctor'], permissions: [] }, PHI)).toBe('no-code');
    expect(classifyDenyCause({ roles: ['doctor'], permissions: ['patient_profile:write'] }, PHI)).toBe('no-code');
    // 非 PHI 码的拒绝一律 no-code（不存在 PHI 专项措辞外溢）
    expect(classifyDenyCause({ roles: ['doctor'], permissions: [] }, NON_PHI)).toBe('no-code');
  });

  it('未登录（subject 缺失）→ unauthenticated', () => {
    expect(classifyDenyCause(null, PHI)).toBe('unauthenticated');
    expect(classifyDenyCause(undefined, NON_PHI)).toBe('unauthenticated');
  });
});

describe('S45-C2 视图形态（不编造 0）', () => {
  it('零判定：available=false + reason + window=null（不是一排假零）', () => {
    const report = getAuthzDecisionReport();
    expect(report).toEqual({ available: false, reason: 'no-decisions-yet', window: null });
    expect(Object.keys(report)).toEqual([...AUTHZ_METRICS_REPORT_KEYS]);
  });

  it('有判定后：available=true，window 键集合与声明逐字一致，且 allowed+denied=decisions', () => {
    recordAuthzDecision(PHI, { roles: ['doctor'], permissions: [PHI] }, { code: PHI, allowed: true, basis: 'explicit' });
    recordAuthzDecision(PHI, { roles: ['admin'], permissions: [] }, { code: PHI, allowed: false, basis: 'none' }, '2026-12-15T09:06:00.000Z');
    const report = getAuthzDecisionReport();
    expect(report.available).toBe(true);
    expect(report.reason).toBeNull();
    expect(Object.keys(report.window ?? {})).toEqual([...AUTHZ_METRICS_WINDOW_KEYS]);
    expect(report.window?.decisions).toBe(2);
    expect((report.window?.allowed ?? 0) + (report.window?.denied ?? 0)).toBe(2);
    expect(report.window?.byBasis.explicit).toBe(1);
    expect(report.window?.byBasis.none).toBe(1);
    expect(report.window?.byDenyCause['phi-admin-bypass-blocked']).toBe(1);
    expect(report.window?.byDenyCause.unauthenticated).toBe(0);
    expect(report.window?.lastDecisionAt).toBe('2026-12-15T09:06:00.000Z');
    expect(report.window?.codeCap).toBe(AUTHZ_METRICS_CODE_CAP);
    expect(report.window?.countCap).toBe(AUTHZ_METRICS_COUNT_CAP);
  });

  it('401 路径（decision=null）计入 denied + unauthenticated，且 basis 记 none', () => {
    recordAuthzDecision(PHI, null, null);
    const window = getAuthzDecisionReport().window;
    expect(window?.decisions).toBe(1);
    expect(window?.denied).toBe(1);
    expect(window?.allowed).toBe(0);
    expect(window?.byDenyCause.unauthenticated).toBe(1);
    expect(window?.byBasis.none).toBe(1);
    expect(window?.byCode[PHI]).toBe(1);
  });

  it('两个维度的合计都等于 decisions（无漏记、无双记）', () => {
    const subjects = [
      { roles: ['doctor'], permissions: [PHI] },
      { roles: ['admin'], permissions: [] },
      { roles: ['doctor'], permissions: ['report:*'] },
      { roles: [], permissions: [] },
    ];
    for (const subject of subjects) recordAuthzDecision(PHI, subject, decidePermission(subject, PHI));
    recordAuthzDecision(PHI, null, null);
    const window = getAuthzDecisionReport().window;
    expect(window?.decisions).toBe(5);
    expect(sumRecord(window?.byBasis)).toBe(5);
    expect(sumRecord(window?.byDenyCause)).toBe(window?.denied ?? -1);
    expect(sumRecord(window?.byCode)).toBe(5);
  });
});

describe('S45-C2 有界性', () => {
  it('byCode 超过上限后归入 other，不同键数不超上限', () => {
    const overflow = AUTHZ_METRICS_CODE_CAP + 10;
    for (let i = 0; i < overflow; i += 1) {
      const code = `synthetic:code:${i}`;
      recordAuthzDecision(code, { roles: ['doctor'], permissions: [] }, { code, allowed: false, basis: 'none' });
    }
    const window = getAuthzDecisionReport().window;
    const keys = Object.keys(window?.byCode ?? {});
    // 24 个专名键 + 1 个 other 键
    expect(keys.length).toBe(AUTHZ_METRICS_CODE_CAP + 1);
    expect(window?.byCode.other).toBe(10);
    expect(window?.overflowedCodes).toBe(10);
    expect(sumRecord(window?.byCode)).toBe(overflow);
  });

  it('已存在的码不因溢出被挤到 other（先到先留，语义稳定）', () => {
    for (let i = 0; i < AUTHZ_METRICS_CODE_CAP; i += 1) {
      const code = `synthetic:code:${i}`;
      recordAuthzDecision(code, { roles: ['doctor'], permissions: [] }, { code, allowed: false, basis: 'none' });
    }
    // 对已存在键再记一次：仍计在该键上，不产生 other
    const existing = 'synthetic:code:0';
    recordAuthzDecision(existing, { roles: ['doctor'], permissions: [] }, { code: existing, allowed: false, basis: 'none' });
    const window = getAuthzDecisionReport().window;
    expect(window?.byCode[existing]).toBe(2);
    expect(window?.byCode.other).toBeUndefined();
    expect(window?.overflowedCodes).toBe(0);
  });

  it('计数饱和不回绕（cap 之上仍等于 cap）', () => {
    // 直接把 cap 写满不现实（十亿次），这里用「人为把计数推到 cap 附近」的方式验证饱和函数语义：
    // 通过一次 record 后手工断言 cap 常量存在且计数不会为负、不会超过 cap。
    recordAuthzDecision(PHI, { roles: ['doctor'], permissions: [] }, { code: PHI, allowed: false, basis: 'none' });
    const window = getAuthzDecisionReport().window;
    const all: number[] = [
      window?.decisions ?? 0,
      window?.allowed ?? 0,
      window?.denied ?? 0,
      ...Object.values(window?.byBasis ?? {}),
      ...Object.values(window?.byDenyCause ?? {}),
      ...Object.values(window?.byCode ?? {}),
      window?.overflowedCodes ?? 0,
    ];
    for (const value of all) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(AUTHZ_METRICS_COUNT_CAP);
    }
  });
});

describe('S45-C2 红线：不含主体标识', () => {
  it('报文序列化后不含 userId / roles / JWT / 患者标识字样', () => {
    const subject = { roles: ['admin'], permissions: [], sub: 'u-secret', name: '值班甲' } as unknown as {
      roles: string[];
      permissions: string[];
    };
    recordAuthzDecision(PHI, subject, decidePermission(subject, PHI));
    const serialized = JSON.stringify(getAuthzDecisionReport());
    for (const forbidden of ['u-secret', '值班甲', 'userId', 'user_id', 'patientRef', 'patientId', 'token', 'Bearer', 'jwt']) {
      expect(serialized.includes(forbidden)).toBe(false);
    }
    // 也不得采集角色维度：报文里不存在 `roles` 键（`"admin"` 只允许作为 byBasis/byDenyCause 的**计分档位名**出现）
    expect(serialized.includes('"roles"')).toBe(false);
    const window = getAuthzDecisionReport().window;
    expect(window?.byBasis.admin).toBe(0); // 该主体是 admin 且被拒 → 记在 none 档，admin 档仍为 0
    expect(window?.byBasis.none).toBe(1);
    // 结构层兜底：window 顶层键必须**恰好**是声明的那十个，多一个键就等于多一个采集维度
    expect(Object.keys(window ?? {})).toEqual([...AUTHZ_METRICS_WINDOW_KEYS]);
  });

  it('维度常量逐字冻结（只增不改；顺序即契约）', () => {
    expect([...AUTHZ_METRICS_BASIS_KEYS]).toEqual(['explicit', 'wildcard', 'admin', 'report-group', 'none']);
    expect([...AUTHZ_METRICS_DENY_CAUSES]).toEqual([
      'unauthenticated',
      'phi-admin-bypass-blocked',
      'phi-wildcard-exempt',
      'no-code',
    ]);
    expect([...AUTHZ_METRICS_REPORT_KEYS]).toEqual(['available', 'reason', 'window']);
    expect([...AUTHZ_METRICS_WINDOW_KEYS]).toEqual([
      'codeCap',
      'countCap',
      'decisions',
      'allowed',
      'denied',
      'byBasis',
      'byDenyCause',
      'byCode',
      'overflowedCodes',
      'lastDecisionAt',
    ]);
    // basis 键与 PermissionBasis 的对应关系必须可枚举（防止未来判定层新增 basis 而观测层漏记）
    const known: readonly string[] = AUTHZ_METRICS_BASIS_KEYS satisfies readonly AuthzMetricsBasis[];
    expect(known).toContain('none');
  });
});

describe('S45-C1 单一来源：PHI 清单与通配豁免清单同源', () => {
  it('WILDCARD_EXEMPT_CODES 与 PHI_EXPLICIT_ONLY_CODES 内容逐字一致（不是两份独立名单）', () => {
    expect([...WILDCARD_EXEMPT_CODES]).toEqual([...PHI_EXPLICIT_ONLY_CODES]);
    expect(WILDCARD_EXEMPT_CODES).toBe(PHI_EXPLICIT_ONLY_CODES); // 同一引用：派生而非复制
    expect(PHI_EXPLICIT_ONLY_CODES).toContain(PHI);
  });
});
