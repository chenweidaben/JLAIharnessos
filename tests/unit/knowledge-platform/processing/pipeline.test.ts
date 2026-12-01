/**
 * 健澜AI原生医院操作系统OS — 知识加工流水线纯文本工具单测
 *
 * 覆盖 `src/knowledge-platform/processing/pipeline.ts` 中不依赖外部 IO 的纯文本处理：
 *  - detectHeadings：markdown / 中文章节 / 编号标题层级识别；
 *  - cleanText：制表符归一、多余空行压缩、行尾空白修剪；
 *  - chunkText：fixed 滑窗 / sentence 按句 / section 按章节三种切分；
 *  - normalizeTerm：全角符号与罗马数字书写归一。
 *
 * 全部为内存字符串样本断言，不连接数据库、不读取文件；parseDocument 的多格式分派与
 * RuleBasedExtractor / buildChunks 依赖上层夹具与注入依赖，列入后续专项。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  chunkText,
  cleanText,
  detectHeadings,
  normalizeTerm,
} from '@/knowledge-platform/processing/pipeline.js';
import type { ChunkOptions } from '@/knowledge-platform/types.js';

describe('normalizeTerm 医学书写归一', () => {
  it('全角括号 / 逗号 / 罗马数字归一，并去除首尾与内部空白', () => {
    expect(normalizeTerm(' Ⅱ型高血压（头晕，乏力） ')).toBe('II型高血压(头晕,乏力)');
    expect(normalizeTerm('Ⅲ级')).toBe('III级');
  });

  it('普通拉丁与中文原样保留', () => {
    expect(normalizeTerm(' 高血压 ')).toBe('高血压');
  });
});

describe('cleanText 文本清洗', () => {
  it('制表符归一为空格，3 行以上空行压缩为 2 行，修剪行尾与首尾空白', () => {
    expect(cleanText('a\t b\t\tc\n\n\n\n d  \n')).toBe('a  b c\n\n d');
  });

  it('空串清洗后为空串', () => {
    expect(cleanText('')).toBe('');
  });
});

describe('detectHeadings 标题识别', () => {
  it('markdown 标题识别文字、层级与起始偏移', () => {
    const sections = detectHeadings('# 标题一\n正文\n## 标题二\n第二段');
    expect(sections).toHaveLength(2);
    expect(sections[0]).toEqual({ heading: '标题一', level: 1, start: 0 });
    expect(sections[1]).toEqual({ heading: '标题二', level: 2, start: 9 });
  });

  it('中文章节与编号标题按规则归到对应层级', () => {
    const sections = detectHeadings('第一章 高血压\n正文\n一、症状\n内容');
    expect(sections).toHaveLength(2);
    expect(sections[0]).toEqual({ heading: '第一章 高血压', level: 1, start: 0 });
    expect(sections[1].level).toBe(2);
  });
});

describe('chunkText 文本切分', () => {
  it('fixed 策略滑窗切分，首块长度等于块大小', () => {
    const opts: ChunkOptions = { strategy: 'fixed', chunkSize: 20, overlap: 5 };
    const chunks = chunkText('一二三四五六七八九十'.repeat(20), [], opts);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].content).toHaveLength(20);
    expect(chunks.every((c) => typeof c.index === 'number')).toBe(true);
  });

  it('sentence 策略按句末标点切分为多块', () => {
    const opts: ChunkOptions = { strategy: 'sentence', chunkSize: 8, overlap: 2 };
    const chunks = chunkText('这是第一句。这是第二句！这是第三句？这是第四句；', [], opts);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.content.length > 0)).toBe(true);
  });

  it('section 策略按章节分段并携带章节路径', () => {
    const text = '## 章节甲\n甲内容\n## 章节乙\n乙内容';
    const sections = detectHeadings(text);
    const chunks = chunkText(text, sections, { strategy: 'section' });
    expect(chunks).toHaveLength(2);
    expect(chunks[0].sectionPath).toBe('章节甲');
    expect(chunks[1].sectionPath).toBe('章节乙');
  });

  it('空文本切分返回单个兜底块', () => {
    const chunks = chunkText('', [], { strategy: 'fixed' });
    expect(chunks).toHaveLength(1);
  });
});
