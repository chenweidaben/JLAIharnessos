
<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261215-2146.json`｜HEAD `4168e61a`｜branch `consult-agent-m86`｜dirty=true｜partial=false｜steps=30｜pass=17｜fail=1｜blocked=3｜skipped=9｜总耗时=437.7s｜区间=4168e61a6746570fade629d63db94742c232f501..4168e61a6746570fade629d63db94742c232f501｜开始于 2026-12-15T21:46:10.158Z

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 34544 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 63800 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 12692 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 498 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 685 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 10643 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 437 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 479 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 433 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 558 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 1334 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 499 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 391 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 397 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 8017 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 666 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 130431 |
| unit-full | 根全量单测（run-unit-tests.mjs） | FAIL | 1 | 171191 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | skipped（调试过滤） | — | 0 |
| pytest | Python 单测（services-python） | skipped（调试过滤） | — | 0 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | skipped（调试过滤） | — | 0 |
| monolith-compile | monolith clean compile（JDK17） | skipped（调试过滤） | — | 0 |
| monolith-test-compile | monolith test-compile（JDK17） | skipped（调试过滤） | — | 0 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | skipped（调试过滤） | — | 0 |
| bench-build | 构建性能断言（3× 基线） | skipped（调试过滤） | — | 0 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | skipped（调试过滤） | — | 0 |
| golden | golden 评测门禁（P0 阻断） | skipped（调试过滤） | — | 0 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成三批（anchor-a/b/profile） | blocked:env（Smart App Control 拦 C:/postgres/pgsql/lib/plpgsql.dll，本机不可解；最多一次取证复跑，不盲跑） | — | 0 |

整体：FAIL｜红：unit-full｜阻塞（未跑）：java-monolith-it、monolith-mvn-test、pg-integration
<!-- gate-summary:end -->
