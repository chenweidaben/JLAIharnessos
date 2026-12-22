/**
 * r81 / S62-C2 补齐：输出目标前置约束 —— 纯函数单测
 *
 * 起因（如实登记）：r81/S62 事故中，`--limit=3` 小样本跑未指定 `--out`，脚本默认输出路径
 * 正是全量证据位 `reports/ci/profile-bundle-fuzz-r81.json`，全量证据被 3 例小样本覆盖；事后
 * 判据只能判红，挡不住覆盖。本用例把「限量跑不许隐式覆盖全量证据位」变成事前路径级拒绝，
 * 覆盖 `assessOutputTarget` 的四类判据：
 *  1) 限量跑未显式 --out → 阻断；
 *  2) 限量跑覆盖已有 complete=true 全量证据 → 阻断，除非显式 --allow-overwrite-partial；
 *  3) 全量跑替换旧的限量/不自洽证据 → 安全，给一条告警；
 *  4) 路径含 `..` 穿越段、越出仓库根 → 阻断。
 *
 * 不连 BFF、不触网、不碰库、不读写证据文件。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import { assessOutputTarget, isLimitedRun } from '../../scripts/ci/profileBundleFuzzCore.js';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const DEFAULT_OUT = join(REPO_ROOT, 'reports', 'ci', 'profile-bundle-fuzz-r81.json');

/** 全量跑入参（limit/dimension/only 均为 null） */
function fullRun() {
  return { limit: null, dimension: null, only: null };
}

describe('S62-C2 输出目标前置约束：限量跑', () => {
  it('限量跑 + 隐式 out → 阻断，原因写明禁止落到默认全量证据位', () => {
    const verdict = assessOutputTarget({
      outExplicit: false,
      outPath: DEFAULT_OUT,
      defaultOutPath: DEFAULT_OUT,
      limit: 3,
      dimension: null,
      only: null,
      existingComplete: null,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(false);
    expect(verdict.blocking.length).toBeGreaterThanOrEqual(1);
    expect(verdict.blocking.some((b) => b.includes('限量跑必须显式 --out'))).toBe(true);
    expect(verdict.blocking.some((b) => b.includes(DEFAULT_OUT))).toBe(true);
  });

  it('限量跑 + 显式 out（临时文件路径）→ 放行，无阻断无告警', () => {
    const tmpOut = join(REPO_ROOT, 'reports', 'ci', 'tmp-profile-fuzz-r81-partial.json');
    const verdict = assessOutputTarget({
      outExplicit: true,
      outPath: tmpOut,
      defaultOutPath: DEFAULT_OUT,
      limit: 3,
      dimension: null,
      only: null,
      existingComplete: null,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(true);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.warnings).toEqual([]);
  });

  it('限量跑覆盖已有 complete=true 全量证据 → 阻断（未给豁免开关）', () => {
    const verdict = assessOutputTarget({
      outExplicit: true,
      outPath: DEFAULT_OUT,
      defaultOutPath: DEFAULT_OUT,
      limit: null,
      dimension: 'missing-required-field',
      only: null,
      existingComplete: true,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(false);
    expect(verdict.blocking.some((b) => b.includes('complete=true 的全量证据占用'))).toBe(true);
    expect(verdict.blocking.some((b) => b.includes('--allow-overwrite-partial'))).toBe(true);
  });

  it('限量跑覆盖 complete=true 证据，但显式 --allow-overwrite-partial → 放行', () => {
    const verdict = assessOutputTarget({
      outExplicit: true,
      outPath: DEFAULT_OUT,
      defaultOutPath: DEFAULT_OUT,
      limit: 3,
      dimension: null,
      only: null,
      existingComplete: true,
      allowOverwrite: true,
    });
    expect(verdict.safe).toBe(true);
    expect(verdict.blocking).toEqual([]);
  });

  it('限量跑 + 显式 out + 旧证据为限量/不自洽（complete=false）→ 安全，且不给替换告警', () => {
    const tmpOut = join(REPO_ROOT, 'reports', 'ci', 'tmp-profile-fuzz-r81-partial.json');
    const verdict = assessOutputTarget({
      outExplicit: true,
      outPath: tmpOut,
      defaultOutPath: DEFAULT_OUT,
      limit: 3,
      dimension: null,
      only: null,
      existingComplete: false,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(true);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.warnings).toEqual([]);
  });

  it('existingComplete=null（无文件 / 解析失败）→ 不阻断', () => {
    const verdict = assessOutputTarget({
      outExplicit: true,
      outPath: DEFAULT_OUT,
      defaultOutPath: DEFAULT_OUT,
      limit: 3,
      dimension: null,
      only: null,
      existingComplete: null,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(true);
    expect(verdict.blocking).toEqual([]);
  });
});

describe('S62-C2 输出目标前置约束：全量跑与路径', () => {
  it('全量跑替换旧的限量/不自洽证据 → 安全，且给一条「旧内容需可从 git 历史取回」告警', () => {
    const verdict = assessOutputTarget({
      outExplicit: false,
      outPath: DEFAULT_OUT,
      defaultOutPath: DEFAULT_OUT,
      ...fullRun(),
      existingComplete: false,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(true);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.warnings.length).toBeGreaterThanOrEqual(1);
    expect(verdict.warnings.some((w) => w.includes('旧证据将被全量证据替换'))).toBe(true);
    expect(verdict.warnings.some((w) => w.includes('git 历史取回'))).toBe(true);
  });

  it('全量跑 + 未显式 out + 现有证据 complete=true → 安全（全量覆盖全量不冲突）', () => {
    const verdict = assessOutputTarget({
      outExplicit: false,
      outPath: DEFAULT_OUT,
      defaultOutPath: DEFAULT_OUT,
      ...fullRun(),
      existingComplete: true,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(true);
    expect(verdict.blocking).toEqual([]);
  });

  it('路径含 `..` 穿越段 → 阻断，原因写明越出仓库根', () => {
    // 注意：path.join 会词法消解 `..`，这里保留原始穿越段字面量
    const escapeOut = '../../outside-repo/x.json';
    const verdict = assessOutputTarget({
      outExplicit: true,
      outPath: escapeOut,
      defaultOutPath: DEFAULT_OUT,
      limit: 3,
      dimension: null,
      only: null,
      existingComplete: null,
      allowOverwrite: false,
    });
    expect(verdict.safe).toBe(false);
    expect(verdict.blocking.some((b) => b.includes('越出仓库根'))).toBe(true);
  });

  it('isLimitedRun 判定：limit / dimension / only 任一命中即为限量跑，全空才是全量跑', () => {
    expect(isLimitedRun({ limit: 3, dimension: null, only: null })).toBe(true);
    expect(isLimitedRun({ limit: null, dimension: 'type-mismatch', only: null })).toBe(true);
    expect(isLimitedRun({ limit: null, dimension: null, only: 'fuzz-r81-0001' })).toBe(true);
    expect(isLimitedRun(fullRun())).toBe(false);
  });
});
