/**
 * 健澜AI原生医院操作系统OS - 集成测试库「对象存在性」预检
 *
 * 背景（S15-C3）：`_guard.ts` 已把「连错库」挡在 import 阶段，但如果测试库只是**建了库却漏跑迁移**，
 * 用例会在运行中途报 `relation "medmuse.xxx" does not exist`，报错混在业务断言里很难定位。
 * 预检把这一步前移到「启动子进程之前」：缺哪个对象、该跑哪个迁移文件、用哪条命令，一次说清楚。
 *
 * 边界：
 *  - 只预检证据锚定闭环的四个核心对象（队列 / 事件 / 台账 / 实时视图）；
 *  - 纯编排逻辑，探针由调用方注入（生产用 `to_regclass`，单测用假探针），因此可零数据库单测；
 *  - **不提供 skip**：缺对象即非零退出，避免「环境没迁移好」被写成绿灯。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

/** 一个必须存在的测试库对象 */
export interface RequiredTestObject {
  /** 带 schema 的全名（to_regclass 口径） */
  qualified: string;
  /** 缺失时应执行的迁移文件（deploy/postgres/init/ 下） */
  migration: string;
  kind: 'table' | 'view';
}

/** 证据锚定闭环的最小对象集：任何集成批次都绕不开这四张 */
export const REQUIRED_TEST_DB_OBJECTS: readonly RequiredTestObject[] = [
  { qualified: 'medmuse.anchor_review_queue', migration: '388-evidence-anchor-review-queue.sql', kind: 'table' },
  { qualified: 'medmuse.anchor_review_events', migration: '388-evidence-anchor-review-queue.sql', kind: 'table' },
  { qualified: 'medmuse.anchor_gap_metrics_live', migration: '388-evidence-anchor-review-queue.sql', kind: 'view' },
  { qualified: 'medmuse.anchor_alert_ledger', migration: '390-anchor-alert-ledger.sql', kind: 'table' },
];

/** 对象探针：返回该对象是否存在（生产实现走 `SELECT to_regclass($1)`） */
export type TestObjectProbe = (qualified: string) => Promise<boolean>;

/** 预检失败：带上缺失清单与库名，便于直接拼修复命令 */
export class TestDatabasePreflightError extends Error {
  readonly code = 'MISSING_OBJECTS' as const;
  readonly database: string;
  readonly missing: readonly RequiredTestObject[];

  constructor(database: string, missing: readonly RequiredTestObject[]) {
    super(`测试库 ${database} 缺少 ${missing.length} 个必需对象：${missing.map((m) => m.qualified).join('、')}`);
    this.name = 'TestDatabasePreflightError';
    this.database = database;
    this.missing = missing;
  }
}

/** 缺失清单 → 可直接复制执行的修复提示（迁移文件去重，保持出现顺序） */
export function missingObjectsHint(missing: readonly RequiredTestObject[], database: string): string {
  const migrations = Array.from(new Set(missing.map((m) => m.migration)));
  const lines = [
    `测试库 ${database} 未迁移到位，缺少对象：`,
    ...missing.map((m) => `  - ${m.kind} ${m.qualified}（来自 ${m.migration}）`),
    '按编号顺序补齐迁移（本机示例，CI 同理换 -h/-p/-U）：',
    ...migrations.map(
      (file) => `  psql -h 127.0.0.1 -p 5433 -U postgres -d ${database} -v ON_ERROR_STOP=1 -f deploy/postgres/init/${file}`,
    ),
    '预检只做「存在性」校验，不会自动建表、不会写任何数据。',
  ];
  return lines.join('\n');
}

/**
 * 预检测试库对象是否齐全。
 *
 * @throws TestDatabasePreflightError 任一对象缺失（缺失清单一次性给全，不逐个报错）
 */
export async function preflightTestDatabase(
  probe: TestObjectProbe,
  options: { database: string; required?: readonly RequiredTestObject[] } = { database: '' },
): Promise<void> {
  const required = options.required ?? REQUIRED_TEST_DB_OBJECTS;
  if (options.database.trim() === '') {
    throw new Error('preflightTestDatabase 必须提供库名（用于修复提示）');
  }
  const missing: RequiredTestObject[] = [];
  for (const object of required) {
    // 顺序探测：探针报错直接向上抛（连接失败要独立于「缺表」呈现）
    const present = await probe(object.qualified);
    if (!present) missing.push(object);
  }
  if (missing.length > 0) {
    throw new TestDatabasePreflightError(options.database, missing);
  }
}
