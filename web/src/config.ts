/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 前端运行时全局配置（DEMO_MODE 开关 / API 与 WebSocket 基址）
 *
 * 约定：
 *  - VITE_DEMO_MODE=1  → 演示模式：顶部展示醒目水印，所有 API fallback 到 web/src/mock/ 本地数据，
 *                        数据不持久化；控制台 console.warn 提示。
 *  - VITE_DEMO_MODE=0  → 真实模式（默认）：直连 BFF（/api/v1），API 失败时显式报错，绝不静默返回假数据。
 */

/** 是否为演示模式（'1' 开启；缺省/其他值均视为真实模式） */
export const isDemoMode: boolean = import.meta.env.VITE_DEMO_MODE === '1';

/** BFF REST 基址：开发态由 Vite 代理到 8080；生产为完整域名 */
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

/** WebSocket 基址（/ws/chat，token 经 Sec-WebSocket-Protocol 子协议传递，不拼 URL） */
export const WS_URL: string =
  import.meta.env.VITE_WS_URL ?? 'ws://127.0.0.1:5173/ws/chat';

/** 全局默认请求超时（毫秒） */
export const API_TIMEOUT_MS: number = Number(import.meta.env.VITE_API_TIMEOUT_MS ?? 30_000);

/**
 * 运维写动作总开关（会改库/改状态的管理端按钮：迁移执行、备份导入、批量导入、集市刷新等）。
 *
 * - 缺省（未设置）= 开启，保持既有行为；
 * - `VITE_ADMIN_WRITE_ACTIONS=0` = 回退为**只读**：写动作按钮不渲染或置灰并给出可解释文案，
 *   只读侧（状态面板、详情、dry-run 演练、导出下载）不受影响。
 *
 * 用途：线上事故时一行环境变量即可把管理端写路径整体关掉，无需回滚代码。
 */
export const ADMIN_WRITE_ACTIONS_ENABLED: boolean =
  import.meta.env.VITE_ADMIN_WRITE_ACTIONS !== '0';

/**
 * 画像趋势「历史子页」挂载开关（默认关闭）。
 *
 * 历史子页是否挂回路由属**产品待拍板**项，本开关只提供默认关闭的可回退挂载点，
 * 不代表已拍板：`VITE_TREND_HISTORY_PAGES=1` 才挂载，缺省不挂、不占路由。
 */
export const TREND_HISTORY_PAGES_ENABLED: boolean =
  import.meta.env.VITE_TREND_HISTORY_PAGES === '1';

// 演示模式下仅提示一次，避免刷屏
if (isDemoMode && typeof window !== 'undefined') {
  // eslint-disable-next-line no-console
  console.warn(
    '%c[健澜科技] 当前为演示模式（VITE_DEMO_MODE=1）：数据来自本地 Mock，不持久化，请勿用于真实业务。',
    'color:#fa8c16;font-weight:bold;',
  );
}
