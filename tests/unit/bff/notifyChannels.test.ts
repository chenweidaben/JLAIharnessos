/**
 * 健澜AI原生医院操作系统OS - BFF 通知渠道骨架单测
 *
 * 覆盖 src/bff/notify/notifyChannels.ts：
 *  - 内存通知配置读取返回安全副本、setNotifyConfig 合并与 url 空白修剪、开关部分合并；
 *  - webhook 骨架空 URL 跳过、有 URL 进入演示发送流程（不发真实 HTTP）；
 *  - 三类业务事件开关关闭时跳过返回空数组，开启时分发到两渠道。
 *
 * 模块级内存配置在用例后显式复位；零真实 IO、确定性断言。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'bun:test';

import {
  getNotifyConfig,
  notifyAnchorP0Backlog,
  notifyAnchorSla,
  notifyCriticalValue,
  notifyFollowup,
  notifyPendingApproval,
  sendDingTalkWebhook,
  sendWechatWebhook,
  setNotifyConfig,
} from '@/bff/notify/notifyChannels';

function resetConfig(): void {
  setNotifyConfig({
    wechatWebhookUrl: '',
    dingTalkWebhookUrl: '',
    enabled: {
      criticalValue: true,
      pendingApproval: true,
      followup: true,
      anchorSla: false,
      anchorP0Backlog: false,
    },
  });
}

afterEach(resetConfig);

describe('通知配置 - 读取副本与合并写入', () => {
  it('默认配置两渠道 URL 为空、三类开关全开', () => {
    const cfg = getNotifyConfig();
    expect(cfg.wechatWebhookUrl).toBe('');
    expect(cfg.dingTalkWebhookUrl).toBe('');
    expect(cfg.enabled).toEqual({
      criticalValue: true,
      pendingApproval: true,
      followup: true,
      anchorSla: false,
      anchorP0Backlog: false,
    });
  });

  it('getNotifyConfig 返回安全副本，外部修改不影响内部状态', () => {
    const cfg = getNotifyConfig();
    cfg.enabled.criticalValue = false;
    cfg.wechatWebhookUrl = 'https://evil.example.com/hook';
    const again = getNotifyConfig();
    expect(again.enabled.criticalValue).toBe(true);
    expect(again.wechatWebhookUrl).toBe('');
  });

  it('setNotifyConfig 修剪 URL 空白，未提供字段保留原值', () => {
    const updated = setNotifyConfig({ wechatWebhookUrl: '  https://wx.example.com/hook  ' });
    expect(updated.wechatWebhookUrl).toBe('https://wx.example.com/hook');
    expect(updated.dingTalkWebhookUrl).toBe('');
    expect(updated.enabled.pendingApproval).toBe(true);
  });

  it('enabled 部分合并：只关闭危急值，其余开关保留', () => {
    const updated = setNotifyConfig({ enabled: { criticalValue: false } });
    expect(updated.enabled.criticalValue).toBe(false);
    expect(updated.enabled.pendingApproval).toBe(true);
    expect(updated.enabled.followup).toBe(true);
  });
});

describe('webhook 骨架 - 空 URL 跳过，有 URL 进入演示流程', () => {
  it('企业微信空 URL 跳过并注明原因', () => {
    const r = sendWechatWebhook('', { title: 't', text: 'x' });
    expect(r.ok).toBe(false);
    expect(r.demo).toBe(true);
    expect(r.channel).toBe('wechat');
    expect(r.reason).toContain('未配置');
  });

  it('企业微信有 URL 返回演示发送成功（不发真实 HTTP）', () => {
    const r = sendWechatWebhook('https://wx.example.com/hook', { title: 't', text: 'x' });
    expect(r.ok).toBe(true);
    expect(r.demo).toBe(true);
    expect(r.channel).toBe('wechat');
  });

  it('钉钉空 URL 跳过，有 URL 返回演示发送成功', () => {
    const empty = sendDingTalkWebhook('', { title: 't', text: 'x' });
    expect(empty.ok).toBe(false);
    expect(empty.channel).toBe('dingtalk');
    const ok = sendDingTalkWebhook('https://dt.example.com/hook', { title: 't', text: 'x' });
    expect(ok.ok).toBe(true);
    expect(ok.demo).toBe(true);
    expect(ok.channel).toBe('dingtalk');
  });
});

describe('业务事件 - 开关拦截与分发', () => {
  it('危急值开关关闭时跳过，返回空数组', () => {
    setNotifyConfig({ enabled: { criticalValue: false } });
    const results = notifyCriticalValue({ patientName: '张三', item: '血钾', value: '6.8' });
    expect(results).toEqual([]);
  });

  it('危急值开启时分发到企业微信与钉钉两渠道（未配 URL 均跳过）', () => {
    const results = notifyCriticalValue({
      patientName: '张三',
      patientId: 'P001',
      ward: '内科',
      item: '血钾',
      value: '6.8 mmol/L',
      level: '危急',
    });
    expect(results).toHaveLength(2);
    expect(results[0]?.channel).toBe('wechat');
    expect(results[1]?.channel).toBe('dingtalk');
    for (const r of results) expect(r.ok).toBe(false);
  });

  it('待审批 / 随访开关关闭时跳过', () => {
    setNotifyConfig({ enabled: { pendingApproval: false, followup: false } });
    expect(notifyPendingApproval({ title: '处方复核' })).toEqual([]);
    expect(notifyFollowup({ patientName: '李四' })).toEqual([]);
  });
});


describe('S11 缺口队列提醒 - 默认关闭', () => {
  it('anchorSla / anchorP0Backlog 默认关闭，调用只返回空数组', () => {
    const cfg = getNotifyConfig();
    expect(cfg.enabled.anchorSla).toBe(false);
    expect(cfg.enabled.anchorP0Backlog).toBe(false);
    expect(
      notifyAnchorSla({
        overdueTotal: 3,
        overdueByPriority: { P0: 1, P1: 1, P2: 1 },
        p0Backlog: 2,
        topOverdue: ['P0(心内科) 超 6h'],
      }),
    ).toEqual([]);
    expect(
      notifyAnchorP0Backlog({
        overdueTotal: 3,
        overdueByPriority: { P0: 1, P1: 1, P2: 1 },
        p0Backlog: 2,
        topOverdue: [],
      }),
    ).toEqual([]);
  });

  it('显式开启后分发到两个渠道（未配 URL 均跳过）', () => {
    setNotifyConfig({ enabled: { anchorSla: true, anchorP0Backlog: true } });
    const sla = notifyAnchorSla({
      overdueTotal: 1,
      overdueByPriority: { P0: 1, P1: 0, P2: 0 },
      p0Backlog: 1,
      topOverdue: ['P0(心内科) 超 6h'],
    });
    const p0 = notifyAnchorP0Backlog({
      overdueTotal: 1,
      overdueByPriority: { P0: 1, P1: 0, P2: 0 },
      p0Backlog: 1,
      topOverdue: [],
    });
    expect(sla).toHaveLength(2);
    expect(p0).toHaveLength(2);
    expect(sla.map((r) => r.channel)).toEqual(['wechat', 'dingtalk']);
  });
});
