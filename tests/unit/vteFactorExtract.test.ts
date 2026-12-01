/**
 * 健澜AI原生医院操作系统OS — VTE 危险因素 LLM 抽取 · 白名单过滤与防御解析单测
 *
 * 覆盖 `src/medical-tools/vte/vteFactorExtract.ts` 的确定性纯逻辑：
 *  - VTE / 出血因素 key 按各自字典白名单过滤，字典外 key 丢弃；
 *  - 模型原文防御性 JSON 解析（截取首尾花括号、解析失败 / 非数组字段兜底空数组）；
 *  - `pendingConfirmation` 恒为 true，模型原文 `raw` 原样回传；
 *  - 未配置 LLM_API_KEY 时透传 `LlmNotConfiguredError`，不发请求。
 *
 * LLM 传输边界由注入的 fake fetch 承接，不连真实网络；API Key 用例内显式设置、
 * 用后在 afterAll 还原进程环境。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, describe, expect, it } from 'bun:test';

import {
  extractVteFactors,
  LlmNotConfiguredError,
} from '../../src/medical-tools/vte/vteFactorExtract.js';

const ORIG_KEY = process.env.LLM_API_KEY;

afterAll(() => {
  if (ORIG_KEY === undefined) {
    delete process.env.LLM_API_KEY;
  } else {
    process.env.LLM_API_KEY = ORIG_KEY;
  }
});

/** 构造固定返回模型原文的伪 fetch，记录请求次数。 */
function makeFakeFetch(content: string) {
  const calls: string[] = [];
  const fetchImpl = (async (_input: string | URL | Request) => {
    calls.push('call');
    return new Response(
      JSON.stringify({ choices: [{ message: { content } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonBody(vte: unknown, bleed: unknown): string {
  return JSON.stringify({ vteFactorKeys: vte, bleedingFactorKeys: bleed });
}

describe('extractVteFactors 未配置凭证', () => {
  it('未配置 LLM_API_KEY 时抛 LlmNotConfiguredError，fake fetch 零调用', async () => {
    delete process.env.LLM_API_KEY;
    const { fetchImpl, calls } = makeFakeFetch('{}');

    let caught: unknown;
    try {
      await extractVteFactors('caprini', '卧床三天', { fetchImpl });
    } catch (err) {
      caught = err;
    }

    expect(caught instanceof LlmNotConfiguredError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('extractVteFactors 字典白名单过滤', () => {
  it('caprini：保留外科合法 key，字典外 VTE / 出血 key 均被过滤', async () => {
    process.env.LLM_API_KEY = 'test-fixture-key';
    const content = `分析结果如下：${jsonBody(
      ['age_61_74', 'prior_vte', 'unknown_factor'],
      ['active_bleeding', 'bogus_bleed'],
    )} 仅供人工确认`;
    const { fetchImpl } = makeFakeFetch(content);

    const outcome = await extractVteFactors('caprini', '术后卧床，既往血栓史', { fetchImpl });

    expect(outcome.vteFactorKeys).toEqual(['age_61_74', 'prior_vte']);
    expect(outcome.bleedingFactorKeys).toEqual(['active_bleeding']);
    expect(outcome.pendingConfirmation).toBe(true);
    expect(outcome.raw).toBe(content);
  });

  it('padua：按内科字典过滤，外科专属 key 不被采纳', async () => {
    process.env.LLM_API_KEY = 'test-fixture-key';
    const content = jsonBody(['active_cancer', 'minor_surgery'], ['coagulopathy']);
    const { fetchImpl } = makeFakeFetch(content);

    const outcome = await extractVteFactors('padua', '肿瘤卧床患者', { fetchImpl });

    expect(outcome.vteFactorKeys).toEqual(['active_cancer']);
    expect(outcome.bleedingFactorKeys).toEqual(['coagulopathy']);
    expect(outcome.pendingConfirmation).toBe(true);
  });
});

describe('extractVteFactors 防御性解析兜底', () => {
  it('模型返回非 JSON 纯文本：两数组兜底为空，不抛错', async () => {
    process.env.LLM_API_KEY = 'test-fixture-key';
    const { fetchImpl } = makeFakeFetch('模型暂无法判断，建议人工评估');

    const outcome = await extractVteFactors('caprini', '胸闷待查', { fetchImpl });

    expect(outcome.vteFactorKeys).toEqual([]);
    expect(outcome.bleedingFactorKeys).toEqual([]);
    expect(outcome.pendingConfirmation).toBe(true);
    expect(outcome.raw).toBe('模型暂无法判断，建议人工评估');
  });

  it('字段为非数组类型：逐项兜底为空数组', async () => {
    process.env.LLM_API_KEY = 'test-fixture-key';
    const content = jsonBody({ age: 1 }, 'not-an-array');
    const { fetchImpl } = makeFakeFetch(content);

    const outcome = await extractVteFactors('padua', '体检', { fetchImpl });

    expect(outcome.vteFactorKeys).toEqual([]);
    expect(outcome.bleedingFactorKeys).toEqual([]);
  });

  it('JSON 被前后说明文字包裹：截取首尾花括号解析', async () => {
    process.env.LLM_API_KEY = 'test-fixture-key';
    const content = `好的，识别结果：${jsonBody(['active_cancer'], [])} 请核对`;
    const { fetchImpl } = makeFakeFetch(content);

    const outcome = await extractVteFactors('padua', '活动性肿瘤', { fetchImpl });

    expect(outcome.vteFactorKeys).toEqual(['active_cancer']);
    expect(outcome.bleedingFactorKeys).toEqual([]);
  });
});
