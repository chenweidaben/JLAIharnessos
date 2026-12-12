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

/* ===========================================================================
 * S16-C3：迁移文件 ↔ 库内对象 的一致性比对（只读）
 *
 * 背景：对象存在性预检解决了「库没迁移」，但还有一类漂移——**库里有对象、仓库里
 * 对应的迁移文件却缺失或被改写**（镜像分支回退、手工灌库、迁移号被覆盖）。
 * 这里把「每个必需对象应由哪个迁移文件定义」核对一遍：
 *  - 迁移文件不在 `deploy/postgres/init/` → MIGRATION_FILE_MISSING（仓库缺件，别补库）；
 *  - 文件在但正文不含该对象名 → MIGRATION_FILE_MISMATCH（迁移号与实际内容漂移）。
 * 纯函数：文件系统探针由调用方注入，单测零磁盘依赖。
 * ========================================================================= */

/** 迁移一致性问题的类型 */
export type MigrationIssueCode = 'MIGRATION_FILE_MISSING' | 'MIGRATION_FILE_MISMATCH';

/** 一条不一致 */
export interface MigrationFileIssue {
  code: MigrationIssueCode;
  object: RequiredTestObject;
  /** 期望的迁移文件绝对/相对路径 */
  path: string;
  message: string;
}

/** 文件系统探针（生产用 node:fs，单测用内存桩） */
export interface MigrationFileProbe {
  exists: (path: string) => boolean;
  read: (path: string) => string;
}

/** 从限定名取对象短名（`medmuse.anchor_review_queue` → `anchor_review_queue`） */
function objectShortName(qualified: string): string {
  const idx = qualified.lastIndexOf('.');
  return idx === -1 ? qualified : qualified.slice(idx + 1);
}

/**
 * 比对必需对象与迁移文件是否一致（只读，不建表、不写数据）。
 *
 * @param initDir 迁移目录（默认 `deploy/postgres/init`）
 */
export function checkMigrationFileConsistency(
  probe: MigrationFileProbe,
  options: { initDir?: string; required?: readonly RequiredTestObject[] } = {},
): MigrationFileIssue[] {
  const initDir = options.initDir ?? 'deploy/postgres/init';
  const required = options.required ?? REQUIRED_TEST_DB_OBJECTS;
  const issues: MigrationFileIssue[] = [];
  for (const object of required) {
    const path = `${initDir}/${object.migration}`;
    if (!probe.exists(path)) {
      issues.push({
        code: 'MIGRATION_FILE_MISSING',
        object,
        path,
        message: `仓库缺少迁移文件 ${object.migration}（对象 ${object.qualified} 无处可重建）`,
      });
      continue;
    }
    const text = probe.read(path);
    if (!text.includes(objectShortName(object.qualified))) {
      issues.push({
        code: 'MIGRATION_FILE_MISMATCH',
        object,
        path,
        message: `迁移文件 ${object.migration} 正文未定义 ${object.qualified}（迁移号漂移或被改写）`,
      });
    }
  }
  return issues;
}

/** 不一致清单 → 可直接执行的排查/修复指引 */
export function migrationIssuesHint(issues: readonly MigrationFileIssue[], database: string): string {
  return [
    `测试库 ${database} 与仓库迁移文件存在 ${issues.length} 处不一致：`,
    ...issues.map((i) => `  - [${i.code}] ${i.message}（${i.path}）`),
    '处理口径：',
    '  1) MIGRATION_FILE_MISSING：先补齐仓库迁移文件（不要为了跑绿去手工建表）；',
    '  2) MIGRATION_FILE_MISMATCH：核对迁移号与文件内容，必要时新建后续编号迁移而非改写历史文件；',
    '  3) 本检查只读：不会自动建表、不会写任何数据。',
  ].join('\n');
}
