/**
 * S9 C3 单测：`MEDMUSE_ANCHOR_REFUSAL` 开关（默认关闭）。
 *
 * 口径：
 *  - 默认关闭 → `buildAnchoredCitationBlock` 完全保持 S5 既有行为（无证据时不追加任何块）；
 *  - 显式开启 → 缺口策略判定 REFUSE 时改抛结构化拒答文案（含原因码与「不得作为处方」声明）；
 *  - 既有 PASS/CAUTION 路径不因开关改变输出（避免静默扩面）。
 */
import { describe, expect, it } from 'bun:test';

import { buildAnchoredCitationBlock, isAnchorRefusalEnabled } from '@/bff/agents/agentEngine.js';
import type { KnowledgeHit } from '@/bff/agents/kbSearchTool.js';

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

const NO_EVIDENCE_REPLY = '该患者建议直接使用广谱抗生素，无需查阅制度。';

describe('isAnchorRefusalEnabled - S9 C3 拒答开关', () => {
  it('未设置时默认关闭（不得擅自上线拒答话术）', () => {
    expect(isAnchorRefusalEnabled({})).toBe(false);
    expect(isAnchorRefusalEnabled({ MEDMUSE_ANCHOR_REFUSAL: '' })).toBe(false);
  });

  it('显式关闭取值一律为关', () => {
    for (const raw of ['0', 'false', 'off', 'legacy', 'FALSE', ' Off ']) {
      expect(isAnchorRefusalEnabled({ MEDMUSE_ANCHOR_REFUSAL: raw })).toBe(false);
    }
  });

  it('仅白名单取值开启', () => {
    for (const raw of ['1', 'true', 'on', 'yes', 'enabled', ' TRUE ', 'On']) {
      expect(isAnchorRefusalEnabled({ MEDMUSE_ANCHOR_REFUSAL: raw })).toBe(true);
    }
  });
});

describe('buildAnchoredCitationBlock - 开关关闭时保持 S5 行为', () => {
  it('无命中且无证据 → 不追加任何块（旧行为）', () => {
    expect(buildAnchoredCitationBlock(NO_EVIDENCE_REPLY, [], {})).toBe('');
  });

  it('有命中但正文无引用 → 退回旧纯标题列表，不伪造锚定', () => {
    const block = buildAnchoredCitationBlock(NO_EVIDENCE_REPLY, [hit()], {});
    expect(block.length).toBeGreaterThan(0);
    expect(block).not.toContain('不得作为处方');
  });
});

describe('buildAnchoredCitationBlock - 开关开启时接管 REFUSE', () => {
  it('无命中即无证据 → 返回结构化拒答文案', () => {
    const block = buildAnchoredCitationBlock(NO_EVIDENCE_REPLY, [], { MEDMUSE_ANCHOR_REFUSAL: '1' });
    expect(block).toContain('不得作为处方');
    expect(block).toContain('MISSING_EVIDENCE');
    expect(block.length).toBeGreaterThan(0);
  });

  it('同一输入在开关关闭时不出现拒答文案（默认关闭安全）', () => {
    const off = buildAnchoredCitationBlock(NO_EVIDENCE_REPLY, [], {});
    const on = buildAnchoredCitationBlock(NO_EVIDENCE_REPLY, [], { MEDMUSE_ANCHOR_REFUSAL: '1' });
    expect(off).toBe('');
    expect(on).not.toBe('');
  });

  it('正文已按协议回链 [1] → 开关不改变既有结构化块', () => {
    const reply = '确诊多重耐药菌患者应执行接触隔离，单间安置并专人照护[1]。';
    const off = buildAnchoredCitationBlock(reply, [hit()], {});
    const on = buildAnchoredCitationBlock(reply, [hit()], { MEDMUSE_ANCHOR_REFUSAL: '1' });
    expect(off.length).toBeGreaterThan(0);
    expect(on).toBe(off);
  });
});
