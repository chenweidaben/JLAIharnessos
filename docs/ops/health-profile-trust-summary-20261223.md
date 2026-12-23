# 健康画像平台产品推进：来源可信度与覆盖度（r81/S62 第 7 批 P2）

> **一句话**：前六批主体是门禁/取证/成本，产品面停在"能打开三页"；本批把**字段级来源可信度**从纯函数与前端只读展示，推到**运行态端点 + 可自动化验收判据**，并给出后续 4 个候选功能与契约影响。

## 1. 候选功能清单（对齐「健澜AI原生医院操作系统OS」画像能力面）

| # | 候选 | 用户价值 | 前后端与数据面 | 契约变更 | 可自动化验收判据 | 本批处置 |
| --- | --- | --- | --- | --- | --- | --- |
| A | **来源可信度与覆盖度汇总** | 医生/质控一眼回答两问：「这一维到底有没有数据」「这个字段是谁给的、可不可信」；把 S43 的 provenance 从"只在前端展示 evidence-bucket 行"升级为服务端统一判定 | BFF 纯函数 `healthProfileTrustSummary.ts` + 只读端点 `GET /api/v1/patient-profile/provenance-summary`；数据面复用既有读源/并发闸/熔断/权限码，零新数据源 | **追加只读端点**；主读路径 12 键快照 / 9 键信封**一字不动**；不生成契约文档新章节 | ① 档位只由规则给出（confirmed/partial/unattributed/degraded 四档判定表单测）；② 计数自洽 `attributed + unattributed = present`；③ 报文不含患者标识与字段取值；④ 真 BFF + 真 HTTP 五用例（200/401/403/400×2）+ `--negate` 反证必须红 | **已交付**（见 §2） |
| B | 前端「来源可信度」卡片 | 把 A 的判定直接上屏，替代目前只能显示"缺失原因"的只读适配 | web：`patient-profile` 页新增卡片，消费 A 的端点响应；需新增 API client 方法与组件测试 | 前端内部契约（不触 BFF 信封） | 页面级测试断言「档位文案 + 维度来源 chips + 缺失维度不出值」；真浏览器三态（有数据/部分缺失/读取失败） | 下一批（A 已把服务端判据固定，前端只剩展示） |
| C | 画像时间轴 / 趋势 | 慢病患者的指标走势、随访节奏与用药变更串成一条可追溯线 | BFF 聚合器 + 新端点（`asOf` 窗口切片）+ 前端图表 | 新增端点与时间窗参数；快照结构不变 | 同输入同窗口输出确定（快照对拍）；空窗不补零；跨窗口 `asOf` 边界单测 | 候选（需先定「窗口粒度」产品口径） |
| D | 跨源一致性核对 | 多源（HIS/EMR/LIS/患者自报）同字段冲突可解释，避免"两个系统两个值" | 需**多源合并层**：同一字段多来源取值 + 冲突判定表 + 决策优先级 | 新增冲突码（`PROFILE_MISSING_CODES` 已有 `CONFLICTING_VALUES`，需扩为可带回多值） | 冲突用例必须能回到具体两条来源；不冲突时**不产出**一致性指标（禁止伪造 100%） | 候选（**当前读路径是单源**，没有合并层就没有冲突可判；硬造"一致性=100%"等于伪造证据） |
| E | 临床可解释性标注 | 风险分层/异常指标给出"依据链"（哪些条目、哪条规则、哪个版本） | BFF 标签 registry 版本 + 依据条目反查端点 | 新增只读端点；标签契约版本号透传 | 每条结论必须能指回 registry 版本与依据条目 id；无依据时不出结论 | 候选（依赖 C/D 的数据面） |

## 2. A 项本批交付（已验收）

### 2.1 判定规则（纯函数，`src/bff/agents/healthProfileTrustSummary.ts`）

- **presence**：以构建期 `snapshot.completeness[dim] !== 'absent'` 与「确有代表条目」两条件合取。
  这条是实测改出来的：只用"对象是否非空"判定时，空 Bundle 的 `risk` 空壳会被算成有数据（空画像多算一维），
  现在空画像如实给出 `present=0 / absent=6`。
- **fields 账本**：`present` = 代表条目上**实际存在**的字段数（`undefined/null/空串/空数组`不算）；
  `attributed` = 其中能归因到具体来源的字段数；`unattributed = present - attributed`。
  这条同样是实测改出来的：若把"契约声明但缺席"的字段也算作未归因，`confirmed` 永远不可达——那等于伪造一个不可达档位。
