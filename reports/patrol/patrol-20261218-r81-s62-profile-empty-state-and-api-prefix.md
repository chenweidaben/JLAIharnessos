# 巡检简报 r81/S62 — 画像 P0 收口 + 全站双前缀系统性修复

- 时间：2026-12-18 14:44（UTC+8）
- 仓库：`D:\jianlan-repos\JLAIharnessos`，分支 `consult-agent-m86`
- 起点：`a347eb10`（r80/S61）→ 终点 `c0903fe5`
- 环境：Windows + PowerShell 7，Bun，Node v22，无 JDK21

## 一、本轮做什么

接手 r81/S62 未提交施工批次，审查后收口入库，并在核验中挖出并修掉一个比 r81 登记范围大两个数量级的系统性缺陷。

### 1.1 fuzz 证据被覆盖事故（自查，如实登记）

上一轮用 `--limit=3` 跑 fuzz 冒烟时未指定 `--out`，而脚本默认输出路径正是
`reports/ci/profile-bundle-fuzz-r81.json`，导致原 122 例证据被覆盖成 3 例小样本。

处置：用当前脚本全量复跑（输出先落仓库外 `%TEMP%`，确认无误后再回写证据），
得到 200 例全绿读数，并以该全量读数覆盖回证据文件。原 122 例读数已不可恢复，
其数字不再作为口径引用。

口径差异说明：当前 `DIMENSIONS` 生成器全量为 200 例（缺必填 120 + 类型错 80），
原证据 122 例应为更早维度组合或带过滤跑动的结果，**与本次 200 例不是同一口径**。

### 1.2 系统性双前缀 404（本轮主要发现）

r81 在画像域修了 6 处 path 自带 `/api/v1`，但同一根因在全站普遍存在：

- 扫描 `web/src`（4581 个 ts/tsx 文件，排除测试）：**1137 个文件、1170 处**用
  `get/post/put/patch/del/request('/api/v1/...')`；
- `buildUrl` 会再拼 `API_BASE_URL`（默认 `/api/v1`）→ 真实请求 `/api/v1/api/v1/...` → BFF 恒 404；
- 另有 1695 处直接 `fetch('/api/v1/...')`，这些是正确的（fetch 不经 `buildUrl`），未动。

HTTP 对照取证（隔离 BFF，8099 端口，DEMO_MODE=1，内存审计）：

| 请求路径 | 实测 |
|---|---|
| `/api/v1/patient-profile/contract` | 401（路由存在，仅缺鉴权） |
| `/api/v1/api/v1/patient-profile/contract` | 404 |
| `/api/v1/patient-profile/metrics` | 401 |
| `/api/v1/api/v1/patient-profile/metrics` | 404 |
| `/api/v1/admin/alerts` | 401 |
| `/api/v1/api/v1/admin/alerts` | 404 |

修复方式：不逐文件改 1137 处（风险与回归成本不可控），在唯一收口点
`web/src/api/client.ts` 的 `buildUrl` 内做一次幂等剥离：新增 `normalizeApiPath()`，
把 path 自带的 `/api/v1` 前缀剥掉，使历史写法与新写法（只写资源路径）收敛到同一 URL。
只剥完整段，不误伤 `/api/v10`、`/api/v1x`、http(s) 绝对地址。

## 二、门禁实跑（真实退出码）

| 项 | 命令 | 读数 |
|---|---|---|
| 根类型检查 | `node node_modules/typescript/bin/tsc --noEmit` | EXIT=0 |
| web 类型检查 | `web` 目录同命令 | EXIT=0 |
| 画像域 + api 域单测 | `bun x vitest run src/api src/components/healthProfile src/pages/patient-profile` | 11 文件全过 |
| 新增前缀回归锁 | 16 例（normalizeApiPath 5 + get URL 4 + 画像 5 端点 7） | 16 passed |
| 契约漂移 `--check` | `bun run scripts/ci/profileContractDriftCheck.ts --check` | PASS（366 行、指纹匹配、棘轮 PASS） |
| 结构化 fuzz 全量 | `bun run scripts/ci/profileBundleFuzz.ts --out=%TEMP%\...` | 200/200，见下表 |
| 新增文件 eslint | 对 3 个新增/改动测试与 client.ts | 新增文件 0 error |

fuzz 全量读数（`reports/ci/profile-bundle-fuzz-r81.json`）：

- `total=200`、`passed=200`、`failed=0`、`crashes=0`
- `externalRequests=0`、`dbConnections=0`、`startupFailures=0`
- `maxDurationMs=2423`（上界 5000）、`peakRssBytes≈561.5MiB`（上界 768MiB）
- NC1（注入未登记码必须判红）=true、NC2（`--negate` 反转必须判红）=true
- 跑后核对：无 bun 残留进程，20000–29999 端口无监听

## 三、入库与同步

| 提交 | 内容 |
|---|---|
| `add37512` | r81/S62 施工批次：画像 P0 根因修复、错误态脱敏、契约漂移双向机检、结构化 fuzz、浏览器五态证据 |
| `c0903fe5` | S62-C2 全站双前缀幂等剥离 + 16 例回归锁 |

三端 SHA 一致：本地 / `origin`(GitCode) / `mirror`(GitHub) 均为 `c0903fe5a32efb85d0bb55f769026dc066e69165`。
`heagentos` 按惯例不推。推送为 fast-forward，无 amend、无强推。

## 四、未完成与遗留（不自行处置）

**本轮未做**

- `profileContractDriftCheck` 仍以独立 CLI 交付，未进 `GATE_STEPS` / `GATE_PIPELINE_STEPS`。
  挂接需同批改 5 处硬编码断言（`auditChainGateWiring`、`authzBypassCiStep`、`envIsolation`、
  `gateAll`、`gateStepCounts`）并整体回归 `gate:all`，本轮未动。
- `client.ts:149/156` 两处 eslint error（`prefer-nullish-coalescing` / `prefer-optional-chain`）
  为既有代码。前者改 `??` 会改变空串 fallback 行为，属语义变更，未擅改，仅登记。
- Java / Python 端本轮未跑（`java-monolith-it`、`monolith-mvn-test` 无 JDK21 仍 blocked:env；
  PG 集成受 Smart App Control 拦 `plpgsql.dll`）。

**待拍板（沿用 r80 第六节，未变）**

1. 809 行测试写入处置（A/B/C，B 永不批）
2. 审计库是否与院内主库分离
3. 真实数据源接入与 FHIR 网关选型
4. PHI 收窄三选 + JDK21 / Smart App Control 处置
5. `jlmedaios-work` 归属与是否推送
6. 读路径是否新增 body 空闲上限看门狗
7. `Appointment.start` 是否计入回看窗口

**新增待拍板**

8. 1170 处历史 `'/api/v1/...'` 写法是否做 codemod 批量规范化、并加 CI 扫描禁止新增
   （运行时已由 `normalizeApiPath` 兜住，不改也不影响功能，只影响代码一致性）
9. `profileFailureFromError` 把任意 404 归 `NO_ENTRIES` 是否收紧（收紧需改既有断言）

## 五、结论

画像页长期空态的真因已定位到 URL 双前缀，并发现其为全站性缺陷；本轮在统一入口一次修复，
有 HTTP 对照取证与 16 例回归锁。r81 施工批次全部入库，双仓已同步至 `c0903fe5`。
剩余项均需用户拍板或需更大范围回归，未擅自动手。
