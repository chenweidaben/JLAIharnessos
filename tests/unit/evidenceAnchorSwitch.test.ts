/**
 * S5 证据锚定开关单测：验证 MEDMUSE_EVIDENCE_ANCHOR 的取值口径与默认行为。
 */
import { describe, expect, it } from 'bun:test';

import { isEvidenceAnchorEnabled } from '@/bff/agents/agentEngine.js';

describe('isEvidenceAnchorEnabled - S5 证据锚定开关', () => {
  it('未设置时默认开启', () => {
    expect(isEvidenceAnchorEnabled({})).toBe(true);
    expect(isEvidenceAnchorEnabled({ MEDMUSE_EVIDENCE_ANCHOR: '' })).toBe(true);
  });

  it('显式关闭取值', () => {
    for (const raw of ['0', 'false', 'off', 'legacy', 'FALSE', ' Off ']) {
      expect(isEvidenceAnchorEnabled({ MEDMUSE_EVIDENCE_ANCHOR: raw })).toBe(false);
    }
  });

  it('其它取值一律视为开启', () => {
    for (const raw of ['1', 'true', 'on', 'kernel', 'enabled']) {
      expect(isEvidenceAnchorEnabled({ MEDMUSE_EVIDENCE_ANCHOR: raw })).toBe(true);
    }
  });
});
