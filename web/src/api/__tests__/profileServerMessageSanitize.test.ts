/**
 * r81/S62-C1：服务端原始信息展示层脱敏（`sanitizeProfileServerMessage`）单测
 *
 * 硬口径：用户可见位置**不得**出现内部错误码（PROFILE_READ_*）、内部方括号标（[TIMEOUT]/[BREAKER_OPEN]/[step-up-confirm]）、
 * 内部地址（http://…）、内部耗时（1200ms）；脱敏后仍须是**可读中文**，且不得改变既有固定文案语义。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */
import { describe, expect, it } from 'vitest';

import { PROFILE_SERVER_MESSAGE_DISPLAY_MAX, sanitizeProfileServerMessage } from '@/api/healthProfile';

describe('sanitizeProfileServerMessage', () => {
  it('去掉内部错误码 PROFILE_READ_*（保留可读中文）', () => {
    const shown = sanitizeProfileServerMessage('画像快照生成失败：PROFILE_READ_TIMEOUT 未返回');
    expect(shown).not.toContain('PROFILE_READ_TIMEOUT');
    expect(shown).toContain('未返回');
  });

  it('去掉方括号内部标（[TIMEOUT] / [BREAKER_OPEN] / [step-up-confirm]）', () => {
    expect(sanitizeProfileServerMessage('画像快照生成失败[TIMEOUT]：画像数据源读取超时')).not.toContain('[TIMEOUT]');
    expect(
      sanitizeProfileServerMessage('画像快照生成失败[BREAKER_OPEN]：画像读取熔断已打开（连续可用性失败 1 次）'),
    ).not.toContain('BREAKER_OPEN');
    const phi = sanitizeProfileServerMessage('PHI 收窄拒绝[step-up-confirm]：缺少读前二次确认');
    expect(phi).not.toContain('step-up-confirm');
    expect(phi).toContain('缺少读前二次确认');
  });

  it('去掉内部地址与内部耗时', () => {
    const shown = sanitizeProfileServerMessage(
      'FHIR 网关请求超过 1200ms 未返回：GET http://127.0.0.1:18080/fhir/Patient/P100001/$everything',
    );
    expect(shown).not.toContain('127.0.0.1');
    expect(shown).not.toMatch(/\b1200\s*ms\b/);
    expect(shown).not.toContain('http');
    expect(shown.length).toBeGreaterThan(0);
  });

  it('非内部标识的可读消息原样保留（不误伤既有展示口径）', () => {
    expect(sanitizeProfileServerMessage('stub-NO_ENTRIES')).toBe('stub-NO_ENTRIES');
    expect(sanitizeProfileServerMessage('路由不存在：')).toBe('路由不存在：');
  });

  it('纯符号/空白 → 空串（调用方据此整行不渲染，不出空括号）', () => {
    expect(sanitizeProfileServerMessage('')).toBe('');
    expect(sanitizeProfileServerMessage('   ')).toBe('');
    expect(sanitizeProfileServerMessage('：')).toBe('');
  });

  it('超长消息按上限截断并加省略号', () => {
    const long = '异'.repeat(PROFILE_SERVER_MESSAGE_DISPLAY_MAX + 30);
    const shown = sanitizeProfileServerMessage(long);
    expect(shown.length).toBeLessThanOrEqual(PROFILE_SERVER_MESSAGE_DISPLAY_MAX + 1);
    expect(shown.endsWith('…')).toBe(true);
  });
});
