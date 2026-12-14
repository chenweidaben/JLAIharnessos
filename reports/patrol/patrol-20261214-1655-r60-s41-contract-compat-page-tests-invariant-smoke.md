# r60 巡检简报 · S41（C1 契约向后兼容门禁 + C2 页面级前端测试 + C3 不变量 smoke + C4 门禁交付）

- 巡检时间：2026-12-14 16:55（Asia/Shanghai）
- 仓：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点 HEAD：`f5f84174053dbc21ae3403dc2ed5765ea0198be7`（r59 收口，三端一致）
- 本轮代码笔：`9c576c8f26cf6a658d893f6fb305d1d8911fa268`
- 产品：健澜AI原生医院操作系统OS（杭州健澜科技有限公司）

## 一、本轮四块交付

### C1 契约向后兼容门禁（新增，CI 第 7 条）

| 项 | 落点 | 说明 |
|---|---|---|
| 门禁脚本 | `scripts/ci/healthProfileContractCompat.ts` | 结构化快照 10 surface / 15 枚举 / 19 语义；比对规则 key-removed / order-changed / type-changed / enum-narrowed / semantics-changed / surface-removed；输出 `path: 旧值=… → 新值=…（规则 …）`，任一违规 exit 1 |
| 结构化基线 | `docs/api/health-profile-contract.baseline.json` | 382 行，SHA256 `3015FDE7C10457DB66C35F390B6C3C13CFBA30ED5348905B3965E1CC9B5E03EC`，`--write` 确定性渲染（2 空格缩进 / 键按插入顺序 / 结尾换行） |
| CI 真实 step | `.github/workflows/ci.yml` unit-test 作业 | 插在契约文档同源门禁之后、`bun run test:unit` 之前；不得 continue-on-error / if / `\|\| true` |
| 结构棘轮登记 | `scripts/ci/ciWorkflowPolicy.ts` | `GATE_STEPS` 第 7 条（job=unit-test，mustPrecede=`['bun run test:unit']`） |
| runbook | `docs/ops/health-profile-runbook.md` | 新增「契约基线变更纪律（S41-C1）」节（只许加不许破 / 基线只许随生成器同批提交 / `--write` 后立刻 `--check` / 真降级走 baselineVersion 版本化 / 值班不得消红） |
| 单测 | `tests/unit/healthProfileContractCompat.test.ts` | 10 例：基线自洽 + 口径 + 增键允许 + 删键/重排/改类型/收窄枚举/语义变更违规 + 扩枚举允许 + 删 surface 违规/增 surface 允许 |

**契约兼容反证（真实退出码，逐条）**

| # | 注入 | 期望 | 实测输出 | 退出码 |
|---|---|---|---|---|
| 1 | 基线里多一个 `legacyKey`（模拟新代码删键） | 失败 | `surfaces.profileSnapshot.keys: 旧值=legacyKey → 新值=缺失（规则 key-removed）` + `surfaces.profileSnapshot.order: …（规则 order-changed）`，`FAIL 共 2 条不兼容变更` | **1** |
| 2 | 代码侧 `types.patientRef: string → number` | 失败 | `surfaces.profileSnapshot.types.patientRef: 旧值=string → 新值=number（规则 type-changed）`，`FAIL 共 1 条` | **1** |
| 3 | 代码侧读参数坏请求枚举 `.slice(0,6)` 收窄 | 失败 | `enums.readQueryBadRequestReasons: 旧值=LOOKBACK_DAYS_WITHOUT_ASOF → 新值=缺失（规则 enum-narrowed）`，`FAIL 共 1 条` | **1** |
| 4 | 代码侧 `evidenceBucketsNullWhenEmpty: true → false` | 失败 | `semantics.evidenceBucketsNullWhenEmpty: 旧值=true → 新值=false（规则 semantics-changed）` | **1** |
| 5 | 全部还原 | 通过 | `[contract-compat] PASS 兼容（surfaces=10 enums=15 semantics=19）`；基线 SHA256 还原后与原始一致（`RESTORED_BYTE_IDENTICAL=True`） | **0** |
| 6 | 基线文件缺失 | fail-closed | `[contract-compat] 基线缺失：docs/api/health-profile-contract.baseline.json（首版请用 --write 生成，并与契约生成器同批提交）` | **1** |

### C2 页面级（路由层）前端测试（新增 10 例）

