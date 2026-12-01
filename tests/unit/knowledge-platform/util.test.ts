/**
 * 健澜AI原生医院操作系统OS — 知识中台纯函数工具集单测
 *
 * 覆盖 `src/knowledge-platform/util.ts` 的零 IO 确定性逻辑：
 *  - fnv1a：FNV-1a 32 位稳定哈希（确定性 / 区分度 / 无符号范围 / 空串偏移基数）；
 *  - tokenize：拉丁数字成词 + CJK 单字与相邻二元组，空白归一；
 *  - HashingEncoder：固定维度哈希嵌入、空文本零向量、L2 归一化、确定性、余弦维度守卫；
 *  - estimateTokens：CJK 字数 + 拉丁词数启发式计数，空串为 0、非空下限为 1；
 *  - contentFingerprint：djb2 双哈希内容指纹，确定性 / 16 位十六进制 / 区分度。
 *
 * 全部为内存样本断言，不连接数据库、不发起网络请求；shortId 依赖时钟与随机数，不纳入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  contentFingerprint,
  estimateTokens,
  fnv1a,
  HashingEncoder,
  tokenize,
} from '@/knowledge-platform/util.js';

describe('fnv1a FNV-1a 32 位哈希', () => {
  it('空串返回 FNV 偏移基数', () => {
    expect(fnv1a('')).toBe(2166136261);
  });

  it('同串哈希稳定，不同串哈希不同', () => {
    expect(fnv1a('abc')).toBe(fnv1a('abc'));
    expect(fnv1a('abc')).not.toBe(fnv1a('abd'));
  });

  it('结果落在 32 位无符号整数范围', () => {
    const h = fnv1a('高血压诊断');
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(0xffffffff);
  });
});

describe('tokenize 中文友好分词', () => {
  it('空串与纯空白返回空数组', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize('   ')).toEqual([]);
  });

  it('拉丁/数字串小写归一成词，保留连字符与点号', () => {
    expect(tokenize('Hello-2 World')).toEqual(['hello-2', 'world']);
  });

  it('CJK 输出单字与相邻二元组', () => {
    expect(tokenize('高血压')).toEqual(['高', '血', '压', '高血', '血压']);
  });

  it('混合文本拉丁词在前，CJK 单字与二元组在后', () => {
    expect(tokenize('abc 高血压')).toEqual(['abc', '高', '血', '压', '高血', '血压']);
  });
});

describe('HashingEncoder 特征哈希嵌入', () => {
  it('dimension 透传，空文本返回全零向量', () => {
    const enc = new HashingEncoder(64);
    expect(enc.dimension).toBe(64);
    const zero = enc.embed('');
    expect(zero).toHaveLength(64);
    expect(zero.every((v) => v === 0)).toBe(true);
  });

  it('非空文本向量固定维度、L2 归一化且结果确定', () => {
    const enc = new HashingEncoder(64);
    const v = enc.embed('高血压诊断');
    expect(v).toHaveLength(64);
    const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
    expect(enc.embed('高血压诊断')).toEqual(v);
  });

  it('cosine 维度不一致返回 0，自相似度为 1', () => {
    const enc = new HashingEncoder(64);
    const v = enc.embed('高血压诊断');
    expect(enc.cosine([1, 2], [1])).toBe(0);
    expect(enc.cosine(v, v)).toBeCloseTo(1, 5);
  });
});

describe('estimateTokens 启发式计数', () => {
  it('空串返回 0', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('纯 CJK 按字数计数', () => {
    expect(estimateTokens('你好世界')).toBe(4);
  });

  it('非空文本计数不低于 1', () => {
    expect(estimateTokens('hello world')).toBeGreaterThanOrEqual(1);
    expect(estimateTokens('   ')).toBeGreaterThanOrEqual(1);
  });
});

describe('contentFingerprint 内容指纹', () => {
  it('同串指纹稳定，长度为 16 位十六进制', () => {
    const fp = contentFingerprint('abc');
    expect(fp).toBe(contentFingerprint('abc'));
    expect(fp).toHaveLength(16);
    expect(/^[0-9a-f]{16}$/.test(fp)).toBe(true);
  });

  it('不同串指纹不同', () => {
    expect(contentFingerprint('abc')).not.toBe(contentFingerprint('abd'));
  });

  it('空串有确定指纹', () => {
    expect(contentFingerprint('')).toBe('000015050000cde7');
  });
});
