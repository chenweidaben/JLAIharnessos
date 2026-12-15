/**
 * S47-C2 反证：WORM 缺省目录只允许**一个**解析来源。
 *
 * 背景（r66 实测暴露的真实缺陷）：自动调度 / 检索索引在「非 FileWormStore」后端（单测与
 * CLI 缺省的 memory 后端）下各自兜底成字面量 `logs/worm-store`，绕过了 `WORM_STORE_DIR`；
 * 读侧（getWormBackendInfo / 工厂）却走 `WORM_STORE_DIR`。同一个逻辑存储目录两套解析结果
 * → 「写 A 目录、读/清理 B 目录」，`_history.json` 越积越多，`tick` 历史断言随运行次数漂移。
 *
 * 本文件只断言「单一真相」这一条，不依赖任何内部实现细节。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { resolveDefaultWormStoreDir } from '../../src/bff/aggregators/wormStore.js';
import { getAutoConfig, setAutoConfig } from '../../src/bff/aggregators/wormAuto.js';

const ORIGINAL = process.env.WORM_STORE_DIR;
const TMP = mkdtempSync(join(tmpdir(), 'jl-s47-single-source-'));

beforeAll(() => {
  process.env.WORM_STORE_DIR = TMP;
});

afterAll(() => {
  if (ORIGINAL === undefined) delete process.env.WORM_STORE_DIR;
  else process.env.WORM_STORE_DIR = ORIGINAL;
  try {
    rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* 忽略：Windows 上可能仍被占用 */
  }
});

test('显式设置 WORM_STORE_DIR 时，唯一解析入口原样返回该值', () => {
  expect(resolveDefaultWormStoreDir()).toBe(TMP);
  expect(resolve(TMP)).toContain('jl-s47-single-source-');
});

test('自动调度配置落盘跟随 WORM_STORE_DIR（不再写仓库 logs/worm-store）', () => {
  setAutoConfig({ enabled: true, intervalMs: 60_000, threshold: 5 });
  expect(existsSync(join(TMP, '_auto.json'))).toBe(true);
  // 读回同源：getAutoConfig 必须能看到刚落盘的配置（写侧与读侧是同一个目录）
  const c = getAutoConfig();
  expect(c.enabled).toBe(true);
  expect(c.threshold).toBe(5);
  // 复位，避免污染同进程内其它用例的自动调度状态
  setAutoConfig({ enabled: false });
});

test('未设置 WORM_STORE_DIR 时回落到仓库缺省（生产缺省语义不变）', () => {
  delete process.env.WORM_STORE_DIR;
  expect(resolveDefaultWormStoreDir()).toBe(join('logs', 'worm-store'));
  process.env.WORM_STORE_DIR = TMP;
});
