/**
 * S26-C2：`MEDMUSE_FHIR_MAPPING` 开关 —— off 逐字对照 + enforce 映射原因码
 *
 * 对照基准：`tests/fixtures/health-profile-r43-baseline.json`（由 r44 代码对
 * `tests/fixtures/healthProfileRichBundle.ts` 生成，冻结后不得随实现顺手更新）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildHealthProfile } from '../../src/bff/agents/healthProfile';
import {
  applyFhirMappingEnforcement,
  collectBundleCodeDrafts,
  FHIR_MAPPING_MODES,
  resolveFhirMappingMode,
} from '../../src/bff/agents/healthProfileEnforce';
import { RICH_AS_OF, RICH_BUNDLE } from '../fixtures/healthProfileRichBundle';

const BASELINE_TEXT = readFileSync(
  join(import.meta.dir, '..', 'fixtures', 'health-profile-r43-baseline.json'),
  'utf-8',
);
const BASELINE = JSON.parse(BASELINE_TEXT) as ReturnType<typeof buildHealthProfile>;

describe('MEDMUSE_FHIR_MAPPING 开关解析', () => {
  it('未设置 / 空串 / 未知取值一律 off（默认关闭且 fail-safe）', () => {
    expect(resolveFhirMappingMode({})).toBe('off');
    expect(resolveFhirMappingMode({ MEDMUSE_FHIR_MAPPING: '' })).toBe('off');
    expect(resolveFhirMappingMode({ MEDMUSE_FHIR_MAPPING: 'on' })).toBe('off');
    expect(resolveFhirMappingMode({ MEDMUSE_FHIR_MAPPING: 'ENFORCE ' })).toBe('enforce');
  });

  it('模式集合只有 off / enforce 两支', () => {
    expect([...FHIR_MAPPING_MODES]).toEqual(['off', 'enforce']);
  });
});

describe('off 路径与 r43 快照逐字相等', () => {
  it('缺省（不传 mapping）与显式 off 均与冻结基线逐字一致', () => {
    const byDefault = buildHealthProfile(RICH_BUNDLE, { asOf: RICH_AS_OF });
    const explicitOff = buildHealthProfile(RICH_BUNDLE, { asOf: RICH_AS_OF, mapping: 'off' });

    expect(JSON.stringify(byDefault)).toBe(JSON.stringify(BASELINE));
    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(BASELINE));
    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(byDefault));
  });

  it('基线文件本身是稳定 JSON（键序即契约序，不被格式化工具重排）', () => {
    expect(BASELINE_TEXT.endsWith('\n')).toBe(true);
    expect(JSON.stringify(BASELINE, null, 2)).toBe(BASELINE_TEXT.trimEnd());
  });
});

describe('enforce 路径：只追加原因码，不改结构', () => {
  it('富 Bundle 在 enforce 下六维结构与基线完全同构（仅 missing/completeness 可增）', () => {
    const enforced = buildHealthProfile(RICH_BUNDLE, { asOf: RICH_AS_OF, mapping: 'enforce' });
    expect(Object.keys(enforced)).toEqual(Object.keys(BASELINE));
    expect(enforced.demographics).toEqual(BASELINE.demographics);
    expect(enforced.diagnoses).toEqual(BASELINE.diagnoses);
    expect(enforced.medications).toEqual(BASELINE.medications);
    expect(enforced.labs).toEqual(BASELINE.labs);
    expect(enforced.followups).toEqual(BASELINE.followups);
    expect(enforced.risk).toEqual(BASELINE.risk);
    expect(enforced.redaction).toEqual(BASELINE.redaction);
    // 富 Bundle 里 mmol/L 不在确定性换算表内 → 显式记 UNMAPPED_UNIT；
    // g/dL 是可归一复合单位（g/dL → g/L）→ 不得凭空产码
    const details = enforced.missing.map((m) => `${m.dimension}:${m.code}:${m.detail}`);
    expect(details).toContain('labs:INVALID_FIELD:unit-not-declared:mmol/L');
    expect(details.filter((d) => d.includes('g/dL'))).toHaveLength(0);
    expect(enforced.completeness.labs).toBe('partial');
  });

  it('未知编码体系 → UNSUPPORTED_RESOURCE，原串带回且条目不丢', () => {
    const bundle = {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Condition',
            code: { coding: [{ system: 'http://example.org/custom-cs', code: 'X1', display: '外部码' }] },
          },
        },
      ],
    };
    const enforced = buildHealthProfile(bundle, { asOf: RICH_AS_OF, mapping: 'enforce' });
    expect(enforced.diagnoses).toHaveLength(1);
    expect(enforced.diagnoses[0].code).toBe('X1');
    expect(enforced.missing).toContainEqual({
      dimension: 'diagnoses',
      code: 'UNSUPPORTED_RESOURCE',
      detail: 'code-system-not-in-whitelist:http://example.org/custom-cs',
    });
    expect(enforced.completeness.diagnoses).toBe('partial');
  });

  it('维度白名单不匹配（ICD10 出现在检验维度）→ CODE_SYSTEM_NOT_ALLOWED', () => {
    const bundle = {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Observation',
            category: [{ coding: [{ code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9' }] },
            valueQuantity: { value: 1, unit: 'g' },
            effectiveDateTime: '2026-12-01T00:00:00.000Z',
          },
        },
      ],
    };
    const enforced = buildHealthProfile(bundle, { asOf: RICH_AS_OF, mapping: 'enforce' });
    expect(enforced.missing).toContainEqual({
      dimension: 'labs',
      code: 'UNSUPPORTED_RESOURCE',
      detail: 'code-system-not-allowed-for-dimension:ICD10',
    });
  });

  it('检验时点非法 / 晚于快照时点 → INVALID_FIELD 分别记码', () => {
    const bundle = {
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Observation',
            category: [{ coding: [{ code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
            valueQuantity: { value: 5.4, unit: 'g' },
            effectiveDateTime: 'not-a-time',
          },
        },
        {
          resource: {
            resourceType: 'Observation',
            category: [{ coding: [{ code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://loinc.org', code: '718-7' }] },
            valueQuantity: { value: 140, unit: 'g' },
            effectiveDateTime: '2027-06-01T00:00:00.000Z',
          },
        },
      ],
    };
    const details = buildHealthProfile(bundle, { asOf: RICH_AS_OF, mapping: 'enforce' }).missing.map(
      (m) => m.detail,
    );
    expect(details).toContain('effective-at-invalid');
    expect(details).toContain('effective-at-after-as-of');
  });

  it('同一脏值重复出现只记一次原因码（不刷屏）', () => {
    const lab = (id: string, unit: string | null) => ({
      resource: {
        resourceType: 'Observation',
        id,
        category: [{ coding: [{ code: 'laboratory' }] }],
        code: { coding: [{ system: 'http://loinc.org', code: '2339-0' }] },
        valueQuantity: { value: 1, ...(unit === null ? {} : { unit }) },
        effectiveDateTime: '2026-12-01T00:00:00.000Z',
      },
    });
    const snapshot = buildHealthProfile(
      { resourceType: 'Bundle', entry: [lab('a', 'mmol/L'), lab('b', 'mmol/L')] },
      { asOf: RICH_AS_OF, mapping: 'enforce' },
    );
    const hits = snapshot.missing.filter((m) => m.detail === 'unit-not-declared:mmol/L');
    expect(hits).toHaveLength(1);
  });

  it('collectBundleCodeDrafts 只扫 laboratory 类 Observation，不误伤其它资源', () => {
    const drafts = collectBundleCodeDrafts({
      resourceType: 'Bundle',
      entry: [
        {
          resource: {
            resourceType: 'Observation',
            category: [{ coding: [{ code: 'vital-signs' }] }],
            code: { coding: [{ system: 'http://example.org/x', code: 'Y' }] },
          },
        },
        {
          resource: {
            resourceType: 'Observation',
            category: [{ coding: [{ code: 'laboratory' }] }],
            code: { coding: [{ system: 'http://example.org/x', code: 'Z' }] },
          },
        },
      ],
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].detail).toBe('code-system-not-in-whitelist:http://example.org/x');
  });

  it('enforce 为纯函数：不修改入参快照', () => {
    const base = buildHealthProfile(RICH_BUNDLE, { asOf: RICH_AS_OF });
    const frozen = JSON.stringify(base);
    applyFhirMappingEnforcement(base, collectBundleCodeDrafts(RICH_BUNDLE));
    expect(JSON.stringify(base)).toBe(frozen);
  });
});
