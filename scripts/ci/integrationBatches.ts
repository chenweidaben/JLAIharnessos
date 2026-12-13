/**
 * 健澜AI原生医院操作系统OS - 集成测试「可跑清单」（S22-C1）
 *
 * 为什么需要这份清单：
 *  - 此前 `run-integration-tests.ts` 只把参数原样透传给 `bun test`，批次只存在于人脑/聊天记录里，
 *    新写的 E2E 很容易「只在本地跑过一次」而从没进过任何可复现的跑批入口；
 *  - 把批次写进代码后，CI 与本机跑同一份清单，谁新增了测试文件却忘了登记会被单测直接拦下
 *    （见 tests/unit/integrationBatchRegistry.test.ts）。
 *
 * 约定：
 *  - 每个 `tests/integration/anchor-*.test.ts` 必须且只能出现在一个批次里；
 *  - 含全局 TRUNCATE 的文件（E2E）标记 `exclusive: true`，只允许单独跑，不与他人同批；
 *  - 批次内文件顺序不影响结果，但保持稳定便于比对输出。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface IntegrationBatch {
  /** 批次名（CLI 用 --batch=<name>） */
  name: string;
  /** 中文说明（打印用） */
  title: string;
  /** 相对仓库根的测试文件路径 */
  files: readonly string[];
  /** 含全局 TRUNCATE 等破坏性夹具，必须独占运行 */
  exclusive: boolean;
}

/** 集成测试目录（相对仓库根） */
export const INTEGRATION_DIR = 'tests/integration';

/** 命名批次清单（CI 与本机共用；新增测试文件必须登记到这里） */
export const INTEGRATION_BATCHES: readonly IntegrationBatch[] = [
  {
    name: 'anchor-a',
    title: '证据缺口指标/队列/提醒（非破坏性，可并行）',
    exclusive: false,
    files: [
      'tests/integration/anchor-alert-ledger.test.ts',
      'tests/integration/anchor-dept-metrics.test.ts',
      'tests/integration/anchor-gap-metrics.test.ts',
      'tests/integration/anchor-review-query.test.ts',
      'tests/integration/anchor-review-queue.test.ts',
      'tests/integration/anchor-status-since.test.ts',
      'tests/integration/anchor-delivery-health.test.ts',
      'tests/integration/anchor-metrics-ops.test.ts',
    ],
  },
  {
    name: 'anchor-b',
    title: 'S13 全链路验收（独占：全局 TRUNCATE）',
    exclusive: true,
    files: ['tests/integration/anchor-e2e-acceptance.test.ts'],
  },
  {
    name: 'anchor-cd',
    title: '投递出口与权限面（非破坏性，可并行）',
    exclusive: false,
    files: [
      'tests/integration/anchor-alert-delivery.test.ts',
      'tests/integration/anchor-permission-matrix.test.ts',
      'tests/integration/anchor-permission-surface.test.ts',
      'tests/integration/anchor-permission-surface-ext.test.ts',
      'tests/integration/anchor-alert-permission.test.ts',
    ],
  },
  {
    name: 'anchor-e',
    title: 'S22 值班单页端到端验收（独占：全局 TRUNCATE）',
    exclusive: true,
    files: ['tests/integration/anchor-ops-e2e.test.ts'],
  },
  {
    name: 'profile-a',
    title: 'S24 健康画像域只读数据源与权限面（jl_s10_it 只读，独占）',
    exclusive: true,
    files: ['tests/integration/profile-e2e.test.ts'],
  },
];

/** 受登记完整性棘轮约束的集成文件前缀（每个文件必须恰好登记一次） */
export const REGISTRY_FILE_PREFIXES: readonly string[] = ['anchor-', 'profile-'];

export class IntegrationBatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationBatchError';
  }
}

/** 按名取批次；未知批次名抛错（不静默回落到全量） */
export function batchByName(name: string): IntegrationBatch {
  const found = INTEGRATION_BATCHES.find((b) => b.name === name);
  if (!found) {
    throw new IntegrationBatchError(
      `未知批次 "${name}"；可选：${INTEGRATION_BATCHES.map((b) => b.name).join(' / ')}`,
    );
  }
  return found;
}

