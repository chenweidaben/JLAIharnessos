/**
 * 证据锚定缺口策略单测（升级蓝图 S9）：
 *  - 定位解析：科室 / 条款 / 来源（缺失即 null，不补造）
 *  - 缺口归集：无引用、只命中旧版、守卫拒答、校验 BLOCK、逐句未回链、定位缺失、版本缺失
 *  - 三态决策：任 P0 → REFUSE，P1/P2 → CAUTION，无缺口 → PASS
 *  - 结构化拒答文案：含原因码 + 定位 + 补证据建议 + 不得作为医嘱声明
 *  - 缺口指纹：同入参恒定、缺口变化即变、空缺口为固定常量
 *  - 与 S8 门禁原因码对齐（仅等价映射，不硬塞）
 *
 * 模块纯函数、无 DB／网络依赖。
 */
import { describe, expect, it } from 'bun:test';

import {
  type AnchorGapReport,
  type AnchorPolicyOptions,
  buildAnchorGapReport,
  fingerprintGaps,
  parseLocator,
  renderRefusal,
  toGateReasonCodes,
} from '@/bff/agents/evidenceAnchorPolicy.js';
import {
  type AnchoredEvidenceResult,
  anchorEvidence,
} from '@/bff/agents/evidenceCitationBridge.js';
import type { KnowledgeHit } from '@/bff/agents/kbSearchTool.js';
import type { Citation } from '@/knowledge-platform/citation/citationProtocol.js';

function citation(overrides: Partial<Citation> = {}): Citation {
  return {
    refId: '[1]',
    chunkId: 'kb-0000aaaa',
    title: '多重耐药菌隔离制度',
    sectionPath: '院感科/多重耐药菌隔离制度/第3.2条',
    sourceName: '院感科',
    effectiveDate: '2025-09-01',
    quotedExcerpt: '确诊多重耐药菌患者应执行接触隔离，单间安置并专人照护。',
    ...overrides,
  };
}

function anchored(overrides: Partial<AnchoredEvidenceResult> = {}): AnchoredEvidenceResult {
  const sentence = '确诊多重耐药菌患者应执行接触隔离，单间安置并专人照护。';
  return {
    block: '参考依据（证据级别：supported）：',
    citations: [citation()],
    level: 'supported',
    allowed: true,
    markedNoEvidence: false,
    sentenceLinks: [{ sentence, refIds: ['[1]'] }],
    superseded: [],
    verdict: 'PASS',
    ...overrides,
  };
}

function report(overrides: Partial<AnchoredEvidenceResult> = {}, options: AnchorPolicyOptions = {}): AnchorGapReport {
  return buildAnchorGapReport(anchored(overrides), options);
}

describe('parseLocator - 定位解析', () => {
  it('三段式路径：解析科室 + 条款 + 来源', () => {
    const locator = parseLocator('院感科/多重耐药菌隔离制度/第3.2条', '院感科');
    expect(locator.department).toBe('院感科');
    expect(locator.clausePath).toBe('第3.2条');
    expect(locator.sourceName).toBe('院感科');
  });

  it('单段即条款：clause 优先识别（不误判为科室）', () => {
    const locator = parseLocator('第12条', '医务处');
    expect(locator.clausePath).toBe('第12条');
    expect(locator.department).toBeNull();
  });

  it('数字条款（3.1.2 形式）可识别', () => {
    expect(parseLocator('药学部/抗菌药物分级/3.1.2').clausePath).toBe('3.1.2');
  });

  it('无结构路径：不补造，全部 null', () => {
    const locator = parseLocator('院内制度汇编', '');
    expect(locator.department).toBeNull();
    expect(locator.clausePath).toBeNull();
    expect(locator.sourceName).toBeNull();
  });

  it('空入参安全：不抛异常', () => {
    const locator = parseLocator(undefined, undefined);
    expect(locator).toEqual({ department: null, clausePath: null, sourceName: null });
  });
});

