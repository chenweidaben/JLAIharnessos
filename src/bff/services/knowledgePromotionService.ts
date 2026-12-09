/**
 * 健澜科技 jlmedaios - S3 知识晋升服务编排
 *
 * 把纯函数契约（knowledgePromotionAggregator）与存储（KnowledgePromotionStore）接起来：
 *  - promoteDeptKnowledge：科室层知识回流医院层（个人→科室→医院第三跳）
 *  - loadHospitalBaseline：新员工按岗位加载医院层组织记忆（入职加载）
 *  - listPromotionLineage：晋升链路追溯（append-only 留痕投影）
 *
 * 依赖倒置：本模块不直接 import postgres，单测可注入内存 Store；
 * 生产由 repositories/knowledgePromotionRepo 提供真实 PG + 哈希链审计实现。
 *
 * 医疗安全：
 *  - 晋升只影响组织记忆与经验展示，不产生医嘱、不改派诊疗方案；
 *  - 医院层不落个人标识符，作者与操作者信息仅保留在科室层与审计链；
 *  - 幂等：已晋升过的科室条目不会重复计数，留痕表是唯一幂等依据。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import {
  buildHospitalBaseline,
  buildPromotionLineageTrace,
  type DeptKnowledgeSource,
  type HospitalBaselineView,
  type HospitalKnowledgeRow,
  type LineageTraceItem,
  normalizeKnowledgeRole,
  planPromotion,
  type PromotionPlan,
  type PromotionPlanItem,
  type PromotionSummary,
} from '../aggregators/knowledgePromotionAggregator';

/* ------------------------------------------------------------------ */
/* 存储契约                                                            */
/* ------------------------------------------------------------------ */

/** 操作者（来自会话身份，禁止客户端伪造） */
export interface KnowledgeActor {
  id: string;
  name: string;
  roles: readonly string[];
  ip?: string | null;
  userAgent?: string | null;
  traceId?: string;
}

/** 一次晋升提交的内容 */
export interface PromotionCommit {
  deptCode: string;
  /** 计划中 promoted / merged 的条目及其科室层原文（skipped 不落库） */
  accepted: { item: PromotionPlanItem; source: DeptKnowledgeSource }[];
  /** 全量计划（供留痕与审计留完整决策链） */
  plan: PromotionPlan;
  actor: KnowledgeActor;
  note?: string;
}

/** 存储接口：生产 PG 实现与单测内存实现共同遵守 */
export interface KnowledgePromotionStore {
  /** 读取科室层可晋升条目 */
  listDeptKnowledge(deptCode: string): Promise<DeptKnowledgeSource[]>;
  /** 读取医院层现有条目（合并判定用） */
  listHospitalKnowledge(): Promise<HospitalKnowledgeRow[]>;
  /** 读取已晋升过的科室层条目 id（幂等判定用） */
  listPromotedEntryIds(deptCode: string): Promise<Set<string>>;
  /** 原子提交：医院层 upsert + 留痕写入 + 审计 */
  commitPromotion(commit: PromotionCommit): Promise<PromotionSummary>;
  /** 读取晋升链路留痕 */
  listLineage(deptCode: string | null, limit: number): Promise<LineageTraceItem[]>;
}

/* ------------------------------------------------------------------ */
/* 错误                                                                */
/* ------------------------------------------------------------------ */

/** 服务层业务错误码 */
export type KnowledgeErrorCode =
  | 'INVALID_DEPT'
  | 'INVALID_ROLE'
  | 'NO_KNOWLEDGE'
  | 'NOTHING_PROMOTED'
  | 'DEPT_NOT_FOUND';

/** 服务层业务错误：携带路由层可直接映射的 HTTP 状态与错误码 */
export class KnowledgePromotionError extends Error {
  readonly status: number;
  readonly code: KnowledgeErrorCode;

  constructor(code: KnowledgeErrorCode, status = 400, message?: string) {
    super(message ?? ERROR_MESSAGE[code]);
    this.name = 'KnowledgePromotionError';
    this.status = status;
    this.code = code;
  }
}

const ERROR_MESSAGE: Record<KnowledgeErrorCode, string> = {
  INVALID_DEPT: 'deptCode 非法',
  INVALID_ROLE: 'role 非法',
  NO_KNOWLEDGE: '该科室没有可晋升的知识条目',
  NOTHING_PROMOTED: '没有条目满足晋升条件（门槛或已晋升过）',
  DEPT_NOT_FOUND: '科室不存在或无知识沉淀',
};

function fail(code: KnowledgeErrorCode, status = 400): never {
  throw new KnowledgePromotionError(code, status);
}

