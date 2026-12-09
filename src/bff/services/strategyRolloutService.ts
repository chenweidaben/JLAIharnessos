/**
 * 健澜科技 jlmedaios - S2 策略发布 / 灰度 / 回滚服务编排
 *
 * 把纯函数契约（strategyRolloutAggregator）与存储（StrategyRolloutStore）接起来：
 * 版本创建 / 周进化 / 发布 / 灰度 / 转正 / 回滚 / 命中解析 / 审计查询。
 *
 * 依赖倒置：本模块不直接 import postgres，单测可注入内存 Store；
 * 生产由 repositories/strategyRolloutRepo 提供真实 PG + 哈希链审计实现。
 *
 * 医疗安全：所有写操作要求显式操作者身份与操作备注，审计随业务同事务提交；
 * 任一版本缺失 / 状态非法均 fail-closed，不做静默成功。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { nextVersion } from '../aggregators/strategyEvolutionAggregator';
import {
  bootstrapRollout,
  countFeedbackRows,
  DEFAULT_STRATEGY_NAME,
  type FeedbackCountRow,
  planCanary,
  planEvolveVersion,
  planPromote,
  planPublish,
  planRollback,
  type ResolvedStrategy,
  resolveRollout,
  type RolloutErrorCode,
  sanitizeWeights,
  type StrategyRolloutState,
  type StrategyVersionRow,
  weeklyWindow,
} from '../aggregators/strategyRolloutAggregator';

/* ------------------------------------------------------------------ */
/* 存储契约                                                            */
/* ------------------------------------------------------------------ */

/** 审计事件（读自 audit.audit_logs 哈希链） */
export interface StrategyAuditEvent {
  seq: number;
  action: string;
  actorName: string | null;
  result: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** 写操作的操作者（来自会话身份，禁止客户端伪造） */
export interface StrategyActor {
  id: string;
  name: string;
  roles: readonly string[];
  ip?: string | null;
  userAgent?: string | null;
  traceId?: string;
}

/** 审计动作枚举：与 audit.audit_logs 的 action 前缀一致 */
export type StrategyAuditAction =
  | 'strategy.version.create'
  | 'strategy.evolve'
  | 'strategy.publish'
  | 'strategy.canary'
  | 'strategy.promote'
  | 'strategy.rollback';

/** 一次原子提交：版本插入（可选）+ active 切换 + 灰度状态 + 审计 */
export interface StrategyCommitInput {
  strategyName: string;
  next: StrategyRolloutState;
  insertVersion?: StrategyVersionRow;
  audit: {
    action: StrategyAuditAction;
    detail: Record<string, unknown>;
    actor: StrategyActor;
  };
}

/** 存储接口：生产 PG 实现与单测内存实现共同遵守 */
export interface StrategyRolloutStore {
  listVersions(strategyName: string): Promise<StrategyVersionRow[]>;
  getRollout(strategyName: string): Promise<StrategyRolloutState | null>;
  feedbackCounts(from: string, to: string): Promise<FeedbackCountRow[]>;
  commit(input: StrategyCommitInput): Promise<void>;
  listAudit(strategyName: string, limit: number): Promise<StrategyAuditEvent[]>;
}

/* ------------------------------------------------------------------ */
/* 错误                                                                */
/* ------------------------------------------------------------------ */

const ERROR_STATUS: Record<RolloutErrorCode, number> = {
  INVALID_WEIGHTS: 400,
  INVALID_PERCENT: 400,
  VERSION_NOT_FOUND: 404,
  ALREADY_ACTIVE: 409,
  NO_CANARY: 409,
  NO_ROLLBACK_TARGET: 409,
  NO_BASELINE: 404,
  NO_FEEDBACK: 409,
  INVALID_STRATEGY: 400,
};

const ERROR_MESSAGE: Record<RolloutErrorCode, string> = {
  INVALID_WEIGHTS: 'weights 必须是白名单建议类型到 [0,1] 权重的非空映射',
  INVALID_PERCENT: '灰度比例 percent 必须是 1..99 的整数',
  VERSION_NOT_FOUND: '目标策略版本不存在',
  ALREADY_ACTIVE: '目标版本已是当前生效版本',
  NO_CANARY: '当前没有可转正 / 可回滚的灰度版本',
  NO_ROLLBACK_TARGET: '没有可回滚的历史版本',
  NO_BASELINE: '策略尚无任何版本，请先创建版本',
  NO_FEEDBACK: '统计窗口内没有可用于进化的医生反馈',
  INVALID_STRATEGY: 'strategyName 非法',
};

/** 服务层业务错误：携带路由层可直接映射的 HTTP 状态与错误码 */
export class StrategyRolloutError extends Error {
  readonly status: number;
  readonly code: RolloutErrorCode;

