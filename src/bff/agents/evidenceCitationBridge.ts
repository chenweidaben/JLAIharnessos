/**
 * 健澜AI原生医院操作系统OS — BFF 证据锚定桥接层（升级蓝图 S5）
 *
 * 背景：`src/knowledge-platform/citation/` 已具备完整的引用协议（CitationHit /
 * buildCitations / validateCitedAnswer / guardEvidenceAnswer），但生产回复链路
 * （`agentEngine.ts`）此前只调用 `buildCitationBlock(searchKnowledge())` 拼一个
 * 纯标题列表，没有版本、没有章节路径、没有逐句回链、没有证据级别守卫——
 * 即蓝图 §2 所指「引用锚定存在但断链」。
 *
 * 本模块把 BFF 侧的 `KnowledgeHit[]` 无损映射为协议层 `CitationHit[]`，经
 * `guardEvidenceAnswer` 判定证据级别，再生成结构化、可回链的引用块：
 *   1. 每条引用带 `[n]` 编号锚点，正文句子可逐句映射回引用编号；
 *   2. 引用携带 sourceName（来源机构）、effectiveDate（版本生效日期）与章节路径；
 *   3. 同源同标题多版本命中时按生效日期取最新，旧版本标记「已被新版取代」；
 *   4. evidenceLevel=none 或候选结论无引用时，守卫强制拒答模板，不输出虚构引用。
 *
 * 边界：纯类型 + 纯函数 + 进程无状态；不改模型正文、不改工具执行结果、不连 DB、
 * 不发起网络请求；给定相同入参恒得相同输出。旧 `buildCitationBlock` 保持原样，
 * 本模块为增量能力，调用方可按需切换。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildCitations,
  type Citation,
  type CitationHit,
  type CitedAnswer,
  validateCitedAnswer,
} from '@/knowledge-platform/citation/citationProtocol.js';
import { guardEvidenceAnswer } from '@/knowledge-platform/citation/evidenceGuard.js';
import type { EvidenceLevel } from '@/security/ai/types.js';

import type { KnowledgeHit } from './kbSearchTool.js';

// ============================================================================
// 对外类型契约
// ============================================================================

/** 逐句回链：正文句 → 其引用的编号锚点 */
export interface SentenceCitationLink {
  /** 正文原句（不改写） */
  sentence: string;
  /** 该句命中的引用编号，如 ["[1]", "[3]"]；无依据句为空数组 */
  refIds: string[];
}

/** 被冲突消解淘汰的旧版本记录 */
export interface SupersededCitation {
  /** 旧版本标题 */
  title: string;
  /** 旧版本生效日期 */
  effectiveDate?: string;
  /** 取代它的新版本生效日期 */
  supersededBy: string;
}

/** S5 锚定结果 */
export interface AnchoredEvidenceResult {
  /** 拼接后的引用块（含逐句回链）；无引用或拒答形态下为空串由调用方决定追加拒答文案 */
  block: string;
  /** 协议层引用条目（带 [n] 编号） */
  citations: Citation[];
  /** 证据级别：supported / partial / none */
  level: EvidenceLevel;
  /** 守卫是否允许候选结论放行 */
  allowed: boolean;
  /** 拒答标记（无依据 / 无引用主张） */
  markedNoEvidence: boolean;
  /** 正文逐句回链 */
  sentenceLinks: SentenceCitationLink[];
  /** 被取新的旧版本 */
  superseded: SupersededCitation[];
  /** 引用校验结论：PASS / CAUTION / BLOCK */
  verdict: 'PASS' | 'CAUTION' | 'BLOCK';
}

// ============================================================================
// 纯函数辅助
// ============================================================================

const SENTENCE_SPLIT_RE = /(?<=[。！？；!?;])/;
const MAX_SENTENCE_LINKS = 50;

