/**
 * 健澜AI原生医院操作系统OS - BFF 支付渠道提供方工厂单测
 *
 * 覆盖 src/bff/providers/paymentProviders.ts：
 *  - mock 渠道确定性成功，流水号 MOCK 前缀，raw 透传下单要素；
 *  - alipay / bank_card 暂由演示提供方承担（回退 mock）；
 *  - wechat 骨架未配置凭据拒绝发起真实支付（PAYMENT_NOT_CONFIGURED），回调验签拒绝未签名报文；
 *  - 流水号两次生成互不相同。
 *
 * 骨架阶段不发真实 HTTP；凭据仅从环境变量读取，测试不设置任何支付密钥。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import { createPaymentProvider, type PaymentChannel } from '@/bff/providers/paymentProviders';

const PAY_OPTS = { payNo: 'PAY-20261130-001', amount: 99.5, subject: '门诊费用结算' };

describe('createPaymentProvider - mock 演示渠道', () => {
  it('mock 渠道确定性成功，raw 透传下单要素，流水号 MOCK 前缀', async () => {
    const provider = createPaymentProvider('mock');
    expect(provider.channel).toBe('mock');
    const result = await provider.createPayment(PAY_OPTS);
    expect(result.settled).toBe(true);
    expect(result.txnNo).toMatch(/^MOCK/);
    expect(result.raw.channel).toBe('mock');
    expect(result.raw.payNo).toBe(PAY_OPTS.payNo);
    expect(result.raw.amount).toBe(PAY_OPTS.amount);
    expect(result.raw.subject).toBe(PAY_OPTS.subject);
  });

  it('两次 mock 流水号互不相同', async () => {
    const provider = createPaymentProvider('mock');
    const a = await provider.createPayment(PAY_OPTS);
    const b = await provider.createPayment(PAY_OPTS);
    expect(a.txnNo).not.toBe(b.txnNo);
  });

  it('alipay / bank_card 暂回退演示提供方', () => {
    expect(createPaymentProvider('alipay').channel).toBe('mock');
    expect(createPaymentProvider('bank_card').channel).toBe('mock');
  });
});

describe('createPaymentProvider - wechat 骨架安全约束', () => {
  it('未配置凭据时拒绝发起真实支付，错误码 PAYMENT_NOT_CONFIGURED', async () => {
    const provider = createPaymentProvider('wechat');
    expect(provider.channel).toBe('wechat');
    let err: unknown;
    try {
      await provider.createPayment(PAY_OPTS);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    if (err instanceof Error) {
      expect((err as Error & { code?: string }).code).toBe('PAYMENT_NOT_CONFIGURED');
      expect(err.message).toContain('未配置凭据');
    }
  });

  it('回调验签骨架拒绝所有未签名回调', () => {
    const provider = createPaymentProvider('wechat');
    const verdict = provider.verifyCallback?.({ out_trade_no: 'X1' });
    expect(verdict?.ok).toBe(false);
    expect(verdict?.txnNo).toBeUndefined();
  });
});

// 渠道类型守卫：确保新增渠道时工厂分支需显式评审（编译期穷尽性参考）
const ALL_CHANNELS: PaymentChannel[] = ['mock', 'wechat', 'alipay', 'bank_card'];
describe('createPaymentProvider - 渠道覆盖', () => {
  it('四个已登记渠道均可创建提供方且不抛构造异常', () => {
    for (const channel of ALL_CHANNELS) {
      expect(() => createPaymentProvider(channel)).not.toThrow();
    }
  });
});