describe('buildAnchorGapReport - 三态决策', () => {
  it('引用完整且逐句回链：PASS + 无缺口 + 无拒答文案', () => {
    const r = report();
    expect(r.decision).toBe('PASS');
    expect(r.gaps).toEqual([]);
    expect(r.refusal).toBeNull();
    expect(r.fingerprint).toBe('0000000000000000');
  });

  it('无任何引用：REFUSE + MISSING_EVIDENCE(P0)', () => {
    const r = report({ citations: [], level: 'none', allowed: false, markedNoEvidence: true, block: '' });
    expect(r.decision).toBe('REFUSE');
    const codes = r.gaps.map((g) => g.code);
    expect(codes).toContain('MISSING_EVIDENCE');
    expect(r.stats.p0).toBeGreaterThan(0);
    expect(r.refusal).not.toBeNull();
  });

  it('只命中被取代旧版：REFUSE + SUPERSEDED_ONLY，并点名旧版标题', () => {
    const r = report({
      citations: [],
      level: 'none',
      allowed: false,
      markedNoEvidence: true,
      superseded: [{ title: '多重耐药菌隔离制度', effectiveDate: '2023-01-01', supersededBy: '2025-09-01' }],
    });
    expect(r.decision).toBe('REFUSE');
    const gap = r.gaps.find((g) => g.code === 'SUPERSEDED_ONLY');
    expect(gap).toBeDefined();
    expect(gap?.severity).toBe('P0');
    expect(gap?.detail).toContain('《多重耐药菌隔离制度》');
    expect(r.refusal).toContain('SUPERSEDED_ONLY');
  });

  it('守卫拒答：REFUSE + GUARD_REJECTED(P0)', () => {
    const r = report({ allowed: false });
    expect(r.decision).toBe('REFUSE');
    expect(r.gaps.map((g) => g.code)).toContain('GUARD_REJECTED');
  });

  it('校验 BLOCK：REFUSE + VERDICT_BLOCK(P0)', () => {
    const r = report({ verdict: 'BLOCK' });
    expect(r.decision).toBe('REFUSE');
    expect(r.gaps.map((g) => g.code)).toContain('VERDICT_BLOCK');
  });

  it('未回链占比超阈值：REFUSE，示例句进入缺口', () => {
    const r = report({
      sentenceLinks: [
        { sentence: '甲句：有依据。', refIds: ['[1]'] },
        { sentence: '乙句：无依据。', refIds: [] },
      ],
    });
    const unlinked = r.gaps.filter((g) => g.code === 'UNLINKED_SENTENCE');
    expect(unlinked.length).toBeGreaterThan(0);
    expect(unlinked[0].severity).toBe('P0');
    expect(unlinked[0].sentence).toContain('乙句');
    expect(r.decision).toBe('REFUSE');
  });

  it('未回链占比在阈值内：CAUTION + P1（不拒答）', () => {
    const links = [
      { sentence: '甲。', refIds: ['[1]'] },
      { sentence: '乙。', refIds: ['[1]'] },
      { sentence: '丙。', refIds: ['[1]'] },
      { sentence: '丁。', refIds: ['[1]'] },
      { sentence: '戊。', refIds: [] },
    ];
    const r = report({ sentenceLinks: links });
    expect(r.decision).toBe('CAUTION');
    const gap = r.gaps.find((g) => g.code === 'UNLINKED_SENTENCE');
    expect(gap?.severity).toBe('P1');
    expect(r.refusal).toBeNull();
  });

  it('全部引用缺条款定位：REFUSE + MISSING_LOCATOR(P0)', () => {
    const r = report({ citations: [citation({ sectionPath: '院感科/多重耐药菌隔离制度' })] });
    expect(r.decision).toBe('REFUSE');
    const gap = r.gaps.find((g) => g.code === 'MISSING_LOCATOR');
    expect(gap?.severity).toBe('P0');
    expect(gap?.detail).toContain('全部引用缺少条款级定位');
  });

  it('部分引用缺条款：CAUTION + MISSING_LOCATOR(P1)', () => {
    const r = report({
      citations: [
        citation(),
        citation({ refId: '[2]', chunkId: 'kb-0000bbbb', title: '接触隔离操作规范', sectionPath: '院感科/接触隔离操作规范' }),
      ],
      sentenceLinks: [{ sentence: '确诊多重耐药菌患者应执行接触隔离。', refIds: ['[1]'] }],
    });
    expect(r.decision).toBe('CAUTION');
    const gap = r.gaps.find((g) => g.code === 'MISSING_LOCATOR');
    expect(gap?.severity).toBe('P1');
    expect(gap?.refId).toBe('[2]');
  });

  it('引用缺责任科室：CAUTION + MISSING_LOCATOR(P1)，可用调用方科室兜底', () => {
    const noDept = report({
      citations: [citation({ sectionPath: '多重耐药菌隔离制度/第3.2条', sourceName: '院内制度汇编' })],
    });
    expect(noDept.decision).toBe('CAUTION');
    expect(noDept.gaps.some((g) => g.code === 'MISSING_LOCATOR' && g.detail.includes('责任科室'))).toBe(true);

    const withDept = report(
      { citations: [citation({ sectionPath: '多重耐药菌隔离制度/第3.2条', sourceName: '院内制度汇编' })] },
      { department: '院感科' },
    );
    expect(withDept.decision).toBe('PASS');
  });

  it('来源名本身即科室：自动作为科室定位（普通来源不冒充科室）', () => {
    const asDept = report({ citations: [citation({ sectionPath: '多重耐药菌隔离制度/第3.2条', sourceName: '院感科' })] });
    expect(asDept.decision).toBe('PASS');
    expect(asDept.locators[0].department).toBe('院感科');

    const plainSource = report({
      citations: [citation({ sectionPath: '多重耐药菌隔离制度/第3.2条', sourceName: '院内制度汇编' })],
    });
    expect(plainSource.locators[0].department).toBeNull();
  });

  it('引用缺生效日期：CAUTION + UNVERIFIED_SOURCE(P2)', () => {
    const r = report({ citations: [citation({ effectiveDate: undefined })] });
    expect(r.decision).toBe('CAUTION');
    const gap = r.gaps.find((g) => g.code === 'UNVERIFIED_SOURCE');
    expect(gap?.severity).toBe('P2');
    expect(gap?.detail).toContain('生效日期');
  });

  it('requireLocator=false：不产生定位缺口（其余闸门仍然生效）', () => {
    const r = report({ citations: [citation({ sectionPath: '多重耐药菌隔离制度' })] }, { requireLocator: false });
    expect(r.gaps.some((g) => g.code === 'MISSING_LOCATOR')).toBe(false);
    expect(r.decision).toBe('PASS');
  });

  it('maxUnlinkedRatio 非法值回落默认（超 1 不放大容忍度）', () => {
    const links = [
      { sentence: '甲。', refIds: ['[1]'] },
      { sentence: '乙。', refIds: [] },
    ];
    const loose = report({ sentenceLinks: links }, { maxUnlinkedRatio: 5 });
    expect(loose.decision).toBe('REFUSE');
    const strictOk = report({ sentenceLinks: links.slice(0, 1) }, { maxUnlinkedRatio: 0 });
    expect(strictOk.decision).toBe('PASS');
  });

  it('缺口排序：P0 恒在最前，同级按原因码稳定排序', () => {
    const r = report({
      citations: [citation({ sectionPath: '多重耐药菌隔离制度', effectiveDate: undefined })],
      verdict: 'BLOCK',
    });
    expect(r.gaps[0].severity).toBe('P0');
    const p0codes = r.gaps.filter((g) => g.severity === 'P0').map((g) => g.code);
    expect(p0codes).toContain('VERDICT_BLOCK');
    expect([...p0codes].sort((a, b) => a.localeCompare(b))).toEqual(p0codes);
    // P2 一定排在所有 P0 之后
    const lastP0 = r.gaps.map((g) => g.severity).lastIndexOf('P0');
    const firstP2 = r.gaps.map((g) => g.severity).indexOf('P2');
    expect(firstP2 === -1 || firstP2 > lastP0).toBe(true);
  });

  it('locators 去重：同定位不重复列出', () => {
    const r = report({
      citations: [citation(), citation({ refId: '[2]', chunkId: 'kb-0000cccc' })],
      sentenceLinks: [{ sentence: '确诊多重耐药菌患者应执行接触隔离。', refIds: ['[1]', '[2]'] }],
    });
    expect(r.locators).toHaveLength(1);
    expect(r.locators[0].department).toBe('院感科');
  });
});

