
<!-- gate-summary:begin -->
摘要：`reports/gate-runs/gate-all-20261227-0613.json`｜HEAD `5b57140d`｜branch `consult-agent-m86`｜dirty=false｜partial=false｜steps=34｜pass=31｜fail=1｜blocked=2｜skipped=0｜总耗时=874.8s｜区间=5b57140d59109468fe2859fb4d5aaa5e30bfa42f..5b57140d59109468fe2859fb4d5aaa5e30bfa42f｜开始于 2026-12-27T06:13:30.255Z
步数口径：计划=35（含自指 1）｜入表=34｜门禁=17条｜计划内阻塞=2｜恒等式：计划−自指=入表（35−1=34）

| id | 步骤 | 结果 | exit | 耗时(ms) |
| --- | --- | --- | --- | --- |
| typecheck-root | 根 tsc --noEmit | PASS | 0 | 53062 |
| typecheck-web | web tsc --noEmit | PASS | 0 | 85163 |
| gate-1 | 权限旁路扫描（authz 单一出口棘轮） | PASS | 0 | 13756 |
| gate-2 | 画像契约文档同源门禁（生成器 --check，漂移即失败） | PASS | 0 | 469 |
| gate-3 | 测试库预检（对象存在性 + 迁移文件一致性，只读） | PASS | 0 | 698 |
| gate-4 | 权限旁路扫描（Python 侧，与 TS 同源策略） | PASS | 0 | 12699 |
| gate-5 | 数据源切换演练（loopback mock，6 项 PASS 表，任一项 FAIL 即失败） | PASS | 0 | 449 |
| gate-6 | 画像事件条数比对固定夹具（进程内，不连库） | PASS | 0 | 433 |
| gate-7 | 画像契约向后兼容门禁（基线只许加不许破，违者列出路径与新旧值） | PASS | 0 | 434 |
| gate-8 | 画像关键不变量轻量 smoke（14 项断言表，含窗口边界与合成源全链路，任一项 FAIL 即失败） | PASS | 0 | 629 |
| gate-9 | 画像契约产物随生成器同批（提交图机检，缺生成器即失败） | PASS | 0 | 2188 |
| gate-10 | 画像敏感字面扫描（六类禁止字面 + 分类白名单棘轮，违规即失败） | PASS | 0 | 497 |
| gate-11 | 画像切换闸决策层（6 项计划 + 11 场景表，缺证据即失败） | PASS | 0 | 513 |
| gate-12 | 画像切换闸执行器（15 场景表 + fail-closed 零装配不变式） | PASS | 0 | 453 |
| gate-13 | PHI 权限面单一来源审计（端点门禁唯一 + 表↔源码对齐 + 角色映射零 PHI 码） | PASS | 0 | 9274 |
| gate-14 | 环境隔离前置断言（生效 DATABASE_URL 不得指向院内主库，命中即整条流水线失败） | PASS | 0 | 398 |
| gate-15 | PG 客户端身份前置断言（命令缺 -U 或连接串无 userinfo 即失败） | PASS | 0 | 3970 |
| gate-16 | 审计链完整性门禁（基线守卫 + 哈希口径棘轮 + 跨进程连续性判据，库不可用记 blocked:env） | PASS | 0 | 3954 |
| gate-17 | 历史 API 前缀字面量门禁（web/src 零直连 /api/v1，自检 + 扫面下限 + 候选即失败） | PASS | 0 | 11907 |
| profile-fuzz-evidence | 画像 Fuzz 证据门禁（r81 证据自洽 + 零出网零库连 + HEAD 归属，篡改即判红） | PASS | 0 | 4130 |
| lint-baseline | lint 基线（1291 error / 511 文件，只许持平或下降） | PASS | 0 | 238040 |
| unit-full | 根全量单测（run-unit-tests.mjs） | PASS | 0 | 213942 |
| web-vitest-profile | 前端画像域定向测试（页面级 + 组件级） | PASS | 0 | 101422 |
| pytest | Python 单测（services-python；解释器不可用记 blocked:env，不算测试失败） | PASS | 0 | 12147 |
| mvn-compile | Java 编译（services-java，15 模块，JDK17） | PASS | 0 | 20548 |
| monolith-compile | monolith clean compile（JDK17） | PASS | 0 | 45403 |
| monolith-test-compile | monolith test-compile（JDK17） | PASS | 0 | 24844 |
| contract-freeze | 契约冻结（366 行 + 前 177 行指纹 + 基线文件未改） | PASS | 0 | 911 |
| bench-build | 构建性能断言（3× 基线） | PASS | 0 | 498 |
| bench-concurrency | 并发性能断言（8 配置，3× 基线） | PASS | 0 | 2133 |
| golden | golden 评测门禁（P0 阻断） | PASS | 0 | 495 |
| java-monolith-it | java-monolith-it（集成批次） | blocked:env（本机无 JDK21（monolith 集成批次要求 JDK21 运行时），本轮不跑，不得写成通过） | — | 0 |
| monolith-mvn-test | monolith mvn -B test | blocked:env（同上：无 JDK21） | — | 0 |
| pg-integration | PG 集成批次（anchor-b，真实测试库） | FAIL | 1 | 9390 |

整体：FAIL｜红：pg-integration｜阻塞（未跑）：java-monolith-it、monolith-mvn-test
<!-- gate-summary:end -->