- `web/src/pages/patient-profile/index.tsx`：查询串 `asOf` / `lookbackDays` 本地同口径校验（重复参数 / 无时区 ISO / 未来时刻 / 缺 asOf / 非整数 / 越界 1..3650），非法即渲染固定文案且**不挂载画像面板 → 零请求**；合法时 `asOf` 原样透传（不重算、不改写、不补默认）。
- `web/src/components/healthProfile/HealthProfilePanel.tsx`：仅新增可选 prop `query?` 并透传；无 query 时保持既有单参调用形态。
- `web/src/api/healthProfile.ts`：`loadPatientProfile` 新增可选第三参 `query` 并转发 `getPatientProfile`（既有导出语义不变）。
- 新增 `web/src/pages/patient-profile/__tests__/PatientProfilePage.test.tsx`（10 例）：
  1. 无查询串：仅按 patientRef 读取（与现状字节级一致）
  2. 合法 `asOf`+`lookbackDays`：查询串原样透传到 API 层，不改写、不补默认
  3. 仅给 lookbackDays 缺 asOf：固定文案拦截、零请求
  4. 边界 lookbackDays=3651：越界拦截、零请求
  5. 边界 asOf 日期-only：无时区 → 非法、零请求
  6. 边界重复 asOf：重复裁决拦截、零请求
  7. 缺 `patient_profile:read`：守卫落 403，面板整块不渲染、零请求
  8. 未装配 / 空证据桶（`window=null`、`evidenceBuckets=null`）：不渲染计数块与「0 次」
  9. `nearLimit=true`：常驻「接近单次读取上限」横幅，文案与服务端行数逐字一致
  10. `TRUNCATED` 错误态：固定截断文案上屏，页面文本不回显 `snapshot/diagnoses/medications/labs/followups/demographics/payload`

文案与原因码与 `src/bff/agents/healthProfileReadQuery.ts` 逐字对齐（7 个原因码全同）。

### C3 关键不变量轻量 smoke（新增，CI 第 8 条）

`scripts/ci/healthProfileInvariantSmoke.ts`，`CI=1` 只跑断言不跑计时，8 项：

| # | 不变量 | 实测证据 | 结果 |
|---|---|---|---|
| 1 | 并发峰值不越限 | limit=1 `peakActive=1/1`；limit=2 `peakActive=2/2` | PASS |
| 2 | 排队恒为 0 | `queued=0/0`、`peakQueued=0/0`、`queueCapacity=0` | PASS |
| 3 | 过载拒绝率 0.5 | `rejected=1`、`succeeded=1`、`rejectRate=0.5` | PASS |
| 4 | 熔断 off 零行为 | `calls=6`、`state=disabled`、`transport.breakerOpen=false` | PASS |
| 5 | on + 冷却期增量 0 | `state=open`、冷却期拒绝 5、sourceCalls 增量 0、transportRequests 增量 0（注入时钟未 sleep） | PASS |
| 6 | 半开探测恰 1 | `probesInFlight=1`、第二个被拒 1、`halfOpenSuccess=1`、闭合 true | PASS |
| 7 | 证据桶只记真实码 | `codes={"not-found":2,"OTHER":2}`、`otherCount=2`、零样本桶=null、自由文本未外泄 | PASS |
| 8 | externalRequests=0 | `hosts=127.0.0.1`、`externalRequests=0`、回环读取成功 | PASS |

失败反证：临时把第 3 项判据改为 `rejectRate===0.9` → 仅第 3 行 FAIL + `[invariant-smoke] FAIL`，**exit 1**；还原后 8 项全 PASS，**exit 0**（`CI=1` 复跑同样 exit 0，无计时项）。

### C4 门禁 + 提交 + 三端

见第二、三节。

## 二、门禁实测（本轮全部真实退出码）

