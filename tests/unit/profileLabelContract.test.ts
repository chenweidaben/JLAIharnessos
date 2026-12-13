/**
 * S26-C3：标签 registry 三处一致性棘轮
 *
 * 同一标签键必须同时出现在：
 *  ① 服务端 registry（`PROFILE_LABELS_V1`）
 *  ② 契约测试（`tests/unit/healthProfileContract.test.ts` 的显式清单）
 *  ③ 前端渲染映射（`web/src/components/healthProfile/profileLabelKeys.ts`）
 * 缺任意一处、多任意一条、文案漂移，本测试即失败。
 *
 * 反向断言：面板组件内**禁止**出现标签键字面量（必须经映射表），防止「硬编码字符串」回潮。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  PROFILE_LABELS_V1,
  PROFILE_LABEL_REGISTRY_VERSION,
} from '../../src/bff/agents/healthProfileLabels';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

const WEB_MAP_FILE = 'web/src/components/healthProfile/profileLabelKeys.ts';
const CONTRACT_TEST_FILE = 'tests/unit/healthProfileContract.test.ts';
const PANEL_FILE = 'web/src/components/healthProfile/HealthProfilePanel.tsx';

const REGISTRY_KEYS = PROFILE_LABELS_V1.map((label) => label.key);
const KEY_LITERAL_RE = /'((?:demographics|diagnoses|medications|labs|followups|risk):[a-z0-9_-]+:v[0-9]+)'/g;

function literalsIn(text: string): string[] {
  return [...text.matchAll(KEY_LITERAL_RE)].map((m) => m[1]);
}

describe('S26-C3 三处一致性', () => {
  it('前端渲染映射键集与 registry 逐字全等（顺序也一致）', () => {
    const webMap = read(WEB_MAP_FILE);
    const keys = [...webMap.matchAll(/key: '([^']+)'/g)].map((m) => m[1]);
    expect(keys).toEqual(REGISTRY_KEYS);
  });

  it('契约测试显式清单与 registry 逐字全等（新增标签必须补契约用例）', () => {
    const contractText = read(CONTRACT_TEST_FILE);
    // 同一键可在不同断言里重复出现（如敏感清单），按首次出现去重后与 registry 全等
    const inContract = [...new Set(literalsIn(contractText))];
    expect(inContract).toEqual(REGISTRY_KEYS);
  });

  it('文案与维度逐条一致（displayName / dimension / sensitive / status）', () => {
    const webMap = read(WEB_MAP_FILE);
    for (const label of PROFILE_LABELS_V1) {
      const block = webMap.slice(webMap.indexOf(`key: '${label.key}'`));
      const nextBlock = block.indexOf('Object.freeze({', 1);
      const scoped = nextBlock === -1 ? block : block.slice(0, nextBlock);
      expect(scoped).toContain(`displayName: '${label.displayName}'`);
      expect(scoped).toContain(`dimension: '${label.dimension}'`);
      expect(scoped).toContain(`sensitive: ${String(label.sensitive)}`);
      expect(scoped).toContain(`status: '${label.status === 'deprecated' ? 'reserved' : label.status}'`);
    }
  });

  it('registry 版本与所有键的版本段一致（不允许混入 v2+）', () => {
    expect(PROFILE_LABEL_REGISTRY_VERSION).toBe('v1');
    for (const key of REGISTRY_KEYS) {
      expect(key.endsWith(`:${PROFILE_LABEL_REGISTRY_VERSION}`)).toBe(true);
    }
    expect(REGISTRY_KEYS.some((key) => key.endsWith(':v2'))).toBe(false);
  });

  it('反向断言：面板组件不出现任何标签键字面量，且确实消费映射表', () => {
    const panel = read(PANEL_FILE);
    expect(literalsIn(panel)).toEqual([]);
    expect(panel).toContain("from './profileLabelKeys'");
    expect(panel).toContain('PROFILE_LABEL_RENDER_MAP');
  });

  it('反向断言：前端映射表不得额外夹带未登记键', () => {
    const webKeys = literalsIn(read(WEB_MAP_FILE));
    const extra = webKeys.filter((key) => !REGISTRY_KEYS.includes(key));
    expect(extra).toEqual([]);
    // 映射表内每个键恰好出现一次（无重复登记）
    expect(new Set(webKeys).size).toBe(webKeys.length);
  });
});
