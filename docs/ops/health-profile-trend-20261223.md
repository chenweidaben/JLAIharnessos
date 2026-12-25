# 健康画像平台产品推进：来源可信度趋势 / 时间轴（r81/S62 第 8 批 P2-B）

> **一句话**：在「一页式可信度汇总」（`/provenance-summary`）之上，把同一患者沿时间轴切成多个
> 窗口，逐窗口回答「这一段有没有数据」「字段归因到什么程度」，供医生 / 质控观察慢病指标走势、
> 随访节奏与用药变更的可追溯线。本批交付**只读端点 + 纯函数判定复用 + 接口级 E2E 证据**，
> 主读路径契约一字未动。

## 1. 用户价值

- **医生 / 值班**：不用翻历次就诊记录，即可看到某患者近若干段窗口的画像覆盖走势——哪些维度
  一直有数据、哪几段缺记录、哪段读取失败，避免把「没查到」误判成「没有病」。
- **质控**：逐窗口的字段归因计数可核对来源可信度；空窗与降级窗在报文里有明确状态，不被当成
  0 混入趋势统计。
- **产品面定位**：这是候选功能 C（画像时间轴 / 趋势）的服务端判据落地；前端图表接入留待下一批。

## 2. 端点契约（追加只读面）

- **路径**：`GET /api/v1/patient-profile/provenance-trend`
- **查询参数**（`patientRef` 走 query，可注册在 `:patientRef` 之前而不争路径段）：

  | 参数 | 口径 | 硬上限 |
  | --- | --- | --- |
  | `patientRef` | 字母数字与 `. _ : -`，长度 1-64 | — |
  | `asOf` | 带时区 ISO-8601 时刻；不得晚于当前时刻（回溯不允许穿越未来） | — |
  | `windows` | 十进制整数，**必须显式给出** | 1..6 |
  | `stepDays` | 十进制整数，**必须显式给出** | 1..90 |

- **窗口计划**：以 `asOf` 为终点向过去取 `windows` 个窗口，每窗口长 `stepDays` 天；窗口由近及远
  排序（index 0 = 最近窗口）。
- **判定复用**：每个窗口的 presence / 归因计数 / 档位都由既有 `buildTrustSummary` 给出，趋势模块
  只做「窗口计划 + 汇总 → 趋势视图」投影，**不另立一套可信度判定**。
- **三态口径**（如实记账，不补零、不伪造）：
  - `present`：窗口内有数据；账本（覆盖度 / 字段归因）原样带出；
  - `absent`：窗口内无数据；如实记 `present=0`，**不凭空补字段零趋势**；
  - `degraded`：该窗口读取失败；账本与档位置 `null`，带上游六类原因码——**失败不是 0，更不是 absent**。
- **读取串行**：窗口逐窗串行读取，避免并发闸被同一次趋势请求占满；单窗失败只标 `degraded`，
  不拖垮整页。
- **零 PHI**：响应只含窗口时点、状态、计数、档位与原因码；**不含** patientRef、姓名、任何字段取值。
- **鉴权**：复用 `patient_profile:read` 单一权限码与 PHI 收窄闸，不新立码；与主读路径共用同一套
  并发闸、熔断器与失败分类。

### 2.1 响应结构（关键字段）

```
data: {
  source: string,
  realDataSourceConnected: boolean,
  trend: {
    version: 'v1',
    asOf: string,
    windows: number,
    stepDays: number,
    series: [
      {
        windowIndex: number,
        startAt: string,
        endAt: string,
        status: 'present' | 'absent' | 'degraded',
        coverage: { present, absent, total } | null,
        fields: { declared, present, attributed, unattributed } | null,
        trustLevel: string | null,
        reasonCodes: string[],
        degradedReason: string | null,
      },
      ...
    ],
  },
}
```

## 3. 契约变更（为什么必须独立端点）

- **主读路径一字不动**：12 键快照 / 9 键信封 / `read` / `lookback` 追加段保持既有口径；趋势挂在
  独立只读端点上，属追加面。
- **不新增契约文档章节**：`docs/api/health-profile-contract.generated.md` 的冻结指纹与前 177 行
  口径本批未动；本端点不进该生成文档。
- **权限面登记**：新端点已在 `docs/security/phi-permission-endpoints.md` 映射表登记一行
  （`patient_profile:read`，门禁处数 1）；漏登记会被第 13 条 PHI 权限面审计判红。

## 4. 验收判据与实跑读数

### 4.1 定向单测（`bun test`，实跑全绿）

| 测试文件 | 用例数 | 结果 |
| --- | --- | --- |
| `tests/unit/healthProfileTrend.test.ts` | 18 pass / 0 fail | 窗口计划时点、入参校验、三态投影、账本自洽、无 PHI、401/403/400×4/200 |
| `tests/unit/healthProfileEndpointAuthz.test.ts` | 41 pass / 0 fail | 端点清单棘轮加项后全绿（7 → 8 端点，断言由清单派生，未硬编码数） |
| `tests/unit/healthProfileTrustSummary.test.ts` | 13 pass / 0 fail | 既有汇总端点回归未受影响 |

