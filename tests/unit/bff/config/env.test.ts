/**
 * 健澜AI原生医院操作系统OS - BFF 环境配置纯函数解析单元测试
 *
 * 覆盖 src/bff/config/env.ts 导出的纯函数 parseEnv：环境变量记录 → 强类型配置，
 * 含新旧变量名回退优先级、RADAR 优先于 LLM、端点去尾部斜杠、端口/正整数/布尔
 * 解析的合法与非法回退边界。parseEnv 不读 process.env、无副作用、不抛错。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { parseEnv } from '@/bff/config/env.js';

describe('parseEnv - 缺省回退默认值', () => {
  it('空记录回退安全默认值，端点去除尾部斜杠', () => {
    const cfg = parseEnv({});
    expect(cfg.llmApiEndpoint).toBe('http://localhost:8000/v1');
    expect(cfg.radarEndpoint).toBe('http://localhost:8000/v1');
    expect(cfg.llmApiKey).toBe('sk-local');
    expect(cfg.radarApiKey).toBe('sk-local');
    expect(cfg.llmModel).toBe('qwen2.5-72b-instruct');
    expect(cfg.radarModel).toBe('qwen2.5-72b-instruct');
    expect(cfg.timeoutMs).toBe(30_000);
    expect(cfg.maxRetries).toBe(3);
    expect(cfg.port).toBe(8080);
    expect(cfg.databaseUrl).toBe('');
    expect(cfg.demoMode).toBe(false);
    expect(cfg.nodeEnv).toBe('development');
  });
});

describe('parseEnv - 变量名回退优先级', () => {
  it('LLM_API_ENDPOINT 优先于 LLM_BASE_URL 与 MEDMUSE_MODEL_BASE_URL', () => {
    const cfg = parseEnv({
      LLM_API_ENDPOINT: 'http://a/v1/',
      LLM_BASE_URL: 'http://b/v1',
      MEDMUSE_MODEL_BASE_URL: 'http://c/v1',
    });
    expect(cfg.llmApiEndpoint).toBe('http://a/v1');
  });

  it('LLM_BASE_URL 作为第一回退，MEDMUSE_MODEL_BASE_URL 作为第二回退', () => {
    const viaBase = parseEnv({ LLM_BASE_URL: 'http://b/v1' });
    expect(viaBase.llmApiEndpoint).toBe('http://b/v1');
    const viaMedmuse = parseEnv({ MEDMUSE_MODEL_BASE_URL: 'http://c/v1' });
    expect(viaMedmuse.llmApiEndpoint).toBe('http://c/v1');
  });

  it('密钥回退 LLM_API_KEY <- MEDMUSE_MODEL_API_KEY；模型名回退 LLM_MODEL <- MEDMUSE_MODEL_NAME', () => {
    const cfg = parseEnv({
      LLM_API_KEY: 'sk-llm',
      MEDMUSE_MODEL_API_KEY: 'sk-medmuse',
      LLM_MODEL: 'llm-model',
      MEDMUSE_MODEL_NAME: 'medmuse-model',
    });
    expect(cfg.llmApiKey).toBe('sk-llm');
    expect(cfg.llmModel).toBe('llm-model');

    const fallback = parseEnv({
      MEDMUSE_MODEL_API_KEY: 'sk-medmuse',
      MEDMUSE_MODEL_NAME: 'medmuse-model',
    });
    expect(fallback.llmApiKey).toBe('sk-medmuse');
    expect(fallback.llmModel).toBe('medmuse-model');
  });

  it('RADAR_* 优先于 LLM_*；RADAR 缺省时回退到对应 LLM 值', () => {
    const cfg = parseEnv({
      RADAR_ENDPOINT: 'http://radar/v1',
      RADAR_API_KEY: 'sk-radar',
      RADAR_MODEL: 'radar-model',
      LLM_API_ENDPOINT: 'http://llm/v1',
      LLM_API_KEY: 'sk-llm',
      LLM_MODEL: 'llm-model',
    });
    expect(cfg.radarEndpoint).toBe('http://radar/v1');
    expect(cfg.radarApiKey).toBe('sk-radar');
    expect(cfg.radarModel).toBe('radar-model');

    const inherit = parseEnv({
      LLM_API_ENDPOINT: 'http://llm/v1/',
      LLM_API_KEY: 'sk-llm',
      LLM_MODEL: 'llm-model',
    });
    expect(inherit.radarEndpoint).toBe('http://llm/v1');
    expect(inherit.radarApiKey).toBe('sk-llm');
    expect(inherit.radarModel).toBe('llm-model');
  });
});

describe('parseEnv - 数值与布尔解析边界', () => {
  it('TIMEOUT_MS / MAX_RETRIES 合法正整数直接解析，非法或非正回退默认', () => {
    const ok = parseEnv({ TIMEOUT_MS: '15000', MAX_RETRIES: '5' });
    expect(ok.timeoutMs).toBe(15_000);
    expect(ok.maxRetries).toBe(5);

    const bad = parseEnv({ TIMEOUT_MS: 'abc', MAX_RETRIES: '0' });
    expect(bad.timeoutMs).toBe(30_000);
    expect(bad.maxRetries).toBe(3);

    const negative = parseEnv({ MAX_RETRIES: '-2' });
    expect(negative.maxRetries).toBe(3);
  });

  it('PORT 优先于 HTTP_PORT；合法端口保留，越界/非数回退默认 8080', () => {
    const ok = parseEnv({ PORT: '9090' });
    expect(ok.port).toBe(9090);
    const httpFallback = parseEnv({ HTTP_PORT: '8081' });
    expect(httpFallback.port).toBe(8081);

    expect(parseEnv({ PORT: '0' }).port).toBe(8080);
    expect(parseEnv({ PORT: '70000' }).port).toBe(8080);
    expect(parseEnv({ PORT: 'abc' }).port).toBe(8080);
  });

  it('DEMO_MODE 真值识别 1/true/yes（大小写不敏感），其余为假', () => {
    expect(parseEnv({ DEMO_MODE: '1' }).demoMode).toBe(true);
    expect(parseEnv({ DEMO_MODE: 'true' }).demoMode).toBe(true);
    expect(parseEnv({ DEMO_MODE: 'YES' }).demoMode).toBe(true);
    expect(parseEnv({ DEMO_MODE: 'True' }).demoMode).toBe(true);

    expect(parseEnv({ DEMO_MODE: '0' }).demoMode).toBe(false);
    expect(parseEnv({ DEMO_MODE: 'false' }).demoMode).toBe(false);
    expect(parseEnv({ DEMO_MODE: '' }).demoMode).toBe(false);
    expect(parseEnv({ DEMO_MODE: undefined }).demoMode).toBe(false);
  });

  it('DATABASE_URL 与 NODE_ENV 原样透传，NODE_ENV 缺省 development', () => {
    const cfg = parseEnv({ DATABASE_URL: 'postgres://localhost/db', NODE_ENV: 'production' });
    expect(cfg.databaseUrl).toBe('postgres://localhost/db');
    expect(cfg.nodeEnv).toBe('production');
    expect(parseEnv({}).nodeEnv).toBe('development');
  });
});
