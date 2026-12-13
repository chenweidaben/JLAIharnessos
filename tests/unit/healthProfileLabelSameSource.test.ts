/**
 * S31-C3 后端标签「同源」棘轮：
 *  1) registry 派生出口 `buildProfileLabelRegistryExport()` 与 registry 逐条一致；
 *  2) 注入式反证：给它多一个/少一个标签，出口与文档段必须跟着变（说明没有第二份硬编码清单）；
 *  3) 畸形登记 fail-closed：键自相矛盾 / 非当前版本 / 重复登记 一律抛错；
 *  4) 后端反向扫描：`src/bff`（registry 除外）零标签键字面量、零 `:vN` 手工拼接，且文档生成器引用派生出口；
 *  5) 与前端棘轮对称：同一条 v1 键在 registry / 前端口径映射 / 契约文档里一致存在。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildProfileLabelRegistryExport,
  PROFILE_LABELS_V1,
  PROFILE_LABEL_REGISTRY_VERSION,
  type ProfileLabelDefinition,
} from '../../src/bff/agents/healthProfileLabels';
import { renderLabelRegistrySection } from '../../scripts/ci/gen-health-profile-contract-doc';
import {
  LABEL_KEY_LITERAL_RE,
  REGISTRY_FILE,
  runLabelLiteralScan,
  scanBackendText,
  VERSION_FRAGMENT_RE,
} from '../../scripts/ci/healthProfileLabelLiteralScan';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');
const CONTRACT_DOC = 'docs/api/health-profile-contract.generated.md';

const EXTRA_LABEL: ProfileLabelDefinition = Object.freeze({
  key: 'followups:visit_interval:v1',
  dimension: 'followups',
  slug: 'visit_interval',
  version: 'v1',
  displayName: '复诊间隔',
  definition: '两次就诊之间的间隔天数（仅登记结构，口径待细化）。',
  sourceFields: ['date'],
  sensitive: false,
  requiresSecondaryAuth: false,
  status: 'reserved',
});

describe('S31-C3 registry 派生出口', () => {
  it('逐条与 registry 一致：键序、条数、逐维度/逐状态计数都由入参派生', () => {
    const exportView = buildProfileLabelRegistryExport();
    expect(exportView.registryVersion).toBe(PROFILE_LABEL_REGISTRY_VERSION);
    expect(exportView.count).toBe(PROFILE_LABELS_V1.length);
    expect(exportView.labels.map((row) => row.key)).toEqual(PROFILE_LABELS_V1.map((label) => label.key));
    const dimensionSum = Object.values(exportView.byDimension).reduce((a, b) => a + b, 0);
    expect(dimensionSum).toBe(exportView.count);
    const statusSum =
      exportView.byStatus.defined + exportView.byStatus.reserved + exportView.byStatus.deprecated;
    expect(statusSum).toBe(exportView.count);
    for (const label of PROFILE_LABELS_V1) {
      expect(exportView.byDimension[label.dimension]).toBeGreaterThan(0);
    }
  });

  it('注入式反证：多加一个标签，出口与文档 §5 段自动带上它（无硬编码清单）', () => {
    const injected = buildProfileLabelRegistryExport([...PROFILE_LABELS_V1, EXTRA_LABEL]);
    expect(injected.count).toBe(PROFILE_LABELS_V1.length + 1);
    expect(injected.labels.at(-1)?.key).toBe(EXTRA_LABEL.key);
    const section = renderLabelRegistrySection(injected).join('\n');
    expect(section).toContain('`followups:visit_interval:v1`');
    expect(section).toContain('复诊间隔');
    expect(section).toContain(`以上 ${PROFILE_LABELS_V1.length + 1} 行`);
  });

  it('注入式反证：只给一个标签，出口就只输出一个（删减同样跟随入参）', () => {
    const single = buildProfileLabelRegistryExport([EXTRA_LABEL]);
    expect(single.count).toBe(1);
    expect(single.byDimension).toEqual({ followups: 1 });
    expect(single.byStatus.reserved).toBe(1);
  });

  it('畸形登记 fail-closed：键自相矛盾 / v2 混入 / 重复登记 一律抛错', () => {
    const brokenKey = { ...PROFILE_LABELS_V1[0], key: 'demographics:sex:v9' };
    expect(() => buildProfileLabelRegistryExport([brokenKey])).toThrow(/自相矛盾/);
    const newerVersion = {
      ...PROFILE_LABELS_V1[0],
      key: 'demographics:sex:v2',
      version: 'v2' as unknown as 'v1',
    };
    expect(() => buildProfileLabelRegistryExport([newerVersion])).toThrow(/非当前版本/);
    expect(() => buildProfileLabelRegistryExport([PROFILE_LABELS_V1[0], PROFILE_LABELS_V1[0]])).toThrow(/重复登记/);
  });
});

describe('S31-C3 后端反向扫描（与前端棘轮对称）', () => {
  it('src/bff 全量扫描 PASS：标签字面量 0、版本拼接 0、派生出口已引用', () => {
    const result = runLabelLiteralScan(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scannedFiles).toBeGreaterThan(100);
  });

  it('反证：把一条标签键字面量塞进后端文件 → 扫描器必检出（不是空转）', () => {
    const problems = scanBackendText('src/bff/routes/fake.ts', "const label = 'diagnoses:chronic_condition:v1';");
    expect(problems.map((p) => p.kind)).toContain('label-literal');
    // 全键字面量同时命中「版本段拼接」也是预期行为（两条断言互不替代）
    expect(problems.map((p) => p.kind)).toContain('version-fragment');
    expect(problems.find((p) => p.kind === 'label-literal')?.detail).toContain('diagnoses:chronic_condition:v1');
  });

  it('反证：手工拼版本段（`:v1`）同样被检出', () => {
    const problems = scanBackendText('src/bff/agents/fake.ts', 'const key = `${dim}:${slug}:v1`;');
    expect(problems.map((p) => p.kind)).toContain('version-fragment');
  });

  it('扫描口径自检：正则命中标签键（含 v2，交给 fail-closed 兜住），普通字符串不误报', () => {
    const keys = [..."a 'labs:abnormal_lab:v1' b 'labs:abnormal_lab:v2' c".matchAll(LABEL_KEY_LITERAL_RE)].map(
      (m) => m[1],
    );
    expect(keys).toEqual(['labs:abnormal_lab:v1', 'labs:abnormal_lab:v2']);
    const fragments = [..."const k = x + ':v1'; 'plain'".matchAll(VERSION_FRAGMENT_RE)].map((m) => m[0]);
    expect(fragments).toEqual([':v1']);
  });

  it('registry 文件是唯一豁免位（其余后端文件不得出现标签字面量）', () => {
    const registryText = read(REGISTRY_FILE);
    expect([...registryText.matchAll(LABEL_KEY_LITERAL_RE)].length).toBe(PROFILE_LABELS_V1.length);
  });
});

describe('S31-C3 三侧对称：registry / 前端映射 / 契约文档', () => {
  it('每条 v1 键在前端映射表与契约文档里都逐字出现（顺序与 registry 一致）', () => {
    const webMap = read('web/src/components/healthProfile/profileLabelKeys.ts');
    const doc = read(CONTRACT_DOC);
    const keys = PROFILE_LABELS_V1.map((label) => label.key);
    const webKeys = [...webMap.matchAll(/key: '([^']+)'/g)].map((m) => m[1]);
    expect(webKeys).toEqual(keys);
    let cursor = -1;
    for (const key of keys) {
      const at = doc.indexOf(`\`${key}\``, cursor + 1);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
  });

  it('契约文档 §5 的计数行与派生出口一致（9 行、按维度计数不缺项）', () => {
    const exportView = buildProfileLabelRegistryExport();
    const doc = read(CONTRACT_DOC);
    expect(doc).toContain(`以上 ${exportView.count} 行由服务端 registry 派生出口 \`buildProfileLabelRegistryExport()\` 生成`);
    for (const [dimension, count] of Object.entries(exportView.byDimension)) {
      expect(doc).toContain(`${dimension}=${count}`);
    }
  });
});

