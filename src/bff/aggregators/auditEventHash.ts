/**
 * 健澜AI原生医院操作系统OS - 审计事件哈希：单一来源（r73 / S54-C1）
 *
 * 为什么要单独一个模块：
 * r67 事故复盘（r72-C1）证明"审计链不可重算"不是篡改，而是**两个 seq 来源**：
 *  - 聚合器用"进程内已读条数 + 1"当 seq，并以此计算 hash；
 *  - 存储层落库时用 `MAX(seq)+1` 分配真实 seq。
 * 两者不一致时，hash 的输入与落库内容天然不同，任何按落库内容复算的校验都必然不符。
 *
 * 本模块把"哈希怎么算"抽成纯函数，并明确一条不变式：
 *
 *   **seq 的唯一真相来自存储层（PG 用库内 MAX(seq)+1，Memory 用存储自己的行数）；
 *    hash 必须用**最终 seq** 与**最终 prev_hash** 计算，进程内计数绝不参与哈希输入。**
 *
 * 这样新写入的行在落库那一刻就是"按本仓公式可重算"的；跨进程重启也不会另起链，
 * 因为 prev_hash 取自库内链头，而不是内存队尾。
 *
 * 历史 3703 行不在此处被修复、也不会被重算——本模块只作用于**今后**的写入。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { createHash } from 'node:crypto';

export const GENESIS = 'GENESIS';

/** 参与哈希的业务字段（不含 hash 自身，含最终 seq 与最终 prev_hash） */
export interface CanonicalFields {
  eventId: string;
  seq: number;
  occurredAt: string;
  actorId: string;
  actorRole: string;
  action: string;
  module: string;
  resourceType: string;
  resourceId: string;
  patientId?: string | null;
  result: string;
  errorCode?: string | null;
  ip: string;
  userAgent: string;
  prevHash: string;
}

/** 固定字段顺序序列化（不含 hash 自身），保证跨语言可重算 */
export function canonicalPayload(e: CanonicalFields): string {
  return JSON.stringify({
    eventId: e.eventId, seq: e.seq, occurredAt: e.occurredAt,
    actorId: e.actorId, actorRole: e.actorRole, action: e.action, module: e.module,
    resourceType: e.resourceType, resourceId: e.resourceId,
    patientId: e.patientId ?? null, result: e.result, errorCode: e.errorCode ?? null,
    ip: e.ip, userAgent: e.userAgent, prevHash: e.prevHash,
  });
}

export function computeHash(prevHash: string, payload: string): string {
  return createHash('sha256').update(prevHash + '|' + payload, 'utf8').digest('hex');
}

/**
 * 封签：把"最终 seq + 最终 prev_hash"喂进纯函数，产出这条行应有的 hash。
 * 存储层（Memory / PG）在**分配完 seq、取到链头 hash 之后**调用它，且只调用它。
 */
export function sealHash(fields: CanonicalFields): string {
  return computeHash(fields.prevHash, canonicalPayload(fields));
}
