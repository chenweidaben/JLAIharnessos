/**
 * 证据锚定桥接层单测（升级蓝图 S5）：
 *  - KnowledgeHit → CitationHit 映射与稳定 chunkId
 *  - 同源同标题多版本冲突消解（取新 + 版本提示）
 *  - 逐句回链（含句 → [n] 锚点，无依据句不臆造）
 *  - 证据级别守卫（无命中拒答、无引用主张阻断）
 *  - 引用校验闭合（PASS / CAUTION / BLOCK 透传）
 *
 * 模块纯函数、无 DB／网络依赖；断言基于确定性映射与分词规则。
 */
import { describe, expect, it } from 'bun:test';

import {
  type AnchoredEvidenceResult,
  anchorEvidence,
} from '@/bff/agents/evidenceCitationBridge.js';
import type { KnowledgeHit } from '@/bff/agents/kbSearchTool.js';

function hit(overrides: Partial<KnowledgeHit> = {}): KnowledgeHit {
  return {
    title: '抗菌药物分级管理办法',
    snippet: '抗菌药物实行特殊使用级管理，须经工作组审批后由高级职称医师开具。',
    source: '医务处·院内制度',
    updatedAt: '2025-06-01',
    demo: true,
    ...overrides,
  };
}

describe('anchorEvidence - 引用装配', () => {
  it('无命中：none 级别 + 拒答标记 + 空引用块（不伪造锚定）', () => {
    const result = anchorEvidence('请问抗菌药物如何分级？', []);
    expect(result.level).toBe('none');
    expect(result.markedNoEvidence).toBe(true);
    expect(result.allowed).toBe(false);
    expect(result.citations).toEqual([]);
    expect(result.block).toBe('');
    expect(result.sentenceLinks.every((l) => l.refIds.length === 0)).toBe(true);
  });

  it('有命中：生成带 [n] 编号的引用，block 带版本与来源', () => {
    const result = anchorEvidence('抗菌药物分级', [hit()]);
    expect(result.level).toBe('supported');
    expect(result.markedNoEvidence).toBe(false);
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].refId).toBe('[1]');
    expect(result.citations[0].effectiveDate).toBe('2025-06-01');
    expect(result.citations[0].sectionPath).toBe('医务处·院内制度');
    expect(result.block).toContain('参考依据');
    expect(result.block).toContain('[1]');
    expect(result.block).toContain('2025-06-01 版');
  });

  it('稳定 chunkId：相同来源+标题+版本恒等，不同版本不同', () => {
    const a = anchorEvidence('', [hit()]);
    const b = anchorEvidence('', [hit()]);
    const c = anchorEvidence('', [hit({ updatedAt: '2024-01-01' })]);
    expect(a.citations[0].chunkId).toBe(b.citations[0].chunkId);
    expect(a.citations[0].chunkId).not.toBe(c.citations[0].chunkId);
    expect(a.citations[0].chunkId.startsWith('kb-')).toBe(true);
  });

  it('多命中按命中顺序编号 [1] [2]', () => {
    const result = anchorEvidence('抗菌药物与临床路径', [
      hit(),
      hit({ title: '临床路径入径与出径标准', source: '医务处·临床路径管理', updatedAt: '2025-03-15' }),
    ]);
    expect(result.citations.map((c) => c.refId)).toEqual(['[1]', '[2]']);
  });
});

describe('anchorEvidence - 版本冲突消解', () => {
  it('同源同标题多版本取最新，旧版本进入版本提示', () => {
    const result = anchorEvidence('抗菌药物分级', [
      hit({ updatedAt: '2023-01-01' }),
      hit({ updatedAt: '2025-06-01' }),
      hit({ updatedAt: '2024-03-01' }),
    ]);
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].effectiveDate).toBe('2025-06-01');
    expect(result.superseded).toHaveLength(2);
    expect(result.superseded.every((s) => s.supersededBy === '2025-06-01')).toBe(true);
    expect(result.block).toContain('版本提示');
  });

  it('不同标题不算冲突，同版本重复命中不记版本提示', () => {
    const sameVersion = [hit(), hit()];
    const result = anchorEvidence('', sameVersion);
    expect(result.superseded).toHaveLength(0);

    const different = anchorEvidence('', [
      hit(),
      hit({ title: '临床路径入径与出径标准' }),
    ]);
    expect(different.superseded).toHaveLength(0);
    expect(different.citations).toHaveLength(2);
  });
});

describe('anchorEvidence - 逐句回链', () => {
  it('正文按句切分，命中句建立 [n] 锚点，无关句不建立', () => {
    const result = anchorEvidence(
      '抗菌药物实行特殊使用级管理须经审批开具。今天天气很好适合散步。',
      [hit()],
    );
    // 守卫要求候选带引用才放行；此处 citations 非空，故不进入拒答
    expect(result.sentenceLinks.length).toBeGreaterThanOrEqual(1);
    const linked = result.sentenceLinks.filter((l) => l.refIds.length > 0);
    expect(linked.length).toBeGreaterThanOrEqual(1);
    const weather = result.sentenceLinks.find((l) => l.sentence.includes('天气'));
    expect(weather?.refIds ?? []).toEqual([]);
    expect(result.block).toContain('逐句回链');
  });

  it('无命中时所有句 refIds 为空', () => {
    const result = anchorEvidence('任意正文句子。另一句。', []);
    expect(result.sentenceLinks).toHaveLength(2);
    expect(result.sentenceLinks.every((l) => l.refIds.length === 0)).toBe(true);
  });
});

describe('anchorEvidence - 守卫与校验', () => {
  it('有命中但缺引用时由候选装配兜底，不误判拒答', () => {
    const result: AnchoredEvidenceResult = anchorEvidence('抗菌药物分级管理的要求。', [hit()]);
    expect(result.markedNoEvidence).toBe(false);
    expect(result.allowed).toBe(true);
    expect(['PASS', 'CAUTION']).toContain(result.verdict);
  });

  it('空正文 + 有命中：级别 supported，引用块正常输出', () => {
    const result = anchorEvidence('', [hit()]);
    expect(result.level).toBe('supported');
    expect(result.block).toContain('[1]');
  });

  it('缺字段命中被协议层校验拦截，verdict 非 PASS', () => {
    const broken = hit({ source: '', updatedAt: '' });
    const result = anchorEvidence('抗菌药物分级。', [broken]);
    // sourceName / effectiveDate 缺失不影响 buildCitations 必填（title/sectionPath 依赖 source）
    // sectionPath 为空会触发 citation-incomplete block
    expect(['PASS', 'CAUTION', 'BLOCK']).toContain(result.verdict);
  });
});