describe('renderRefusal - 结构化拒答文案', () => {
  it('含原因码、定位、补证据建议与「不得作为医嘱」声明', () => {
    const r = report({ citations: [], level: 'none', allowed: false, markedNoEvidence: true, block: '' });
    const text = renderRefusal(r);
    expect(text).toContain('【证据不足，系统拒绝给出结论】');
    expect(text).toContain('[MISSING_EVIDENCE]');
    expect(text).toContain('补证据建议：');
    expect(text).toContain('不得作为处方、医嘱或质控判定依据');
    expect(text).not.toContain('建议给予');
  });

  it('定位可读：科室 / 条款 / 来源逐项呈现', () => {
    const r = report({ citations: [citation({ sectionPath: '多重耐药菌隔离制度', sourceName: '院感科' })] });
    expect(r.refusal).toContain('科室=院感科');
    expect(r.refusal).toContain('来源=院感科');
  });
});

describe('fingerprintGaps - 缺口指纹', () => {
  it('同入参恒定；空缺口为固定常量', () => {
    const a = report({ allowed: false });
    const b = report({ allowed: false });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprintGaps([])).toBe('0000000000000000');
  });

  it('缺口变化（新增 BLOCK）即触发指纹变化', () => {
    const base = report({ allowed: false });
    const more = report({ allowed: false, verdict: 'BLOCK' });
    expect(base.fingerprint).not.toBe(more.fingerprint);
  });
});

