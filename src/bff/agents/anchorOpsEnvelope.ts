/**
 * 值班单页聚合信封（S23-C3）
 *
 * 为什么把「信封形状」抽成模块：
 *  - `/metrics/ops` 后续还会不断加子域（例如 S24 之后可能加 cost / quality / profile 段），
 *    如果每次都在路由里就地拼一个对象字面量，加字段既没有契约提醒、也不会有测试跟着补；
 *  - 这里把顶层键集中声明成 `OPS_ENVELOPE_KEYS`，路由只允许经 `buildOpsEnvelope` 产出信封，
 *    单测 `tests/unit/anchorOpsContract.test.ts` 做两件事：①键集合与声明全等；②每个键都必须在
 *    契约测试文件里被实际断言过——**加了字段却没补契约用例，CI 直接失败**。
 *
 * 注意：本模块只管信封的**顶层键**，各子域内部形状仍由各自的专用端点契约负责（同源同算）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 值班单页信封的顶层键（顺序即响应里出现的顺序，变更需同步契约测试） */
export const OPS_ENVELOPE_KEYS = ['generatedAt', 'live', 'delivery', 'sla'] as const;

export type OpsEnvelopeKey = (typeof OPS_ENVELOPE_KEYS)[number];

export interface OpsEnvelope<Live, Delivery, Sla> {
  generatedAt: string;
  live: Live;
  delivery: Delivery;
  sla: Sla;
}

export interface OpsEnvelopeInput<Live, Delivery, Sla> {
  generatedAt: string;
  live: Live;
  delivery: Delivery;
  sla: Sla;
}

/**
 * 构造聚合信封：只允许这四个顶层键，多的键会被类型系统拒绝。
 * `generatedAt` 由调用方传入（保持路由层单一时钟口径，便于各段同一次采样）。
 */
export function buildOpsEnvelope<Live, Delivery, Sla>(
  input: OpsEnvelopeInput<Live, Delivery, Sla>,
): OpsEnvelope<Live, Delivery, Sla> {
  return {
    generatedAt: input.generatedAt,
    live: input.live,
    delivery: input.delivery,
    sla: input.sla,
  };
}
