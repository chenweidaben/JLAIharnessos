/**
 * 健澜AI原生医院操作系统OS — LogFormatter 序列化 / 控制台格式化 / 脱敏边界纯逻辑单测
 *
 * 覆盖 `src/core/logging/LogFormatter.ts`：
 *  - `formatJson(entry)`：经 desensitize 后序列化为可往返解析的 JSON 字符串；
 *  - `formatConsole(entry)`：上下文四段（requestId/sessionId/userId/patientId）条件拼接、
 *    级别与 logger 透传、空 fields 不追加 extra、非空 fields 追加脱敏后的 JSON；
 *  - `desensitize` 既有主路径之外的边界：数组递归、嵌套对象递归、非字符串敏感值置
 *    `[REDACTED]`、短字符串全掩码、null/undefined 原样、敏感 key 大小写不敏感、纯文本原样。
 *
 * 纯函数、无 I/O；timestamp 由 fixture 注入，不依赖时钟。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { desensitize, formatConsole, formatJson } from '../../../src/core/logging/LogFormatter';
import type { LogEntry } from '../../../src/core/logging/types';

/** 构造一条可注入字段的日志条目（timestamp 固定，避免时钟依赖） */
function makeEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    timestamp: 1700000000000,
    level: 'INFO',
    message: '查询患者',
    context: {},
    fields: {},
    ...overrides,
  };
}

describe('formatJson', () => {
  it('序列化为可往返解析的 JSON，敏感字段被脱敏、普通文本保留', () => {
    const entry = makeEntry({
      context: { patientId: 'P001' },
      fields: { phone: '13812345678', note: '普通备注' },
    });

    const json = formatJson(entry);
    const parsed = JSON.parse(json) as {
      message: string;
      context: { patientId?: string };
      fields: { phone: string; note: string };
    };

    expect(parsed.message).toBe('查询患者');
    expect(parsed.context.patientId).toBe('P001');
    expect(parsed.fields.phone).toContain('*');
    expect(parsed.fields.note).toBe('普通备注');
  });

  it('上下文内的敏感字段同样被脱敏', () => {
    const entry = makeEntry({
      context: { requestId: 'req-1', phone: '13999998888' },
    });

    const parsed = JSON.parse(formatJson(entry)) as {
      context: { requestId: string; phone: string };
    };

    expect(parsed.context.requestId).toBe('req-1');
    expect(parsed.context.phone).toContain('*');
  });
});

describe('formatConsole', () => {
  it('拼接全部上下文段并透传级别 / logger / message', () => {
    const entry = makeEntry({
      level: 'WARN',
      logger: 'http',
      context: { requestId: 'req-1', sessionId: 'ses-1', userId: 'u-1', patientId: 'P001' },
      fields: { note: '普通备注' },
    });

    const out = formatConsole(entry);

    expect(out).toContain('req=req-1');
    expect(out).toContain('ses=ses-1');
    expect(out).toContain('uid=u-1');
    expect(out).toContain('pt=P001');
    expect(out).toContain('WARN');
    expect(out).toContain('http');
    expect(out).toContain('查询患者');
    expect(out).toContain('普通备注');
  });

  it('fields 为空时不追加额外 JSON 段', () => {
    const entry = makeEntry({ fields: {} });

    const out = formatConsole(entry);

    expect(out).not.toContain('{"');
    expect(out).toContain('查询患者');
  });

  it('fields 非空时追加脱敏后的 JSON 段', () => {
    const entry = makeEntry({ fields: { phone: '13812345678', note: '保留' } });

    const out = formatConsole(entry);

    expect(out).toContain('"note":"保留"');
    expect(out).toContain('*');
  });

  it('缺省 logger 与空上下文时不抛错', () => {
    const entry = makeEntry({ context: {}, fields: {} });

    const out = formatConsole(entry);

    expect(out).toContain('查询患者');
    expect(out).not.toContain('undefined');
  });
});

describe('desensitize 边界分支', () => {
  it('数组元素递归脱敏', () => {
    const arr = desensitize(['13812345678', '13900001111']);

    expect(arr[0]).toContain('*');
    expect(arr[1]).toContain('*');
  });

  it('嵌套对象内的敏感字段递归脱敏', () => {
    const out = desensitize({ outer: { name: '张三' } });

    expect(out.outer.name).not.toBe('张三');
    expect(out.outer.name).toContain('*');
  });

  it('非字符串敏感值置为 [REDACTED]', () => {
    const out = desensitize({ password: { role: 'admin' } });

    expect(out.password as unknown as string).toBe('[REDACTED]');
  });

  it('短敏感字符串整体掩码', () => {
    const out = desensitize({ name: '李' });

    expect(out.name).toBe('*');
  });

  it('null / undefined 原样返回', () => {
    expect(desensitize(null)).toBeNull();
    expect(desensitize(undefined)).toBeUndefined();
  });

  it('敏感 key 大小写不敏感匹配', () => {
    const out = desensitize({ IDCard: '11010119900307777X' });

    expect(out.IDCard).toContain('*');
  });

  it('不含证件 / 号码的纯文本原样保留', () => {
    const out = desensitize({ note: '普通文本无号码' });

    expect(out.note).toBe('普通文本无号码');
  });
});