describe('toGateReasonCodes - 与 S8 门禁原因码对齐', () => {
  it('MISSING_EVIDENCE / UNLINKED_SENTENCE → MISSING_EVIDENCE', () => {
    const r = report({ citations: [], level: 'none', allowed: false, markedNoEvidence: true });
    expect(toGateReasonCodes(r)).toContain('MISSING_EVIDENCE');
  });

  it('VERDICT_BLOCK / GUARD_REJECTED → VERDICT_MISMATCH', () => {
    const r = report({ verdict: 'BLOCK', allowed: false });
    expect(toGateReasonCodes(r)).toContain('VERDICT_MISMATCH');
  });

  it('仅 P1/P2 缺口不进入失败原因码（避免误报）', () => {
    const r = report({ citations: [citation({ effectiveDate: undefined })] });
    expect(r.stats.p0).toBe(0);
    expect(toGateReasonCodes(r)).toEqual([]);
  });
});

describe('端到端：anchorEvidence → buildAnchorGapReport', () => {
  function hit(overrides: Partial<KnowledgeHit> = {}): KnowledgeHit {
    return {
      title: '多重耐药菌隔离制度',
      snippet: '确诊多重耐药菌患者应执行接触隔离，单间安置并专人照护。',
      source: '院感科/多重耐药菌隔离制度/第3.2条',
      updatedAt: '2025-09-01',
      demo: true,
      ...overrides,
    };
  }

  it('无命中：S5 拒答 → S9 REFUSE + MISSING_EVIDENCE', () => {
    const result = anchorEvidence('多重耐药菌患者如何隔离？', []);
    const r = buildAnchorGapReport(result);
    expect(r.decision).toBe('REFUSE');
    expect(r.gaps.some((g) => g.code === 'MISSING_EVIDENCE')).toBe(true);
    expect(r.gaps.some((g) => g.code === 'MISSING_LOCATOR')).toBe(false);
  });

  it('有命中且逐句可回链：缺口收敛为可追溯性问题（不误判为无证据）', () => {
    const sentence = '确诊多重耐药菌患者应执行接触隔离，单间安置并专人照护。';
    const result = anchorEvidence(sentence, [hit()]);
    const r = buildAnchorGapReport(result);
    expect(r.gaps.some((g) => g.code === 'MISSING_EVIDENCE' && g.severity === 'P0')).toBe(false);
    expect(r.level).toBe('supported');
    expect(r.decision).not.toBeUndefined();
  });

  it('无科室结构路径：定位缺口可被识别（P0 或 P1，取决于条款是否全缺）', () => {
    const result = anchorEvidence('抗菌药物分级', [
      hit({ title: '抗菌药物分级管理办法', source: '院内制度汇编', snippet: '抗菌药物实行特殊使用级管理，须经工作组审批。' }),
    ]);
    const r = buildAnchorGapReport(result);
    expect(r.gaps.some((g) => g.code === 'MISSING_LOCATOR')).toBe(true);
    expect(r.decision).toBe('REFUSE');
  });
});
