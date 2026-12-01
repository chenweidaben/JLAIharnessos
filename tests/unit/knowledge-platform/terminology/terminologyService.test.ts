/**
 * 健澜AI原生医院操作系统OS — 术语相似度纯函数单测
 *
 * 覆盖 `src/knowledge-platform/terminology/TerminologyService.ts` 导出的 `diceSimilarity`：
 * 基于二元字组的 Dice 系数，归一空白与大小写；服务类的同义词归一与交叉映射依赖术语库
 * 夹具，本轮不纳入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { diceSimilarity } from '@/knowledge-platform/terminology/TerminologyService.js';

describe('diceSimilarity 二元字组 Dice 系数', () => {
  it('相同字符串相似度为 1', () => {
    expect(diceSimilarity('高血压', '高血压')).toBe(1);
  });

  it('任一侧为空字符串返回 0', () => {
    expect(diceSimilarity('', '高血压')).toBe(0);
    expect(diceSimilarity('高血压', '')).toBe(0);
  });

  it('无共同二元字组的无关字符串相似度为 0', () => {
    expect(diceSimilarity('阿司匹林', '肺炎链球菌')).toBe(0);
  });

  it('部分重叠字符串相似度落在 0 到 1 之间', () => {
    const sim = diceSimilarity('高血压', '高血压头痛');
    expect(sim).toBeGreaterThan(0);
    expect(sim).toBeLessThan(1);
  });

  it('忽略大小写与空白差异', () => {
    expect(diceSimilarity('Hypertension', 'hypertension')).toBe(1);
  });
});