/** 清单里登记过的全部文件（含重复检测用） */
export function registeredFiles(): string[] {
  return INTEGRATION_BATCHES.flatMap((b) => [...b.files]);
}

/** 磁盘上真实存在的受管控集成测试文件（用于「登记完整性」校验） */
export function discoverAnchorTestFiles(repoRoot: string): string[] {
  const dir = join(repoRoot, INTEGRATION_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => REGISTRY_FILE_PREFIXES.some((prefix) => f.startsWith(prefix)) && f.endsWith('.test.ts'))
    .sort()
    .map((f) => `${INTEGRATION_DIR}/${f}`);
}

/**
 * 登记完整性校验：每个 anchor 测试文件都必须恰好登记一次。
 * @returns problems 为空表示一致
 */
export function checkRegistryCompleteness(repoRoot: string): {
  ok: boolean;
  problems: string[];
  missing: string[];
  duplicated: string[];
  unknown: string[];
} {
  const found = discoverAnchorTestFiles(repoRoot);
  const registered = registeredFiles();
  const counts = new Map<string, number>();
  for (const file of registered) counts.set(file, (counts.get(file) ?? 0) + 1);

  const duplicated = [...counts.entries()].filter(([, n]) => n > 1).map(([f]) => f);
  const missing = found.filter((f) => !counts.has(f));
  // 登记了但磁盘上不存在（防止改名后清单残留）
  const unknown = registered.filter((f) => !existsSync(join(repoRoot, f)));

  const problems: string[] = [];
  for (const f of missing) problems.push(`未登记：${f}`);
  for (const f of duplicated) problems.push(`重复登记：${f}`);
  for (const f of unknown) problems.push(`清单文件不存在：${f}`);

  return { ok: problems.length === 0, problems, missing, duplicated, unknown };
}

export interface ResolvedTargets {
  /** 来源：默认全量 / 具名批次 / 显式文件 */
  kind: 'all' | 'batch' | 'files';
  batch: string | null;
  exclusive: boolean;
  targets: string[];
}

/**
 * 把 CLI 参数解析成实际测试目标。
 *  - 无参数 → 全量目录（保持旧行为）
 *  - `--batch=<name>` → 该批次文件
 *  - 其余参数 → 显式文件（保持旧行为，便于单文件调试）
 *  - 同时给 `--batch` 与文件 → 报错（避免「以为跑了整批其实只跑了一个文件」）
 */
export function resolveTargets(argv: readonly string[]): ResolvedTargets {
  const batchFlags = argv.filter((a) => a.startsWith('--batch='));
  const rest = argv.filter((a) => !a.startsWith('--batch='));

  if (batchFlags.length > 1) {
    throw new IntegrationBatchError(`只能指定一个 --batch，收到 ${batchFlags.length} 个`);
  }
  if (batchFlags.length === 1) {
    if (rest.length > 0) {
      throw new IntegrationBatchError('--batch 与显式文件不能同时使用（请二选一）');
    }
    const name = batchFlags[0].slice('--batch='.length);
    if (name.trim() === '') throw new IntegrationBatchError('--batch= 后必须给批次名');
    const batch = batchByName(name);
    return { kind: 'batch', batch: batch.name, exclusive: batch.exclusive, targets: [...batch.files] };
  }
  if (rest.length > 0) {
    return { kind: 'files', batch: null, exclusive: false, targets: rest };
  }
  return { kind: 'all', batch: null, exclusive: false, targets: [INTEGRATION_DIR] };
}

/** 人类可读的清单一览（--list-batches 用） */
export function formatBatchList(): string {
  return INTEGRATION_BATCHES
    .map((b) => `${b.name}${b.exclusive ? ' [独占]' : ''} — ${b.title}（${b.files.length} 个文件）`)
    .join('\n');
}
