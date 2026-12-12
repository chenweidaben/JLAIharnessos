/**
 * 健澜AI原生医院操作系统OS - 集成测试入口守卫（side-effect 模块）
 *
 * 任何集成用例首行 `import './_entry';` 即触发：
 *  - 校验显式测试库连接串（缺失 / 被 .env 静默接管 / 指向院内主库 → import 阶段抛错）；
 *  - 校验通过后把连接串统一写回 `process.env.DATABASE_URL`。
 *
 * 说明：刻意不做「无库就 skip」，skip 会把误连主库变成看不见的绿灯。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { requireTestDatabase } from './_guard';

requireTestDatabase();

export const INTEGRATION_TEST_DB_GUARD = 'armed' as const;
