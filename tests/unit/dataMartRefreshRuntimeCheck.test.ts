/**
 * 健澜科技数智医院智能体
 * Copyright (c) 2026 杭州健澜科技有限公司. All Rights Reserved.
 *
 * 可复跑性守卫：scripts/ci/dataMartRefreshRuntimeCheck.ts 不是一次性取证脚本。
 * 本用例在进程内复跑其核心流程（127.0.0.1 自模拟 BFF + 真实 HTTP 到统一层
 * `@/api/client`），锁定：
 *  - 可执行断言全部 PASS，退出码 0；
 *  - 鉴权 / CSRF 双提交 / 方法 / 路径 / Content-Type / 回写 rowCount 逐条在列；
 *  - antd 渲染态的 UI 更新步如实标记 NOT_EXECUTED 并登记降级原因与覆盖测试；
 *  - 隔离口径：不连院内库、不连真实 BFF 生产端口。
 *
 * 注意：本用例不经 bun:test 之外的环境；loopback 端口为临时分配，无外部依赖。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { runRuntimeCheck } from '../../scripts/ci/dataMartRefreshRuntimeCheck';

describe('dataMartRefreshRuntimeCheck 运行态验收脚本可复跑', () => {
  it('复跑：loopback 真实 HTTP，可执行断言全 PASS，UI 更新步如实 NOT_EXECUTED', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'jl-datamart-runtime-'));
    const report = await runRuntimeCheck({
      reportPath: join(tmp, 'datamart-refresh-runtime.json'),
      writeReport: true,
    });

    expect(report.exitCode).toBe(0);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.passed).toBeGreaterThanOrEqual(8);

    const requiredPass = [
      'seed_readback_auth',
      'seed_readback_csrf',
      'list_old_rowcount',
      'refresh_method_post',
      'refresh_path_correct',
      'refresh_authorization_bearer',
      'refresh_csrf_double_submit',
      'refresh_content_type_json',
      'refresh_response_rowcount_updated',
      'source_import_unified_client',
      'source_refresh_call_path',
      'source_write_back_row',
      'source_no_raw_fetch',
    ];
    for (const id of requiredPass) {
      expect(report.assertions.find((a) => a.id === id)?.status).toBe('PASS');
    }

    const ui = report.assertions.find((a) => a.id === 'ui_rowcount_update');
    expect(ui?.status).toBe('NOT_EXECUTED');
    expect(ui?.actual).toBe('NOT_EXECUTED');
    expect(report.degradations.some((d) => d.id === 'ui_rowcount_update')).toBe(true);
    expect(report.degradations[0].coveredBy).toContain('refreshRuntime.test.tsx');

    expect(report.isolation.connectedHospitalDb).toBe(false);
    expect(report.isolation.connectedRealBffProd).toBe(false);

    // 汇总与逐条断言一致（防止 summary 与明细脱节）
    expect(report.summary.total).toBe(report.assertions.length);
    expect(report.summary.notExecuted).toBe(1);
  });
});
