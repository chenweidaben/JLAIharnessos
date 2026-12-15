/**
 * 健澜科技数智医院智能体 - 测试环境预加载（bunfig.toml [test].preload）
 *
 * 职责：保证单元/场景/性能测试的确定性与进程级隔离。
 *
 * 背景：tests/unit、tests/integration/scenario*、tests/performance 下的用例
 * 基于内置只读演示主数据（mockData / drugCatalog 中的 P2026090001 等编号）
 * 编写，属于"不依赖外部数据库状态"的确定性测试。若继承开发机 .env 的
 * DEMO_MODE=0 与 DATABASE_URL，它们会误打真实库，既因编号体系不同而失败，
 * 也违反单元测试隔离原则。真实持久化的覆盖由
 * tests/integration/real-persistence.test.ts 直接连接数据库完成（该文件
 * 不经过 DEMO_MODE 分支，DATABASE_URL 可用时跑真实 CRUD，不可用时自动跳过）。
 *
 * 因此这里默认把测试进程切到演示模式；如确需让全量用例尝试真实模式
 * （仅限具备对应种子数据的环境），可设置 TEST_REAL=1 关闭本默认行为。
 *
 * Copyright (c) 2026 杭州健澜科技有限公司
 */

import { afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeDbForTest } from '../../src/db/pool.js';

const REAL_MODE = process.env.TEST_REAL === '1';

if (!REAL_MODE) {
  process.env.DEMO_MODE = '1';
}

// 真库隔离（r66 gate:all 三次红盘的真正根因，取证见 _exp_launch_out.txt 系列）。
//
// 机制：`bun` 会自动载入仓库 `.env`（其中含 `DATABASE_URL` 与 `NODE_ENV`），而
// gate:all 编排器由 bun 启动、子步骤继承它的进程环境 → 单测进程里
// `DATABASE_URL` 存在时 `getAuditStore()` 按 auditEventStore.ts:310 选 PgAuditStore，
// 于是单测读到的是**真实库里的历史审计行**（实测 total=3603），
// 「GET 请求不记录 → total=0」「verify-chain 全绿」这类断言必然红。
// 同一批文件用 `node scripts/ci/run-unit-tests.mjs` 直接跑（不经 bun、不载 .env）则全绿，
// 这就是「同代码同文件、只在编排器下红」的唯一解释。
//
// 处理：非 REAL 模式下把审计后端显式降级到内存（auditEventStore.ts:308 认定的
// 显式降级唯一入口 `AUDIT_STORE=memory`），并摘掉 `DATABASE_URL`，
// 让单测不可能连真库（也避免测试写坏真实数据）。REAL 模式（TEST_REAL=1）不受影响。
if (!REAL_MODE) {
  process.env.AUDIT_STORE = 'memory';
  delete process.env.DATABASE_URL;
}

// 可写状态目录的进程级隔离（S47-C2 反证暴露的既有缺陷的根治）。
//
// 背景：`FileWormStore` 缺省目录是仓库内的 `logs/worm-store`，审计降级落盘缺省是
// `logs/`（见 src/bff/aggregators/wormStore.ts:144 与 auditEventStore.ts:72）。
// 单元测试若沿用这两个缺省值，就成了「跨批次、跨文件的共享可变目录」：
//  - 该目录里长期堆积历史段与 `_key-ops-*.jsonl`（每次运行都在写），
//  - 于是「首段 prevSegmentHash = GENESIS」「keys/purge refs===2」「verify-chain 全绿」
//    这类断言会随目录内容与 mtime 精度漂移，r66 实测在 gate:all 编排下 3 个批次
//    共 50 例红、单跑同一批次却全绿（同一份代码、同一批文件，只差执行时序）。
//
// 处理方式与 DEMO_MODE 同理：只在**测试进程**里把缺省目录改到本进程私有的临时目录，
// 不动生产缺省（生产仍落 `logs/`）、不动任何用例断言、不放宽任何阈值；
// 用例自身显式指定 dir 时（mkdtemp / 随机子目录）不受影响。
if (!process.env.WORM_STORE_DIR) {
  process.env.WORM_STORE_DIR = mkdtempSync(join(tmpdir(), 'jl-test-worm-'));
}
if (!process.env.AUDIT_FALLBACK_DIR) {
  process.env.AUDIT_FALLBACK_DIR = mkdtempSync(join(tmpdir(), 'jl-test-audit-'));
}
const TEST_WORM_DIR = process.env.WORM_STORE_DIR;
const TEST_AUDIT_DIR = process.env.AUDIT_FALLBACK_DIR;

// 全局用例进入前兜底复位演示模式。
//
// 背景：bun 1.2.0 在单进程内顺序执行多个测试文件，进程级 `process.env` 跨文件共享。
// 个别用例在校验非演示 / 生产分支时会临时把 DEMO_MODE 置为 '0' 或删除；其文件内
// afterEach/afterAll 还原钩子在并发 / 异常时序下可能未彻底生效，残留的非演示取值会
// 污染后续只读演示用例（如药品 / 知识检索工具误判非演示模式，走进未接 unsafe 的测试态
// 仓储路径，抛 `db.unsafe is not a function`）。
//
// 本钩子是测试基础设施层的隔离兜底：每个用例进入前，若未显式要求真实模式，先把
// DEMO_MODE 复位为演示模式。用例自身 beforeEach / it 体内的显式赋值在本钩子之后执行，
// 不会被覆盖；也不在受害消费方硬编码 env 去掩盖污染源。
beforeEach(() => {
  if (!REAL_MODE) {
    process.env.DEMO_MODE = '1';
  }
});

// 进程级连接池兜底（测试基础设施层，不改动生产池上限/重连策略）：
//
// 背景：bun test 在单进程内顺序执行多个测试文件，主池为模块级单例，跨文件
// 复用。逐文件 afterAll 关池是约定而非强制；若某文件漏关，残留连接会留在池内，
// 进程退出时可能形成句柄泄漏或进程悬挂。实证 bun 1.2.0 中，在 preload 模块
// 注册的 afterAll 钩子在整轮测试结束后全局执行一次（非每文件一次），适合作为
// 最后一道安全网。
//
// closeDbForTest 在 _sql 为 null 时直接返回：纯 mock/unit 进程从未 getDb()，
// 不建池、无副作用；真实模式进程在所有文件收尾后优雅关闭主池。afterEach 级别
// 统一回收不可行（M48-A：bun 1.2 Windows afterEach 阶段主池读循环不 pump，
// 池上查询会永久挂起），故兜底只挂进程末尾 afterAll，不介入用例之间。
afterAll(async () => {
  await closeDbForTest();
  // 清理本进程的临时状态目录（best-effort：Windows 上文件可能仍被占用，失败不影响结论）
  for (const dir of [TEST_WORM_DIR, TEST_AUDIT_DIR]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  }
});
