/**
 * 健澜AI原生医院操作系统OS - 多模态检验报告解析与 OCR 摘要单元测试
 *
 * 覆盖 src/bff/agents/multimodality.ts 的纯函数分支：
 *  - parseLabReport：DEMO 骨架固定项目、fileName/mime 透传、异常 flag 归类与异常摘要；
 *  - summarizeOcrResult：空文本兜底、空白折叠、数据行优先、无数据行退化、
 *    行数截断与异常标记计数。
 *
 * 当前为 DEMO 骨架，不读取真实文件、不调用 OCR 引擎；断言基于确定性规则，不依赖随机值。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'bun:test';

import {
  OCR_SUMMARY_MAX_LINES,
  parseLabReport,
  summarizeOcrResult,
} from '@/bff/agents/multimodality.js';

describe('parseLabReport - DEMO 结构化解析', () => {
  it('fileName / mime 原样透传，mode 固定 demo', () => {
    const result = parseLabReport('blood.pdf', 'application/pdf');
    expect(result.fileName).toBe('blood.pdf');
    expect(result.mime).toBe('application/pdf');
    expect(result.mode).toBe('demo');
  });

  it('返回固定 5 项血常规，异常 flag 归类稳定', () => {
    const result = parseLabReport('lab.jpg', 'image/jpeg');
    expect(result.itemCount).toBe(5);
    expect(result.items).toHaveLength(5);

    const byName = new Map(result.items.map((item) => [item.name, item]));
    expect(byName.get('白细胞计数 WBC')?.flag).toBe('H');
    expect(byName.get('红细胞计数 RBC')?.flag).toBe('N');
    expect(byName.get('血红蛋白 HGB')?.flag).toBe('L');
    expect(byName.get('血小板计数 PLT')?.flag).toBe('N');
    expect(byName.get('C反应蛋白 CRP')?.flag).toBe('H');
  });

  it('异常摘要统计非 N 项目并列出名称', () => {
    const result = parseLabReport('lab.png', 'image/png');
    const abnormal = result.items.filter((item) => item.flag !== 'N');
    expect(abnormal).toHaveLength(3);
    expect(result.summary).toContain('异常 3 项');
    for (const item of abnormal) {
      expect(result.summary).toContain(item.name);
    }
  });
});

describe('summarizeOcrResult - 规则压缩', () => {
  it('空文本与纯空白返回固定兜底提示', () => {
    expect(summarizeOcrResult('')).toContain('OCR 文本为空');
    expect(summarizeOcrResult('   \n  \t ')).toContain('OCR 文本为空');
  });

  it('折叠空白并滤除空行，数据行优先保留', () => {
    const text = ['患者一般情况', 'WBC  11.2  H  偏高', '', 'RBC 4.6 N', '   ', 'HGB 108 L 偏低'].join('\n');
    const summary = summarizeOcrResult(text);
    expect(summary).toContain('识别 4 行');
    expect(summary).toContain('WBC 11.2 H 偏高');
    expect(summary).not.toContain('患者一般情况');
  });

  it('无数据行时退化为保留原始行，不丢失全部信息', () => {
    const summary = summarizeOcrResult('这是一段没有数字的叙述文本\n第二行普通描述');
    expect(summary).toContain('疑似数据 2 行');
    expect(summary).toContain('这是一段没有数字的叙述文本');
  });

  it('数据行超过上限时截断到 OCR_SUMMARY_MAX_LINES', () => {
    const lines = Array.from({ length: 15 }, (_, i) => `项目${i + 1} 结果 ${i + 1} N`);
    const summary = summarizeOcrResult(lines.join('\n'));
    expect(summary).toContain(`识别 15 行`);
    expect(summary).toContain(`疑似数据 15 行`);
    const picked = summary.split(' ｜ ');
    // 去掉前缀说明后，要点行数不超过上限
    expect(picked.length).toBeLessThanOrEqual(OCR_SUMMARY_MAX_LINES);
  });

  it('统计异常标记行数（↑/↓/异常/偏高/偏低）', () => {
    const text = ['WBC 11.2 偏高', 'RBC 4.6 N', 'HGB 108 偏低', 'PLT 230 N'].join('\n');
    const summary = summarizeOcrResult(text);
    expect(summary).toContain('标记异常 2 行');
  });
});