| 门禁 | 命令（逐字） | 结果 |
|---|---|---|
| 根 tsc | `node node_modules/typescript/bin/tsc --noEmit` | **0 error**（exit 0） |
| web tsc | `web` 下 `node ..\node_modules\typescript\bin\tsc --noEmit` | **0 error**（exit 0） |
| lint 棘轮 | `node scripts/ci/eslint-gate.mjs` | 基线 1291 error/511 文件；当前 1291/511（exit 0，无劣化） |
| 根单测全量 | `node scripts/ci/run-unit-tests.mjs` | **files=2266/2266 tests=17976 pass=17976 fail=0**，215.3s（文件 +1、用例 +10） |
| 契约文档 | `bun run scripts/ci/gen-health-profile-contract-doc.ts --check` | PASS 366 行；**前 177 行 SHA `256ffe67…3701` 未变** |
| 契约兼容 | `bun run scripts/ci/healthProfileContractCompat.ts --check` | PASS（surfaces=10 enums=15 semantics=19） |
| 错误码矩阵 | `bun run scripts/ci/healthProfileErrorCodeMatrix.ts --check` | PASS（16 + 3 行） |
| 旁路扫描（TS） | `bun run scripts/ci/authz-bypass-scan.ts` | PASS（画像门禁 3/3） |
| 旁路扫描（Py） | `bun run scripts/ci/authz-bypass-scan.ts --only=python` | PASS |
| 标签字面扫描 | `bun run scripts/ci/healthProfileLabelLiteralScan.ts` | PASS，4583 文件 |
| runbook 棘轮 | `bun scripts/ci/healthProfileRunbookPolicy.ts` | PASS（含新节，exit 0）；`tests/unit/healthProfileRunbook.test.ts` 31 pass |
| CI 结构棘轮 | `tests/unit/authzBypassCiStep.test.ts` | 5 pass / 68 expect（8 条 gate + 14 组反证） |
| golden | `bun run eval:golden …` | PASS exit 0 |
| build bench | `bun run scripts/perf/healthProfileBuildBench.ts --assert` | PASS（frozen p50 0.061ms / synthetic p50 7.289ms，基线 s31-v1 3×） |
| 并发 bench | `bun run scripts/perf/healthProfileConcurrencyBench.ts --assert` | PASS（thr 257.99/s @c4、514.08/s @c8，基线 s38-v1） |
| 切换演练 | `bun run scripts/ci/healthProfileSwitchDrill.ts` | 6/6 PASS（`externalRequests=0 restored=memory`） |
| 条数比对夹具 | `bun run scripts/ci/profileAccessLogCountCheck.ts --fixture` | PASS（事件 3 = 期望 3） |
| pytest | `services-python\.venv\Scripts\python.exe -m pytest tests/ -q` | **46 passed** |
| Java 聚合 | `services-java` 下 `mvn -B compile -DskipTests` | **15 模块 BUILD SUCCESS** |
| monolith | `clean compile` + `test-compile`（release=17） | 两次均 BUILD SUCCESS |
| PG anchor-a | `--batch=anchor-a` | **42 pass / 0 fail** |
| PG anchor-b | `--batch=anchor-b` | **6 pass / 0 fail** |
| PG anchor-cd | `--batch=anchor-cd` | **45 pass / 0 fail** |
| PG anchor-e | `--batch=anchor-e` | **4 pass / 0 fail** |
| PG profile-a | 连跑 3 次 | 每次 **4 pass / 0 fail**（9.86s / 8.91s / 9.23s） |
| 页面级 C2 | `vitest run src/pages/patient-profile` | **10 pass / 0 fail**（44.46s） |
| 画像组件四套 | Panel + ReadHealthCard + SourceTransportCard 一次跑，Entry 单独跑 | 3 文件 **37 pass** + 1 文件 **6 pass** = 43 pass / 0 fail |
| AnchorReviewBoard | 单独 `vitest run src/components/medicalQc/__tests__/AnchorReviewBoard.test.tsx` | **27 pass / 0 fail**（242.33s） |

PG 前置：本轮开跑前 5433 为停止态（`pg_isready` 回 `no response`），已 `pg_ctl start -D C:\postgres\data2 -l startup-r60.log -w` 拉起，`pg_isready` 回 `accepting connections` 后才跑批次；日志 `C:\postgres\data2\startup-r60.log`。

## 三、提交与三端 SHA（逐字实测）

| 项 | SHA |
|---|---|
| 起点 HEAD（r59 收口） | `f5f84174053dbc21ae3403dc2ed5765ea0198be7` |
| 本轮代码笔（C1/C2/C3 全部产物） | `9c576c8f26cf6a658d893f6fb305d1d8911fa268` |
| origin（GitCode `weixin_46642356/JLMEDAIOS`） | `9c576c8f26cf6a658d893f6fb305d1d8911fa268` |
| mirror（GitHub `chenweidaben/JLAIharnessos`） | `9c576c8f26cf6a658d893f6fb305d1d8911fa268` |