- **档位优先级**：`degraded`（读取降级）> `unattributed`（没有任何可归因字段）> `partial`（有缺失维或有未归因字段）> `confirmed`。
  每条档位都带稳定原因码（`ALL_FIELDS_ATTRIBUTED` / `DIMENSION_MISSING` / `FIELDS_UNATTRIBUTED` / `EVIDENCE_READ_DEGRADED` / `NO_FIELDS` / `PROVENANCE_TRUNCATED`）。
- **顺序确定**：维度按 `PROFILE_DIMENSIONS` 声明序，来源按 `PROVENANCE_SOURCES` 声明序。
- **零 PHI**：报文只含维度名、计数、来源类别、版本号与 `asOf`；不含 patientRef、姓名、任何字段取值。

### 2.2 端点（`GET /api/v1/patient-profile/provenance-summary?patientRef=<ref>`）

- 与主读路径**同一套**权限码（`patient_profile:read`）、PHI 收窄闸、并发闸、熔断器、失败分类；
  患者引用走 query，因此可以注册在 `:patientRef` 之前而不争路径段。
- 入参在触碰数据源之前校验：`patientRef` 字符集/长度、`asOf`（含未来时点拒绝）、`lookbackDays`。
- 读失败**不**编造"降级汇总"：按既有失败语义（503/500）返回，不返回一份没有快照支撑的字段统计。

### 2.3 验收证据（全部实跑）

| 证据 | 读数 | 位置 |
| --- | --- | --- |
| 纯函数 + 路由单测 | 13 pass / 0 fail（含四档判定表、空画像、enforce 映射、无 PHI、401/403/400×2/200） | `tests/unit/healthProfileTrustSummary.test.ts` |
| 运行态 E2E（真 BFF 子进程 + loopback mock FHIR 网关 + 真 HTTP） | 5 用例全 PASS；BFF 进 `/health` 就绪后真打 socket | `scripts/ci/profileTrustSummaryE2E.ts` → `reports/ci/profile-trust-summary-e2e-20261223.json` |
| 反证（判据不许恒过） | `--negate=trust-summary-200` 反转后退出码非零、断言逐条转红 | `reports/ci/profile-trust-summary-e2e-negate-20261223.json` |
| 契约不越界 | 12 键快照 / 9 键信封仍是唯一口径，主读路径不出现 `snapshot.summary` | 同上单测第 2 组 |

运行态实测的画像：mock FHIR 六资源（Patient / Condition / MedicationRequest / Observation / Encounter / RiskAssessment）→
`present=6/6`、`presentFields=23`、`attributed=22`、`unattributed=1` → 档位 `partial`。
**这 1 个未归因字段是如实结果**（RiskAssessment 的概率类字段不在当前映射层与 registry 的字段集内），
不是缺陷掩盖：要不要为它开归因口径属产品决策，已列入候选 E 的依据链设计。

## 3. 与既有契约的关系（为什么必须独立端点）

- 主读路径响应体被 r79 冻结（12 键快照 + 9 键信封 + `read` / `lookback` 追加段），任何新键都会同时打破契约文档指纹与前端契约漂移机检；
- `docs/api/health-profile-contract.generated.md` 由生成器产出并有逐字棘轮，本批**不**改生成器、不加章节，
  以免把一次产品增量变成契约面重建；
- 前端 `profileEvidenceProvenanceView.ts` 目前只敢展示 `evidence-bucket`（缺失原因）行，理由写在它的头注释里：
  "前端无法仅凭快照证明某字段走了哪条映射" —— A 项正是把这条判定权收回服务端，前端随后只做展示。

## 4. 未闭环

- **B（前端卡片）未开工**：本批只到服务端判据与运行态证据，页面接入留下一批。
- **D（跨源一致性）不可做**：读路径是单源（内存 / 只读测试库 / FHIR 网关三选一），没有多源合并层，冲突无从判定。
- **C/E 需产品口径**（时间窗粒度、依据链条目暴露范围）→ 进候选，不擅自定。
- **PHI 面**：`patientRef` 只用于读数据、不进响应；若后续把本端点接入访问审计的患者维度事件，需按既有 `profileAccessLog` 口径另批评估。
