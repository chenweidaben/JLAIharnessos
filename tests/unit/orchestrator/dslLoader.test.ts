/**
 * 健澜AI原生医院操作系统OS - DSL 文本加载/序列化纯函数单元测试
 *
 * 覆盖 src/orchestrator/dsl/loader.ts 中零文件 IO 的导出：
 * - parseDslText：格式自动探测（JSON 对象/数组 / YAML）、显式 format 提示、解析失败包装为 DslLoadError；
 * - serializeDsl：JSON 缩进序列化与 YAML 序列化往返；
 * - DslLoadError：Error 派生类型与命名。
 * loadWorkflowFile 走 node:fs/promises 动态导入，属 IO，不在本文件覆盖。
 * 纯内存确定性断言，不依赖时间、随机值或外部服务。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  DslLoadError,
  parseDslText,
  serializeDsl,
} from '@/orchestrator/dsl/loader.js';

describe('parseDslText - 格式探测与解析', () => {
  it('自动探测 JSON 对象并还原为等值对象', () => {
    const result = parseDslText('{"a": 1, "b": "x"}');
    expect(result).toEqual({ a: 1, b: 'x' });
  });

  it('自动探测 JSON 数组并还原为等值数组', () => {
    const result = parseDslText('[1, 2, 3]');
    expect(result).toEqual([1, 2, 3]);
  });

  it('自动探测 YAML 映射并解析为对象', () => {
    const result = parseDslText('name: demo\nversion: 1');
    expect(result).toEqual({ name: 'demo', version: 1 });
  });

  it('显式 format=yaml 可解析 JSON 子集文本', () => {
    const result = parseDslText('{"a": 1}', 'yaml');
    expect(result).toEqual({ a: 1 });
  });

  it('显式 format=json 将 YAML 样文本按 JSON 解析并抛 DslLoadError', () => {
    let caught: unknown;
    try {
      parseDslText('name: demo', 'json');
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof DslLoadError).toBe(true);
    expect(caught instanceof Error).toBe(true);
    if (caught instanceof DslLoadError) {
      expect(caught.name).toBe('DslLoadError');
      expect(caught.message).toContain('解析失败');
      expect(caught.zodIssues).toBeUndefined();
    }
  });

  it('非法 JSON 文本包装为 DslLoadError，错误信息含原始异常消息', () => {
    let caught: unknown;
    try {
      parseDslText('{ not-json', 'json');
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof DslLoadError).toBe(true);
    if (caught instanceof DslLoadError) {
      expect(caught.name).toBe('DslLoadError');
      expect(caught.message).toContain('JSON');
    }
  });
});

describe('serializeDsl - 序列化往返', () => {
  it('JSON 格式按两级缩进输出，可被 JSON.parse 还原', () => {
    const text = serializeDsl({ a: 1, b: ['x', 'y'] }, 'json');
    expect(JSON.parse(text)).toEqual({ a: 1, b: ['x', 'y'] });
    expect(text).toContain('\n  ');
  });

  it('默认格式为 YAML，序列化结果可经 parseDslText 往返还原', () => {
    const value = { name: 'demo', tags: ['x', 'y'] };
    const text = serializeDsl(value);
    const restored = parseDslText(text, 'yaml');
    expect(restored).toEqual(value);
  });

  it('显式 YAML 格式输出多行映射文本', () => {
    const text = serializeDsl({ name: 'demo' }, 'yaml');
    expect(text).toContain('name: demo');
  });
});
