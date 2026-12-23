/**
 * S62 第 6 批（第 17 条门禁）：历史 `/api/v1` 前缀字面量门禁的登记、接线与「真的会红」
 *
 * 为什么需要这条：上一批把 web/src 的 1162 处历史写法收敛到 `web/src/api/apiPath.ts` 单一实现，
 * 但当时只做到「脚本复扫为 0」——人手不跑就等于没有守门。本批把它挂成 gate:all 的常驻一步，
 * 因此这里要钉死四件事：
 *  1) 注册表登记唯一（GATE_STEPS 第 17 条），编号/命令/位置由单一来源派生，不手抄魔数；
 *  2) ci.yml 里该 step 恰好一次、排在 test:unit 之前（结构约束走 checkCiGateText）；
 *  3) 判据**会红**：自检夹具必须能命中（防「正则改坏了永远匹配不到」的恒真判据）；
 *  4) 判据**有下限**：扫面文件数不足时判红（防「根目录写错 / 过滤规则坏了」冒充零违规）。
 *
 * 只跑本地脚本与只读扫描；不连库、不出网。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  GATE_PIPELINE_STEPS,
  GATE_STEPS,
  checkCiGateText,
  pipelineStepCounts,
} from '../../scripts/ci/ciWorkflowPolicy';
import {
  SCAN_FILE_FLOOR,
  codemodSelfTest,
  collectRequestBindings,
  findLegacyRequestLiterals,
} from '../../scripts/ci/legacyApiPrefixCodemod';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const GATE_RUN = 'bun run scripts/ci/legacyApiPrefixCodemod.ts --gate';

function runCli(args: readonly string[]): { status: number; out: string } {
  const result = spawnSync(process.execPath, ['run', 'scripts/ci/legacyApiPrefixCodemod.ts', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return { status: result.status ?? -1, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

describe('第 17 条门禁：登记与 CI 接线（步数全部派生自单一来源）', () => {
  test('GATE_STEPS 第 17 条登记了历史前缀门禁，且 gate 条数与流水线同源', () => {
    const rule = GATE_STEPS.find((item) => item.run === GATE_RUN);
    expect(rule).toBeDefined();
    expect(rule?.job).toBe('unit-test');
    expect(rule?.name).toBe('历史 API 前缀字面量门禁（web/src 零直连 /api/v1，自检 + 扫面下限 + 候选即失败）');
    expect(rule?.mustPrecede).toContain('bun run test:unit');
    // 本条是纯判定：不许用 blocked 退出码当逃生口
    expect(rule?.blockedExitCodes).toBeUndefined();

    expect(GATE_STEPS.length).toBe(pipelineStepCounts().gates);
    expect(GATE_PIPELINE_STEPS.length).toBe(pipelineStepCounts().planned);
  });

  test('流水线里它由 GATE_STEPS map 派生为第 17 条（id / kind / 命令同源，不另立清单）', () => {
    const gateRules = GATE_PIPELINE_STEPS.filter((step) => step.kind === 'gate');
    const index = gateRules.findIndex((step) => step.run === GATE_RUN);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(gateRules[index]?.id).toBe(`gate-${index + 1}`);
    expect(gateRules.length).toBe(GATE_STEPS.length);
    // 与第 16 条（审计链）相邻：历史前缀门禁追加在末尾，不插队改历史编号
    expect(gateRules[index]?.id).toBe(`gate-${GATE_STEPS.length}`);
  });

  test('ci.yml：该 run 恰好 1 次、排在 test:unit 之前、无 continue-on-error / if 跳过', () => {
    const text = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(text.split(GATE_RUN).length - 1).toBe(1);
    const result = checkCiGateText(text);
    expect(result.problems).toEqual([]);

    const from = text.indexOf('- name: 历史 API 前缀字面量门禁');
    const to = text.indexOf('- name: 运行后端单元测试');
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const stepBlock = text.slice(from, to);
    expect(stepBlock).toContain(GATE_RUN);
    expect(stepBlock).not.toContain('continue-on-error:');
    expect(stepBlock).not.toMatch(/^\s*if:/m);
  });
});

describe('判据会红（防恒真）：自检夹具', () => {
  test('自检整体为绿', () => {
    expect(codemodSelfTest()).toEqual([]);
  });

  test('走请求层的历史前缀必须命中；resource 路径与 fetch 直连绝不命中', () => {
    // 注意：只认请求层登记的动词（get/post/put/patch/del/delete/head/request），
    // 业务层自定义名（如 list / query）不在判据内 —— 这里用 get 证明「会红」。
    const mustHit = [
      "import { get } from '@/services/request';",
      "export const a = () => get<{ id: string }>('/api/v1/patient/1');",
    ].join('\n');
    expect(findLegacyRequestLiterals(mustHit, collectRequestBindings(mustHit))).toHaveLength(1);

    const mustNotHit = [
      "import { get } from '@/services/request';",
      "export const b = () => get('/patient/1');",
      "export const c = () => fetch('/api/v1/patient/1');",
    ].join('\n');
    expect(findLegacyRequestLiterals(mustNotHit, collectRequestBindings(mustNotHit))).toHaveLength(0);
  });
});

describe('判据有下限：进程级退出码', () => {
  test('当前树：--gate 判绿（自检 + 扫面下限 + 零候选）', () => {
    const run = runCli(['--gate']);
    expect(run.status).toBe(0);
    expect(run.out).toContain('自检 PASS');
    expect(run.out).toContain('门禁 PASS');
  }, 60_000);

  test('扫面文件数低于下限 → 判红（不许「没扫到东西」冒充零违规）', () => {
    // web/src/components 远小于下限：真实仓库里必然触发下限判据
    const run = runCli(['--gate', '--root=web/src/components']);
    expect(run.status).toBe(1);
    expect(run.out).toContain(`低于下限 ${SCAN_FILE_FLOOR}`);
  }, 60_000);

  test('--gate 与 --apply 互斥：门禁里不许改写源码', () => {
    const run = runCli(['--gate', '--apply']);
    expect(run.status).toBe(2);
    expect(run.out).toContain('互斥');
  }, 30_000);
});
