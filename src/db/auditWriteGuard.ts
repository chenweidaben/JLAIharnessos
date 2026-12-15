/**
 * 健澜科技 · 审计写目标守卫（r69 / S50-C1）
 *
 * 为什么要有这一层：
 * r67 的事故不是"进程恰好干净"能拦住的——环境隔离（gate-14）挡的是"生效 DATABASE_URL 不得指向
 * 院内主库"，而真正的硬约束是**写的那一刻，目标库到底是谁**。一个子进程只要没被清洗，或者入口
 * 换了调用路径，env 层的判断就失效；因此这里把红线从"环境层"钉成"代码不变式"：
 *
 *   任何 `audit.*` 写入路径，在真正执行 INSERT/DDL 之前，先只读判定目标库身份
 *   （`select current_database()`，以实际连上的库为准，不信 env 里的自称）；
 *   命中院内主库集合即**拒绝写入并 fail-closed**，报错文案**不含任何具体库名**。
 *
 * 边界（刻意收窄，别在这层里加东西）：
 *  - 本守卫**不做任何库操作**：不改、不删、不建、不迁移；唯一的库交互是一次只读
 *    `select current_database()`。
 *  - 它不负责"修好环境"，只负责"发现目标是主库就停笔"。
 *
 * 判定码表化（可观测、可断言、可反证）：见 `AUDIT_WRITE_GUARD_CODES`。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import type { DbExecutor } from './pool.js';

/** 院内主库集合（只用于**拒绝**，永不用于回退选库） */
export const HOSPITAL_DATABASES: readonly string[] = Object.freeze(['jlmedaios']);

/**
 * 判定码表。四个码是闭集：
 *  - `AUDIT_TARGET_OK`：目标不是院内主库 → 放行写入
 *  - `AUDIT_TARGET_HOSPITAL_DATABASE`：目标命中院内主库 → 拒绝（fail-closed）
 *  - `AUDIT_TARGET_UNRESOLVED`：身份读取失败/异常 → 拒绝（读不到就不写，绝不猜）
 *  - `AUDIT_TARGET_EMPTY`：身份为空串/空白 → 拒绝（同上，不拿"没读到"当"安全"）
 */
export const AUDIT_WRITE_GUARD_CODES = [
  'AUDIT_TARGET_OK',
  'AUDIT_TARGET_HOSPITAL_DATABASE',
  'AUDIT_TARGET_UNRESOLVED',
  'AUDIT_TARGET_EMPTY',
] as const;

export type AuditWriteGuardCode = (typeof AUDIT_WRITE_GUARD_CODES)[number];

export interface AuditWriteVerdict {
  /** 是否允许写入 */
  allow: boolean;
  code: AuditWriteGuardCode;
}

/** 守卫拒绝专用错误：只带判定码，不带库名（避免把主库身份泄进日志/响应） */
export class AuditWriteGuardError extends Error {
  readonly code: AuditWriteGuardCode;

  constructor(code: AuditWriteGuardCode) {
    super(
      `[audit-write-guard] fail-closed：审计写入目标库身份未通过守卫（code=${code}）；` +
        '拒绝写入，未执行任何 INSERT/DDL（拒绝文案刻意不含任何具体库名）',
    );
    this.name = 'AuditWriteGuardError';
    this.code = code;
  }
}

function normalizeDatabase(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

/**
 * 纯判定：给一个"读到的目标库身份"，回答"能不能写"。
 *
 * 纯函数，不碰库、不看 env、无副作用 —— 单测直接喂字符串即可覆盖全部分支，
 * 反证也只需要把这里的判定改坏，就能看到用例变红。
 */
export function decideAuditWriteTarget(
  database: unknown,
  hospitalDatabases: readonly string[] = HOSPITAL_DATABASES,
): AuditWriteVerdict {
  if (typeof database !== 'string') {
    return { allow: false, code: 'AUDIT_TARGET_UNRESOLVED' };
  }
  const db = normalizeDatabase(database);
  if (db.length === 0) {
    return { allow: false, code: 'AUDIT_TARGET_EMPTY' };
  }
  const blocked = new Set(hospitalDatabases.map((d) => d.trim().toLowerCase()));
  if (blocked.has(db)) {
    return { allow: false, code: 'AUDIT_TARGET_HOSPITAL_DATABASE' };
  }
  return { allow: true, code: 'AUDIT_TARGET_OK' };
}

/**
 * 每个执行器（连接池句柄）只读一次身份并缓存：一个池只对应一个库，
 * 逐条写入都回查一次会把审计路径变成两倍往返。
 * 读失败**不缓存**（下次重试），这样"库刚起来"的场景不会被一次瞬时失败永久判死。
 */
const _identityCache = new WeakMap<object, string>();

/**
 * 只需要"一次模板标签查询"这一种能力，故意不引用 pool 的完整 Sql 类型：
 * 守卫要与具体客户端解耦（池、事务句柄、测试假体都能传进来）。
 */
type OneShotQuery = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<
  { db: string | null }[]
>;

export async function resolveAuditTargetDatabase(exec: DbExecutor): Promise<string | null> {
  const key = exec as unknown as object;
  const cached = _identityCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const q = exec as unknown as OneShotQuery;
    const rows = await q`SELECT current_database() AS db`;
    const db = rows[0]?.db ?? null;
    if (typeof db === 'string') {
      // 空串也要如实返回（交给判定函数按 EMPTY 拒绝），不在这里悄悄当"没读到"
      if (db.trim().length > 0) _identityCache.set(key, db);
      return db;
    }
    return null;
  } catch {
    // 连不上/权限不足 → 身份不可判，交给判定函数按 UNRESOLVED 拒绝
    return null;
  }
}

/** 仅供测试：清掉某个执行器上的身份缓存，避免用例之间互相污染 */
export function _resetAuditTargetCacheForTest(exec: DbExecutor): void {
  _identityCache.delete(exec);
}

/**
 * 写前守卫：读出目标库身份 → 纯判定 → 不合格就抛 `AuditWriteGuardError`。
 * 调用点必须放在"任何 INSERT / DDL 之前"，且**不要**把它包进"写失败就降级"的
 * catch 分支里（否则拒绝会被当成"pg 故障"而 fallback，红线又漏了）。
 */
export async function guardAuditWrite(exec: DbExecutor): Promise<AuditWriteVerdict> {
  const database = await resolveAuditTargetDatabase(exec);
  const verdict = decideAuditWriteTarget(database);
  if (!verdict.allow) throw new AuditWriteGuardError(verdict.code);
  return verdict;
}