/** 稳定 chunkId：来源 + 标题 + 生效日期，避免同名不同版本被去重误并（FNV-1a） */
function stableChunkId(hit: KnowledgeHit): string {
  const base = `${hit.source ?? ''}|${hit.title ?? ''}|${hit.updatedAt ?? ''}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < base.length; i += 1) {
    hash ^= base.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `kb-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/** KnowledgeHit → 协议层 CitationHit（字段无损映射，demo 标记不进引用正文） */
function toCitationHit(hit: KnowledgeHit): CitationHit {
  return {
    chunkId: stableChunkId(hit),
    title: hit.title,
    sectionPath: hit.source,
    provenance: {
      sourceId: hit.source,
      sourceName: hit.source,
      license: '院内制度',
      fetchedAt: hit.updatedAt,
      version: hit.updatedAt,
    },
    effectiveDate: hit.updatedAt,
    score: 1,
    quotedExcerpt: hit.snippet,
    content: hit.snippet,
  };
}

/** 按 source+title 归一键，同源同标题多版本取 updatedAt 最新，旧版本记录淘汰 */
function resolveVersionConflicts(hits: KnowledgeHit[]): {
  kept: KnowledgeHit[];
  superseded: SupersededCitation[];
} {
  const groups = new Map<string, KnowledgeHit[]>();
  const firstSeen = new Map<string, number>();
  hits.forEach((hit, i) => {
    const key = `${hit.source ?? ''}\u0000${hit.title ?? ''}`;
    if (!firstSeen.has(key)) firstSeen.set(key, i);
    const bucket = groups.get(key);
    if (bucket) bucket.push(hit);
    else groups.set(key, [hit]);
  });

  const kept: KnowledgeHit[] = [];
  const superseded: SupersededCitation[] = [];
  for (const [key, bucket] of groups) {
    const sorted = [...bucket].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    const newest = sorted[0];
    kept.push(newest);
    for (const old of sorted.slice(1)) {
      if (old.updatedAt === newest.updatedAt) continue; // 同版本重复命中不记冲突
      superseded.push({
        title: old.title,
        ...(old.updatedAt ? { effectiveDate: old.updatedAt } : {}),
        supersededBy: newest.updatedAt ?? '最新版本',
      });
    }
    firstSeen.set(key, firstSeen.get(key) ?? 0);
  }
  // 保持原命中相对顺序（取新后的组按首次出现位置回排）
  kept.sort((a, b) => {
    const ka = `${a.source ?? ''}\u0000${a.title ?? ''}`;
    const kb = `${b.source ?? ''}\u0000${b.title ?? ''}`;
    return (firstSeen.get(ka) ?? 0) - (firstSeen.get(kb) ?? 0);
  });
  return { kept, superseded };
}

/** 正文按中文句末标点切句，保留标点，过滤空白句 */
function splitSentences(content: string): string[] {
  if (typeof content !== 'string' || content.trim().length === 0) return [];
  return content
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .slice(0, MAX_SENTENCE_LINKS);
}

/** 从一句话抽取与引用相关的汉字二字碎片与英文/数字词，用于逐句回链 */
function sentenceTokens(sentence: string): string[] {
  const tokens = new Set<string>();
  const text = sentence.toLowerCase();
  for (const raw of text.split(/[^\u4e00-\u9fa5a-z0-9]+/)) {
    if (raw.length >= 2 && /[a-z0-9]/.test(raw)) tokens.add(raw);
  }
  const cjk = text.replace(/[^\u4e00-\u9fa5]/g, ' ');
  for (const run of cjk.split(/\s+/)) {
    for (let i = 0; i + 2 <= run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

/** 句子匹配引用编号：命中引用标题/章节/原文至少 2 个 token 才建立锚点，不臆造关联 */
function matchRefsForSentence(sentence: string, citations: Citation[]): string[] {
  const tokens = new Set(sentenceTokens(sentence));
  const refs: string[] = [];
  for (const citation of citations) {
    const haystack = `${citation.title} ${citation.sectionPath} ${citation.quotedExcerpt}`.toLowerCase();
    let hit = 0;
    for (const token of tokens) {
      if (token.length >= 2 && haystack.includes(token)) hit += 1;
      if (hit >= 2) break;
    }
    if (hit >= 2) refs.push(citation.refId);
  }
  return refs;
}

/** 由协议层引用 + 逐句回链 + 版本提示拼装引用块正文 */
function buildBlock(
  citations: Citation[],
  sentenceLinks: SentenceCitationLink[],
  superseded: SupersededCitation[],
  level: EvidenceLevel,
): string {
  if (citations.length === 0) return '';
  const lines: string[] = [`参考依据（证据级别：${level}）：`];
  for (const citation of citations) {
    const version = citation.effectiveDate ? `，${citation.effectiveDate} 版` : '';
    const section = citation.sectionPath ? ` · ${citation.sectionPath}` : '';
    lines.push(`${citation.refId}《${citation.title}》（${citation.sourceName}${version}${section}）`);
  }
  const linked = sentenceLinks.filter((link) => link.refIds.length > 0);
  if (linked.length > 0) {
    lines.push('逐句回链：');
    for (const link of linked) lines.push(`  · ${link.sentence} → ${link.refIds.join('、')}`);
  }
  if (superseded.length > 0) {
    lines.push('版本提示：');
    for (const s of superseded) {
      lines.push(`  · 《${s.title}》${s.effectiveDate ?? ''} 已被 ${s.supersededBy} 版取代`);
    }
  }
  return lines.join('\n');
}

// ============================================================================
// 主入口
// ============================================================================

/**
 * 为模型正文构造证据锚定引用块（S5 主入口，纯函数）。
 *
 * 判定顺序：命中去重/冲突消解 → CitationHit 映射 → 协议层 buildCitations 装配
 * → guardEvidenceAnswer 级别守卫 → 逐句回链 → validateCitedAnswer 校验闭合。
 *
 * @param modelReply  模型原始正文（不被改写）
 * @param hits        检索命中（KnowledgeHit[]）
 * @param missingInfo 资料不足字段清单
 */
export function anchorEvidence(
  modelReply: string,
  hits: KnowledgeHit[],
  missingInfo: string[] = [],
): AnchoredEvidenceResult {
  const safeHits = Array.isArray(hits) ? hits : [];
  const { kept, superseded } = resolveVersionConflicts(safeHits);
  const citationHits = kept.map(toCitationHit);
  const citations = buildCitations(citationHits);

  // 候选答案：正文 + 装配引用。守卫据此判定「有正文无引用」与证据级别。
  const candidate: CitedAnswer = {
    content: typeof modelReply === 'string' ? modelReply : '',
    citations,
    missingInfo: Array.isArray(missingInfo) ? missingInfo : [],
    evidenceLevel: citationHits.length === 0 ? 'none' : 'supported',
  };
  const guarded = guardEvidenceAnswer({
    hits: citationHits,
    candidateAnswer: candidate,
    question: modelReply,
  });

  const sentenceLinks = splitSentences(modelReply).map((sentence) => ({
    sentence,
    refIds: matchRefsForSentence(sentence, guarded.citations),
  }));

  // 校验引用编号闭合与必填字段；BLOCK 时调用方不应把正文当可信结论追加引用
  const verdict = validateCitedAnswer({
    content: modelReply,
    citations: guarded.citations,
    missingInfo,
    evidenceLevel: guarded.level,
  }).level;

  // 拒答形态（无依据 / 无引用主张）不输出结构化引用块，避免伪造锚定假象
  const block = guarded.markedNoEvidence
    ? ''
    : buildBlock(guarded.citations, sentenceLinks, superseded, guarded.level);

  return {
    block,
    citations: guarded.citations,
    level: guarded.level,
    allowed: guarded.allowed,
    markedNoEvidence: guarded.markedNoEvidence,
    sentenceLinks,
    superseded,
    verdict,
  };
}