/* ------------------------------------------------------------------ */
/* 校验                                                                */
/* ------------------------------------------------------------------ */

/** 科室编码只允许安全字符 */
export function normalizeDeptCode(input: unknown): string {
  const code = typeof input === 'string' ? input.trim() : '';
  if (!code || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(code)) {
    fail('INVALID_DEPT');
  }
  return code;
}

/* ------------------------------------------------------------------ */
/* 服务动作                                                            */
/* ------------------------------------------------------------------ */

/**
 * promoteDeptKnowledge：把某科室的科室层知识回流到医院层。
 *
 * 流程：
 *  1. 读科室层条目 + 医院层现有条目 + 已晋升留痕（幂等判定）；
 *  2. 纯函数 planPromotion 逐条给出 promoted / merged / skipped；
 *  3. 事务提交：医院层 upsert（同名合并）+ append-only 留痕 + 哈希链审计；
 *  4. 返回统计；全部条目被跳过时抛 NOTHING_PROMOTED（不静默成功）。
 */
export async function promoteDeptKnowledge(
  store: KnowledgePromotionStore,
  actor: KnowledgeActor,
  input: { deptCode: unknown; note?: unknown },
): Promise<PromotionSummary> {
  const deptCode = normalizeDeptCode(input.deptCode);

  const [deptEntries, hospitalEntries, promotedIds] = await Promise.all([
    store.listDeptKnowledge(deptCode),
    store.listHospitalKnowledge(),
    store.listPromotedEntryIds(deptCode),
  ]);

  if (deptEntries.length === 0) {
    fail('DEPT_NOT_FOUND', 404);
  }

  const plan = planPromotion(deptEntries, {
    deptCode,
    alreadyPromotedEntryIds: promotedIds,
    existingHospitalTitles: new Set(hospitalEntries.map((e) => e.title)),
  });

  if (plan.counts.promoted === 0 && plan.counts.merged === 0) {
    // 幂等：全部条目此前已晋升过 → 返回 noop 摘要，不重复写库、不重复计次。
    // 其它跳过原因（门槛不达标等）→ fail-closed，提示运营为什么没有晋升。
    const allAlreadyPromoted = plan.items.every((i) => i.reason === 'already_promoted');
    if (allAlreadyPromoted && plan.items.length > 0) {
      const hospitalTotal = (await store.listHospitalKnowledge()).length;
      return {
        deptCode,
        promoted: 0,
        merged: 0,
        skipped: plan.counts.skipped,
        hospitalTotal,
        noop: true,
      };
    }
    fail('NOTHING_PROMOTED', 409);
  }

  return store.commitPromotion({
    deptCode,
    accepted: plan.items
      .filter((i) => i.action !== 'skipped')
      .map((item) => {
        const source = deptEntries.find((e) => e.id === item.sourceEntryId);
        // 计划项与科室层原文一一对应（planPromotion 不增删条目），缺失即视为数据异常
        if (!source) {
          fail('DEPT_NOT_FOUND', 409);
        }
        return { item, source };
      }),
    plan,
    actor,
    note: typeof input.note === 'string' ? input.note.slice(0, 200) : undefined,
  });
}

/**
 * loadHospitalBaseline：新员工入职时加载医院层组织记忆基线。
 *
 * 医院层为空时返回空基线（entries=[]），由调用方决定是否回退种子数据——
 * 服务层不伪造内容，避免「看起来有基线、实际是假数据」。
 */
export async function loadHospitalBaseline(
  store: KnowledgePromotionStore,
  input: { role?: unknown; deptCode?: unknown },
): Promise<HospitalBaselineView> {
  const role = normalizeKnowledgeRole(
    typeof input.role === 'string' ? input.role : null,
  );
  const deptCode =
    typeof input.deptCode === 'string' ? input.deptCode.trim() : '';
  const entries = await store.listHospitalKnowledge();
  return buildHospitalBaseline(entries, { role, deptCode });
}

/** 读取医院层组织记忆列表 */
export async function listHospitalKnowledge(
  store: KnowledgePromotionStore,
): Promise<HospitalKnowledgeRow[]> {
  return store.listHospitalKnowledge();
}

/** 读取晋升链路留痕（deptCode 为空时查全院） */
export async function listPromotionLineage(
  store: KnowledgePromotionStore,
  input: { deptCode?: unknown; limit?: unknown },
): Promise<LineageTraceItem[]> {
  const deptCode =
    typeof input.deptCode === 'string' && input.deptCode.trim()
      ? input.deptCode.trim()
      : null;
  const rawLimit = Number(input.limit ?? 50);
  const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
  const rows = await store.listLineage(deptCode, limit);
  return buildPromotionLineageTrace(rows, limit);
}
