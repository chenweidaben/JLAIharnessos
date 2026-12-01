/**
 * 健澜AI原生医院操作系统OS — 配置基线合并与环境选择纯函数单测
 *
 * 覆盖 `config/index.ts`：
 *  - `loadEnvironmentConfig`：按 NodeEnv 选择静态环境覆盖；
 *  - `buildBaseConfig`：默认配置与环境覆盖深合并（嵌套对象递归合并、未覆盖字段保留默认）。
 * 本批次只读静态配置文件，不读取 process.env 覆盖项、不连库、不发网络请求；
 * development 覆盖中读取 LLM_BASE_URL 的字段不在断言范围内。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { buildBaseConfig, defaultConfig, loadEnvironmentConfig } from '../../../config/index.js';

describe('loadEnvironmentConfig 环境选择', () => {
  it('development 命中开发覆盖（日志级别 debug）', () => {
    const cfg = loadEnvironmentConfig('development');
    expect(cfg.logging?.level).toBe('debug');
  });

  it('test 命中测试覆盖（HIS 走 mock）', () => {
    const cfg = loadEnvironmentConfig('test');
    expect(cfg.integration?.hisBaseUrl).toBe('mock://his');
  });

  it('production 命中生产覆盖（日志保留 180 天）', () => {
    const cfg = loadEnvironmentConfig('production');
    expect(cfg.logging?.maxFiles).toBe(180);
  });
});

describe('buildBaseConfig 默认值与环境覆盖深合并', () => {
  it('test 环境：覆盖字段生效，未覆盖的嵌套字段保留默认', () => {
    const cfg = buildBaseConfig('test');

    expect(cfg.nodeEnv).toBe('test');
    // 覆盖项
    expect(cfg.logging.level).toBe('warn');
    expect(cfg.logging.dir).toBe('./logs/test');
    expect(cfg.llm.baseUrl).toBe('http://localhost:0/mock');
    expect(cfg.llm.apiKey).toBe('test-fixture-key');
    expect(cfg.integration.hisBaseUrl).toBe('mock://his');
    expect(cfg.integration.emrBaseUrl).toBe('mock://emr');
    expect(cfg.integration.lisBaseUrl).toBe('mock://lis');
    expect(cfg.integration.pacsBaseUrl).toBe('mock://pacs');

    // 嵌套对象递归合并：未覆盖字段保留默认，不被整体替换
    expect(cfg.logging.maxSizeBytes).toBe(defaultConfig.logging.maxSizeBytes);
    expect(cfg.logging.maxFiles).toBe(defaultConfig.logging.maxFiles);
    expect(cfg.logging.auditRetentionDays).toBe(defaultConfig.logging.auditRetentionDays);
    expect(cfg.llm.model).toBe(defaultConfig.llm.model);
    expect(cfg.llm.maxTokens).toBe(defaultConfig.llm.maxTokens);
    expect(cfg.llm.temperature).toBe(defaultConfig.llm.temperature);
    expect(cfg.integration.hisTimeoutMs).toBe(defaultConfig.integration.hisTimeoutMs);
  });

  it('production 环境：硬约束覆盖生效，基线字段保留默认', () => {
    const cfg = buildBaseConfig('production');

    expect(cfg.nodeEnv).toBe('production');
    expect(cfg.logging.maxFiles).toBe(180);
    expect(cfg.logging.auditRetentionDays).toBe(180);
    expect(cfg.llm.temperature).toBe(0.1);
    expect(cfg.llm.timeoutMs).toBe(90_000);
    expect(cfg.security.enableDesensitization).toBe(true);
    expect(cfg.security.enablePromptGuard).toBe(true);

    // 未覆盖项保留默认
    expect(cfg.logging.dir).toBe(defaultConfig.logging.dir);
    expect(cfg.llm.model).toBe(defaultConfig.llm.model);
    expect(cfg.httpPort).toBe(defaultConfig.httpPort);
  });

  it('development 环境：调试放宽项生效，敏感基线不被清空', () => {
    const cfg = buildBaseConfig('development');

    expect(cfg.nodeEnv).toBe('development');
    expect(cfg.logging.level).toBe('debug');
    expect(cfg.llm.temperature).toBe(0.3);
    expect(cfg.security.enableDesensitization).toBe(false);
    // 未覆盖的安全开关保留默认
    expect(cfg.security.enablePromptGuard).toBe(defaultConfig.security.enablePromptGuard);
  });

  it('合并结果不回写默认配置对象', () => {
    const before = defaultConfig.logging.maxFiles;
    buildBaseConfig('test');
    expect(defaultConfig.logging.maxFiles).toBe(before);
  });
});