  constructor(code: RolloutErrorCode, status = ERROR_STATUS[code], message?: string) {
    super(message ?? ERROR_MESSAGE[code]);
    this.name = 'StrategyRolloutError';
    this.status = status;
    this.code = code;
  }
}

function fail(code: RolloutErrorCode): never {
  throw new StrategyRolloutError(code);
}

/* ------------------------------------------------------------------ */
/* 入参校验与上下文加载                                                 */
/* ------------------------------------------------------------------ */

/** 策略名只允许安全字符，防止注入日志 / 被当作 SQL 标识符 */
export function normalizeStrategyName(input: unknown): string {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(name)) {
    throw new StrategyRolloutError('INVALID_STRATEGY');
  }
  return name;
}

interface StrategyContext {
  name: string;
  versions: StrategyVersionRow[];
  state: StrategyRolloutState;
}

async function loadContext(store: StrategyRolloutStore, nameInput: unknown): Promise<StrategyContext> {
  const name = normalizeStrategyName(nameInput);
  const versions = await store.listVersions(name);
  const saved = await store.getRollout(name);
  const state = saved ?? bootstrapRollout(name, versions);
  if (!state) fail('NO_BASELINE');
  return { name, versions, state };
}

function auditDetail(
  actor: StrategyActor,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    strategyName: extra.strategyName,
    note: typeof extra.note === 'string' ? extra.note.slice(0, 200) : '',
    actorId: actor.id,
    ...extra,
  };
}

/** 每次跃迁都刷新操作人与时间戳，避免 rollout 表 updated_by 停留在旧操作者 */
function stampState(
  state: StrategyRolloutState,
  actor: StrategyActor,
): StrategyRolloutState {
  return {
    ...state,
    updatedAt: new Date().toISOString(),
    updatedBy: actor.id,
  };
}

/* ------------------------------------------------------------------ */
/* 服务动作                                                            */
/* ------------------------------------------------------------------ */

/** 新建版本（不自动生效；发布 / 灰度由独立接口显式触发） */
export async function createStrategyVersion(
  store: StrategyRolloutStore,
  actor: StrategyActor,
  input: { strategyName: unknown; weights: unknown; targetRole?: unknown; note?: unknown },
): Promise<StrategyVersionRow> {
  const name = normalizeStrategyName(input.strategyName);
  const versions = await store.listVersions(name);
  const weights = sanitizeWeights(input.weights);
  if (!weights) fail('INVALID_WEIGHTS');

  const targetRole =
    typeof input.targetRole === 'string' && input.targetRole.trim()
      ? input.targetRole.trim().slice(0, 64)
      : null;
  const version: StrategyVersionRow = {
    id: '',
    strategyName: name,
    targetRole,
    weights,
    version: nextVersion(versions),
    active: false,
    createdAt: new Date().toISOString(),
  };
  const saved = await store.getRollout(name);
  // 首版创建：版本历史为空，构造以新版本为基线的初始灰度状态；
  // 后续版本沿用已保存状态或由历史懒初始化。
  const state: StrategyRolloutState =
    saved ??
    bootstrapRollout(name, versions) ?? {
      strategyName: name,
      activeVersion: version.version,
      canaryVersion: null,
      canaryBuckets: 0,
      salt: 'jl-s2-v1',
      status: 'stable',
      previousActiveVersion: null,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.id,
    };

  await store.commit({
    strategyName: name,
    next: stampState(state, actor),
    insertVersion: version,
    audit: {
      action: 'strategy.version.create',
      detail: auditDetail(actor, {
        strategyName: name,
        note: input.note,
        version: version.version,
        weights,
        targetRole,
      }),
      actor,
    },
  });
  return version;
}

/** 按最近一周反馈进化出新版本（不自动生效，需发布 / 灰度确认） */
export async function evolveWeeklyStrategy(
  store: StrategyRolloutStore,
  actor: StrategyActor,
  input: { strategyName: unknown; note?: unknown; now?: Date },
): Promise<{ version: StrategyVersionRow; window: { from: string; to: string }; feedback: number }> {
  const name = normalizeStrategyName(input.strategyName);
  const versions = await store.listVersions(name);
  const window = weeklyWindow(input.now ?? new Date());
  const stats = countFeedbackRows(await store.feedbackCounts(window.from, window.to));
  const feedback = Object.values(stats).reduce(
    (acc, c) => acc + c.adopted + c.modified + c.rejected,
    0,
  );
  if (feedback === 0) fail('NO_FEEDBACK');

  const planned = planEvolveVersion(versions, stats);
  if (!planned) fail('NO_BASELINE');

  const version: StrategyVersionRow = {
    id: '',
    strategyName: name,
    targetRole: null,
    weights: planned.weights,
    version: planned.version,
    active: false,
    createdAt: new Date().toISOString(),
  };
  const saved = await store.getRollout(name);
  const state = saved ?? bootstrapRollout(name, versions);
  if (!state) fail('NO_BASELINE');

  await store.commit({
    strategyName: name,
    next: stampState(state, actor),
    insertVersion: version,
    audit: {
      action: 'strategy.evolve',
      detail: auditDetail(actor, {
        strategyName: name,
        note: input.note ?? `周进化 ${window.from} ~ ${window.to}`,
        version: version.version,
        weights: version.weights,
        feedback,
        window,
      }),
      actor,
    },
  });
  return { version, window, feedback };
}