### 4.2 接口级 E2E（真 BFF 子进程 + loopback mock FHIR 网关 + 真 HTTP）

脚本：`scripts/ci/profileTrendE2E.ts`；证据：`reports/ci/profile-trend-e2e-20261223.json`，
`ok=true`，6 用例全 PASS，mock `$everything` 命中 7 次（3 + 2 + 2 串行窗读）。

| 用例 | 身份 | 期望状态 | 实测读数 |
| --- | --- | --- | --- |
| `trend-200-multi-window` | 持码医生 | 200 | 3 窗全 `present`；`coverage 6/6`；`fields present=23 / attributed=22 / unattributed=1` |
| `trend-absent-200` | 持码医生 | 200 | 2 窗全 `absent`；`coverage.present=0`、`fields.present=0`（不补零） |
| `trend-unauthenticated-401` | 无令牌 | 401 | 无趋势数据 |
| `trend-admin-no-code-403` | admin 缺码 | 403 | 无趋势数据（admin 直通不发生） |
| `trend-degraded-200` | 持码医生 | 200 | 2 窗全 `degraded`；账本 `null`；`degradedReason=CONNECTION`（读取失败不当成 0） |
| `trend-bad-windows-400` | 持码医生 | 400 | `windows=99` 越界，入参在触碰数据源前被拒 |

### 4.3 反证（判据不许恒过）

`--negate=trend-200-multi-window` 反转后：退出码 **1**，该用例 9 条断言逐条转红；
证据：`reports/ci/profile-trend-e2e-negate-20261223.json`（`ok=false`，1 例失败）。

### 4.4 契约不越界

单测断言 12 键快照 / 9 键信封仍是唯一口径，路由源码不出现 `snapshot.trend`；PHI 权限面审计
8 端点 ↔ 映射表 8 行双向对齐，退出码 0。

## 5. 为什么本批不做「跨源一致性」

当前读路径是**单源读取**（内存源 / 只读测试库 / FHIR 网关三选一），不存在「同字段来自多个源
再比对」的数据面。没有合并就没有冲突，硬造一个「一致性 = 100%」的指标等于伪造证据；跨源一致性
列为候选功能，需要先有**多源合并层**（同一字段多来源取值 + 冲突判定表 + 决策优先级），不在本批
交付。空窗 / 降级窗在本端点如实标记，也不为了「趋势好看」而填零。

## 6. 未闭环

- **窗口粒度待产品拍板**：`windows` / `stepDays` 必须由调用方显式给出，服务端不提供默认窗口数
  与默认步长；产品口径（默认看几段、每段多长）确认后再决定是否补服务端默认值，本批不擅自定。
- **前端图表未开工**：本批只到服务端判据与运行态证据；页面时间轴 / 趋势图接入留下一批。
- **跨源一致性不可做**：读路径单源，无合并层即无冲突可判（见 §5）。
- **PHI 面**：`patientRef` 只用于读数据、不进响应；若后续把本端点接入访问审计的患者维度事件，
  需按既有 `profileAccessLog` 口径另批评估。

## 7. 第 10 批更新：前端补强（不依赖拍板的部分）与待拍板清单

第 10 批只做**与产品口径无关**的前端补强，没有替产品定默认值：

1. **混合序列同屏**：`present / absent / degraded` 三类窗口同时出现时，顺序严格按服务端 `series`，
   前端不排序、不重排；`absent` 与 `degraded` 两块各自的反证仍成立（剥离 ISO 时点后不出现 0 读数），
   同时 `present` 块仍带完整账本（证明不是整卡退化成占位）。
2. **窗口参数以服务端为准**：卡片的「窗口 N · 步长 M 天」直接取响应的 `windows` / `stepDays`，
   前端**不写死 3 / 30 之类默认常量**。新增用例把服务端值改成 `7 / 7` 并断言上屏为「窗口 7 · 步长 7 天」，
   反向断言不出现写死值——这样"默认粒度"一旦被拍板，只改服务端默认值即可，前端无需跟着改。

对应的组件级用例见 `web/src/components/healthProfile/__tests__/ProvenanceTrendCard.test.tsx`
（第 10 批新增两例：混合序列、窗口参数以服务端为准）。

**仍在等拍板的两项（本批只记录，不代答、不硬编码）**：

| 项 | 现状 | 影响 | 备选 |
| --- | --- | --- | --- |
| 趋势默认窗口粒度（窗口数 × 步长天数） | 服务端不提供默认值，必须调用方显式给；前端只透传 | 调用方（页面）目前用展示常量传参，不算产品口径 | A. 服务端给默认 3×30；B. 保持必须显式；C. 按角色/场景给不同默认 |
| 未挂载的历史子页是否挂回路由 | 迁移后多数页面未挂路由，真浏览器取样只能覆盖可达页 | 覆盖度：可达页可做 UI 反证，未挂载页只能接口级对拍 | A. 挂回并补路由测试；B. 保持不挂、只留接口对拍；C. 归档下线 |