实测回显（`git rev-parse HEAD` + `git ls-remote <remote> refs/heads/consult-agent-m86`，代码笔推送后即时取值）：

```
9c576c8f26cf6a658d893f6fb305d1d8911fa268
origin=9c576c8f26cf6a658d893f6fb305d1d8911fa268
mirror=9c576c8f26cf6a658d893f6fb305d1d8911fa268
```

推送为 fast-forward（`f5f84174..9c576c8f consult-agent-m86 -> consult-agent-m86`，两远端各一行），未强推、未 amend。
本简报笔提交后三端 SHA 以最终复核段（文末「八、简报笔复核」）为准。

## 四、开关默认与边界（本轮零改动）

| 开关 | 本轮值 |
|---|---|
| `HEALTH_PROFILE_SOURCE` | `memory` |
| `MEDMUSE_FHIR_MAPPING` | `off` |
| `MEDMUSE_PROFILE_ACCESS_LOG` | `off` |
| `PROFILE_READ_BREAKER` | `off` |
| 读路径并发（默认/硬上限/队列） | 2 / 8 / 0 |
| FHIR `configured` | `false` |

- 院内主库 `jlmedaios`：零读写、不建表、不写 `audit.*`；集成只打 `jl_s10_it`（127.0.0.1:5433）。
- 测试全程仅 loopback，零真实出网（smoke 与演练均断言 `externalRequests=0`）。
- 12 键快照 / 9 键信封 / `/transport` 9 键 / `profile-a` golden / 契约文档前 177 行哈希 / §10 冻结内容：一字未动。

## 五、未执行与阻塞（如实标注）

- `java-monolith-it` 与 monolith `mvn -B test`：**未跑**，JDK21 未安装（环境阻塞），不计为通过。
- 本轮未放宽任何阈值、基线、用例；lint 无劣化；未改任何开关默认值；未向院内发通知。

## 六、待用户拍板（沿用上轮清单，本轮无新增）

`lookbackDays` 灰度取值与是否改路由默认行为；证据码/分桶是否上值班页常显；分页多 next 是否取首个；熔断阈值/冷却取值与开启时点；`PROFILE_READ_MAX_CONCURRENCY` 灰度取值；数据源接入方式（FHIR 网关 vs 直连只读库）与网关选型；`MEDMUSE_FHIR_MAPPING` / `MEDMUSE_PROFILE_ACCESS_LOG` 开启时点；JDK21 安装；审计链 seq1647 备份授权；GitCode token 轮换；`.env` 的 `DATABASE_URL` 是否改 `jl_s10_it`；漂移 DDL（256/339/349/350/369）选型 A/B/C；`MultiTenantService` 立项；4 条 Lombok `callSuper` 警告；`authz-bypass-scan` 的 `.ts` 命名偏差；web TS6 试点；`role_permissions` 全量镜像语义；medical-qc 契约与权限口径；限流选项 B；`formatMoney` 抽共享；Switch 文案 UX；Linux 性能基线是否重采；闸的 busy/rejected 是否新增 HTTP 可见面；`birthDate` 是否直出；标签 slug 分隔符统一；「患者详情页→画像页」入口参数来源。

## 七、下一轮建议（S42 候选）

1. 契约兼容门禁的**反向守护**：把「基线随生成器同批提交」做成机检（基线 mtime/提交内同现 `gen-health-profile-contract-doc.ts` 产物）。
2. 不变量 smoke 扩到 `lookbackDays` 窗口边界（asOf 恰好 3650 天 / 3651 天、跨月跨闰）与 `readQuery` 回显一致性。
3. 页面级测试补「路由参数改名/深链刷新」与「查询串与手动录入 patientRef 冲突」两个用例。
4. 值班页证据桶 `OTHER` 占比超阈值时的只读提示（不改开关默认）。

## 八、简报笔复核

- 简报笔（第二笔）：`d310f1d31fe2077d736509e177b67c0aeda1bc9d`
- 推送：`9c576c8f..d310f1d3 consult-agent-m86 -> consult-agent-m86`（origin 与 mirror 各一行，fast-forward）
- 三端复核实测（`git rev-parse HEAD` = `git ls-remote origin` = `git ls-remote mirror`）：
  `d310f1d31fe2077d736509e177b67c0aeda1bc9d` × 3
- 本节为简报笔推送后补记（补记本身不改动任何代码/基线/文档口径），此后任何一笔提交的三端一致性以对应巡检回执为准。