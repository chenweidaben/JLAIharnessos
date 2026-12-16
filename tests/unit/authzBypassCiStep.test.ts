/**
 * S19-C1 / S20-C3 CI 结构棘轮：前置门禁 step（旁路扫描 + 测试库预检）
 *
 * 结构规则**不在本文件重复实现**，全部来自 `scripts/ci/ciWorkflowPolicy.ts`：
 *  - 唯一性（run 命令在 ci.yml 恰好出现 1 次）；
 *  - 位置（必须排在 `bun run test:unit` / `bun run test:integration` 之前）；
 *  - 禁止跳过（step 内无 `continue-on-error` / `if:` / `|| true`）；
 *  - 依赖链（checkout@v4 / setup-bun@v2 / bun install 同作业且在前）；
 *  - 作业前置（needs 含 typecheck）。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import {
  checkCiGateSteps,
  checkCiGateText,
  CI_YML,
  GATE_STEPS,
} from '../../scripts/ci/ciWorkflowPolicy.js';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const REAL_CI = readFileSync(join(REPO_ROOT, CI_YML), 'utf8');

describe('CI 结构棘轮：前置门禁 step 与单测同源', () => {
  it('结构检查全绿：所有登记的前置 step 唯一、位置正确、无跳过、依赖链完整', () => {
    const result = checkCiGateSteps(REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.positions.length).toBe(GATE_STEPS.length);
  });

  it('前置门禁清单包含旁路扫描 / 测试库预检 / Python 侧扫描 / 画像契约文档同源（新增前置 step 必须登记）', () => {
    expect(CI_YML).toBe('.github/workflows/ci.yml');
    const runs = GATE_STEPS.map((r) => r.run);
    expect(runs).toContain('bun run scripts/ci/authz-bypass-scan.ts');
    expect(runs).toContain('bun run scripts/ci/check-test-db.ts');
    expect(runs).toContain('bun run scripts/ci/authz-bypass-scan.ts --only=python');
    // S29-C3：契约文档漂移门禁必须在 `bun run test:unit` 之前（文档漂移不得先跑完单测才算失败）
    expect(runs).toContain('bun run scripts/ci/gen-health-profile-contract-doc.ts --check');

    const docGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/gen-health-profile-contract-doc.ts --check');
    expect(docGate?.job).toBe('unit-test');
    expect(docGate?.mustPrecede).toEqual(['bun run test:unit']);

    const scan = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/authz-bypass-scan.ts');
    expect(scan?.job).toBe('unit-test');
    expect(scan?.mustPrecede).toEqual(['bun run test:unit']);

    const preflight = GATE_STEPS.find((r) => r.run.includes('check-test-db'));
    expect(preflight?.job).toBe('integration-test');
    expect(preflight?.mustPrecede).toEqual(['bun run test:integration']);

    // S21-C3：Python 侧扫描与 TS 侧共用同一脚本，靠 --only=python 收敛范围
    const pythonGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/authz-bypass-scan.ts --only=python');
    expect(pythonGate?.job).toBe('python-test');
    expect(pythonGate?.mustPrecede).toEqual(['cd services-python && pytest tests/ -v']);

    // S35-C3（第 5 条）：切换演练必须是真实 step，且在 `bun run test:unit` 之前
    expect(runs).toContain('bun run scripts/ci/healthProfileSwitchDrill.ts');
    // S38-C3（第 6 条）：画像事件条数比对用进程内固定夹具进 CI（不读文件、不连库）
    expect(runs).toContain('bun run scripts/ci/profileAccessLogCountCheck.ts --fixture');
    const fixtureGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/profileAccessLogCountCheck.ts --fixture');
    expect(fixtureGate?.job).toBe('unit-test');
    expect(fixtureGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S41-C1（第 7 条）：契约向后兼容门禁必须是真实 step，且在 `bun run test:unit` 之前
    expect(runs).toContain('bun run scripts/ci/healthProfileContractCompat.ts --check');
    const compatGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/healthProfileContractCompat.ts --check');
    expect(compatGate?.job).toBe('unit-test');
    expect(compatGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S41-C3（第 8 条）：关键不变量轻量 smoke 同样必须是真实前置 step
    expect(runs).toContain('bun run scripts/ci/healthProfileInvariantSmoke.ts');
    const smokeGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/healthProfileInvariantSmoke.ts');
    expect(smokeGate?.job).toBe('unit-test');
    expect(smokeGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S42-C1（第 9 条）：产物随生成器同批（提交图机检）—— 必须是真实前置 step，缺生成器即 exit=1
    expect(runs).toContain('bun run scripts/ci/healthProfileContractBaselineSync.ts');
    const baselineSyncGate = GATE_STEPS.find(
      (r) => r.run === 'bun run scripts/ci/healthProfileContractBaselineSync.ts',
    );
    expect(baselineSyncGate?.job).toBe('unit-test');
    expect(baselineSyncGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S42-C3（第 10 条）：敏感字面扫描 —— 六类禁止字面 + 分类白名单棘轮，违规即 exit=1
    expect(runs).toContain('bun run scripts/ci/healthProfilePiiScan.ts --check');
    const piiScanGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/healthProfilePiiScan.ts --check');
    expect(piiScanGate?.job).toBe('unit-test');
    expect(piiScanGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S43-C1（第 11 条）：切换闸决策层 —— 6 项计划 + 场景表，缺证据即 exit=1
    expect(runs).toContain('bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check');
    const switchPlanGate = GATE_STEPS.find(
      (r) => r.run === 'bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check',
    );
    expect(switchPlanGate?.job).toBe('unit-test');
    expect(switchPlanGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S44-C1（第 12 条）：切换闸执行层 —— 15 场景表 + fail-closed 零装配不变式，违规即 exit=1
    expect(runs).toContain('bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check');
    const switchDispatchGate = GATE_STEPS.find(
      (r) => r.run === 'bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check',
    );
    expect(switchDispatchGate?.job).toBe('unit-test');
    expect(switchDispatchGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S45-C1（第 13 条）：PHI 权限面单一来源审计 —— 端点门禁唯一 + 表↔源码双向对齐 + 角色映射零 PHI 码
    expect(runs).toContain('bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check');
    const phiAuditGate = GATE_STEPS.find(
      (r) => r.run === 'bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check',
    );
    expect(phiAuditGate?.job).toBe('unit-test');
    expect(phiAuditGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S49-C1（第 14 条，r68）：环境隔离前置断言 —— r67 取证「单测连到院内主库并写入 809 行」后的
    // 结构性闸门。必须在跑任何单测之前，且必须是真的 bun 脚本 step（不是文档、不是注释）。
    expect(runs).toContain('bun run scripts/ci/envIsolationGuard.ts');
    const envIsolationGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/envIsolationGuard.ts');
    expect(envIsolationGate?.job).toBe('unit-test');
    expect(envIsolationGate?.mustPrecede).toEqual(['bun run test:unit']);
    // S53-C3（第 15 条，r72）：PG 客户端身份前置断言 —— r71 取证「缺 -U ⇒ libpq 回落 OS 用户名」，
    // 本步把这条规则从单测自觉升级成门禁（扫五个目录 + 防伪绿下限），必须排在单测之前。
    expect(runs).toContain('bun run scripts/ci/pgClientTarget.ts --gate');
    const pgIdentityGate = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/pgClientTarget.ts --gate');
    expect(pgIdentityGate?.job).toBe('unit-test');
    expect(pgIdentityGate?.mustPrecede).toEqual(['bun run test:unit']);
    // 基线变动（显式声明，r72 / S53-C3）：GATE_STEPS 14 → 15
    expect(GATE_STEPS.length).toBe(16);
    const drill = GATE_STEPS.find((r) => r.run === 'bun run scripts/ci/healthProfileSwitchDrill.ts');
    expect(drill?.job).toBe('unit-test');
    expect(drill?.mustPrecede).toEqual(['bun run test:unit']);
  });

  it('唯一性按 run 行整行相等判定：带参数的同源 step 不得被误算成重复', () => {
    const result = checkCiGateSteps(REPO_ROOT);
    const duplicated = result.problems.filter((p) => p.includes('必须恰好 1 次'));
    expect(duplicated).toEqual([]);
    // 十六条门禁全部定位成功（unit-test 十四条 + integration-test 一条 + python-test 一条）
    expect(result.positions.map((p) => p.rule.job)).toEqual([
      'unit-test',
      'unit-test',
      'integration-test',
      'python-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
      'unit-test',
    ]);
  });

  it('位置断言：每一对（gate step, 其后步骤）在作业内的下标严格递增', () => {
    const result = checkCiGateSteps(REPO_ROOT);
    for (const pos of result.positions) {
      for (const next of pos.precedeIndexes) {
        expect(next).toBeGreaterThan(pos.index);
      }
    }
  });

  it('反证：gate step 被挪到测试之后或加了 continue-on-error，检查必须失败', () => {
    // 反证 1：把扫描 step 移到 bun run test:unit 之后（交换两个 step 的 run 行）
    const moved = REAL_CI.replace(
      /( *- name: 权限旁路扫描（authz 单一出口棘轮）\n *run: bun run scripts\/ci\/authz-bypass-scan\.ts\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const movedResult = checkCiGateText(moved);
    expect(movedResult.ok).toBe(false);
    expect(movedResult.problems.join('\n')).toContain('之前');

    // 反证 2：给扫描 step 加 continue-on-error
    const tolerated = REAL_CI.replace(
      '- name: 权限旁路扫描（authz 单一出口棘轮）\n        run: bun run scripts/ci/authz-bypass-scan.ts',
      '- name: 权限旁路扫描（authz 单一出口棘轮）\n        continue-on-error: true\n        run: bun run scripts/ci/authz-bypass-scan.ts',
    );
    const toleratedResult = checkCiGateText(tolerated);
    expect(toleratedResult.ok).toBe(false);
    expect(toleratedResult.problems.join('\n')).toContain('continue-on-error');

    // 反证 3：删掉测试库预检 step（唯一性/存在性必须报错）
    const removed = REAL_CI.replace(/\n {6}- name: 测试库预检（对象存在性 \+ 迁移文件一致性，只读）\n(?:.*\n)*? {8}run: bun run scripts\/ci\/check-test-db\.ts\n/, '\n');
    const removedResult = checkCiGateText(removed);
    expect(removedResult.ok).toBe(false);
    expect(removedResult.problems.join('\n')).toContain('check-test-db.ts');

    // 反证 4（S21-C3）：删掉 Python 侧扫描 step —— 门禁失败必须中止
    const pyRemoved = REAL_CI.replace(
      /\n {6}- name: 权限旁路扫描（Python 侧，与 TS 同源策略）\n(?:.*\n)*? {8}run: bun run scripts\/ci\/authz-bypass-scan\.ts --only=python\n/,
      '\n',
    );
    const pyRemovedResult = checkCiGateText(pyRemoved);
    expect(pyRemovedResult.ok).toBe(false);
    expect(pyRemovedResult.problems.join('\n')).toContain('--only=python');

    // 反证 5（S21-C3）：Python 门禁加了 continue-on-error —— 同样必须失败
    const pyTolerated = REAL_CI.replace(
      '- name: 权限旁路扫描（Python 侧，与 TS 同源策略）\n        run: bun run scripts/ci/authz-bypass-scan.ts --only=python',
      '- name: 权限旁路扫描（Python 侧，与 TS 同源策略）\n        continue-on-error: true\n        run: bun run scripts/ci/authz-bypass-scan.ts --only=python',
    );
    const pyToleratedResult = checkCiGateText(pyTolerated);
    expect(pyToleratedResult.ok).toBe(false);
    expect(pyToleratedResult.problems.join('\n')).toContain('continue-on-error');

    // 反证 6（S29-C3）：删掉画像契约文档 --check step —— 存在性必须报错
    const docRemoved = REAL_CI.replace(
      /\n *- name: 画像契约文档同源门禁（生成器 --check，漂移即失败）\n *run: bun run scripts\/ci\/gen-health-profile-contract-doc\.ts --check\n/,
      '\n',
    );
    const docRemovedResult = checkCiGateText(docRemoved);
    expect(docRemovedResult.ok).toBe(false);
    expect(docRemovedResult.problems.join('\n')).toContain('gen-health-profile-contract-doc.ts');

    // 反证 7（S29-C3）：文档门禁加 continue-on-error / 或重复出现（唯一性）都必须失败
    const docTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/gen-health-profile-contract-doc.ts --check',
      'continue-on-error: true\n        run: bun run scripts/ci/gen-health-profile-contract-doc.ts --check',
    );
    expect(checkCiGateText(docTolerated).problems.join('\n')).toContain('continue-on-error');

    const docDuplicated = REAL_CI.replace(
      '      - name: 运行后端单元测试',
      '      - name: 画像契约文档同源门禁（重复登记反证）\n        run: bun run scripts/ci/gen-health-profile-contract-doc.ts --check\n      - name: 运行后端单元测试',
    );
    const docDuplicatedResult = checkCiGateText(docDuplicated);
    expect(docDuplicatedResult.ok).toBe(false);
    expect(docDuplicatedResult.problems.join('\n')).toContain('必须恰好 1 次');

    // 反证 8（S35-C3）：删掉切换演练 step —— 存在性必须报错（硬门禁不得悄悄消失）
    const drillRemoved = REAL_CI.replace(
      /\n {6}#[^\n]*\n(?: {6}#[^\n]*\n)* {6}- name: 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败）\n {8}run: bun run scripts\/ci\/healthProfileSwitchDrill\.ts\n/,
      '\n',
    );
    const drillRemovedResult = checkCiGateText(drillRemoved);
    expect(drillRemovedResult.ok).toBe(false);
    expect(drillRemovedResult.problems.join('\n')).toContain('healthProfileSwitchDrill.ts');

    // 反证 9（S35-C3）：给演练 step 加 continue-on-error / || true —— 吞掉失败必须失败
    const drillTolerated = REAL_CI.replace(
      '- name: 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败）\n        run: bun run scripts/ci/healthProfileSwitchDrill.ts',
      '- name: 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败）\n        continue-on-error: true\n        run: bun run scripts/ci/healthProfileSwitchDrill.ts',
    );
    expect(checkCiGateText(drillTolerated).problems.join('\n')).toContain('continue-on-error');

    const drillOred = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfileSwitchDrill.ts',
      'run: bun run scripts/ci/healthProfileSwitchDrill.ts || true',
    );
    const drillOredResult = checkCiGateText(drillOred);
    // 夹带 `|| true` 后 run 行不再整行相等：唯一性 + 存在性双红（失败仍被拦下，不会被吞掉）
    expect(drillOredResult.ok).toBe(false);
    expect(drillOredResult.problems.join('\n')).toContain('必须恰好 1 次');

    // 反证 10（S41-C1）：删掉契约向后兼容门禁 step —— 存在性必须报错（基线破窗不得悄悄消失）
    const compatRemoved = REAL_CI.replace(
      /\n *- name: 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值）\n *run: bun run scripts\/ci\/healthProfileContractCompat\.ts --check\n/,
      '\n',
    );
    const compatRemovedResult = checkCiGateText(compatRemoved);
    expect(compatRemovedResult.ok).toBe(false);
    expect(compatRemovedResult.problems.join('\n')).toContain('healthProfileContractCompat.ts');

    // 反证 11（S41-C1）：兼容门禁加 continue-on-error —— 吞掉失败必须失败
    const compatTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfileContractCompat.ts --check',
      'continue-on-error: true\n        run: bun run scripts/ci/healthProfileContractCompat.ts --check',
    );
    expect(checkCiGateText(compatTolerated).problems.join('\n')).toContain('continue-on-error');

    // 反证 12（S41-C1）：把兼容门禁挪到 `bun run test:unit` 之后 —— 位置必须失败
    const compatMoved = REAL_CI.replace(
      /( *- name: 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值）\n *run: bun run scripts\/ci\/healthProfileContractCompat\.ts --check\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const compatMovedResult = checkCiGateText(compatMoved);
    expect(compatMovedResult.ok).toBe(false);
    expect(compatMovedResult.problems.join('\n')).toContain('之前');

    // 反证 13（S41-C3 / S42-C2 / S46-C2）：删掉不变量 smoke step —— 存在性必须报错
    const smokeRemoved = REAL_CI.replace(
      /\n *- name: 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败）\n *run: bun run scripts\/ci\/healthProfileInvariantSmoke\.ts\n/,
      '\n',
    );
    const smokeRemovedResult = checkCiGateText(smokeRemoved);
    expect(smokeRemovedResult.ok).toBe(false);
    expect(smokeRemovedResult.problems.join('\n')).toContain('healthProfileInvariantSmoke.ts');

    // 反证 14（S41-C3）：smoke step 加 `|| true` —— 夹带后 run 行不再整行相等，双红拦下
    const smokeOred = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfileInvariantSmoke.ts',
      'run: bun run scripts/ci/healthProfileInvariantSmoke.ts || true',
    );
    const smokeOredResult = checkCiGateText(smokeOred);
    expect(smokeOredResult.ok).toBe(false);
    expect(smokeOredResult.problems.join('\n')).toContain('必须恰好 1 次');

    // 反证 15（S42-C1）：删掉「产物随生成器同批」step —— 存在性必须报错，历史脱钩不得悄悄回潮
    const baselineSyncRemoved = REAL_CI.replace(
      /\n *- name: 画像契约产物随生成器同批（提交图机检，缺生成器即失败）\n(?:.*\n)*? *run: bun run scripts\/ci\/healthProfileContractBaselineSync\.ts\n/,
      '\n',
    );
    const baselineSyncRemovedResult = checkCiGateText(baselineSyncRemoved);
    expect(baselineSyncRemovedResult.ok).toBe(false);
    expect(baselineSyncRemovedResult.problems.join('\n')).toContain('healthProfileContractBaselineSync.ts');

    // 反证 16（S42-C1）：同批门禁加 continue-on-error / 挪到 `bun run test:unit` 之后 —— 都必须失败
    const baselineSyncTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfileContractBaselineSync.ts',
      'continue-on-error: true\n        run: bun run scripts/ci/healthProfileContractBaselineSync.ts',
    );
    expect(checkCiGateText(baselineSyncTolerated).problems.join('\n')).toContain('continue-on-error');

    const baselineSyncMoved = REAL_CI.replace(
      /( *- name: 画像契约产物随生成器同批（提交图机检，缺生成器即失败）\n *env:\n(?:.*\n)*? *run: bun run scripts\/ci\/healthProfileContractBaselineSync\.ts\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const baselineSyncMovedResult = checkCiGateText(baselineSyncMoved);
    expect(baselineSyncMovedResult.ok).toBe(false);
    expect(baselineSyncMovedResult.problems.join('\n')).toContain('之前');

    // 反证 17（S42-C3）：删掉敏感字面扫描 step —— 存在性必须报错（凭据外泄面不得悄悄放开）
    const piiRemoved = REAL_CI.replace(
      /\n *- name: 画像敏感字面扫描（六类禁止字面 \+ 分类白名单棘轮，违规即失败）\n *run: bun run scripts\/ci\/healthProfilePiiScan\.ts --check\n/,
      '\n',
    );
    const piiRemovedResult = checkCiGateText(piiRemoved);
    expect(piiRemovedResult.ok).toBe(false);
    expect(piiRemovedResult.problems.join('\n')).toContain('healthProfilePiiScan.ts');

    // 反证 18（S42-C3）：扫描 step 加 `|| true` 或改 --list（非校验模式）—— 必须失败
    const piiOred = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfilePiiScan.ts --check',
      'run: bun run scripts/ci/healthProfilePiiScan.ts --check || true',
    );
    const piiOredResult = checkCiGateText(piiOred);
    expect(piiOredResult.ok).toBe(false);
    expect(piiOredResult.problems.join('\n')).toContain('必须恰好 1 次');

    const piiDowngraded = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfilePiiScan.ts --check',
      'run: bun run scripts/ci/healthProfilePiiScan.ts --list',
    );
    const piiDowngradedResult = checkCiGateText(piiDowngraded);
    // 改 --list 后 run 行不再整行相等：唯一性 + 存在性双红（缺校验模式 = 缺门禁）
    expect(piiDowngradedResult.ok).toBe(false);
    expect(piiDowngradedResult.problems.join('\n')).toContain('必须恰好 1 次');

    // 反证 19（S43-C1）：删掉切换闸决策层 step —— 存在性必须报错（该不该切不得失去机检）
    const switchPlanRemoved = REAL_CI.replace(
      /\n *- name: 画像切换闸决策层（6 项计划 \+ 11 场景表，缺证据即失败）\n *run: bun run scripts\/ci\/healthProfileSwitchPlanCheck\.ts --check\n/,
      '\n',
    );
    const switchPlanRemovedResult = checkCiGateText(switchPlanRemoved);
    expect(switchPlanRemovedResult.ok).toBe(false);
    expect(switchPlanRemovedResult.problems.join('\n')).toContain('healthProfileSwitchPlanCheck.ts');

    // 反证 20（S43-C1）：决策层 step 加 continue-on-error / 挪到 `bun run test:unit` 之后 —— 都必须失败
    const switchPlanTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check',
      'continue-on-error: true\n        run: bun run scripts/ci/healthProfileSwitchPlanCheck.ts --check',
    );
    expect(checkCiGateText(switchPlanTolerated).problems.join('\n')).toContain('continue-on-error');

    const switchPlanMoved = REAL_CI.replace(
      /( *- name: 画像切换闸决策层（6 项计划 \+ 11 场景表，缺证据即失败）\n *run: bun run scripts\/ci\/healthProfileSwitchPlanCheck\.ts --check\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const switchPlanMovedResult = checkCiGateText(switchPlanMoved);
    expect(switchPlanMovedResult.ok).toBe(false);
    expect(switchPlanMovedResult.problems.join('\n')).toContain('之前');

    // 反证 21（S44-C1）：删掉切换闸执行器 step —— 存在性必须报错（切得安全不得失去机检）
    const switchDispatchRemoved = REAL_CI.replace(
      /\n *- name: 画像切换闸执行器（15 场景表 \+ fail-closed 零装配不变式）\n *run: bun run scripts\/ci\/healthProfileSwitchDispatchCheck\.ts --check\n/,
      '\n',
    );
    const switchDispatchRemovedResult = checkCiGateText(switchDispatchRemoved);
    expect(switchDispatchRemovedResult.ok).toBe(false);
    expect(switchDispatchRemovedResult.problems.join('\n')).toContain('healthProfileSwitchDispatchCheck.ts');

    // 反证 22（S44-C1）：执行器 step 加 continue-on-error / 挪到 `bun run test:unit` 之后 —— 都必须失败
    const switchDispatchTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check',
      'continue-on-error: true\n        run: bun run scripts/ci/healthProfileSwitchDispatchCheck.ts --check',
    );
    expect(checkCiGateText(switchDispatchTolerated).problems.join('\n')).toContain('continue-on-error');

    const switchDispatchMoved = REAL_CI.replace(
      /( *- name: 画像切换闸执行器（15 场景表 \+ fail-closed 零装配不变式）\n *run: bun run scripts\/ci\/healthProfileSwitchDispatchCheck\.ts --check\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const switchDispatchMovedResult = checkCiGateText(switchDispatchMoved);
    expect(switchDispatchMovedResult.ok).toBe(false);
    expect(switchDispatchMovedResult.problems.join('\n')).toContain('之前');

    // 反证 23（S45-C1）：删掉 PHI 权限面审计 step —— 存在性必须报错（漏挂端点不得失去机检）
    const phiAuditRemoved = REAL_CI.replace(
      /\n *- name: PHI 权限面单一来源审计（端点门禁唯一 \+ 表↔源码对齐 \+ 角色映射零 PHI 码）\n *run: bun run scripts\/ci\/healthProfilePhiAuthzAudit\.ts --check\n/,
      '\n',
    );
    const phiAuditRemovedResult = checkCiGateText(phiAuditRemoved);
    expect(phiAuditRemovedResult.ok).toBe(false);
    expect(phiAuditRemovedResult.problems.join('\n')).toContain('healthProfilePhiAuthzAudit.ts');

    // 反证 24（S45-C1）：审计 step 加 continue-on-error / 挪到 `bun run test:unit` 之后 —— 都必须失败
    const phiAuditTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check',
      'continue-on-error: true\n        run: bun run scripts/ci/healthProfilePhiAuthzAudit.ts --check',
    );
    expect(checkCiGateText(phiAuditTolerated).problems.join('\n')).toContain('continue-on-error');

    const phiAuditMoved = REAL_CI.replace(
      /( *- name: PHI 权限面单一来源审计（端点门禁唯一 \+ 表↔源码对齐 \+ 角色映射零 PHI 码）\n *run: bun run scripts\/ci\/healthProfilePhiAuthzAudit\.ts --check\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const phiAuditMovedResult = checkCiGateText(phiAuditMoved);
    expect(phiAuditMovedResult.ok).toBe(false);
    expect(phiAuditMovedResult.problems.join('\n')).toContain('之前');

    // 反证 25（S49-C1）：删掉环境隔离前置断言 step —— 存在性必须报错（r67 的写库面不得悄悄消失）
    const envGuardRemoved = REAL_CI.replace(
      /\n {6}- name: 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败）\n {8}run: bun run scripts\/ci\/envIsolationGuard\.ts\n/,
      '\n',
    );
    const envGuardRemovedResult = checkCiGateText(envGuardRemoved);
    expect(envGuardRemovedResult.ok).toBe(false);
    expect(envGuardRemovedResult.problems.join('\n')).toContain('envIsolationGuard.ts');

    // 反证 26（S49-C1）：环境隔离 step 加 continue-on-error / 挪到 `bun run test:unit` 之后 —— 都必须失败
    const envGuardTolerated = REAL_CI.replace(
      'run: bun run scripts/ci/envIsolationGuard.ts',
      'continue-on-error: true\n        run: bun run scripts/ci/envIsolationGuard.ts',
    );
    expect(checkCiGateText(envGuardTolerated).problems.join('\n')).toContain('continue-on-error');

    const envGuardMoved = REAL_CI.replace(
      /( *- name: 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败）\n *run: bun run scripts\/ci\/envIsolationGuard\.ts\n)((?:.*\n)*? *- name: 运行后端单元测试\n *run: bun run test:unit\n)/,
      '$2$1',
    );
    const envGuardMovedResult = checkCiGateText(envGuardMoved);
    expect(envGuardMovedResult.ok).toBe(false);
    expect(envGuardMovedResult.problems.join('\n')).toContain('之前');
  });
});