/** 从纯函数跃迁结果提交状态变更 + 审计 */
async function commitTransition(
  store: StrategyRolloutStore,
  context: StrategyContext,
  actor: StrategyActor,
  action: StrategyAuditAction,
  result: ReturnType<typeof planPublish>,
  note: unknown,
): Promise<StrategyRolloutState> {
  if (!result.ok) fail(result.error);
  await store.commit({
    strategyName: context.name,
    next: stampState(result.next, actor),
    audit: {
      action,
      detail: auditDetail(actor, {
        strategyName: context.name,
        note,
        fromVersion: context.state.activeVersion,
        toVersion: result.next.activeVersion,
        canaryVersion: result.next.canaryVersion,
        canaryBuckets: result.next.canaryBuckets,
        status: result.next.status,
        previousActiveVersion: result.next.previousActiveVersion,
      }),
      actor,
    },
  });
  return result.next;
}

/** 发布：目标版本 100% 生效，清空灰度 */
export async function publishStrategy(
  store: StrategyRolloutStore,
  actor: StrategyActor,
  input: { strategyName: unknown; version: unknown; note?: unknown },
): Promise<StrategyRolloutState> {
  const context = await loadContext(store, input.strategyName);
  if (typeof input.version !== 'number' || !Number.isInteger(input.version)) {
    fail('VERSION_NOT_FOUND');
  }
  const result = planPublish(context.state, context.versions, input.version);
  return commitTransition(store, context, actor, 'strategy.publish', result, input.note);
}

/** 开启 / 调整灰度：percent 为 1..99 的百分比 */
export async function startStrategyCanary(
  store: StrategyRolloutStore,
  actor: StrategyActor,
  input: { strategyName: unknown; version: unknown; percent: unknown; note?: unknown },
): Promise<StrategyRolloutState> {
  const context = await loadContext(store, input.strategyName);
  if (typeof input.version !== 'number' || !Number.isInteger(input.version)) {
    fail('VERSION_NOT_FOUND');
  }
  if (typeof input.percent !== 'number') fail('INVALID_PERCENT');
  const result = planCanary(context.state, context.versions, input.version, input.percent);
  return commitTransition(store, context, actor, 'strategy.canary', result, input.note);
}

/** 灰度转正 */
export async function promoteStrategyCanary(
  store: StrategyRolloutStore,
  actor: StrategyActor,
  input: { strategyName: unknown; note?: unknown },
): Promise<StrategyRolloutState> {
  const context = await loadContext(store, input.strategyName);
  return commitTransition(
    store,
    context,
    actor,
    'strategy.promote',
    planPromote(context.state),
    input.note,
  );
}

/** 一键回滚：不指定版本时回到上次生效版本 */
export async function rollbackStrategy(
  store: StrategyRolloutStore,
  actor: StrategyActor,
  input: { strategyName: unknown; version?: unknown; note?: unknown },
): Promise<StrategyRolloutState> {
  const context = await loadContext(store, input.strategyName);
  if (input.version !== undefined && (typeof input.version !== 'number' || !Number.isInteger(input.version))) {
    fail('VERSION_NOT_FOUND');
  }
  const result = planRollback(
    context.state,
    context.versions,
    input.version,
  );
  return commitTransition(store, context, actor, 'strategy.rollback', result, input.note);
}

/** 解析主体命中的策略版本（只读；无版本时返回 null） */
export async function resolveStrategyForSubject(
  store: StrategyRolloutStore,
  strategyName: unknown,
  subject: string,
): Promise<ResolvedStrategy | null> {
  const name = normalizeStrategyName(strategyName);
  const versions = await store.listVersions(name);
  const saved = await store.getRollout(name);
  return resolveRollout(saved ?? bootstrapRollout(name, versions), versions, subject);
}

/** 默认策略命中解析（Agent 学习上下文调用） */
export function resolveDefaultStrategy(
  store: StrategyRolloutStore,
  subject: string,
): Promise<ResolvedStrategy | null> {
  return resolveStrategyForSubject(store, DEFAULT_STRATEGY_NAME, subject);
}

/** 策略版本列表（只读）：返回该策略的全部版本与当前灰度/生效状态 */
export async function listStrategyVersions(
  store: StrategyRolloutStore,
  strategyName: unknown,
): Promise<StrategyVersionRow[]> {
  const name = normalizeStrategyName(strategyName);
  const versions = await store.listVersions(name);
  return versions.slice().sort((a, b) => b.version - a.version);
}

/** 审计查询（只读） */
export function listStrategyAudit(
  store: StrategyRolloutStore,
  strategyName: unknown,
  limit = 50,
): Promise<StrategyAuditEvent[]> {
  const name = normalizeStrategyName(strategyName);
  const n = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 200) : 50;
  return store.listAudit(name, n);
}
