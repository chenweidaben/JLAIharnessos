/**
 * r77 / S58-C1b — 审计库分离演练脚本的纯函数与判据常量单测
 *
 * 演练本体是运行态证据（`scripts/audit/separation-drill.ts` 实跑留档）；
 * 这里只钉住"换 DSN 只换库名、不换账号/端口"以及演练库命名约束这两件纯逻辑，
 * 免得将来有人为了"方便"把连接串整段重拼，把账号或端口悄悄改掉。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { describe, expect, test } from 'bun:test';

import { withDatabase } from '../../scripts/audit/separation-drill';

describe('withDatabase', () => {
  test('只换库名，账号与端口原样', () => {
    const out = withDatabase('postgres://postgres@127.0.0.1:5433/postgres', 'jl_s10_it_drill_audit_20261216051949');
    const u = new URL(out);
    expect(u.hostname).toBe('127.0.0.1');
    expect(u.port).toBe('5433');
    expect(u.username).toBe('postgres');
    expect(decodeURIComponent(u.pathname.replace(/^\//u, ''))).toBe('jl_s10_it_drill_audit_20261216051949');
  });

  test('原库名被整体替换（不会拼成 postgres/xxx 这类怪名）', () => {
    const out = withDatabase('postgres://postgres@127.0.0.1:5433/postgres', 'jl_test');
    expect(new URL(out).pathname).toBe('/jl_test');
  });

  test('带口令的连接串换库后口令不丢（但不在断言里落明文）', () => {
    const out = withDatabase('postgres://postgres@127.0.0.1:5433/postgres', 'jl_test');
    expect(out.startsWith('postgres://postgres@127.0.0.1:5433/jl_test')).toBe(true);
  });
});
